import { describe, expect, it } from "vitest";
import { DEFAULT_MAX_RESULT_BYTES, setResultBudget } from "../src/outputBudget.js";
import { logHistogram } from "../src/tools/ecs/logHistogram.js";
import { searchLogs } from "../src/tools/ecs/searchLogs.js";
import { errorSummary } from "../src/tools/ecs/errorSummary.js";
import { topValues } from "../src/tools/ecs/topValues.js";
import { read, text } from "../src/tools/ecs/source.js";
import { explainAllocation, listShards } from "../src/tools/diagnostics.js";
import { getAliases } from "../src/tools/aliases.js";
import { getIndexTemplate } from "../src/tools/createIndexTemplate.js";
import { deleteIndex } from "../src/tools/destructive.js";
import { capture, createMockedClient, isFailure, textOf } from "./support/mockClient.js";

/**
 * The minor findings, each with the case that made it one.
 *
 * None of these blocks a release on its own. What they share is a shape: a
 * value that is wrong or missing in a way the caller cannot see — an
 * unreachable branch, a comparison that never fires, a number read from the
 * wrong place. Every one of them answers confidently.
 */

const PATTERN = "logs-app-*";
const ECS_ROUTE = { method: "POST", path: "/logs-app-*" };

describe("reading an ECS _source, in one place", () => {
  // The same three lines lived in searchLogs.ts and traceRequest.ts, and
  // errorSummary.ts rolled a fourth, worse version inline.
  it("finds a field whether the document is flattened or nested", () => {
    expect(read({ "service.name": "billing" }, "service.name")).toBe("billing");
    expect(read({ service: { name: "billing" } }, "service.name")).toBe("billing");
  });

  it("renders an absent field as empty and a non-string as its JSON", () => {
    expect(text({}, "service.name")).toBe("");
    expect(text({ "http.response.status_code": 503 }, "http.response.status_code")).toBe("503");
  });

  /**
   * The inline version in errorSummary.ts had four operands and only three
   * reachable: it fell back from `source[TEXT_FIELDS.message]` to
   * `source["message"]`, and `TEXT_FIELDS.message` *is* `"message"`, so the
   * fourth could never run. What it was reaching for — the nested shape — the
   * shared reader covers for both fields at once.
   */
  it("finds a nested error message in a sample", async () => {
    const { client, mock } = createMockedClient();
    capture(mock, ECS_ROUTE, {
      took: 5,
      hits: { total: { value: 1, relation: "eq" }, hits: [] },
      aggregations: {
        error_types: {
          sum_other_doc_count: 0,
          buckets: [
            {
              key: "java.lang.IllegalStateException",
              doc_count: 1,
              first: { value_as_string: "2026-08-25T09:00:00Z" },
              last: { value_as_string: "2026-08-25T10:00:00Z" },
              services: { buckets: [] },
              sample: {
                hits: { hits: [{ _source: { error: { message: "heap exhausted" } } }] },
              },
            },
          ],
        },
      },
    });

    expect(textOf(await errorSummary(client, PATTERN, {}))).toContain(
      "heap exhausted"
    );
  });
});

