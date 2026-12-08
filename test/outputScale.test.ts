import { describe, expect, it } from "vitest";
import { DEFAULT_MAX_RESULT_BYTES } from "../src/outputBudget.js";
import { listIndices } from "../src/tools/listIndices.js";
import {
  explainAllocation,
  listNodes,
  listShards,
} from "../src/tools/diagnostics.js";
import { getDocument } from "../src/tools/getDocument.js";
import { getAliases } from "../src/tools/aliases.js";
import { getTask, listTasks } from "../src/tools/tasks.js";
import { getIndexTemplate } from "../src/tools/createIndexTemplate.js";
import { getClusterHealth } from "../src/tools/getClusterHealth.js";
import { getClusterSettings } from "../src/tools/settings.js";
import { createMapping } from "../src/tools/createMapping.js";
import { search } from "../src/tools/search.js";
import { getMappings } from "../src/tools/getMappings.js";
import { searchLogs } from "../src/tools/ecs/searchLogs.js";
import { logHistogram } from "../src/tools/ecs/logHistogram.js";
import { capture, createMockedClient, textOf } from "./support/mockClient.js";
import {
  aliasesFor,
  allocationDecisions,
  dailyIndices,
  ecsLogHits,
  fatDocument,
  healthWithIndices,
  indexTemplates,
  logHits,
  manyFields,
  nodesFor,
  resultBytes,
  runningTasks,
  shardsFor,
  overriddenSettings,
  taskWithFailures,
  textBytes,
} from "./support/scaleFixtures.js";

/**
 * The regression guard for the finding that drove this work.
 *
 * Before the output budget, these exact fixtures produced 385 469 bytes from
 * `list_shards`, 127 716 from a `size: 500` search and 54 405 from
 * `list_indices` — while the whole `tools/list` payload the project rations is
 * 13 949 for the default set. The tool list was budgeted and the tool output
 * was not.
 *
 * These tests exist so that stops being true only deliberately.
 */
const CEILING = DEFAULT_MAX_RESULT_BYTES;

/**
 * The fixture's own contract, asserted before anything is measured against it.
 *
 * `dailyIndices` used to name its rows by `logs-2025.${i%12+1}.${i%28+1}`,
 * whose period is lcm(12, 28) = 84 — so a "year of daily indices" carried 365
 * rows under only 84 distinct names. `_cat/indices` returns an array, so the
 * count survived there and the shard and index measurements were right. But
 * `_cluster/health` returns `indices` keyed *by name*, so building it with
 * `Object.fromEntries` silently collapsed the fixture to 84 entries and
 * measured `elasticsearch_health` at 12 234 bytes where 365 real indices
 * produce 52 417. A fixture that under-measures by 4.3x is worse than no
 * fixture: it reports a tool as within budget when it is not.
 */
describe("the scale fixtures themselves", () => {
  it("names every daily index distinctly, so a name-keyed response is not collapsed", () => {
    const indices = dailyIndices();
    const names = new Set(indices.map((index) => index.index));

    expect(indices).toHaveLength(365);
    expect(names.size, "365 rows must be 365 distinct index names").toBe(365);
  });
});

