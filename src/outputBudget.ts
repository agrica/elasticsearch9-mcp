import { textFragment, type TextFragment, type ToolResult } from "./toolResult.js";

/**
 * A ceiling on how much one tool result may return.
 *
 * The reason this exists: a `list_shards` call on a cluster of 365 daily indices
 * returned 385 469 bytes — around 96 000 tokens — in a single result, while the
 * whole `tools/list` payload this project carefully budgets is 13 949 for the
 * default set and 36 797 with every set enabled. The tool list was rationed and
 * the tool output was not.
 *
 * 32 KiB is roughly 8 000 tokens: large enough to answer a real question about a
 * cluster, small enough that one unlucky call cannot end a session. Deployments
 * differ, so `ES_MAX_RESULT_BYTES` overrides it.
 */
export const DEFAULT_MAX_RESULT_BYTES = 32_768;

/**
 * Headroom kept back from the text for a structured payload's own scaffolding.
 *
 * Enough for the counts and the key names that wrap the records — the part
 * `fitRecords` cannot trim away because it is not a record.
 */
const STRUCTURED_RESERVE = 256;

/**
 * How far a structured payload must overshoot before the *model* is told.
 *
 * Below this the sentence costs more than the overrun it reports. The operator
 * is told either way, on stderr.
 */
const STRUCTURED_OVERRUN_WORTH_SAYING = 1_024;

/**
 * The budget in force for this process, set once from the configuration.
 *
 * Module state rather than a parameter on all thirty-five tool functions, and the
 * distinction from cancellation is the reason: a cancellation signal belongs to
 * one call and has to travel with it, whereas the budget is a property of the
 * deployment and identical for every call this process serves. Threading it
 * would add an argument everywhere to say the same thing every time.
 */
let configuredMaxBytes = DEFAULT_MAX_RESULT_BYTES;

export function setResultBudget(maxBytes: number): void {
  configuredMaxBytes = maxBytes;
}

/**
 * How many records fit a given number of bytes.
 *
 * The room is passed in rather than derived from a share of the budget, and that
 * is the whole design of structured output here: the text is assembled first and
 * the structured payload gets what is left. Charging the structured half up
 * front was the first attempt, and measuring it settled the question — a
 * `list_indices` call over 365 indices went from listing all of them in 21 917
 * bytes of text to listing about half, because the same five facts per index
 * cost roughly twice as much as JSON as they do as a line. Adding a
 * machine-readable copy must not make the answer a model reads worse.
 *
 * Returned rather than applied, because only the tool knows what to call the
 * remainder: `list_shards` reports it as shards, and the count belongs in the
 * payload as `returned` against `total`, where a caller compares two numbers
 * instead of parsing prose.
 */
export function fitRecords<T>(
  records: T[],
  room: number
): { included: T[]; omitted: number } {
  // The payload around the records — the counts, the pattern, the index name —
  // costs bytes too, and it is small and predictable.
  const allowance = room - 128;

  let used = 0;
  let count = 0;
  for (const record of records) {
    // Compact JSON, since that is how a structured payload travels; the
    // separator is the one byte per record the array itself costs.
    used += bytes(JSON.stringify(record)) + 1;
    if (used > allowance) break;
    count += 1;
  }

  return { included: records.slice(0, count), omitted: records.length - count };
}

export type BudgetedParts = {
  /**
   * Kept whatever the budget: the counts, the unhealthy shards, the answer. If
   * the summary alone overruns, it is truncated with a marker rather than
   * dropped — a caller that loses the summary has lost the answer.
   *
   * The one exception, and it is deliberate: a fragment reached with under 200
   * bytes left is dropped rather than stubbed, because a fragment of a sentence
   * reads as a complete one. The result then says the summary was truncated, so
   * the omission is still announced.
   */
  summary: TextFragment[];

  /** Trimmed first, and entirely if need be: raw dumps, per-item listings. */
  detail?: TextFragment[];

  /**
   * How to ask a smaller question — "pass an index", "narrow `pattern`". Printed
   * with the omission notice, because a caller told only that data was cut
   * cannot act on it.
   */
  hint?: string;

  /**
   * The machine-readable answer, built from whatever the text left over.
   *
   * A callback rather than a value because the room is only known once the
   * fragments are assembled, and because that ordering is the point: the text
   * is what the calling model reads, so adding a structured copy may not shrink
   * it. Returning `undefined` means there was not enough room — legitimate only
   * where the tool's output schema makes the payload optional.
   */
  structured?: (room: number) => Record<string, unknown> | undefined;

  /** Overrides the configured budget. Tests use it; tools should not. */
  maxBytes?: number;
};

function bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/**
 * The largest prefix of `text` that fits `limit` bytes, cut on a character
 * boundary.
 *
 * `Buffer.from(text).subarray(0, limit).toString("utf8")` is the obvious
 * version and it is wrong twice: it cuts multi-byte sequences in half, so the
 * text ends in U+FFFD, and the replacement character it decodes to can be
 * *longer* than the bytes it replaced — three bytes for one — so the result can
 * exceed the very limit it was computing.
 *
 * Stepping back over continuation bytes (`10xxxxxx`) lands on a lead byte,
 * which is always a safe cut.
 */
function sliceToBytes(text: string, limit: number): string {
  if (limit <= 0) return "";
  const buffer = Buffer.from(text, "utf8");
  if (buffer.length <= limit) return text;

  let end = limit;
  while (end > 0 && ((buffer[end] as number) & 0xc0) === 0x80) end -= 1;
  return buffer.subarray(0, end).toString("utf8");
}

/**
 * Split a collection into several JSON fragments instead of one.
 *
 * A single fragment is all-or-nothing against the budget: measured on 2190
 * shards, one 380 KB dump was dropped whole and `verbose` returned 145 bytes —
 * a summary and an apology. Chunked, the budget fills with as many records as
 * fit and reports the remainder, which is what a caller asking for detail
 * wanted.
 *
 * 50 per chunk keeps the fragment count sane — 2190 shards become 44 fragments,
 * not 2190 — while making the granularity of the trim fine enough to be useful.
 */
export function chunkedJson(records: unknown[], perChunk = 50): TextFragment[] {
  const fragments: TextFragment[] = [];

  let start = 0;
  while (start < records.length) {
    // Bounded by bytes as well as by count, for the reason the `chunkedLines`
    // docblock below argues at length and this function then ignored: fifty
    // small records are a few hundred bytes while fifty documents can be the
    // whole index, and a fragment larger than the budget is dropped whole.
    let used = 0;
    let count = 0;
    while (start + count < records.length && count < perChunk) {
      const size = bytes(JSON.stringify(records[start + count]) ?? "null") + 2;
      // At least one record per fragment: a single record larger than the
      // bound is one this loop must emit rather than spin on.
      if (count > 0 && used + size > MAX_FRAGMENT_BYTES) break;
      used += size;
      count += 1;
    }

    const slice = records.slice(start, start + count);
    fragments.push(
      textFragment(
        `[${start + 1}–${start + slice.length} of ${records.length}]\n` +
          JSON.stringify(slice, null, 2)
      )
    );
    start += count;
  }

  return fragments;
}

/**
 * The most one fragment of a chunked blob will carry.
 *
 * A line count alone is not a bound on bytes, and the difference is the whole
 * point of chunking: 50 lines of a pretty-printed mapping is a few hundred
 * bytes, while 50 lines of a compactly printed `_source` can be the entire
 * document. A fragment larger than the budget is dropped whole, which is the
 * all-or-nothing failure this helper exists to avoid — so bytes cap the
 * fragment too, and an over-long single line is split at this width.
 *
 * 4 000 bytes puts eight fragments in the default 32 KiB budget: fine enough
 * for the trim to land somewhere useful, coarse enough that a large blob does
 * not arrive as hundreds of fragments.
 */
export const MAX_FRAGMENT_BYTES = 4_000;

/**
 * Split one blob of text into fragments, for the `chunkedJson` reason.
 *
 * `chunkedJson` covers a collection: it knows where one record ends and the
 * next begins. This covers what is one thing rather than many — a document's
 * `_source`, an index's raw mapping, a node's allocation decisions — where the
 * only boundaries are lines.
 *
 * The rule both encode is the same, and it is the one the first output-budget
 * pass got wrong: **detail is chunked, never one fragment.** A single fragment
 * is all-or-nothing against the budget, so a caller who asked for a document
 * and received a header plus an omission notice received nothing. Chunked, the
 * budget fills with as much of the blob as fits and reports the remainder.
 *
 * A fragment closes on whichever bound is reached first, `perChunk` lines or
 * `MAX_FRAGMENT_BYTES`, and always carries at least one line so an unsplittable
 * input still makes progress. Fragments carry their own line range, so a caller
 * can tell how much of the blob arrived without counting.
 */
