/**
 * Cluster-scale fixtures: a year of daily indices, which is the shape that made
 * the unbounded output measurable in the first place.
 *
 * Shared between the scale test and `scripts/measure-output.mjs` so the figures
 * quoted in `docs/architecture-review-2026-08-24.md` can be re-run rather than
 * rebuilt. Rebuilding them by hand is how the numbers in a review quietly stop
 * matching the code.
 */

/**
 * The daily index names of a real year, one per day.
 *
 * Spelled out with date arithmetic rather than `logs-2025.${i%12+1}.${i%28+1}`,
 * which is what this used to be. That expression has period lcm(12, 28) = 84,
 * so 365 rows carried 84 distinct names — invisible in `_cat/indices`, which
 * returns an array, and fatal in `_cluster/health`, which returns `indices`
 * keyed by name and therefore collapsed the fixture to 84 entries. 2025 is not
 * a leap year, so 365 days is exactly 2025-01-01 to 2025-12-31.
 *
 * `Date.UTC` and `toISOString` keep this independent of the host's timezone: a
 * fixture whose names shift with the developer's clock is a fixture that fails
 * in one place and passes in another.
 */
function dailyIndexNames(count: number): string[] {
  const start = Date.UTC(2025, 0, 1);
  return Array.from(
    { length: count },
    (_, i) =>
      `logs-${new Date(start + i * 86_400_000)
        .toISOString()
        .slice(0, 10)
        .replace(/-/g, ".")}`
  );
}

