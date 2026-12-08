import type { estypes } from "@elastic/elasticsearch";
import {
  KEYWORD_FIELDS,
  STACK_TRACE_TEXT,
  TEXT_FIELDS,
  TIMESTAMP,
  knownLevels,
  levelTerms,
  minLevelTerms,
} from "./fields.js";
import { invertedWindow, resolveBound } from "./timeRange.js";

/**
 * The filters every tool in this module shares.
 *
 * Named parameters rather than a query DSL, deliberately: `search` already
 * accepts arbitrary DSL, and a second door onto it here would be a duplicate
 * with two ways to get it wrong — while costing the schema bytes that make this
 * module worth having.
 */
export type LogFilters = {
  service?: string | string[];
  env?: string | string[];
  levels?: string[];
  minLevel?: string;
  since?: string;
  until?: string;
  query?: string;
  host?: string | string[];
  logger?: string | string[];
  dataset?: string | string[];
  traceId?: string;
  requestId?: string;
};

export type BuiltQuery =
  | { ok: true; query: estypes.QueryDslQueryContainer; described: string }
  | { ok: false; reason: string };

/** The default window: recent enough to be about now, wide enough to hold something. */
export const DEFAULT_SINCE = "15m";

function asArray(value: string | string[] | undefined): string[] {
  if (value === undefined) return [];
  return (Array.isArray(value) ? value : [value]).filter((entry) => entry.length > 0);
}

/**
 * Build the `bool.filter` every log question starts from.
 *
 * Everything lands in `filter` rather than `must`, because none of it is a
 * relevance question — a service name either matches or it does not, and scoring
 * it would only cost the cluster work. The free-text `query` is the exception,
 * and it goes in `must` where its score orders nothing (results are sorted by
 * time) but its analysis still applies.
 *
 * Returns the description alongside, so the answer can state the window and the
 * filters it actually used. A caller who typed `15m` needs to see `now-15m` to
 * know the shorthand was understood the way they meant.
 */
export function buildLogQuery(filters: LogFilters): BuiltQuery {
  const conditions: estypes.QueryDslQueryContainer[] = [];
  const described: string[] = [];

  const since = filters.since ?? DEFAULT_SINCE;
  const from = resolveBound(since, "since");
  if (!from.ok) return { ok: false, reason: from.reason };

  const range: estypes.QueryDslRangeQuery = { gte: from.value };
  let windowDescription = `${from.value} → now`;

  if (filters.until !== undefined && filters.until.trim().length > 0) {
    const to = resolveBound(filters.until, "until");
    if (!to.ok) return { ok: false, reason: to.reason };

    // Each bound is valid on its own; the pair can still describe nothing.
    // See invertedWindow: zero hits from an empty window is the answer a model
    // reads as a fact about the world rather than about the question.
    const empty = invertedWindow(since, filters.until);
    if (empty) return { ok: false, reason: empty };

    range.lte = to.value;
    windowDescription = `${from.value} → ${to.value}`;
  }

  conditions.push({ range: { [TIMESTAMP]: range } });
  described.push(windowDescription);

  // Levels. `minLevel` and `levels` are not exclusive — asking for WARN and above
  // plus a custom level is a legitimate question — so their terms are unioned.
  const levels = new Set<string>();
  if (filters.minLevel !== undefined && filters.minLevel.trim().length > 0) {
    const terms = minLevelTerms(filters.minLevel);
    if (terms === undefined) {
      return {
        ok: false,
        reason:
          `\`minLevel\` "${filters.minLevel}" is not a severity this server can order. ` +
          `Known: ${knownLevels().join(", ")}. Pass the exact value in \`levels\` instead ` +
          `— use top_values on log.level to see what this cluster actually indexes.`,
      };
    }
    for (const term of terms) levels.add(term);
    described.push(`level >= ${filters.minLevel.toUpperCase()}`);
  }

  if (filters.levels !== undefined && filters.levels.length > 0) {
    for (const term of levelTerms(filters.levels)) levels.add(term);
    described.push(`level in [${filters.levels.join(", ")}]`);
  }

  if (levels.size > 0) {
    conditions.push({ terms: { [KEYWORD_FIELDS.level]: [...levels] } });
  }

  // `env` sits next to `service` because it is the other half of naming one
  // deployment. A cluster that collects several environments into one set of
  // indices — a shared logging cluster, which is the common arrangement — answers
  // "how many errors on this service" with the sum across all of them unless the
  // environment is filtered. That sum is not a number anyone asked for, and
  // nothing in the answer reveals that it is a sum, so the filter has to exist
  // for the tool to be usable there at all.
  const keywordFilters: [string, string | string[] | undefined, string][] = [
    [KEYWORD_FIELDS.service, filters.service, "service"],
    [KEYWORD_FIELDS.environment, filters.env, "env"],
    [KEYWORD_FIELDS.host, filters.host, "host"],
    [KEYWORD_FIELDS.logger, filters.logger, "logger"],
    [KEYWORD_FIELDS.dataset, filters.dataset, "dataset"],
    [KEYWORD_FIELDS.traceId, filters.traceId, "trace"],
    [KEYWORD_FIELDS.requestId, filters.requestId, "request"],
  ];

  for (const [field, value, label] of keywordFilters) {
    const values = asArray(value);
    if (values.length === 0) continue;
    conditions.push({ terms: { [field]: values } });
    described.push(`${label}=${values.join("|")}`);
  }

  const bool: estypes.QueryDslBoolQuery = { filter: conditions };

  if (filters.query !== undefined && filters.query.trim().length > 0) {
    // Every text field at once. ECS splits the human part of an event across
    // `message` and `error.message` depending on which layer logged it, and the
    // stack trace carries the exception class and frames that a caller searching
    // for `OutOfMemoryError` is actually after.
    //
    // The stack trace goes in as `error.stack_trace.text`, not the parent field:
    // `error.stack_trace` is keyword-family in ECS (`wildcard` since 1.12,
    // `keyword` before), so a query on it would have to match an entire trace
    // exactly and would silently find nothing. The `.text` multi-field is the
    // searchable view, and ECS defines it in every revision.
    //
    // Two consequences worth knowing, both verified against a 9.1.0 cluster.
    //
    // A hit can now match on its stack trace alone, so its rendered line may not
    // visibly contain the search term. `described` names the fields for that
    // reason, and `verbose` prints the trace.
    //
    // And the standard analyser keeps a dotted Java name as ONE token:
    // `com.zaxxer.hikari.pool.HikariPool.getConnection(...)` indexes as
    // `com.zaxxer.hikari.pool.hikaripool.getconnection`. So `OutOfMemoryError`
    // finds nothing while `java.lang.OutOfMemoryError` finds the event - which
    // is the workflow that matters, since that qualified form is exactly what
    // `error.type` holds and what `error_summary` prints. The tool description
    // says so, because a model that searched the bare class name would conclude
    // there is no such error.
    bool.must = [
      {
        multi_match: {
          query: filters.query,
          fields: [
            TEXT_FIELDS.message,
            TEXT_FIELDS.errorMessage,
            STACK_TRACE_TEXT,
          ],
        },
      },
    ];
    described.push(`text "${filters.query}" in message, error.message, stack trace`);
  }

  return { ok: true, query: { bool }, described: described.join("  ") };
}