describe("output at cluster scale", () => {
  it("keeps list_indices under budget for a year of daily indices", async () => {
    const { client, mock } = createMockedClient();
    capture(mock, { method: "GET", path: "/_cat/indices/*" }, dailyIndices());

    const result = await listIndices(client);
    const text = textOf(result);

    expect(resultBytes(result)).toBeLessThanOrEqual(CEILING + 300);
    // "0 data streams and 365 indices" — the headline now also reports data
    // streams, which this fixture (plain daily indices, no `.ds-` names) has
    // none of.
    expect(text).toContain("Found 0 data streams and 365 indices");
  });

  it("folds a year of one data stream's backing indices into a handful of bytes", async () => {
    // `dailyIndices()` names its rows `logs-2025.MM.DD`, not `.ds-` backing
    // names, so it never exercises the fold this task adds — every one of
    // those 365 rows is a plain index, and the default answer is exactly as
    // large with or without the data-stream lookup. This fixture is the case
    // the fold exists for: 365 backing indices all owned by one data stream,
    // the shape a year of daily-rollover logging actually produces.
    const backingIndices = dailyIndices().map((index) => ({
      ...index,
      index: `.ds-${index.index}-000001`,
    }));
    const dataStreamBody = {
      data_streams: [
        {
          name: "logs-app",
          status: "GREEN",
          generation: 365,
          template: "logs-app-tpl",
          indices: backingIndices.map((index) => ({
            index_name: index.index,
            index_uuid: index.uuid,
          })),
        },
      ],
    };

    const { client: quietClient, mock: quietMock } = createMockedClient();
    capture(quietMock, { method: "GET", path: "/_cat/indices/*" }, backingIndices);
    capture(quietMock, { method: "GET", path: "/_data_stream/*" }, dataStreamBody);
    const quiet = await listIndices(quietClient);

    // Measured: 339 bytes with the fold, 32 874 verbose (both fixtures below
    // the shared 33 068-byte ceiling, `CEILING + 300`). The fold makes the
    // answer smaller, never larger, so nothing in this file needed raising —
    // the 365 backing rows that used to cost ~22 KB of text now cost the data
    // stream's own summary line plus the "hidden" notice. The 2 000-byte figure
    // below pins the regression this test actually guards against: a caller
    // must not still be charged for the 365 backing rows by default.
    expect(resultBytes(quiet)).toBeLessThanOrEqual(2_000);
    expect(textOf(quiet)).toContain("logs-app");
    expect(textOf(quiet)).toContain("365 backing indices hidden");
    expect(textOf(quiet)).not.toContain(".ds-logs-2025");

    const { client: verboseClient, mock: verboseMock } = createMockedClient();
    capture(verboseMock, { method: "GET", path: "/_cat/indices/*" }, backingIndices);
    capture(verboseMock, { method: "GET", path: "/_data_stream/*" }, dataStreamBody);
    const verbose = await listIndices(verboseClient, undefined, true);

    // Asking for the rows back still fits the same shared ceiling as the
    // plain daily-indices fixture above — the one extra data-stream summary
    // line costs only a few dozen bytes.
    expect(resultBytes(verbose)).toBeLessThanOrEqual(CEILING + 300);
    expect(textOf(verbose)).toContain(".ds-logs-2025");
  });

  it("keeps list_shards under budget for 2190 shards, verbose or not", async () => {
    const shards = shardsFor(dailyIndices());
    expect(shards).toHaveLength(2190);

    for (const verbose of [false, true]) {
      const { client, mock } = createMockedClient();
      capture(mock, { method: "GET", path: "/_cat/shards" }, shards);

      const result = await listShards(client, undefined, verbose);

      expect(
        resultBytes(result),
        `verbose=${verbose} must stay within the budget`
      ).toBeLessThanOrEqual(CEILING + 300);
      expect(textOf(result)).toContain("2190 shards");
    }
  });

  it("tells the caller what it dropped, and how to ask for less", async () => {
    // The whole point: a trimmed answer that does not say it was trimmed makes
    // a model conclude the missing entry does not exist.
    const { client, mock } = createMockedClient();
    capture(mock, { method: "GET", path: "/_cat/shards" }, shardsFor(dailyIndices()));

    const text = textOf(await listShards(client, undefined, true));

    expect(text).toContain("Result budget");
    expect(text).toContain("Pass an index");
  });

  it("returns as much verbose detail as fits, not none of it", async () => {
    // The first attempt emitted the dump as one fragment, so the budget dropped
    // it whole: `verbose` answered with 145 bytes — a summary and an apology —
    // where the caller had explicitly asked for detail. Chunking makes the trim
    // partial instead of total.
    const { client, mock } = createMockedClient();
    capture(mock, { method: "GET", path: "/_cat/shards" }, shardsFor(dailyIndices()));

    const result = await listShards(client, undefined, true);
    const text = textOf(result);

    // Measured on the text alone, which is what a `verbose` caller asked for:
    // the structured payload gets what the text left, never the other way
    // round, so adding an output schema cannot shrink this.
    expect(textBytes(result)).toBeGreaterThan(10_000);
    expect(resultBytes(result)).toBeLessThanOrEqual(CEILING + 300);
    // Each chunk says which slice of the whole it is, so a caller can tell how
    // far the listing got.
    // The chunk size is now bounded by bytes as well as by record count, so
    // the slice is whatever fits rather than always fifty. What the assertion
    // is about is that each chunk says which slice of the whole it carries.
    expect(text).toMatch(/\[1–\d+ of 2190\]/);
    expect(text).toContain("detail sections omitted");
  });

  it("clamps a search asking for 500 hits, and says where to page from", async () => {
    const { client, mock } = createMockedClient();
    mock.add({ method: "GET", path: "/logs/_mapping" }, () => ({
      logs: { mappings: { properties: { message: { type: "text" } } } },
    }));
    capture(mock, { method: ["GET", "POST"], path: "/logs/_search" }, {
      took: 12,
      hits: { total: { value: 98_421, relation: "eq" }, max_score: 1, hits: logHits(500) },
    });

    const result = await search(client, "logs", { size: 500 });
    const text = textOf(result);

    expect(text).toContain("clamped to 100");
    expect(text).toContain("from=100");
    expect(resultBytes(result)).toBeLessThanOrEqual(CEILING + 300);
  });

  it("does not shrink the text answer to make room for the structured one", async () => {
    // The first version of the structured payload took half the budget up
    // front, and the text answer went from listing all 365 indices to listing
    // about half — the same five facts cost roughly twice as much as JSON as
    // they do as a line. The text is what the calling model reads, so it is
    // assembled first and the structured copy gets the remainder.
    const { client, mock } = createMockedClient();
    const indices = dailyIndices();
    capture(mock, { method: "GET", path: "/_cat/indices/*" }, indices);

    const result = await listIndices(client);
    const text = textOf(result);

    expect(text).not.toContain("Result budget");
    for (const index of [indices[0], indices[indices.length - 1]]) {
      expect(text).toContain(index?.index);
    }
    expect(resultBytes(result)).toBeLessThanOrEqual(CEILING + 300);
  });

  it("keeps the structured payload as terse as the text it accompanies", async () => {
    // `list_shards` without verbose answers in 26 bytes. Letting the structured
    // payload fill the remaining budget with 2190 STARTED rows nobody asked for
    // turned that into 32 KB — measured, on the first version of this change.
    const { client, mock } = createMockedClient();
    capture(mock, { method: "GET", path: "/_cat/shards" }, shardsFor(dailyIndices()));

    const result = await listShards(client);

    expect(resultBytes(result)).toBeLessThan(1_000);
    expect(result.structuredContent).toMatchObject({ total: 2190, returned: 0 });
  });

  it("charges the structured payload against the same budget as the text", async () => {
    // Adding `structuredContent` is how a byte budget gets quietly halved: the
    // fragments look the same size while the result carries a second copy of
    // the answer. Both halves are measured, and their sum is what must hold.
    const { client, mock } = createMockedClient();
    capture(mock, { method: "GET", path: "/_cat/shards" }, shardsFor(dailyIndices()));

    const result = await listShards(client, undefined, true);
    const structured = result.structuredContent as {
      total: number;
      returned: number;
      omitted: number;
      shards: unknown[];
    };

    expect(structured.total).toBe(2190);
    expect(structured.shards.length).toBe(structured.returned);
    // Trimmed, and saying so in a number rather than only in prose.
    expect(structured.returned).toBeLessThan(structured.total);
    expect(structured.omitted).toBe(structured.total - structured.returned);
    expect(resultBytes(result)).toBeLessThanOrEqual(CEILING + 300);
  });

  it("keeps get_mappings bounded on a mapping with a thousand fields", async () => {
    // This tool was never in the measured set, and it returned the whole
    // mapping pretty-printed with no budget at all.
    const { client, mock } = createMockedClient();
    const properties = Object.fromEntries(
      Array.from({ length: 1000 }, (_, i) => [
        `field_${i}`,
        { type: i % 3 === 0 ? "text" : "keyword" },
      ])
    );
    capture(mock, { method: "GET", path: "/logs/_mapping" }, {
      logs: { mappings: { properties } },
    });

    const result = await getMappings(client, "logs");

    expect(textOf(result)).toContain("1000 fields");
    expect(resultBytes(result)).toBeLessThanOrEqual(CEILING + 300);
  });

  it("keeps search_logs under budget on 500 ECS events", async () => {
    const { client, mock } = createMockedClient();
    const hits = ecsLogHits(500);
    capture(mock, { method: "POST", path: "/logs-app-*" }, {
      took: 12,
      hits: { total: { value: 240_000, relation: "eq" }, hits },
    });

    // The tool clamps to 100 before the budget ever sees the result — a clamp is
    // visible in the reported count, where a trimmed tail leaves the caller
    // guessing where it stopped.
    const result = await searchLogs(client, "logs-app-*", { limit: 500 });

    expect(resultBytes(result)).toBeLessThanOrEqual(CEILING + 300);
    expect(textOf(result)).toContain("240000 matching events");
  });

  it("does not pay for the stack trace unless it will be printed", async () => {
    const { client, mock } = createMockedClient();
    // Twenty, not a hundred: both results have to stay clear of the ceiling for
    // the comparison to measure the stack trace rather than the budget.
    const hits = ecsLogHits(20);
    const route = { method: "POST", path: "/logs-app-*" };

    // The mock returns the same documents either way, so this measures what the
    // *rendering* costs — the request-side saving is asserted in
    // test/searchLogs.test.ts, where `_source` is inspected.
    const quiet = capture(mock, route, {
      took: 12,
      hits: { total: { value: 20, relation: "eq" }, hits },
    });
    const plain = await searchLogs(client, "logs-app-*", {});
    const verbose = await searchLogs(client, "logs-app-*", { verbose: true });

    expect(quiet.requests).toHaveLength(2);
    expect(resultBytes(plain)).toBeLessThan(CEILING);
    expect(resultBytes(verbose)).toBeLessThan(CEILING);
    // The stack trace is the largest field in an ECS error document: printing it
    // more than doubles the answer, which is why it is opt-in on both the
    // request and the rendering.
    expect(resultBytes(verbose)).toBeGreaterThan(resultBytes(plain) * 2);
  });

  it("keeps a histogram bounded when the caller asks for a minute over a month", async () => {
    const { client, mock } = createMockedClient();
    // 43 200 buckets: what a 1m interval over 30 days produces. The derived
    // interval would have been 1d, so this is the deliberate-override path.
    const buckets = Array.from({ length: 43_200 }, (_, i) => ({
      key_as_string: `2026-08-25T${String(i % 24).padStart(2, "0")}:00:00.000Z`,
      key: i,
      doc_count: i % 7,
    }));
    capture(mock, { method: "POST", path: "/logs-app-*" }, {
      took: 30,
      hits: { total: { value: 0, relation: "eq" }, hits: [] },
      aggregations: { over_time: { buckets } },
    });

    const result = await logHistogram(client, "logs-app-*", {
      since: "30d",
      interval: "1m",
    });

    expect(resultBytes(result)).toBeLessThanOrEqual(CEILING + 300);
    // And the trim is announced, so a model does not read the shortened series
    // as the whole window.
    expect(textOf(result)).toMatch(/omitted|not shown|interval/i);
  });

  it("leaves list_nodes alone, because nodes were never the hazard", async () => {
    // 24 nodes, not 2190 shards. The budget applies as a backstop and should
    // not be trimming anything here — if it is, the fixture or the ceiling is
    // wrong, and a silent trim on a small cluster would be a real bug.
    const { client, mock } = createMockedClient();
    capture(mock, { method: "GET", path: "/_cat/nodes" }, nodesFor());

    const text = textOf(await listNodes(client));

    expect(text).toContain("24 nodes");
    expect(text).not.toContain("Result budget");
  });
});