export function chunkedLines(text: string, perChunk = 50): TextFragment[] {
  if (text.trim().length === 0) return [];

  // Over-long lines are broken first, so that no single line can exceed a
  // fragment on its own. A 2 MB `_source` on one line is the case.
  const lines: string[] = [];
  for (const line of text.split("\n")) {
    if (bytes(line) <= MAX_FRAGMENT_BYTES) {
      lines.push(line);
      continue;
    }
    // By bytes, not by characters. `line.slice(at, at + MAX_FRAGMENT_BYTES)`
    // counted characters against a constant that counts bytes, so on accented
    // or CJK text it produced fragments at two or three times the bound — and
    // an over-large fragment is dropped whole by the budget, which is the
    // all-or-nothing failure this helper exists to prevent.
    let rest = line;
    while (rest.length > 0) {
      const piece = sliceToBytes(rest, MAX_FRAGMENT_BYTES);
      // `sliceToBytes` returns the whole string once it fits, and never an
      // empty one for a non-empty input, so this terminates.
      lines.push(piece);
      rest = rest.slice(piece.length);
    }
  }

  const fragments: TextFragment[] = [];
  let start = 0;

  while (start < lines.length) {
    let used = 0;
    let count = 0;

    while (start + count < lines.length && count < perChunk) {
      const size = bytes(lines[start + count] as string) + 1;
      // `count > 0` is what keeps at least one line per fragment: the line was
      // already split to fit above, so a first line that still overruns is one
      // this loop must emit rather than spin on.
      if (count > 0 && used + size > MAX_FRAGMENT_BYTES) break;
      used += size;
      count += 1;
    }

    const slice = lines.slice(start, start + count);
    fragments.push(
      textFragment(
        `[lines ${start + 1}–${start + count} of ${lines.length}]\n` +
          slice.join("\n")
      )
    );
    start += count;
  }

  return fragments;
}

/**
 * Cut `text` to fit `limit` bytes, on a line boundary where one is close enough
 * to the cut, and say how much went.
 */
function truncateTo(text: string, limit: number): string {
  const notice = (omitted: number) =>
    `\n… [truncated, ${omitted} more bytes omitted]`;

  // Reserve room for the notice itself, or the result overruns the very budget
  // it is reporting on.
  const room = Math.max(0, limit - bytes(notice(bytes(text))));
  let cut = sliceToBytes(text, room);

  // Drop a trailing partial line: half a JSON object or half a shard row is
  // worse than no line, because it reads as data.
  const lastBreak = cut.lastIndexOf("\n");
  if (lastBreak > room * 0.6) cut = cut.slice(0, lastBreak);

  return cut + notice(bytes(text) - bytes(cut));
}

/**
 * Assemble a tool result that fits a byte budget, and say plainly when it did
 * not fit.
 *
 * Silence is the failure mode being designed against here. A model handed a
 * truncated list with no notice cannot tell that the index it was looking for
 * was among the entries removed, so it concludes the index does not exist. The
 * omission notice is therefore not politeness — it is what keeps a trimmed
 * answer honest.
 */