describe("log_histogram refuses an interval it cannot answer", () => {
  /**
   * `min_doc_count: 0` materialises every bucket in the window, so the count is
   * the window over the interval and has nothing to do with the event count.
   * A decade at one-second resolution is 315 million buckets: rejected by
   * `search.max_buckets` if the operator left it alone, and a memory event on
   * the coordinating node if they raised it.
   */
  it("refuses a decade at one-second resolution", async () => {
    const { client, mock } = createMockedClient();
    const attempted = capture(mock, ECS_ROUTE, { took: 1, aggregations: {} });

    const result = await logHistogram(client, PATTERN, {
      since: "3650d",
      interval: "1s",
    });

    expect(isFailure(result)).toBe(true);
    expect(textOf(result)).toContain("buckets");
    expect(attempted.requests).toHaveLength(0);
  });

  it("refuses an interval that is not a width at all", async () => {
    const { client, mock } = createMockedClient();
    capture(mock, ECS_ROUTE, { took: 1, aggregations: {} });

    const result = await logHistogram(client, PATTERN, { interval: "hourly" });

    expect(isFailure(result)).toBe(true);
    expect(textOf(result)).toContain("number and a unit");
  });

  it("allows a width that gives a sane bucket count", async () => {
    const { client, mock } = createMockedClient();
    const attempted = capture(mock, ECS_ROUTE, {
      took: 1,
      hits: { total: { value: 0, relation: "eq" }, hits: [] },
      aggregations: { over_time: { buckets: [] } },
    });

    const result = await logHistogram(client, PATTERN, {
      since: "24h",
      interval: "5m",
    });

    expect(isFailure(result)).toBe(false);
    expect(attempted.requests).toHaveLength(1);
  });

  // The derived width aims at thirty buckets, so it can never trip the ceiling
  // — and an absolute `since` cannot be measured without the clock, which is
  // the line timeRange.ts already draws.
  it("says nothing about a window it cannot measure", async () => {
    const { client, mock } = createMockedClient();
    const attempted = capture(mock, ECS_ROUTE, {
      took: 1,
      hits: { total: { value: 0, relation: "eq" }, hits: [] },
      aggregations: { over_time: { buckets: [] } },
    });

    await logHistogram(client, PATTERN, { since: "2020-01-01", interval: "1s" });

    expect(attempted.requests).toHaveLength(1);
  });
});

describe("the pagination hint does not repeat its boundary event", () => {
  /**
   * `until` becomes `lte`. Handing back the oldest timestamp shown asks for a
   * page that includes the event already read — and every event sharing that
   * millisecond. A model paginating an incident cannot tell a repeat from a
   * recurrence.
   */
  it("steps one millisecond back from the oldest event shown", async () => {
    const { client, mock } = createMockedClient();
    // Twenty events ending on a known millisecond. The hint rides on the trim
    // notice — `budgeted` only speaks when it cut something — so the budget is
    // squeezed to make the tool say how to ask for less.
    const hits = Array.from({ length: 20 }, (_, i) => ({
      _index: "logs-app-2026.08.25",
      _id: String(i),
      _score: null,
      _source: {
        "@timestamp": i === 19 ? "2026-08-25T09:00:00.500Z" : "2026-08-25T09:05:00.000Z",
        message: "x".repeat(300),
      },
    }));
    capture(mock, ECS_ROUTE, {
      took: 3,
      hits: { total: { value: 500, relation: "eq" }, hits },
    });

    setResultBudget(1_500);
    try {
      const rendered = textOf(await searchLogs(client, PATTERN, { limit: 20 }));

      expect(rendered).toContain("until=2026-08-25T09:00:00.499Z");
      expect(rendered).not.toContain("until=2026-08-25T09:00:00.500Z");
      // And it says why, so a caller does not read the step as an off-by-one.
      expect(rendered).toContain("inclusive");
    } finally {
      setResultBudget(DEFAULT_MAX_RESULT_BYTES);
    }
  });
});

describe("top_values reads its columns by name", () => {
  /**
   * The rows were read as `row[0]` count, `row[1]` key, while `columns` names
   * both. A reordering would not error: `Number("billing")` is `NaN`, so every
   * total would silently become `NaN`.
   */
  it("survives the engine returning the grouping key first", async () => {
    const { client, mock } = createMockedClient();
    capture(mock, { method: "POST", path: "/_query" }, {
      took: 4,
      columns: [
        { name: "service.name", type: "keyword" },
        { name: "n", type: "long" },
      ],
      values: [
        ["billing", 400],
        ["search", 100],
      ],
    });

    const rendered = textOf(await topValues(client, PATTERN, "service.name", {}));

    expect(rendered).toContain("billing");
    expect(rendered).toContain("400");
    expect(rendered).not.toContain("NaN");
  });
});

