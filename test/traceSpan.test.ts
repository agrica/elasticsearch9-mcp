import { describe, expect, it } from "vitest";
import { traceRequest } from "../src/tools/ecs/traceRequest.js";
import { logHistogram } from "../src/tools/ecs/logHistogram.js";
import { capture, createMockedClient, firstRequest, textOf } from "./support/mockClient.js";

/**
 * The three numbers `trace_request` reported without saying where they stopped.
 *
 * All three are the same mistake in different clothes: a bound that describes
 * the part of the data the tool happened to fetch, printed as if it described
 * the request. A model reads "Span: … (400 ms)" as the latency, "across 25
 * services" as the fan-out, and a level breakdown as the breakdown.
 */

const PATTERN = "logs-app-*";
const ROUTE = { method: "POST", path: "/logs-app-*" };
const ID = "trace-1";

function hit(stamp: string) {
  return {
    _index: "logs-app-2026.08.25",
    _id: stamp,
    _score: null,
    _source: { "@timestamp": stamp, "service.name": "web", "log.level": "INFO" },
  };
}

function boundary(stamp: string) {
  return { value: Date.parse(stamp), value_as_string: stamp };
}

/**
 * A trace of 5 000 events whose timeline was cut at two.
 *
 * The returned hits span 400 ms; the trace itself spans a minute. Before the
 * fix the tool reported the 400 ms, because it read the first and last of the
 * hits it was handed.
 */
function truncatedTrace(extra: Record<string, unknown> = {}) {
  return {
    took: 4,
    hits: {
      total: { value: 5000, relation: "eq" },
      hits: [hit("2026-08-25T09:00:00.000Z"), hit("2026-08-25T09:00:00.400Z")],
    },
    aggregations: {
      hops: { buckets: [], sum_other_doc_count: 0 },
      levels: { buckets: [], sum_other_doc_count: 0 },
      started: boundary("2026-08-25T09:00:00.000Z"),
      ended: boundary("2026-08-25T09:01:00.000Z"),
      failures: { doc_count: 0, events: { hits: { total: { value: 0 }, hits: [] } } },
      ...extra,
    },
  };
}

describe("the span covers the trace, not the timeline", () => {
  it("reports the whole span when the timeline is truncated", async () => {
    const { client, mock } = createMockedClient();
    capture(mock, ROUTE, truncatedTrace());

    const text = textOf(await traceRequest(client, PATTERN, ID, { limit: 2 }));

    expect(text).toContain("60000 ms");
    // The timeline's own span, which is what the tool used to print.
    expect(text).not.toContain("400 ms");
  });

  // Both bounds are aggregations over every matching document, so they cost
  // nothing extra — the same documents are already being scanned.
  it("asks the cluster for the bounds rather than deriving them", async () => {
    const { client, mock } = createMockedClient();
    const captured = capture(mock, ROUTE, truncatedTrace());

    await traceRequest(client, PATTERN, ID);

    const aggs = firstRequest(captured).body.aggs;
    expect(aggs.started).toEqual({ min: { field: "@timestamp" } });
    expect(aggs.ended).toEqual({ max: { field: "@timestamp" } });
  });
});

describe("the terms caps announce themselves", () => {
  /**
   * `sum_other_doc_count` is the only reliable signal that a `terms`
   * aggregation dropped buckets, and neither of these read it. A chain missing
   * its 26th service looked exactly like a chain of 25.
   */
  it("says the chain is longer than the services it lists", async () => {
    const { client, mock } = createMockedClient();
    capture(
      mock,
      ROUTE,
      truncatedTrace({
        hops: {
          sum_other_doc_count: 900,
          buckets: [
            {
              key: "web",
              doc_count: 12,
              first: { value_as_string: "2026-08-25T09:00:00Z" },
              last: { value_as_string: "2026-08-25T09:00:03Z" },
              env: { buckets: [] },
              host: { buckets: [] },
            },
          ],
        },
      })
    );

    const text = textOf(await traceRequest(client, PATTERN, ID));

    expect(text).toContain("more than 1 service");
    expect(text).toContain("services took part");
  });

  it("says the level breakdown is missing its tail", async () => {
    const { client, mock } = createMockedClient();
    capture(
      mock,
      ROUTE,
      truncatedTrace({
        levels: { sum_other_doc_count: 41, buckets: [{ key: "INFO", doc_count: 4959 }] },
      })
    );

    const text = textOf(await traceRequest(client, PATTERN, ID));

    expect(text).toContain("INFO 4959");
    expect(text).toContain("beyond the 10 most common");
  });

  // A complete aggregation must stay quiet, or the notice becomes noise that a
  // reader learns to skip past.
  it("says nothing when neither aggregation was cut", async () => {
    const { client, mock } = createMockedClient();
    capture(
      mock,
      ROUTE,
      truncatedTrace({
        levels: { sum_other_doc_count: 0, buckets: [{ key: "INFO", doc_count: 5000 }] },
      })
    );

    const text = textOf(await traceRequest(client, PATTERN, ID));

    expect(text).not.toContain("more than");
    expect(text).not.toContain("beyond the");
  });
});

/**
 * `log_histogram`'s breakdown is a `terms` aggregation *per time bucket*,
 * capped at five, and its residual went unread. A row reading `INFO=100
 * WARN=20` over a `doc_count` of 500 left the reader to notice the arithmetic
 * did not close — and a row whose five values happened to cover everything
 * looked exactly the same.
 */
describe("log_histogram closes the arithmetic on each row", () => {
  const HIST = { method: "POST", path: "/logs-app-*" };

  function bucket(stamp: string, count: number, values: [string, number][], other: number) {
    return {
      key_as_string: stamp,
      key: Date.parse(stamp),
      doc_count: count,
      breakdown: {
        sum_other_doc_count: other,
        buckets: values.map(([key, doc_count]) => ({ key, doc_count })),
      },
    };
  }

  it("marks the residual on the row and names the cap once", async () => {
    const { client, mock } = createMockedClient();
    capture(mock, HIST, {
      took: 3,
      hits: { total: { value: 500, relation: "eq" }, hits: [] },
      aggregations: {
        over_time: {
          buckets: [
            bucket("2026-08-25T09:00:00Z", 500, [["a", 100], ["b", 80]], 320),
            bucket("2026-08-25T10:00:00Z", 10, [["a", 10]], 0),
          ],
        },
      },
    });

    const text = textOf(
      await logHistogram(client, PATTERN, { by: "service", since: "2h" })
    );

    expect(text).toContain("+320 other");
    expect(text).toContain("1 bucket has");
    expect(text).toContain("5 most common");
  });

  it("stays quiet when every breakdown is complete", async () => {
    const { client, mock } = createMockedClient();
    capture(mock, HIST, {
      took: 3,
      hits: { total: { value: 10, relation: "eq" }, hits: [] },
      aggregations: {
        over_time: { buckets: [bucket("2026-08-25T09:00:00Z", 10, [["a", 10]], 0)] },
      },
    });

    const text = textOf(
      await logHistogram(client, PATTERN, { by: "service", since: "2h" })
    );

    expect(text).toContain("a=10");
    expect(text).not.toContain("other");
    expect(text).not.toContain("most common");
  });
});
