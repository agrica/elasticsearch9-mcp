import { describe, expect, it } from "vitest";
import { hitTotal, totalCaveat, totalPhrase } from "../src/tools/hitTotal.js";
import { searchLogs } from "../src/tools/ecs/searchLogs.js";
import { errorSummary } from "../src/tools/ecs/errorSummary.js";
import { traceRequest } from "../src/tools/ecs/traceRequest.js";
import { search } from "../src/tools/search.js";
import { capture, createMockedClient, textOf } from "./support/mockClient.js";

/**
 * `hits.total` is a floor, and four tools printed it as a count.
 *
 * Elasticsearch stops counting at `track_total_hits` — 10 000 by default — and
 * says so through `relation: "gte"`. Every tool here read `.value` and rendered
 * it as an exact figure, so a window matching three million events answered
 * "10000 matching events" with no hedge. That is the shape of failure this
 * codebase treats as worst: confident, well-formatted, and wrong.
 *
 * `error_summary` was the sharpest instance, because the capped headline sat
 * directly above `terms` bucket counts, which are not capped — so the result
 * contradicted itself and gave the reader nothing to tell which half to trust.
 */

const PATTERN = "logs-app-*";
const ECS_ROUTE = { method: "POST", path: "/logs-app-*" };

/** A total Elasticsearch stopped counting, as it really comes back. */
const FLOOR = { value: 10000, relation: "gte" };
const EXACT = { value: 42, relation: "eq" };

function hit(source: Record<string, unknown> = {}) {
  return { _index: "logs-app-2026.08.25", _id: "1", _score: null, _source: source };
}

describe("hitTotal", () => {
  it("reads a capped total as a floor", () => {
    expect(hitTotal(FLOOR as any)).toEqual({ value: 10000, isFloor: true });
  });

  it("reads an exact total as exact", () => {
    expect(hitTotal(EXACT as any)).toEqual({ value: 42, isFloor: false });
  });

  // Elasticsearch answers with a bare number when `rest_total_hits_as_int` is
  // set. Nothing here sets it, but the type admits it and a wrong branch there
  // would report every total as a floor.
  it("reads a bare number as exact", () => {
    expect(hitTotal(7)).toEqual({ value: 7, isFloor: false });
  });

  it("treats a missing total as zero rather than throwing", () => {
    expect(hitTotal(undefined)).toEqual({ value: 0, isFloor: false });
  });

  it("hedges the phrase only when the count was cut short", () => {
    expect(totalPhrase({ value: 10000, isFloor: true })).toBe("at least 10000");
    expect(totalPhrase({ value: 42, isFloor: false })).toBe("42");
  });

  // The caveat is separate from the phrase because it belongs once per result,
  // and several tools name the total more than once.
  it("adds a sentence only when the count was cut short", () => {
    expect(totalCaveat({ value: 10000, isFloor: true })).toContain("stopped counting");
    expect(totalCaveat({ value: 42, isFloor: false })).toBe("");
  });
});

describe("the tools that print a total say when it is a floor", () => {
  it("search_logs hedges the headline and explains it once", async () => {
    const { client, mock } = createMockedClient();
    capture(mock, ECS_ROUTE, { took: 3, hits: { total: FLOOR, hits: [hit()] } });

    const text = textOf(await searchLogs(client, PATTERN, {}));

    expect(text).toContain("at least 10000 matching events");
    expect(text).toContain("stopped counting");
  });

  it("search_logs states an exact total plainly", async () => {
    const { client, mock } = createMockedClient();
    capture(mock, ECS_ROUTE, { took: 3, hits: { total: EXACT, hits: [hit()] } });

    const text = textOf(await searchLogs(client, PATTERN, {}));

    expect(text).toContain("42 matching events");
    expect(text).not.toContain("at least");
    expect(text).not.toContain("stopped counting");
  });

  /**
   * The self-contradiction case. The buckets below sum to 900 000 while the
   * capped headline said 10 000, and both numbers were presented as facts.
   */
  it("error_summary hedges a headline sitting above uncapped bucket counts", async () => {
    const { client, mock } = createMockedClient();
    capture(mock, ECS_ROUTE, {
      took: 5,
      hits: { total: FLOOR, hits: [] },
      aggregations: {
        error_types: {
          sum_other_doc_count: 0,
          buckets: [
            {
              key: "java.lang.OutOfMemoryError",
              doc_count: 900000,
              first: { value_as_string: "2026-08-25T09:00:00Z" },
              last: { value_as_string: "2026-08-25T10:00:00Z" },
              services: { buckets: [] },
              sample: { hits: { hits: [] } },
            },
          ],
        },
      },
    });

    const text = textOf(await errorSummary(client, PATTERN, {}));

    expect(text).toContain("at least 10000 matching events");
    expect(text).toContain("stopped counting");
  });

  it("trace_request hedges a trace longer than the counting ceiling", async () => {
    const { client, mock } = createMockedClient();
    capture(mock, ECS_ROUTE, {
      took: 4,
      hits: { total: FLOOR, hits: [hit({ "@timestamp": "2026-08-25T09:00:00Z" })] },
      aggregations: {
        hops: { buckets: [] },
        levels: { buckets: [] },
        failures: { doc_count: 0, events: { hits: { total: { value: 0 }, hits: [] } } },
      },
    });

    const text = textOf(await traceRequest(client, PATTERN, "trace-1"));

    expect(text).toContain("at least 10000 events");
  });

  // The fourth site, fixed in the same pass and covered here so the four stay
  // together: `search` reported `hits.total.value` as "N documents matched".
  it("search hedges a capped match count", async () => {
    const { client, mock } = createMockedClient();
    capture(mock, { method: "GET", path: "/logs/_mapping" }, { logs: { mappings: {} } });
    capture(mock, { method: "POST", path: "/logs/_search" }, {
      took: 2,
      hits: { total: FLOOR, hits: [hit()] },
    });

    const text = textOf(await search(client, "logs", { query: { match_all: {} } }));

    expect(text).toMatch(/at least 10000/);
  });
});
