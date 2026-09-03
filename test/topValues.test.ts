import { describe, expect, it } from "vitest";
import { topValues } from "../src/tools/ecs/topValues.js";
import {
  capture,
  createMockedClient,
  failEveryRoute,
  firstRequest,
  hasErrorFragment,
  isFailure,
  textOf,
} from "./support/mockClient.js";

const PATTERN = "logs-app-*";
const ROUTE = { method: "POST", path: "/_query" };

/**
 * An ES|QL answer to `STATS n = COUNT(*) BY <field>`.
 *
 * The count comes first and the grouping key second, in the order the query
 * names them — which is what the tool relies on when it reads the rows.
 */
function table(entries: [string | null, number][]) {
  return {
    took: 3,
    is_partial: false,
    columns: [
      { name: "n", type: "long" },
      { name: "value", type: "keyword" },
    ],
    values: entries.map(([key, count]) => [count, key]),
  };
}

describe("topValues", () => {
  it("groups the requested field with STATS", async () => {
    const { client, mock } = createMockedClient();
    const captured = capture(mock, ROUTE, table([]));

    await topValues(client, PATTERN, "log.level", {});
    const body = firstRequest(captured).body;

    expect(body.query).toContain("FROM logs-app-*");
    expect(body.query).toContain("STATS n = COUNT(*) BY log.level");
    expect(body.query).toContain("SORT n DESC");
  });

  it("carries the shared filters as Query DSL rather than WHERE clauses", async () => {
    // `filter` on the ES|QL request takes a query container, so the twelve
    // filters buildLogQuery already produces travel untranslated. Verified
    // against 9.1.0, control included: a non-matching filter empties the result.
    const { client, mock } = createMockedClient();
    const captured = capture(mock, ROUTE, table([]));

    await topValues(client, PATTERN, "log.level", { service: "billing", since: "6h" });
    const filters = firstRequest(captured).body.filter.bool.filter;

    expect(filters).toContainEqual({ terms: { "service.name": ["billing"] } });
    expect(filters).toContainEqual({ range: { "@timestamp": { gte: "now-6h" } } });
  });

  it("asks for the row ceiling, not the caller's size", async () => {
    // The residual that replaces sum_other_doc_count is the sum over every
    // distinct value, so capping the query at `size` would make it wrong rather
    // than missing.
    const { client, mock } = createMockedClient();
    const captured = capture(mock, ROUTE, table([]));

    await topValues(client, PATTERN, "log.level", { size: 5 });

    expect(firstRequest(captured).body.query).toContain("LIMIT 10000");
  });

  it("clamps how many values it reports to the ceiling", async () => {
    const { client, mock } = createMockedClient();
    const many: [string, number][] = Array.from(
      { length: 150 },
      (_, i) => [`value-${i}`, 150 - i]
    );
    capture(mock, ROUTE, table(many));

    const text = textOf(await topValues(client, PATTERN, "log.level", { size: 10_000 }));

    expect(text).toContain("100 distinct values of log.level");
    expect(text).not.toContain("value-100 ");
  });

  it("labels documents where the field is absent", async () => {
    // ES|QL keeps a null grouping key natively, where `terms` dropped it and
    // needed a `missing` parameter. The rendered label is unchanged.
    const { client, mock } = createMockedClient();
    capture(mock, ROUTE, table([["INFO", 3], [null, 2]]));

    expect(textOf(await topValues(client, PATTERN, "service.name", {}))).toContain(
      "(missing)"
    );
  });

  it("reports each value with its count and share", async () => {
    const { client, mock } = createMockedClient();
    capture(mock, ROUTE, table([["INFO", 750], ["ERROR", 250]]));

    const text = textOf(await topValues(client, PATTERN, "log.level", {}));

    expect(text).toContain("2 distinct values of log.level across 1000 events");
    expect(text).toContain("INFO   750  (75%)");
    expect(text).toContain("ERROR  250  (25%)");
  });

  it("says how many events hold a value it did not list", async () => {
    // Eleven distinct values, a default size of ten: the eleventh is the
    // residual that sum_other_doc_count used to report.
    const { client, mock } = createMockedClient();
    const entries: [string, number][] = [
      ...Array.from({ length: 10 }, (_, i) => [`kept-${i}`, 100] as [string, number]),
      ["dropped", 992],
    ];
    capture(mock, ROUTE, table(entries));

    expect(textOf(await topValues(client, PATTERN, "service.name", {}))).toContain(
      "events hold a value outside the top 10"
    );
  });

  it("refuses a window it cannot parse, before sending anything", async () => {
    const { client, mock } = createMockedClient();
    const captured = capture(mock, ROUTE, table([]));

    const result = await topValues(client, PATTERN, "log.level", { since: "soon" });

    expect(isFailure(result)).toBe(true);
    expect(captured.requests).toHaveLength(0);
  });

  it("returns the failure as content rather than throwing", async () => {
    const { client, mock } = createMockedClient();
    failEveryRoute(mock);

    const result = await topValues(client, PATTERN, "log.level", {});

    expect(hasErrorFragment(result)).toBe(true);
    expect(result.isError).toBe(true);
  });
});