export function budgeted(parts: BudgetedParts): ToolResult {
  const maxBytes = parts.maxBytes ?? configuredMaxBytes;
  const detail = parts.detail ?? [];

  // The trim notice is reserved before anything is laid out, not charged after.
  // Charging it afterwards is what it looked like it needed, and that is still
  // one fragment too late: a summary truncated to exactly fill the budget left
  // no room for the sentence saying it had been truncated, so the result went
  // over by the length of its own announcement.
  //
  // The reserve is the longest notice this call could produce, which is known
  // up front: `omitted` can be no larger than `detail.length`, and the hint is
  // fixed. So it is an exact upper bound rather than a guess, and the cost when
  // nothing is trimmed is a hundred-odd bytes of headroom.
  const worstNotice =
    `[Result budget: ${detail.length} of ${detail.length} detail ` +
    `${detail.length === 1 ? "section" : "sections"} omitted to stay under ` +
    `${maxBytes} bytes.${parts.hint ? ` ${parts.hint}` : ""}]`;

  // A structured payload has a floor: `{"total":…,"returned":…,"omitted":…,
  // "indices":[]}` is around fifty bytes with nothing in it, and a tool that
  // declares an `outputSchema` may not omit it. Leaving the text free to spend
  // the last byte therefore guaranteed an overrun of exactly that floor. The
  // reserve is what makes the ceiling honest for the five schema tools.
  const structuredReserve = parts.structured ? STRUCTURED_RESERVE : 0;
  const layoutBudget = Math.max(
    0,
    maxBytes - bytes(worstNotice) - structuredReserve
  );

  const content: TextFragment[] = [];
  let used = 0;
  let truncatedSummary = false;

  for (const fragment of parts.summary) {
    const size = bytes(fragment.text);
    if (used + size <= layoutBudget) {
      content.push(fragment);
      used += size;
      continue;
    }
    // A summary fragment is cut rather than dropped — but only while there is
    // room worth cutting into. Under 200 bytes the fragment does go, because a
    // 40-byte stub of a sentence reads as data and is worse than its absence;
    // `truncatedSummary` below is what keeps that honest, so the result still
    // says the summary did not fit.
    const room = layoutBudget - used;
    if (room > 200) {
      const cut = truncateTo(fragment.text, room);
      content.push(textFragment(cut));
      used += bytes(cut);
    }
    truncatedSummary = true;
  }

  let included = 0;
  for (const fragment of detail) {
    const size = bytes(fragment.text);
    if (used + size > layoutBudget) break;
    content.push(fragment);
    used += size;
    included += 1;
  }

  const omitted = detail.length - included;

  if (omitted > 0 || truncatedSummary) {
    const what =
      omitted > 0
        ? `${omitted} of ${detail.length} detail ${
            detail.length === 1 ? "section" : "sections"
          } omitted`
        : "the summary was truncated";

    const notice = textFragment(
      `[Result budget: ${what} to stay under ${maxBytes} bytes.` +
        `${parts.hint ? ` ${parts.hint}` : ""}]`
    );
    content.push(notice);
    // Charged, which it was not: the fragment was pushed without touching
    // `used`, so a result that had just filled the budget went over by the
    // length of its own trim announcement, and the structured callback below
    // was then handed room that had already been spent.
    used += bytes(notice.text);
  }

  if (!parts.structured) return { content };

  const room = Math.max(0, maxBytes - used);
  const structuredContent = parts.structured(room);
  if (!structuredContent) return { content };

  // Verified rather than trusted. A callback that fits only *part* of what it
  // returns overruns by whatever it did not measure, and this function had no
  // way to notice: `esql_query` fitted its rows and emitted the column list
  // beside them, which on a live 800-field index was 68 691 bytes against a
  // 32 768-byte ceiling.
  //
  // The payload is kept even when it overruns, because dropping it is worse:
  // the SDK rejects a *successful* result that omits `structuredContent` once
  // the tool declares an `outputSchema`, so a large answer would become a
  // protocol error instead of a large answer. What changes is that the overrun
  // stops being silent — the operator gets the diagnostic, and the model is
  // told the result exceeded its ceiling so it can ask something narrower.
  const structuredBytes = bytes(JSON.stringify(structuredContent));
  if (structuredBytes > room) {
    // Two audiences, two thresholds. The operator hears about any overrun,
    // because a callback that does not fit what it returns is a bug in that
    // callback whatever its size. The model hears about it only when the
    // overrun is worth the bytes the sentence costs — announcing a fifty-byte
    // overshoot in two hundred bytes of prose makes the result larger, not
    // smaller, and it is the 68 KB case this is for.
    //
    // stderr, never stdout: stdout carries the MCP protocol.
    console.error(
      `Structured payload is ${structuredBytes} bytes for ${room} bytes of room; ` +
        `this tool's structured callback is not fitting everything it returns.`
    );

    if (structuredBytes - room > STRUCTURED_OVERRUN_WORTH_SAYING) {
      content.push(
        textFragment(
          `[Result budget: the structured payload is ${structuredBytes} bytes, past ` +
            `the ${maxBytes}-byte ceiling for one result. Ask a narrower question — ` +
            `fewer columns, fewer rows — if that matters here.]`
        )
      );
    }
  }

  return { content, structuredContent };
}
