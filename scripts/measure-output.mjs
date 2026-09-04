#!/usr/bin/env node
/**
 * Measure what one tool call puts into the caller's context.
 *
 * This is the harness behind the figures in
 * `docs/architecture-review-2026-08-24.md`. It exists as a committed script so
 * the next review re-runs it instead of rebuilding it — a review whose numbers
 * cannot be reproduced stops being checkable the day after it is written.
 *
 * Usage:
 *   pnpm run build
 *   node scripts/measure-output.mjs
 *
 * No cluster is contacted: the Elasticsearch client is mocked at its connection
 * layer, and the fixtures are a year of daily indices — 365 indices, 2190
 * shards, 500 log hits.
 *
 * The same shapes are defined in `test/support/scaleFixtures.ts`, which holds
 * the ceilings as a test. They are two definitions of one thing and must be
 * kept in step: this script is plain JS and deliberately outside the build, so
 * it cannot import the typed fixtures, and the alternative — dropping `strict`
 * typing on the fixtures so both could share one file — would weaken the test
 * to tidy the script. The counts each side asserts (365 / 2190 / 500) are what
 * make a drift visible.
 */

import { Client } from "@elastic/elasticsearch";
import ElasticsearchMock from "@elastic/elasticsearch-mock";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { createElasticsearchMcpServer } from "../dist/src/server.js";
import { listIndices } from "../dist/src/tools/listIndices.js";
import {
  explainAllocation,
  listNodes,
  listShards,
} from "../dist/src/tools/diagnostics.js";
import { search } from "../dist/src/tools/search.js";
import { getClusterHealth } from "../dist/src/tools/getClusterHealth.js";
import { getMappings } from "../dist/src/tools/getMappings.js";
import { getDocument } from "../dist/src/tools/getDocument.js";
import { getAliases } from "../dist/src/tools/aliases.js";
import { getTask, listTasks } from "../dist/src/tools/tasks.js";
import { getIndexTemplate } from "../dist/src/tools/createIndexTemplate.js";
import { getClusterSettings } from "../dist/src/tools/settings.js";
import { createMapping } from "../dist/src/tools/createMapping.js";

const INFO = {
  name: "es-node-1",
  cluster_name: "logging-cluster",
  cluster_uuid: "AAAAAAAAAAAAAAAAAAAAAA",
  version: {
    number: "9.1.0",
    build_flavor: "default",
    lucene_version: "10.2.2",
  },
  tagline: "You Know, for Search",
};

function mockedClient(routes) {
  const mock = new ElasticsearchMock();
  mock.add({ method: "GET", path: "/" }, () => INFO);
  for (const [path, body] of routes) {
    // Every method, not just GET and POST: `create_mapping` probes with HEAD
    // and writes with PUT, and a route registered for two methods answered its
    // HEAD with a 404 — which sent the tool down the create-the-index branch
    // and measured the wrong thing.
    mock.add({ method: ["GET", "POST", "PUT", "HEAD", "DELETE"], path }, () => body);
  }
  return new Client({
    node: "http://localhost:9200",
    Connection: mock.getConnection(),
  });
}

const textBytes = (result) =>
  Buffer.byteLength((result?.content ?? []).map((f) => f.text).join("\n"), "utf8");

const structuredBytes = (result) =>
  result?.structuredContent
    ? Buffer.byteLength(JSON.stringify(result.structuredContent), "utf8")
    : 0;

// Both halves reach the caller's context, so both are measured. Reporting only
// the fragments would show a result as half its size the moment a tool gained an
// output schema.
const bytes = (result) => textBytes(result) + structuredBytes(result);

// Bytes / 4 is a rule of thumb, not a tokeniser. Stated here so the number in
// the report is not mistaken for a measurement it is not.
const tokens = (n) => Math.round(n / 4);

function row(label, size, structured = 0) {
  const split = structured > 0 ? `  (${structured} B structured)` : "";
  console.log(
    `  ${label.padEnd(42)} ${String(size).padStart(7)} B   ~${String(
      tokens(size)
    ).padStart(6)} tokens${split}`
  );
}

