/**
 * Turning "15m" into something Elasticsearch understands.
 *
 * The shorthand exists because the common case should not cost eight characters
 * of ceremony: a model asking about the last quarter of an hour writes `15m`,
 * not `now-15m`. Anything that is already a date or a date-math expression is
 * passed through untouched, so the precise case stays available.
 */

/** `15m`, `2h`, `7d` — a bare duration, meaning "ago". */
const DURATION = /^(\d+)(s|m|h|d|w)$/;

/**
 * A date Elasticsearch will parse: ISO-8601, or epoch milliseconds.
 *
 * Thirteen digits, not ten. Elasticsearch reads a bare number on a date field
 * as `epoch_millis`, so the ten digits of an epoch *in seconds* resolve to
 * 1970 — `1756900000` becomes 1970-01-21. This pattern was `\d{10,}`, which
 * accepted exactly that and produced a window in the wrong decade returning
 * nothing: the silent-wrong-window failure this module's own comment says it
 * exists to prevent.
 *
 * A ten-digit value is therefore refused rather than multiplied by a thousand.
 * It is ambiguous, not wrong, and guessing what the caller meant is how the
 * same failure returns in a different form. Thirteen digits is 2001-09-09
 * onward, which covers every timestamp a log cluster holds.
 */
const ABSOLUTE = /^(\d{4}-\d{2}-\d{2}([T ].*)?|\d{13,})$/;

/**
 * A bare number long enough to be an epoch in the wrong unit.
 *
 * Nine to twelve digits: epoch seconds has been ten digits since 2001 and nine
 * before that, so this is the range where the caller plainly meant a timestamp
 * and got the unit wrong. Shorter than that — `15`, `2026` — is a typo for a
 * duration or a date, and telling someone who typed `15` about epoch units
 * would send them looking in the wrong place, so those fall through to the
 * general message listing the accepted forms.
 */
const EPOCH_IN_SECONDS = /^\d{9,12}$/;

export type TimeBound =
  | { ok: true; value: string }
  | { ok: false; reason: string };

/**
 * Resolve one bound of a time range.
 *
 * Three forms are accepted, and everything else is refused with a message
 * listing them. Refusing is the point: a value silently treated as something
 * else would return documents from the wrong window, and a window is exactly
 * what a caller cannot check by looking at the answer.
 */
export function resolveBound(value: string, parameter: string): TimeBound {
  const trimmed = value.trim();

  if (DURATION.test(trimmed)) return { ok: true, value: `now-${trimmed}` };
  if (trimmed === "now" || trimmed.startsWith("now-") || trimmed.startsWith("now+")) {
    return { ok: true, value: trimmed };
  }
  if (ABSOLUTE.test(trimmed)) return { ok: true, value: trimmed };

  // A bare number that is not long enough to be milliseconds gets its own
  // message, because the generic one would send the caller looking for a typo
  // in a value that has none — it is the *unit* that is wrong, and
  // Elasticsearch would have accepted it and answered from 1970.
  if (EPOCH_IN_SECONDS.test(trimmed)) {
    return {
      ok: false,
      reason:
        `\`${parameter}\` as a bare number must be epoch milliseconds — 13 ` +
        `digits or more — because that is how Elasticsearch reads one on a date ` +
        `field. "${trimmed}" has ${trimmed.length}, so it looks like seconds ` +
        `and would resolve to 1970. Multiply it by 1000, or pass a duration ago ` +
        `("15m", "2h", "7d") or an ISO date ("2026-08-25T10:00:00Z").`,
    };
  }

  return {
    ok: false,
    reason:
      `\`${parameter}\` must be a duration ago ("15m", "2h", "7d"), a date-math ` +
      `expression ("now-1d", "now-1d/d"), or an absolute date ` +
      `("2026-08-25", "2026-08-25T10:00:00Z"). Got "${value}".`,
  };
}