/**
 * The second pass: the eight tools the first one never measured.
 *
 * The first output-budget pass covered the tools that were obviously large, and
 * `get_mappings` was found later only because someone measured it. These eight
 * are the rest of that list, and six of them are in the always-on default set —
 * so a deployment that enables nothing can still lose a session to one call.
 *
 * Every one of these ceilings was an overrun before the fix, measured against
 * these exact fixtures:
 *
 *   get_document           2 000 125 B    (61x the budget)
 *   explain_allocation       160 422 B    (4.9x)
 *   get_aliases              218 980 B    (6.7x)
 *   list_tasks               211 971 B    (6.5x)
 *   create_mapping            77 976 B    (2.4x)
 *   get_index_template        57 183 B    (1.7x)
 *   elasticsearch_health      52 417 B    (1.6x)
 *   get_task              unbounded, with the status printed verbatim
 *
 * Each test asserts two things, and the second matters as much as the first: a
 * trim that is not announced is a wrong answer rather than a partial one.
 */
describe("output at cluster scale, second pass", () => {
  const announcesTheTrim = (result: Parameters<typeof textOf>[0]) =>
    expect(textOf(result)).toContain("Result budget");

  it("keeps get_document bounded on a two-megabyte document", async () => {
    const { client, mock } = createMockedClient();
    capture(mock, { method: "GET", path: "/docs/_doc/1" }, fatDocument());

    const result = await getDocument(client, "docs", "1");

    expect(resultBytes(result)).toBeLessThanOrEqual(CEILING + 300);
    announcesTheTrim(result);
    // The identity of the document survives the trim: losing that leaves the
    // caller unable to tell which document was answered.
    expect(textOf(result)).toContain('"1"');
  });

  it("keeps get_aliases bounded on a cluster of five thousand aliased indices", async () => {
    // 5 000 rather than 365, because 365 aliased indices come to about 16 KB
    // and fit — so a year of daily indices does not exercise the bound. This is
    // the scale that overran: a cluster holding several log types at daily
    // rollover, or one at hourly, reaches five thousand indices, and the
    // measurement that opened this finding was 218 980 bytes there.
    const { client, mock } = createMockedClient();
    capture(mock, { method: "GET", path: "/_alias" }, aliasesFor(dailyIndices(5_000)));

    const result = await getAliases(client);

    expect(resultBytes(result)).toBeLessThanOrEqual(CEILING + 300);
    announcesTheTrim(result);
    // The count is the summary, so it survives whatever the budget cuts.
    expect(textOf(result)).toContain("5000 indices carry an alias");
  });

  it("keeps list_tasks bounded on a busy cluster", async () => {
    const { client, mock } = createMockedClient();
    capture(mock, { method: "GET", path: "/_tasks" }, runningTasks(3_000));

    const result = await listTasks(client);

    expect(resultBytes(result)).toBeLessThanOrEqual(CEILING + 300);
    announcesTheTrim(result);
    expect(textOf(result)).toContain("3000 tasks");
  });

  it("keeps get_index_template bounded on a cluster full of templates", async () => {
    const { client, mock } = createMockedClient();
    capture(mock, { method: "GET", path: "/_index_template" }, {
      index_templates: indexTemplates(500),
    });

    const result = await getIndexTemplate(client);

    expect(resultBytes(result)).toBeLessThanOrEqual(CEILING + 300);
    announcesTheTrim(result);
    expect(textOf(result)).toContain("500");
  });

  it("keeps elasticsearch_health bounded when asked for per-index detail", async () => {
    const { client, mock } = createMockedClient();
    capture(mock, { method: "GET", path: "/_cluster/health" }, healthWithIndices(dailyIndices()));

    const result = await getClusterHealth(client, true);

    expect(resultBytes(result)).toBeLessThanOrEqual(CEILING + 300);
    announcesTheTrim(result);
    // The cluster-level answer is the summary and never goes: a caller that
    // loses the status has lost what it asked for.
    expect(textOf(result)).toContain("Status: green");
  });

  it("keeps create_mapping bounded when it echoes a thousand-field mapping", async () => {
    const { client, mock } = createMockedClient();
    capture(mock, { method: "HEAD", path: "/logs" }, "");
    capture(mock, { method: "PUT", path: "/logs/_mapping" }, { acknowledged: true });
    capture(mock, { method: "GET", path: "/logs/_mapping" }, {
      logs: { mappings: { properties: manyFields(1_000) } },
    });

    const result = await createMapping(client, "logs", {
      properties: { level: { type: "keyword" } },
    });

    expect(resultBytes(result)).toBeLessThanOrEqual(CEILING + 300);
    announcesTheTrim(result);
    // The write happened, and that is the part a caller must not lose to a
    // budget: reporting a successful write as a trimmed blob would be worse
    // than useless.
    expect(textOf(result)).toContain("Updated mapping");
  });

  it("keeps explain_allocation bounded on a hundred-node cluster", async () => {
    const { client, mock } = createMockedClient();
    capture(mock, { method: "POST", path: "/_cluster/allocation/explain" }, {
      index: "logs-2025.09.03",
      shard: 0,
      primary: true,
      current_state: "unassigned",
      unassigned_info: { reason: "NODE_LEFT" },
      allocate_explanation: "cannot allocate because allocation is not permitted to any of the nodes",
      node_allocation_decisions: allocationDecisions(100, 8),
    });

    const result = await explainAllocation(client, "logs-2025.09.03", 0, true);

    expect(resultBytes(result)).toBeLessThanOrEqual(CEILING + 300);
    announcesTheTrim(result);
    // The diagnosis is the summary: the state, why it is unassigned, and the
    // allocator's own sentence. The per-node decisions are the detail.
    expect(textOf(result)).toContain("NODE_LEFT");
    expect(textOf(result)).toContain("cannot allocate");
  });

  it("keeps get_task bounded when a reindex failed two thousand times", async () => {
    const { client, mock } = createMockedClient();
    capture(mock, { method: "GET", path: "/_tasks/es-node-1:428" }, taskWithFailures(2_000));

    const result = await getTask(client, "es-node-1:428");

    expect(resultBytes(result)).toBeLessThanOrEqual(CEILING + 300);
    announcesTheTrim(result);
    // Whether the task finished is the answer; the failure list is detail.
    expect(textOf(result)).toContain("completed");
  });

  /**
   * The tenth tool of the class the second pass was meant to catch, and the one
   * that pass explicitly cleared as "fixed-size by construction". It is not:
   * its size is the number of settings an operator has overridden, and
   * `flat_settings: true` makes every key a full dotted path. Unbudgeted, this
   * fixture rendered 51 487 bytes.
   */
  it("keeps get_cluster_settings bounded on 400 overridden settings", async () => {
    const { client, mock } = createMockedClient();
    capture(mock, { method: "GET", path: "/_cluster/settings" }, overriddenSettings());

    const result = await getClusterSettings(client);

    expect(resultBytes(result)).toBeLessThanOrEqual(CEILING + 300);
    announcesTheTrim(result);
    // The count survives the trim, which is what tells a shortened listing
    // apart from a complete one.
    expect(textOf(result)).toContain("300 persistent and 100 transient");
  });
});