/** Measure a tool result, reporting the structured share where there is one. */
function measure(label, result) {
  row(label, bytes(result), structuredBytes(result));
}

// ---------------------------------------------------------------- fixtures

/**
 * The daily index names of a real year, one per day.
 *
 * Date arithmetic rather than `logs-2025.${i%12+1}.${i%28+1}`, which is what
 * this was: that expression has period lcm(12, 28) = 84, so 365 rows carried 84
 * distinct names. `_cat/indices` returns an array so the count survived there,
 * but `_cluster/health` returns `indices` keyed by name, and
 * `Object.fromEntries` below collapsed the fixture to 84 entries — measuring
 * `elasticsearch_health` at 12 242 bytes where 365 real indices produce 52 417.
 * The twin of this helper lives in test/support/scaleFixtures.ts; the assertion
 * that keeps them honest is in test/outputScale.test.ts.
 */
const dailyIndexNames = (count) => {
  const start = Date.UTC(2025, 0, 1);
  return Array.from(
    { length: count },
    (_, i) =>
      `logs-${new Date(start + i * 86_400_000)
        .toISOString()
        .slice(0, 10)
        .replace(/-/g, ".")}`
  );
};

const indexNames = dailyIndexNames(365);

const indices = Array.from({ length: 365 }, (_, i) => ({
  index: indexNames[i],
  health: "green",
  status: "open",
  pri: "3",
  rep: "1",
  "docs.count": String(4_000_000 + i),
  "docs.deleted": "120",
  "store.size": String(3_500_000_000 + i),
  "pri.store.size": String(1_700_000_000 + i),
  uuid: `uuid-${i}`,
}));

const shards = indices.flatMap((index) =>
  [0, 1, 2].flatMap((shard) =>
    ["p", "r"].map((prirep) => ({
      index: index.index,
      shard: String(shard),
      prirep,
      state: "STARTED",
      docs: "1333333",
      store: "1166666666",
      node: `es-node-${(shard % 3) + 1}`,
    }))
  )
);

const hits = Array.from({ length: 500 }, (_, i) => ({
  _index: "logs",
  _id: String(i),
  _score: 1,
  _source: {
    "@timestamp": "2026-08-24T10:00:00Z",
    level: "ERROR",
    host: `srv-${i % 20}`,
    message: `Connection pool exhausted while acquiring a lease for tenant ${i} after 30000ms; retrying`,
    stack:
      "at com.example.Pool.acquire(Pool.java:142)\n\tat com.example.Svc.run(Svc.java:88)",
  },
}));

const mapping1000 = Object.fromEntries(
  Array.from({ length: 1000 }, (_, i) => [
    `field_${i}`,
    { type: i % 3 === 0 ? "text" : "keyword" },
  ])
);

const nodes = Array.from({ length: 24 }, (_, i) => ({
  name: `es-node-${i + 1}`,
  "node.role": "dilm",
  master: i === 0 ? "*" : "-",
  "heap.percent": "71",
  "ram.percent": "94",
  cpu: "35",
  load_1m: "1.20",
  "disk.used_percent": "88.4",
  "disk.avail": "12884901888",
}));

// ---------------------------------------------------------------- tool output

console.log(
  `\nTool output — 365 daily indices, ${shards.length} shards, 500 log hits\n`
);

measure(
  "list_indices",
  await listIndices(mockedClient([["/_cat/indices/*", indices]]))
);
measure(
  "list_indices (verbose)",
  await listIndices(mockedClient([["/_cat/indices/*", indices]]), undefined, true)
);
measure("list_shards", await listShards(mockedClient([["/_cat/shards", shards]])));
measure(
  "list_shards (verbose)",
  await listShards(mockedClient([["/_cat/shards", shards]]), undefined, true)
);
measure("list_nodes", await listNodes(mockedClient([["/_cat/nodes", nodes]])));

// A thousand-field mapping, which is what a logging index looks like. This tool
// was outside the measured set until it gained an output schema, and it used to
// return the whole mapping pretty-printed with no budget at all.
measure(
  "get_mappings, 1000 fields",
  await getMappings(
    mockedClient([["/logs/_mapping", { logs: { mappings: { properties: mapping1000 } } }]]),
    "logs"
  )
);

