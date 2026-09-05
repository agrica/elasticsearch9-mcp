import { Client } from "@elastic/elasticsearch";
import { textFragment, toolError, toolRefusal, type ToolResult } from "../../toolResult.js";
import { budgeted } from "../../outputBudget.js";
import { KEYWORD_FIELDS, TIMESTAMP } from "./fields.js";
import { buildLogQuery, DEFAULT_SINCE, type LogFilters } from "./logQuery.js";
import { suggestInterval, windowMinutes } from "./timeRange.js";

/** What a histogram may be broken down by, and the field each names. */
export const BREAKDOWN_FIELDS = {
  level: KEYWORD_FIELDS.level,
  service: KEYWORD_FIELDS.service,
  host: KEYWORD_FIELDS.host,
  dataset: KEYWORD_FIELDS.dataset,
  errorType: KEYWORD_FIELDS.errorType,
} as const;

export type Breakdown = keyof typeof BREAKDOWN_FIELDS;

/** How many series a breakdown keeps per bucket. Enough to see the shape. */
const BREAKDOWN_SIZE = 5;

/**
 * The most buckets a histogram may ask the cluster for.
 *
 * `min_doc_count: 0` means every bucket in the window is materialised, empty or
 * not, so the count is the window divided by the interval and has nothing to do
 * with how many events there are. `since: "3650d"` with `interval: "1s"` asks
 * for 315 million of them — the request is rejected by
 * `search.max_buckets` (10 000 by default) if the operator left that alone, and
 * is a memory event on the coordinating node if they raised it. Either way the
 * caller gets a cluster-shaped error about a mistake this tool can see in
 * arithmetic.
 *
 * 10 000 is this tool's ceiling, not the cluster's, and the difference was
 * being mis-stated. `search.max_buckets` defaults to **65 536** on 9.x — read
 * off a live cluster, not remembered — so citing it as the cluster's limit
 * refused six times more than the cluster would. The real bound is the byte
 * budget: 10 000 rows of `{time, count}` is roughly 400 KB against 32 KiB, so
 * 97% of what a caller asked for would be trimmed away and the answer they got
 * would be the first 3%. Refusing and saying how to ask a smaller question is
 * the same trade `search`'s size clamp makes.
 *
 * `suggestInterval` aims at thirty buckets, so nothing this tool derives comes
 * close; only an interval the caller supplied can reach it.
 */
const MAX_BUCKETS = 10_000;

/** `1s`, `5m`, `2h` — the only widths a fixed_interval accepts here. */
const INTERVAL = /^(\d+)(ms|s|m|h|d)$/;

const INTERVAL_MINUTES: Record<string, number> = {
  ms: 1 / 60_000,
  s: 1 / 60,
  m: 1,
  h: 60,
  d: 1440,
};

/**
 * Refuse an interval before the cluster has to.
 *
 * Only the pairs that can be counted are refused: the window has to be a
 * duration this module can measure. An absolute `since` would need the clock,
 * and a tool that reads the clock is a tool whose tests depend on when they
 * run — the same line `invertedWindow` draws in `timeRange.ts`.
 */
function rejectInterval(interval: string, since: string): string | null {
  const match = INTERVAL.exec(interval);
  if (!match) {
    return (
      `\`interval\` must be a number and a unit — "30s", "5m", "1h", "1d". ` +
      `Got "${interval}".`
    );
  }

  const width = Number(match[1]) * (INTERVAL_MINUTES[match[2] ?? ""] ?? 0);
  if (width <= 0) {
    return `\`interval\` must be greater than zero. Got "${interval}".`;
  }

  const window = windowMinutes(since);
  if (window === undefined) return null;

  const buckets = Math.ceil(window / width);
  if (buckets <= MAX_BUCKETS) return null;

  return (
    `"${interval}" over "${since}" is up to ${buckets} buckets, past the ` +
    `${MAX_BUCKETS} this tool returns. \`min_doc_count: 0\` materialises every ` +
    `bucket between the first and last matching event whether or not it holds ` +
    `one, so this is the width against the window, not the event count — and a ` +
    `result that large is trimmed to a few percent of itself by the byte ` +
    `budget. Widen the interval or shorten \`since\`; leaving \`interval\` unset ` +
    `picks a width giving about thirty buckets.`
  );
}

/**
 * Rows per detail fragment.
 *
 * One fragment per bucket is as wrong as one fragment for all of them, in the
 * other direction: the bucket count is unbounded — a 1m interval over 30 days is
 * 43 200 — and every fragment carries its own envelope on the wire, so the
 * result outgrew the budget by the count of its own fragments. Fifty matches
 * `chunkedJson` for the same reason it chose fifty: the trim stays fine-grained
 * without the fragment count becoming the payload.
 */
const ROWS_PER_FRAGMENT = 50;