describe("explain_allocation will not answer about a shard nobody named", () => {
  /**
   * Elasticsearch takes index, shard and primary as a set: without `index` it
   * picks an arbitrary unassigned shard and ignores the other two. A caller who
   * named a shard and forgot the index got a fully formatted explanation of a
   * different shard, with nothing saying so.
   */
  it("refuses a shard number without an index", async () => {
    const { client, mock } = createMockedClient();
    const attempted = capture(
      mock,
      { method: "GET", path: "/_cluster/allocation/explain" },
      { index: "something-else", shard: 4, primary: true, current_state: "unassigned" }
    );

    const result = await explainAllocation(client, undefined, 0, true);

    expect(isFailure(result)).toBe(true);
    expect(textOf(result)).toContain("needs `index`");
    expect(attempted.requests).toHaveLength(0);
  });

  // Naming none of the three is the documented way to ask "what is broken".
  it("still lets the cluster choose when nothing is named", async () => {
    const { client, mock } = createMockedClient();
    const attempted = capture(
      mock,
      { method: "GET", path: "/_cluster/allocation/explain" },
      { index: "logs-1", shard: 0, primary: true, current_state: "unassigned" }
    );

    expect(isFailure(await explainAllocation(client))).toBe(false);
    expect(attempted.requests).toHaveLength(1);
  });
});

describe("list_shards reports its fractions against what it listed", () => {
  /**
   * `returned` and `omitted` describe the rows carried, which without `verbose`
   * is the not-started subset — but they were reported beside a `total`
   * counting every shard. A healthy cluster answered `total: 2190,
   * returned: 0`, which a parser reads as a result trimmed to nothing.
   */
  it("names the listed count separately from the cluster total", async () => {
    const { client, mock } = createMockedClient();
    const shards = Array.from({ length: 40 }, (_, i) => ({
      index: `logs-${i}`,
      shard: "0",
      prirep: "p",
      state: "STARTED",
      node: "es-1",
    }));
    capture(mock, { method: "GET", path: "/_cat/shards" }, shards);

    const result = await listShards(client);
    const structured = result.structuredContent as Record<string, number>;

    expect(structured.total).toBe(40);
    expect(structured.notStarted).toBe(0);
    expect(structured.listed).toBe(0);
    expect(structured.returned).toBe(0);
    // Nothing was cut: `listed` is what `returned` is a fraction of.
    expect(structured.omitted).toBe(0);
  });
});

describe("get_aliases counts aliases, not indices", () => {
  /**
   * `GET /_alias` answers with every index, each carrying an `aliases` key that
   * is empty when it has none. Filtering on the key's presence kept every index
   * on the cluster, so the friendly branch was unreachable and the count was
   * wrong.
   */
  it("says so when no index carries an alias", async () => {
    const { client, mock } = createMockedClient();
    capture(mock, { method: "GET", path: "/_alias" }, {
      "logs-1": { aliases: {} },
      "logs-2": { aliases: {} },
    });

    expect(textOf(await getAliases(client))).toContain("No alias defined");
  });

  it("counts only the indices that carry one", async () => {
    const { client, mock } = createMockedClient();
    capture(mock, { method: "GET", path: "/_alias" }, {
      "logs-1": { aliases: { current: {} } },
      "logs-2": { aliases: {} },
      "logs-3": { aliases: {} },
    });

    expect(textOf(await getAliases(client))).toContain("1 ind");
  });
});

describe("small truths", () => {
  // `||` reported an explicit priority of 0 — the value an operator picks when
  // every other template should win — as "Not specified".
  it("get_index_template shows a priority of zero as zero", async () => {
    const { client, mock } = createMockedClient();
    capture(mock, { method: "GET", path: "/_index_template/logs" }, {
      index_templates: [
        {
          name: "logs",
          index_template: { index_patterns: ["logs-*"], priority: 0 },
        },
      ],
    });

    const rendered = textOf(await getIndexTemplate(client, "logs"));

    expect(rendered).toContain("Priority: 0");
    expect(rendered).not.toContain("Priority: Not specified");
  });

  // `_all` is an API keyword, not an index name, so the lowercase rule
  // Elasticsearch applies to index names does not protect it.
  it("delete_index refuses _ALL as well as _all", async () => {
    const { client, mock } = createMockedClient();
    const attempted = capture(mock, { method: "DELETE", path: "/*" }, { acknowledged: true });

    expect(isFailure(await deleteIndex(client, "_ALL"))).toBe(true);
    expect(isFailure(await deleteIndex(client, "_All"))).toBe(true);
    expect(attempted.requests).toHaveLength(0);
  });
});
