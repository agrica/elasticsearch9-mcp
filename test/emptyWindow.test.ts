import { describe, expect, it } from "vitest";
import { invertedWindow } from "../src/tools/ecs/timeRange.js";
import { buildLogQuery } from "../src/tools/ecs/logQuery.js";

/**
 * A window that cannot contain anything, refused instead of answered.
 *
 * `since` and `until` are validated one at a time, so each can be perfectly
 * well formed while the pair describes nothing. Elasticsearch accepts an
 * inverted range and answers with zero hits — and zero hits is the one answer a
 * calling model reads as a fact about the world ("there were no errors")
 * rather than as a fact about the question it asked. Same failure the
 * epoch-unit check exists to prevent, reached by a different route.
 */
describe("invertedWindow", () => {
  it("catches two transposed absolute dates", () => {
    const reason = invertedWindow("2026-09-01", "2026-08-01");
    expect(reason).toContain("earlier than");
  });

  it("catches two transposed durations", () => {
    // "1h" is now-1h and "7d" is now-7d, so this reads forwards and runs
    // backwards — the trap in expressing a bound as an age.
    expect(invertedWindow("1h", "7d")).toContain("earlier than");
  });

  it("accepts the same pair the right way round", () => {
    expect(invertedWindow("7d", "1h")).toBeNull();
    expect(invertedWindow("2026-08-01", "2026-09-01")).toBeNull();
  });

  it("reads the now- prefix as the same kind of bound", () => {
    expect(invertedWindow("now-1h", "now-7d")).toContain("earlier than");
    expect(invertedWindow("now-7d", "now")).toBeNull();
  });

  // A bare date is midnight, so this is a window of zero width rather than an
  // inverted one, and the message says which — a caller who meant "that day"
  // needs the next date, not a swap.
  it("names a zero-width window as its own mistake", () => {
    const reason = invertedWindow("2026-08-25", "2026-08-25");
    expect(reason).toContain("no width");
    expect(reason).toContain("midnight");
  });

  it("compares epoch milliseconds", () => {
    expect(invertedWindow("1788000000000", "1756900000000")).toContain("earlier than");
  });

  /**
   * The deliberate gap. Ordering these needs the current time, and a tool that
   * reads the clock is a tool whose tests depend on when they run. The check
   * exists to catch the transposition a caller actually makes, not to be
   * exhaustive — so an undecidable pair goes through rather than being guessed
   * at.
   */
  it.each([
    ["7d", "2026-08-25"],
    ["2026-08-25", "7d"],
    ["now-1d/d", "now-2d/d"],
    ["now+1h", "now-1h"],
  ])("says nothing about %s → %s, which needs the clock", (since, until) => {
    expect(invertedWindow(since, until)).toBeNull();
  });
});

describe("buildLogQuery refuses the empty window", () => {
  it("returns the refusal rather than a query", () => {
    const built = buildLogQuery({ since: "2026-09-01", until: "2026-08-01" });

    expect(built.ok).toBe(false);
    if (!built.ok) expect(built.reason).toContain("earlier than");
  });

  it("still builds a query for a window that can hold something", () => {
    const built = buildLogQuery({ since: "2026-08-01", until: "2026-09-01" });

    expect(built.ok).toBe(true);
  });

  // `until` unset is the common case and must stay untouched: the range is
  // open-ended, so there is no pair to compare.
  it("leaves an open-ended window alone", () => {
    expect(buildLogQuery({ since: "15m" }).ok).toBe(true);
  });
});
