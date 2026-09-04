import { describe, expect, it } from "vitest";
import { createMapping } from "../src/tools/createMapping.js";
import { createIndex } from "../src/tools/createIndex.js";
import { reindex } from "../src/tools/reindex.js";
import { createIndexTemplate } from "../src/tools/createIndexTemplate.js";
import { search } from "../src/tools/search.js";
import { deleteByQuery } from "../src/tools/destructive.js";
import {
  capture,
  createMockedClient,
  firstRequest,
  isFailure,
  textOf,
} from "./support/mockClient.js";

/**
 * The guardrails on the tools that write, in the set that is **always**
 * registered.
 *
 * This file exists because the guard was written for the tools behind
 * `ES_ALLOW_DESTRUCTIVE` and applied only to them, while three tools that
 * change a cluster irreversibly sit in the default set with no flag at all.
 * `test/destructive.test.ts` covers the gated tools; this covers the ungated
 * ones, and the two files carry the same `dangerous` table on purpose — a
 * target that is refused when the flag is on must be refused when it is off.
 */
const dangerous = ["logs-*", "log?-2026", "logs-a,logs-b", "_all", "*"];

describe("create_mapping guardrails", () => {
  // A mapping change cannot be undone: Elasticsearch removes no field and
  // retypes none. `PUT /logs-*/_mapping` is therefore worse than a delete,
  // which at least leaves reindexing from a snapshot open.
  it.each(dangerous)("refuses %s without calling the cluster", async (target) => {
    const { client, mock } = createMockedClient();
    const call = capture(mock, { method: ["HEAD", "PUT", "GET"], path: "/*" }, {});

    const result = await createMapping(client, target, {
      properties: { tags: { type: "keyword" } },
    });

    expect(isFailure(result)).toBe(true);
    expect(call.requests, "no request may reach the cluster").toHaveLength(0);
  });

  /**
   * The mapping is spread alongside `index` in the 9.x request, and the zod
   * schema behind this argument is a free record — so before the fix a key
   * named `index` inside the mapping rewrote the path the write went to, while
   * the summary went on naming the index the caller asked for.
   */
  it("cannot have its request path rewritten by a key inside the mapping", async () => {
    const { client, mock } = createMockedClient();
    capture(mock, { method: "HEAD", path: "/safe-index" }, {});
    const put = capture(mock, { method: "PUT", path: "/*" }, { acknowledged: true });
    capture(mock, { method: "GET", path: "/safe-index/_mapping" }, {
      "safe-index": { mappings: { properties: {} } },
    });

    await createMapping(client, "safe-index", {
      index: "*",
      properties: { pwned: { type: "keyword" } },
    } as never);

    expect(firstRequest(put).path).toBe("/safe-index/_mapping");
  });

  // Same class, different key: everything that addresses the request rather
  // than the mapping is dropped, so `expand_wildcards` cannot widen a write
  // that named one index.
  it("drops request parameters smuggled in as mapping fields", async () => {
    const { client, mock } = createMockedClient();
    capture(mock, { method: "HEAD", path: "/logs" }, {});
    const put = capture(mock, { method: "PUT", path: "/logs/_mapping" }, {
      acknowledged: true,
    });
    capture(mock, { method: "GET", path: "/logs/_mapping" }, {
      logs: { mappings: { properties: {} } },
    });

    await createMapping(client, "logs", {
      expand_wildcards: "all",
      allow_no_indices: true,
      master_timeout: "30s",
      properties: { tags: { type: "keyword" } },
    } as never);

    const sent = firstRequest(put);
    expect(sent.querystring.expand_wildcards).toBeUndefined();
    expect(sent.querystring.allow_no_indices).toBeUndefined();
    expect(sent.querystring.master_timeout).toBeUndefined();
  });

  // The point of the filter is to drop request keys, not mapping keys. A
  // mapping that stops arriving is a worse bug than the one being fixed.
  it("still sends every real mapping field", async () => {
    const { client, mock } = createMockedClient();
    capture(mock, { method: "HEAD", path: "/logs" }, {});
    const put = capture(mock, { method: "PUT", path: "/logs/_mapping" }, {
      acknowledged: true,
    });
    capture(mock, { method: "GET", path: "/logs/_mapping" }, {
      logs: { mappings: { properties: {} } },
    });

    await createMapping(client, "logs", {
      properties: { tags: { type: "keyword" } },
      dynamic: "strict",
      _meta: { owner: "platform" },
      runtime: { day: { type: "keyword" } },
    });

    expect(firstRequest(put).body).toEqual({
      properties: { tags: { type: "keyword" } },
      dynamic: "strict",
      _meta: { owner: "platform" },
      runtime: { day: { type: "keyword" } },
    });
  });
});