describe("topValues on a field that is not a category", () => {
  /**
   * The DSL refused this outright: `terms` on an analysed field answers with a
   * fielddata error, and the old tool translated it into advice. ES|QL simply
   * aggregates — measured on text, match_only_text and a keyword with
   * doc_values off — so refusing what the engine can do would be preserving a
   * message born of a limit that no longer exists. A warning replaces it, and
   * it tests cardinality rather than the mapping: that needs no extra round
   * trip, and it catches a near-unique keyword such as trace.id just as well as
   * it catches `message`.
   */
  it("warns when nearly every event has its own value", async () => {
    const { client, mock } = createMockedClient();
    const nearlyUnique: [string, number][] = Array.from(
      { length: 200 },
      (_, i) => [`message number ${i}`, 1]
    );
    capture(mock, ROUTE, table(nearlyUnique));

    const text = textOf(await topValues(client, PATTERN, "message", {}));

    expect(text).toContain("Nearly every event has its own value");
    expect(text).toContain("field_caps");
  });

  it("stays quiet on a field that really is a category", async () => {
    // Twenty values over four hundred events: `distinct > size` is satisfied,
    // so it is the 0.5 ratio that has to do the suppressing. The fixture this
    // replaced had two distinct values against a size of ten, where
    // `distinct > size` alone kept the warning away and the ratio was never
    // reached at all.
    const { client, mock } = createMockedClient();
    const category: [string, number][] = Array.from(
      { length: 20 },
      (_, i) => [`service-${i}`, 20]
    );
    capture(mock, ROUTE, table(category));

    expect(textOf(await topValues(client, PATTERN, "service.name", {}))).not.toContain(
      "Nearly every event"
    );
  });

  it("does not call a real category free text just because the window was quiet", async () => {
    // Fifteen services over twenty events clears the 0.5 ratio, and
    // `service.name` is the canonical keyword category field. Warning there
    // told the calling model the opposite of the truth — and a model acting on
    // it stops filtering on the field, which is the whole point of this tool.
    // Below the event floor the ratio says nothing, so it is not consulted.
    const { client, mock } = createMockedClient();
    const quiet: [string, number][] = [
      ...Array.from({ length: 10 }, (_, i) => [`svc-${i}`, 1] as [string, number]),
      ...Array.from({ length: 5 }, (_, i) => [`busy-${i}`, 2] as [string, number]),
    ];
    capture(mock, ROUTE, table(quiet));

    const text = textOf(await topValues(client, PATTERN, "service.name", {}));

    expect(text).not.toContain("Nearly every event");
  });

  it("says the counts are a subset when a shard failed", async () => {
    // allow_partial_results defaults to true, so partial is the default
    // behaviour rather than an edge case: without this the tool reports
    // per-value percentages computed from a subset with nothing marking them.
    // esql_query already says so for the same condition; the wording matches.
    const { client, mock } = createMockedClient();
    capture(mock, ROUTE, {
      ...table([["INFO", 3000], ["ERROR", 200]]),
      is_partial: true,
    });

    const text = textOf(await topValues(client, PATTERN, "log.level", {}));

    expect(text).toContain("Partial result: some shards failed");
    expect(text).toContain("floors");
  });

  it("reports floors rather than counts when the row ceiling is reached", async () => {
    const { client, mock } = createMockedClient();
    const ceiling: [string, number][] = Array.from(
      { length: 10_000 },
      (_, i) => [`id-${i}`, 1]
    );
    capture(mock, ROUTE, table(ceiling));

    const text = textOf(await topValues(client, PATTERN, "trace.id", {}));

    expect(text).toContain("at least");
    expect(text).toContain("10000 distinct values");
  });

  it("refuses a field name it cannot safely interpolate, before sending anything", async () => {
    // ES|QL parameters substitute values, never identifiers, so the field name
    // has to reach the query as syntax. This is the only place in this server
    // where a model-supplied string does that.
    const { client, mock } = createMockedClient();
    const captured = capture(mock, ROUTE, table([]));

    const result = await topValues(client, PATTERN, "log.level | DROP x", {});

    expect(isFailure(result)).toBe(true);
    expect(captured.requests).toHaveLength(0);
  });
});