/** Daily indices for a year, sized like a real logging cluster. */
export function dailyIndices(count = 365) {
  const names = dailyIndexNames(count);
  return Array.from({ length: count }, (_, i) => ({
    index: names[i] as string,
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
}

/** Three primaries and one replica each: 2190 shards for 365 indices. */
export function shardsFor(indices: ReturnType<typeof dailyIndices>) {
  return indices.flatMap((index) =>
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
}

/** Log hits with a realistic message and stack trace, not short strings. */
export function logHits(count = 500) {
  return Array.from({ length: count }, (_, i) => ({
    _index: "logs",
    _id: String(i),
    _score: 1,
    _source: {
      "@timestamp": "2026-08-24T10:00:00Z",
      level: "ERROR",
      host: `srv-${i % 20}`,
      message:
        `Connection pool exhausted while acquiring a lease for tenant ${i} ` +
        `after 30000ms; retrying`,
      stack:
        "at com.example.Pool.acquire(Pool.java:142)\n" +
        "\tat com.example.Svc.run(Svc.java:88)",
    },
  }));
}

/**
 * ECS log events, at the shape and size a real one arrives in.
 *
 * Distinct from `logHits`, which predates this module and uses flat field names:
 * these carry the dotted ECS paths the log tools actually read, plus the stack
 * trace that is the largest field in an error document — which is the whole
 * reason `search_logs` does not request it by default.
 */
export function ecsLogHits(count = 500) {
  const services = ["billing", "checkout", "catalogue", "auth"];
  return Array.from({ length: count }, (_, i) => ({
    _index: `logs-app-2026.08.${(i % 28) + 1}`,
    _id: String(i),
    _score: null,
    _source: {
      "@timestamp": "2026-08-25T10:00:00.000Z",
      "log.level": i % 4 === 0 ? "ERROR" : "INFO",
      "log.logger": "com.example.pool.LeaseManager",
      "service.name": services[i % services.length],
      "service.environment": "production",
      "host.name": `srv-${i % 20}`,
      "event.dataset": "app.log",
      "trace.id": `4bf92f3577b34da6a3ce929d0e0e4736${i % 10}`,
      "error.type": "com.example.pool.PoolExhaustedException",
      message:
        `Connection pool exhausted while acquiring a lease for tenant ${i} ` +
        `after 30000ms; retrying`,
      "error.message": `No lease available for tenant ${i} within 30000ms`,
      "error.stack_trace":
        "com.example.pool.PoolExhaustedException: no lease available\n" +
        "\tat com.example.pool.LeaseManager.acquire(LeaseManager.java:142)\n" +
        "\tat com.example.svc.BillingService.charge(BillingService.java:88)\n" +
        "\tat com.example.web.Handler.handle(Handler.java:31)",
    },
  }));
}

export function nodesFor(count = 24) {
  return Array.from({ length: count }, (_, i) => ({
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
}

/**
 * The fixtures below are the second output-budget pass.
 *
 * The first one measured the four tools that were obviously large and left the
 * rest alone, so eight tools reached this audit unmeasured — six of them in the
 * always-on default set. Each shape here is the smallest realistic cluster that
 * makes one of them overrun: the scale is not invented, it is what a logging
 * cluster or a large document actually looks like.
 */

/**
 * One large document.
 *
 * `http.max_content_length` defaults to 100 MB, so a multi-megabyte document is
 * a thing a cluster holds and `get_document` will happily fetch. Its `_source`
 * prints as very few, very long lines, which is why `chunkedLines` has to bound
 * fragments by bytes and not only by newlines.
 */
export function fatDocument(bodyBytes = 2_000_000) {
  return {
    _index: "docs",
    _id: "1",
    _version: 3,
    found: true,
    _source: {
      title: "Quarterly ingest report",
      "@timestamp": "2026-09-03T10:00:00Z",
      blob: "x".repeat(bodyBytes),
    },
  };
}

/** `_alias` across a whole cluster: one entry per index, keyed by index name. */
export function aliasesFor(indices: ReturnType<typeof dailyIndices>) {
  return Object.fromEntries(
    indices.map((index) => [
      index.index,
      { aliases: { "logs-read": {}, "logs-write": {} } },
    ])
  );
}

/**
 * `_tasks` on a busy cluster.
 *
 * A cluster serving real search traffic has a task per in-flight request, so
 * the count here is the concurrency and not a pathology.
 */
export function runningTasks(count = 3_000) {
  const tasks = Object.fromEntries(
    Array.from({ length: count }, (_, i) => [
      `es-node-1:${i}`,
      {
        action: "indices:data/read/search",
        running_time_in_nanos: 12_000_000_000,
        cancellable: true,
      },
    ])
  );
  return { nodes: { "es-node-1": { name: "es-node-1", tasks } } };
}

/** Composable templates, as a cluster managed by an operator accumulates them. */
export function indexTemplates(count = 500) {
  return Array.from({ length: count }, (_, i) => ({
    name: `logs-tpl-${i}`,
    index_template: {
      index_patterns: [`logs-${i}-*`, `metrics-${i}-*`],
      version: 1,
      priority: 100,
    },
  }));
}

/**
 * `_cluster/health` at `level: indices`, keyed by index name.
 *
 * This is the response that made the fixture's name collision matter: keyed by
 * name, `Object.fromEntries` collapsed 365 rows to 84 distinct entries and the
 * measurement came out 4.3x too small. See the fixture assertion in
 * test/outputScale.test.ts.
 */
export function healthWithIndices(indices: ReturnType<typeof dailyIndices>) {
  return {
    cluster_name: "logging-cluster",
    status: "green",
    number_of_nodes: 24,
    number_of_data_nodes: 24,
    active_primary_shards: 1095,
    active_shards: 2190,
    relocating_shards: 0,
    initializing_shards: 0,
    unassigned_shards: 0,
    number_of_pending_tasks: 0,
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
  };
}

/** A mapping the size of a logging index's: one thousand leaf fields. */
export function manyFields(count = 1_000) {
  return Object.fromEntries(
    Array.from({ length: count }, (_, i) => [
      `field_${i}`,
      { type: "keyword", ignore_above: 1024 },
    ])
  );
}

/**
 * An allocation explain on a large cluster.
 *
 * Elasticsearch answers with the decision of *every* node and every decider on
 * it, so the response is linear in node count — and the decider explanations
 * are full sentences, which is what makes them worth reading and expensive to
 * return.
 */
export function allocationDecisions(nodes = 100, deciders = 8) {
  return Array.from({ length: nodes }, (_, n) => ({
    node_id: `node-${n}`,
    node_name: `es-data-${n}`,
    node_decision: "no",
    deciders: Array.from({ length: deciders }, (_, d) => ({
      decider: `decider_${d}`,
      decision: "NO",
      explanation:
        "the node is above the high watermark cluster setting " +
        "[cluster.routing.allocation.disk.watermark.high=90%], using more disk " +
        "space than the maximum allowed [90.0%], actual free: [7.2%]",
    })),
  }));
}

/**
 * A reindex task whose status carries a long failure list.
 *
 * A reindex into an index with a conflicting mapping fails per document, and
 * the failures land in the task status — which `get_task` prints verbatim.
 */
export function taskWithFailures(count = 2_000) {
  return {
    completed: true,
    task: {
      action: "indices:data/write/reindex",
      running_time_in_nanos: 60_000_000_000,
      cancellable: true,
      status: {
        total: 4_000_000,
        created: 3_998_000,
        failures: Array.from({ length: count }, (_, i) => ({
          index: "logs-copy",
          id: String(i),
          cause: {
            type: "mapper_parsing_exception",
            reason: "failed to parse field [level] of type [long]",
          },
        })),
      },
    },
  };
}

/**
 * Bytes a tool result would put into the caller's context.
 *
 * Both halves count. `structuredContent` travels with the result and reaches the
 * model exactly as the text does, so measuring only the fragments would report a
 * result as half its size the moment a tool gained an output schema — which is
 * precisely the regression the budget exists to prevent.
 */
export function resultBytes(result: {
  content: { text: string }[];
  structuredContent?: Record<string, unknown>;
}): number {
  const structured = result.structuredContent
    ? Buffer.byteLength(JSON.stringify(result.structuredContent), "utf8")
    : 0;
  return textBytes(result) + structured;
}

/** Bytes of the text fragments alone, when a test is about what a human reads. */
export function textBytes(result: { content: { text: string }[] }): number {
  return Buffer.byteLength(result.content.map((f) => f.text).join("\n"), "utf8");
}

/**
 * A cluster whose settings have been tuned by hand for years.
 *
 * 400 overridden settings is a real shape for a long-lived logging cluster —
 * allocation filters, watermarks, per-pattern overrides — and
 * `flat_settings: true` makes every key a full dotted path, which is where the
 * bytes are. `get_cluster_settings` was listed among the tools that are
 * "fixed-size by construction" and left unbudgeted on that basis; its size is
 * the number of settings an operator has overridden, which nothing bounds.
 * Unbudgeted, this fixture rendered 51 487 bytes.
 */
export function overriddenSettings(persistent = 300, transient = 100) {
  const block = (prefix: string, count: number) =>
    Object.fromEntries(
      Array.from({ length: count }, (_, i) => [
        `cluster.routing.allocation.${prefix}.include._tier_preference.rule_${i}`,
        `data_hot,data_warm,data_cold,data_frozen,rule-${i}`,
      ])
    );

  return {
    persistent: block("persistent", persistent),
    transient: block("transient", transient),
  };
}