measure(
  "search, size: 500 requested",
  (
    await search(
      mockedClient([
        ["/logs/_mapping", { logs: { mappings: { properties: { message: { type: "text" } } } } }],
        [
          "/logs/_search",
          { took: 12, hits: { total: { value: 98_421, relation: "eq" }, max_score: 1, hits } },
        ],
      ]),
      "logs",
      { size: 500 }
    )
  )
);

measure(
  "elasticsearch_health, index detail",
  (
    await getClusterHealth(
      mockedClient([
        [
          "/_cluster/health",
          {
            cluster_name: "logging-cluster",
            status: "green",
            number_of_nodes: 24,
            number_of_data_nodes: 24,
            active_primary_shards: 1095,
            active_shards: 2190,
            relocating_shards: 0,
            initializing_shards: 0,
            unassigned_shards: 0,
            indices: Object.fromEntries(
              indices.map((index) => [
                index.index,
                {
                  status: "green",
                  number_of_shards: 3,
                  number_of_replicas: 1,
                  active_primary_shards: 3,
                  active_shards: 6,
                  unassigned_shards: 0,
                },
              ])
            ),
          },
        ],
      ]),
      true
    )
  )
);

// ------------------------------------------- the second output-budget pass
//
// The eight tools the first pass never measured, six of them in the always-on
// default set. Every figure below was an overrun before they were budgeted:
//
//   get_document           2 000 125 B    (61x the 32 768-byte budget)
//   explain_allocation       160 422 B    (4.9x)
//   get_aliases              218 980 B    (6.7x)
//   list_tasks               211 971 B    (6.5x)
//   create_mapping            77 976 B    (2.4x)
//   get_index_template        57 183 B    (1.7x)
//   elasticsearch_health      52 417 B    (1.6x, and measured above)
//   get_task              unbounded, the task status printed verbatim
//
// `elasticsearch_health` is the one that shows why these rows belong in this
// script rather than in a note: it was already measured here, at 12 242 bytes,
// because the fixture's 365 rows carried only 84 distinct index names and that
// response is keyed by name. A measurement is only worth what its fixture is.

measure(
  "get_document, one 2 MB document",
  await getDocument(
    mockedClient([
      [
        "/docs/_doc/1",
        {
          _index: "docs",
          _id: "1",
          _version: 3,
          found: true,
          _source: { title: "Quarterly ingest report", blob: "x".repeat(2_000_000) },
        },
      ],
    ]),
    "docs",
    "1"
  )
);

measure(
  "get_aliases, 5000 aliased indices",
  await getAliases(
    mockedClient([
      [
        "/_alias",
        Object.fromEntries(
          dailyIndexNames(5_000).map((name) => [
            name,
            { aliases: { "logs-read": {}, "logs-write": {} } },
          ])
        ),
      ],
    ])
  )
);

measure(
  "list_tasks, 3000 running tasks",
  await listTasks(
    mockedClient([
      [
        "/_tasks",
        {
          nodes: {
            "es-node-1": {
              name: "es-node-1",
              tasks: Object.fromEntries(
                Array.from({ length: 3_000 }, (_, i) => [
                  `es-node-1:${i}`,
                  {
                    action: "indices:data/read/search",
                    running_time_in_nanos: 12_000_000_000,
                    cancellable: true,
                  },
                ])
              ),
            },
          },
        },
      ],
    ])
  )
);

measure(
  "get_task, a reindex with 2000 failures",
  await getTask(
    mockedClient([
      [
        "/_tasks/es-node-1:428",
        {
          completed: true,
          task: {
            action: "indices:data/write/reindex",
            running_time_in_nanos: 60_000_000_000,
            cancellable: true,
            status: {
              total: 4_000_000,
              created: 3_998_000,
              failures: Array.from({ length: 2_000 }, (_, i) => ({
                index: "logs-copy",
                id: String(i),
                cause: {
                  type: "mapper_parsing_exception",
                  reason: "failed to parse field [level] of type [long]",
                },
              })),
            },
          },
        },
      ],
    ]),
    "es-node-1:428"
  )
);