type CountedBucket = { key: string; doc_count: number };

type TimeBucket = {
  key_as_string?: string;
  key: number | string;
  doc_count: number;
  breakdown?: { buckets?: CountedBucket[]; sum_other_doc_count?: number };
};

export async function logHistogram(
  esClient: Client,
  indexPattern: string,
  filters: LogFilters & { interval?: string; by?: Breakdown }
): Promise<ToolResult> {
  const built = buildLogQuery(filters);
  if (!built.ok) return toolRefusal(built.reason);

  const since = filters.since ?? DEFAULT_SINCE;
  const given = (filters.interval ?? "").trim();
  const derived = given.length === 0;
  const interval = derived ? suggestInterval(since) : given;

  if (!derived) {
    const refusal = rejectInterval(interval, since);
    if (refusal) return toolRefusal(refusal);
  }

  const histogram: Record<string, unknown> = {
    // `fixed_interval`, not `interval`: the latter was removed in 8.0, so it is
    // no longer a choice. Fixed rather than calendar because every width this
    // derives is a fixed duration, so branching on the unit would buy nothing.
    date_histogram: { field: TIMESTAMP, fixed_interval: interval, min_doc_count: 0 },
  };

  if (filters.by !== undefined) {
    histogram.aggs = {
      breakdown: { terms: { field: BREAKDOWN_FIELDS[filters.by], size: BREAKDOWN_SIZE } },
    };
  }

  try {
    const response = await esClient.search<unknown>({
      index: indexPattern,
      query: built.query,
      // The buckets are the answer; the documents would only be paid for.
      size: 0,
      aggs: { over_time: histogram },
    });

    const aggregation = response.aggregations?.["over_time"] as
      | { buckets?: TimeBucket[] }
      | undefined;
    const buckets = aggregation?.buckets ?? [];

    const total = buckets.reduce((sum, bucket) => sum + bucket.doc_count, 0);
    const peak = buckets.reduce<TimeBucket | undefined>(
      (best, bucket) =>
        best === undefined || bucket.doc_count > best.doc_count ? bucket : best,
      undefined
    );

    // Empty buckets are kept (`min_doc_count: 0`) because a gap is an answer:
    // "it stopped at 09:40" is usually what the caller is after, and a histogram
    // that skipped its zeros would read as continuous.
    const active = buckets.filter((bucket) => bucket.doc_count > 0);
    const first = active[0];
    const last = active[active.length - 1];

    const label = (bucket: TimeBucket): string =>
      bucket.key_as_string ?? String(bucket.key);

    let headline =
      total + " events over " + buckets.length + " buckets of " + interval +
      (derived ? " (derived from the window)" : "") + ".\n" +
      "Filters: " + built.described;

    if (peak !== undefined && peak.doc_count > 0) {
      headline += "\nPeak: " + peak.doc_count + " at " + label(peak);
    }

    headline +=
      first !== undefined && last !== undefined
        ? "\nFirst activity: " + label(first) + ", last: " + label(last)
        : "\nNo events in this window.";

    // The breakdown is a `terms` aggregation capped at BREAKDOWN_SIZE *per time
    // bucket*, and its residual was not read. A row reading `INFO=100 WARN=20`
    // over a `doc_count` of 500 left the reader to notice the arithmetic did
    // not close, and a row whose five values happened to cover everything
    // looked identical to one that did not. `+N other` makes each row add up on
    // its own, and the headline says the cap exists at all.
    let cutBuckets = 0;
    const rows = buckets.map((bucket) => {
      const other = bucket.breakdown?.sum_other_doc_count ?? 0;
      if (other > 0) cutBuckets += 1;

      const breakdown = (bucket.breakdown?.buckets ?? [])
        .map((entry) => entry.key + "=" + entry.doc_count)
        .concat(other > 0 ? ["+" + other + " other"] : [])
        .join(" ");
      return label(bucket) + "  " + bucket.doc_count + (breakdown ? "  " + breakdown : "");
    });

    const breakdownNotice =
      cutBuckets > 0
        ? "\nEach breakdown lists the " + BREAKDOWN_SIZE + " most common values; " +
          cutBuckets + (cutBuckets === 1 ? " bucket has" : " buckets have") +
          " more, counted as `+N other`. Filter to narrow the field."
        : "";

    const lines = [];
    for (let start = 0; start < rows.length; start += ROWS_PER_FRAGMENT) {
      lines.push(textFragment(rows.slice(start, start + ROWS_PER_FRAGMENT).join("\n")));
    }

    return budgeted({
      summary: [textFragment(headline + breakdownNotice)],
      detail: lines,
      hint: "Pass a wider `interval` or a shorter `since` to return fewer buckets.",
    });
  } catch (error) {
    return toolError("Log histogram failed", error);
  }
}