/**
 * Refuse a window that cannot contain anything.
 *
 * `since` and `until` are validated one at a time, so each can be perfectly
 * well formed while the pair describes nothing: `since: "2026-09-01"` with
 * `until: "2026-08-01"` is a range whose end precedes its start. Elasticsearch
 * accepts it and answers with zero hits, and zero hits is the one answer a
 * calling model reads as a fact about the world — "there were no errors" —
 * rather than as a fact about the question. That is the same silent-wrong-
 * window failure the epoch-unit check above exists to prevent, reached by a
 * different route.
 *
 * Only the pairs decidable *without reading the clock* are refused. Two
 * durations compare by magnitude — a longer one is further back — and two
 * absolute dates compare directly. A mixed pair ("7d" against
 * "2026-08-25") or a rounded date-math expression ("now-1d/d") would need the
 * current time to order, and a tool that reads the clock is a tool whose tests
 * depend on when they run. Those pass through: this check is here to catch the
 * transposition a caller actually makes, not to be exhaustive.
 */
export function invertedWindow(since: string, until: string): string | null {
  const decide = (a: number, b: number): string | null => {
    if (a > b) {
      return (
        `\`until\` ("${until.trim()}") is earlier than \`since\` ` +
        `("${since.trim()}"), so the window is empty and every tool would ` +
        `report no events — which is not the same as there being none. Swap ` +
        `them, or widen one.`
      );
    }
    if (a === b) {
      return (
        `\`since\` and \`until\` are the same instant ("${since.trim()}"), ` +
        `so the window has no width. A bare date is midnight, not the whole ` +
        `day: for one day of events pass the next date as \`until\`.`
      );
    }
    return null;
  };

  const fromAgo = agoMinutes(since);
  const toAgo = agoMinutes(until);
  // Minutes *ago*, so the larger number is the earlier instant — the
  // comparison is deliberately the other way round from the absolute one.
  if (fromAgo !== undefined && toAgo !== undefined) return decide(toAgo, fromAgo);

  const fromAt = absoluteMillis(since);
  const toAt = absoluteMillis(until);
  if (fromAt !== undefined && toAt !== undefined) return decide(fromAt, toAt);

  return null;
}

/** `15m`, `now-15m` and `now` as minutes before now; anything else undefined. */
function agoMinutes(value: string): number | undefined {
  const trimmed = value.trim();
  if (trimmed === "now") return 0;
  return windowMinutes(trimmed);
}

/** An ISO date or epoch-millis bound as a timestamp; anything else undefined. */
function absoluteMillis(value: string): number | undefined {
  const trimmed = value.trim();
  if (!ABSOLUTE.test(trimmed)) return undefined;

  if (/^\d+$/.test(trimmed)) return Number(trimmed);

  const parsed = Date.parse(trimmed);
  return Number.isNaN(parsed) ? undefined : parsed;
}

/**
 * How long a window the shorthand describes, in minutes, when it can be told.
 *
 * `now-2d` counts, and that is the fix rather than a convenience. `resolveBound`
 * accepts both spellings and turns `2d` into `now-2d`, so the two are the same
 * request — but this function read only the bare form, and `log_histogram`'s
 * bucket guard is built on it. So `since: "2d", interval: "1s"` was refused
 * while `since: "now-2d", interval: "1s"` went straight through to the cluster
 * and came back a `too_many_buckets_exception` at 172 800. A guard that the
 * documented alternative spelling walks around is not a guard.
 */
export function windowMinutes(since: string): number | undefined {
  const trimmed = since.trim();
  const bare = trimmed.startsWith("now-") ? trimmed.slice(4) : trimmed;
  const match = DURATION.exec(bare);
  if (!match) return undefined;

  const amount = Number(match[1]);
  const perUnit: Record<string, number> = { s: 1 / 60, m: 1, h: 60, d: 1440, w: 10_080 };
  const unit = perUnit[match[2] ?? ""];

  return unit === undefined ? undefined : amount * unit;
}

/**
 * A bucket width giving roughly thirty buckets over the window.
 *
 * Thirty is enough to see a shape and few enough to read. Only the shorthand can
 * be measured — an absolute range would need the clock, and a tool that reads
 * the clock is a tool whose tests depend on when they run — so anything else
 * falls back to an hour, and the tool says which it used.
 */
export function suggestInterval(since: string): string {
  const minutes = windowMinutes(since);
  if (minutes === undefined) return "1h";

  const ladder: readonly [number, string][] = [
    [30, "1m"],
    [180, "5m"],
    [720, "30m"],
    [2880, "1h"],
    [20_160, "6h"],
  ];

  for (const [ceiling, interval] of ladder) {
    if (minutes <= ceiling) return interval;
  }

  return "1d";
}