measure(
  "get_index_template, 500 templates",
  await getIndexTemplate(
    mockedClient([
      [
        "/_index_template",
        {
          index_templates: Array.from({ length: 500 }, (_, i) => ({
            name: `logs-tpl-${i}`,
            index_template: {
              index_patterns: [`logs-${i}-*`, `metrics-${i}-*`],
              version: 1,
              priority: 100,
            },
          })),
        },
      ],
    ])
  )
);

measure(
  "create_mapping, echoing 1000 fields",
  await createMapping(
    mockedClient([
      ["/logs/_mapping", { logs: { mappings: { properties: mapping1000 } } }],
      ["/logs", ""],
    ]),
    "logs",
    { properties: { level: { type: "keyword" } } }
  )
);

measure(
  "explain_allocation, 100 nodes",
  await explainAllocation(
    mockedClient([
      [
        "/_cluster/allocation/explain",
        {
          index: "logs-2025.09.03",
          shard: 0,
          primary: true,
          current_state: "unassigned",
          unassigned_info: { reason: "NODE_LEFT" },
          allocate_explanation:
            "cannot allocate because allocation is not permitted to any of the nodes",
          node_allocation_decisions: Array.from({ length: 100 }, (_, n) => ({
            node_id: `node-${n}`,
            node_name: `es-data-${n}`,
            node_decision: "no",
            deciders: Array.from({ length: 8 }, (_, d) => ({
              decider: `decider_${d}`,
              decision: "NO",
              explanation:
                "the node is above the high watermark cluster setting " +
                "[cluster.routing.allocation.disk.watermark.high=90%], using more " +
                "disk space than the maximum allowed [90.0%], actual free: [7.2%]",
            })),
          })),
        },
      ],
    ]),
    "logs-2025.09.03",
    0,
    true
  )
);

/**
 * A cluster whose settings have been tuned by hand for years.
 *
 * 400 overridden settings is a real shape for a long-lived logging cluster —
 * allocation filters, watermarks, per-index-pattern ILM overrides — and
 * `flat_settings: true` makes every key a full dotted path, which is where the
 * bytes are. This tool was listed as "fixed-size by construction" and left
 * unbudgeted on that basis; its size is the number of settings an operator has
 * overridden, which nothing bounds.
 */
const clusterSettings = (prefix, count) =>
  Object.fromEntries(
    Array.from({ length: count }, (_, i) => [
      `cluster.routing.allocation.${prefix}.include._tier_preference.rule_${i}`,
      `data_hot,data_warm,data_cold,data_frozen,rule-${i}`,
    ])
  );

measure(
  "get_cluster_settings, 400 overridden",
  await getClusterSettings(
    mockedClient([
      [
        "/_cluster/settings",
        {
          persistent: clusterSettings("persistent", 300),
          transient: clusterSettings("transient", 100),
        },
      ],
    ])
  )
);

// ---------------------------------------------------------------- tools/list

console.log("\nSchema cost — the tools/list payload, per configuration\n");

for (const [label, flags] of [
  ["data only (default)", {}],
  ["+ ES_ADMIN_TOOLS", { adminTools: true }],
  ["+ ES_ALLOW_DESTRUCTIVE (both)", { adminTools: true, allowDestructive: true }],
  // ECS needs its pattern, or the config refuses to validate — which is the
  // whole point of that .superRefine.
  ["+ ES_ECS_TOOLS", { ecsTools: true, ecsIndexPattern: "logs-app-*" }],
  ["+ ES_ESQL_TOOLS", { esqlTools: true }],
  [
    "everything on",
    {
      adminTools: true,
      allowDestructive: true,
      ecsTools: true,
      ecsIndexPattern: "logs-app-*",
      esqlTools: true,
    },
  ],
]) {
  // Port 1 cannot be bound, so nothing is contacted: listing tools never
  // reaches Elasticsearch.
  const server = await createElasticsearchMcpServer({
    urls: ["http://127.0.0.1:1"],
    ...flags,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new McpClient({ name: "measure", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  const { tools } = await client.listTools();
  row(
    `${label} (${tools.length} tools)`,
    Buffer.byteLength(JSON.stringify(tools), "utf8")
  );
  await client.close();
}

console.log("");