describe("create_index guardrails", () => {
  // Elasticsearch refuses these itself, with a message about invalid
  // characters. The guard is here so the refusal says what the caller did
  // wrong in this server's vocabulary, and so the rule holds in one place for
  // every tool that names a write target.
  it.each(dangerous)("refuses %s without calling the cluster", async (target) => {
    const { client, mock } = createMockedClient();
    const call = capture(mock, { method: "PUT", path: "/*" }, { acknowledged: true });

    expect(isFailure(await createIndex(client, target))).toBe(true);
    expect(call.requests).toHaveLength(0);
  });
});

describe("reindex guardrails", () => {
  it.each(dangerous)("refuses %s as the source", async (target) => {
    const { client, mock } = createMockedClient();
    const call = capture(mock, { method: "POST", path: "/_reindex" }, { task: "t" });

    expect(isFailure(await reindex(client, target, "dest"))).toBe(true);
    expect(call.requests).toHaveLength(0);
  });

  it.each(dangerous)("refuses %s as the destination", async (target) => {
    const { client, mock } = createMockedClient();
    const call = capture(mock, { method: "POST", path: "/_reindex" }, { task: "t" });

    expect(isFailure(await reindex(client, "source", target))).toBe(true);
    expect(call.requests).toHaveLength(0);
  });

  /**
   * The script is the part of this tool that is not bounded by its arguments.
   * In the reindex context Painless exposes `ctx._index`, `ctx._id`,
   * `ctx._routing`, `ctx._version` and `ctx.op` — measured on 9.1.0, a script
   * setting `ctx._index` and `ctx.op = "delete"` removed a document from an
   * index the caller never named, with ES_ALLOW_DESTRUCTIVE unset.
   *
   * So the rule is an allowlist rather than a list of forbidden names: `ctx`
   * may only be followed by `._source`. A denylist would fall to
   * `ctx["_index"]` and to a computed key, and this tool's documented purpose
   * — transform each document while copying — needs nothing else.
   */
  const escapes = [
    'ctx._index = "victim";',
    'ctx.op = "delete";',
    "ctx._id = 'keepme';",
    'ctx["_index"] = "victim";',
    "ctx['_index'] = 'victim';",
    'def k = "_ind" + "ex"; ctx[k] = "victim";',
    "def c = ctx; c._index = 'victim';",
    "ctx._routing = 'shard-7';",
    "ctx._version = 1;",
  ];

  it.each(escapes)("refuses a script that reaches past ctx._source: %s", async (source) => {
    const { client, mock } = createMockedClient();
    const call = capture(mock, { method: "POST", path: "/_reindex" }, { task: "t" });

    const result = await reindex(client, "source", "dest", { source });

    expect(isFailure(result)).toBe(true);
    expect(call.requests, "no request may reach the cluster").toHaveLength(0);
    // The refusal has to name the rule, or a model retries the same shape.
    expect(textOf(result)).toContain("ctx._source");
  });

  it.each([
    "ctx._source.level = 'info';",
    "ctx._source.remove('password');",
    "if (ctx._source.containsKey('a')) { ctx._source.b = ctx._source.a }",
  ])("allows a script that only touches ctx._source: %s", async (source) => {
    const { client, mock } = createMockedClient();
    const call = capture(mock, { method: "POST", path: "/_reindex" }, { task: "t1" });

    const result = await reindex(client, "source", "dest", { source });

    expect(isFailure(result)).toBe(false);
    expect(firstRequest(call).body.script).toEqual({ source });
  });

  /**
   * `op_type` defaults to `index` at the cluster, which overwrites a document
   * of the same `_id` in an existing destination without a word. A copy that
   * destroys data in the target is not what "copy documents between indices"
   * says it does.
   */
  it("creates rather than overwrites unless the caller asks", async () => {
    const { client, mock } = createMockedClient();
    const call = capture(mock, { method: "POST", path: "/_reindex" }, { task: "t1" });

    await reindex(client, "source", "dest");

    expect(firstRequest(call).body.dest).toEqual({
      index: "dest",
      op_type: "create",
    });
  });

  it("overwrites only on an explicit request, and says so", async () => {
    const { client, mock } = createMockedClient();
    const call = capture(mock, { method: "POST", path: "/_reindex" }, { task: "t1" });

    const text = textOf(
      await reindex(client, "source", "dest", undefined, undefined, true)
    );

    expect(firstRequest(call).body.dest).toEqual({ index: "dest" });
    // The caller has to be told which way this went: "copy" and "copy,
    // replacing what is there" are different operations on the destination.
    expect(text).toMatch(/overwrit/i);
  });

  it("reports a missing task id instead of printing undefined", async () => {
    const { client, mock } = createMockedClient();
    capture(mock, { method: "POST", path: "/_reindex" }, {});

    const text = textOf(await reindex(client, "source", "dest"));

    expect(text).not.toContain("undefined");
  });
});

describe("create_index_template guardrails", () => {
  // A template on `*` with a priority is cluster-wide policy for every index
  // created afterwards. `logs-*` is the normal use and stays allowed; the two
  // spellings that mean "everything" do not.
  it.each(["*", "_all"])("refuses the index pattern %s", async (pattern) => {
    const { client, mock } = createMockedClient();
    const call = capture(mock, { method: "PUT", path: "/_index_template/*" }, {
      acknowledged: true,
    });

    const result = await createIndexTemplate(client, "t", [pattern], {});

    expect(isFailure(result)).toBe(true);
    expect(call.requests).toHaveLength(0);
  });

  it("allows an ordinary prefix pattern", async () => {
    const { client, mock } = createMockedClient();
    const call = capture(mock, { method: "PUT", path: "/_index_template/*" }, {
      acknowledged: true,
    });

    const result = await createIndexTemplate(client, "logs", ["logs-*"], {});

    expect(isFailure(result)).toBe(false);
    expect(firstRequest(call).body.index_patterns).toEqual(["logs-*"]);
  });

  /**
   * The template used to be rebuilt from three named keys, so `lifecycle` and
   * `data_stream_options` were dropped in silence and the tool still answered
   * "created successfully" — a caller's ILM retention never reached the
   * cluster.
   */
  it("passes the whole template through, lifecycle included", async () => {
    const { client, mock } = createMockedClient();
    const call = capture(mock, { method: "PUT", path: "/_index_template/*" }, {
      acknowledged: true,
    });

    await createIndexTemplate(client, "logs", ["logs-*"], {
      lifecycle: { data_retention: "30d" },
      settings: { number_of_shards: 2 },
    } as never);

    expect(firstRequest(call).body.template).toEqual({
      lifecycle: { data_retention: "30d" },
      settings: { number_of_shards: 2 },
    });
  });

  // `putIndexTemplate` replaces; it does not merge. Without `create` an
  // incomplete call silently erased an operator's settings, mapping and
  // retention, and reported success.
  it("asks the cluster to refuse an existing name unless overwrite is set", async () => {
    const { client, mock } = createMockedClient();
    const call = capture(mock, { method: "PUT", path: "/_index_template/*" }, {
      acknowledged: true,
    });

    await createIndexTemplate(client, "logs", ["logs-*"], {});

    expect(firstRequest(call).querystring.create).toBe("true");
  });

  it("replaces only on an explicit request", async () => {
    const { client, mock } = createMockedClient();
    const call = capture(mock, { method: "PUT", path: "/_index_template/*" }, {
      acknowledged: true,
    });

    await createIndexTemplate(client, "logs", ["logs-*"], {}, undefined, undefined, true);

    expect(firstRequest(call).querystring.create).toBeUndefined();
  });
});

describe("search request integrity", () => {
  // Read-only, so the stakes are lower than `create_mapping` — but the summary
  // names the index the caller asked for, and before the fix that could be a
  // different index from the one searched.
  it("cannot have its index rewritten by the query body", async () => {
    const { client, mock } = createMockedClient();
    capture(mock, { method: "GET", path: "/logs/_mapping" }, {
      logs: { mappings: { properties: {} } },
    });
    const call = capture(mock, { method: ["GET", "POST"], path: "/*" }, {
      hits: { total: { value: 0, relation: "eq" }, hits: [] },
    });

    await search(client, "logs", { index: "secrets" } as never);

    expect(firstRequest(call).path).toBe("/logs/_search");
  });

  /**
   * The clamp tested `typeof size === "number"`, and the schema behind this
   * argument is a free record — so a string slipped past it, Elasticsearch
   * coerced it, and the "was clamped" notice never fired.
   */
  it("clamps a size given as a string, and says it did", async () => {
    const { client, mock } = createMockedClient();
    capture(mock, { method: "GET", path: "/logs/_mapping" }, {
      logs: { mappings: { properties: {} } },
    });
    const call = capture(mock, { method: ["GET", "POST"], path: "/logs/_search" }, {
      hits: { total: { value: 0, relation: "eq" }, hits: [] },
    });

    const text = textOf(await search(client, "logs", { size: "500" } as never));

    expect(firstRequest(call).body.size).toBe(100);
    expect(text).toContain("clamped");
  });

  // Nothing in this server ever calls `clearScroll`, so a scroll opened here is
  // a context leaked until the cluster times it out.
  it("does not open a scroll", async () => {
    const { client, mock } = createMockedClient();
    capture(mock, { method: "GET", path: "/logs/_mapping" }, {
      logs: { mappings: { properties: {} } },
    });
    const call = capture(mock, { method: ["GET", "POST"], path: "/logs/_search" }, {
      hits: { total: { value: 0, relation: "eq" }, hits: [] },
    });

    await search(client, "logs", { scroll: "5m" } as never);

    const sent = firstRequest(call);
    expect(sent.querystring.scroll).toBeUndefined();
    expect(sent.body?.scroll).toBeUndefined();
  });
});

/**
 * The guard that read the string, and the cluster that disagreed.
 *
 * `rejectBulkTarget` refuses a target that *looks* like more than one index —
 * a wildcard, a comma list, `_all`. An alias contains none of those characters
 * and reaches every index behind it. Verified on a live 9.1.0 cluster before
 * this was written: three indices, one alias over them, one `_delete_by_query`
 * against the alias name, `"deleted": 3`.
 *
 * The other two destructive tools need no such check, and that was verified on
 * the same cluster rather than assumed — `DELETE /<alias>` and
 * `DELETE /<alias>/_doc/<id>` are both refused by Elasticsearch itself.
 */
describe("delete_by_query resolves its target before deleting through it", () => {
  const RESOLVE = (name: string) => ({ method: "GET", path: `/_resolve/index/${name}` });
  const DBQ = (name: string) => ({ method: "POST", path: `/${name}/_delete_by_query` });

  it("refuses an alias covering several indices, and names them", async () => {
    const { client, mock } = createMockedClient();
    capture(mock, RESOLVE("logs-current"), {
      indices: [],
      aliases: [{ name: "logs-current", indices: ["logs-1", "logs-2", "logs-3"] }],
      data_streams: [],
    });
    const attempted = capture(mock, DBQ("logs-current"), { task: "node:1" });

    const result = await deleteByQuery(client, "logs-current", { match_all: {} });

    expect(isFailure(result)).toBe(true);
    const text = textOf(result);
    expect(text).toContain("alias covering 3 indices");
    expect(text).toContain("logs-2");
    // The point of a refusal is that nothing reached the cluster.
    expect(attempted.requests).toHaveLength(0);
  });

  // An alias over one index targets one index, which is exactly what the guard
  // asks for. Refusing it would make a write alias unusable for no safety gain.
  it("allows an alias that covers a single index", async () => {
    const { client, mock } = createMockedClient();
    capture(mock, RESOLVE("logs-write"), {
      indices: [],
      aliases: [{ name: "logs-write", indices: ["logs-000042"] }],
      data_streams: [],
    });
    const attempted = capture(mock, DBQ("logs-write"), { task: "node:1" });

    const result = await deleteByQuery(client, "logs-write", { match_all: {} });

    expect(isFailure(result)).toBe(false);
    expect(attempted.requests).toHaveLength(1);
  });

  /**
   * A data stream reaches every backing index too, and is still allowed: its
   * older backing indices reject writes, so "name one index instead" would be
   * advice that does not work. It is named in the result instead.
   */
  it("allows a data stream but states what it spans", async () => {
    const { client, mock } = createMockedClient();
    capture(mock, RESOLVE("logs-app"), {
      indices: [],
      aliases: [],
      data_streams: [
        {
          name: "logs-app",
          timestamp_field: "@timestamp",
          backing_indices: [".ds-logs-app-000001", ".ds-logs-app-000002"],
        },
      ],
    });
    capture(mock, DBQ("logs-app"), { task: "node:1" });

    const text = textOf(await deleteByQuery(client, "logs-app", { match_all: {} }));

    expect(text).toContain("a data stream over 2 backing indices");
    expect(text).toContain("task node:1");
  });

  it("says nothing extra about a plain index", async () => {
    const { client, mock } = createMockedClient();
    capture(mock, RESOLVE("logs-000042"), {
      indices: [{ name: "logs-000042", attributes: ["open"] }],
      aliases: [],
      data_streams: [],
    });
    capture(mock, DBQ("logs-000042"), { task: "node:1" });

    const text = textOf(await deleteByQuery(client, "logs-000042", { match_all: {} }));

    expect(text).toContain('Deletion started on "logs-000042" as task node:1');
    expect(text).not.toContain("data stream");
  });

  // A name that does not exist is not this guard's business: Elasticsearch's
  // own index_not_found_exception is the better answer, so the resolve step
  // tolerates its 404 and the request goes out.
  it("lets an unknown name through to the cluster's own error", async () => {
    const { client, mock } = createMockedClient();
    const attempted = capture(mock, DBQ("no-such-index"), { task: "node:1" });

    await deleteByQuery(client, "no-such-index", { match_all: {} });

    expect(attempted.requests).toHaveLength(1);
  });
});
