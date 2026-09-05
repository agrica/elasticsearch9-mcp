import { describe, expect, it } from "vitest";
import { createIndex } from "../src/tools/createIndex.js";
import { createMapping } from "../src/tools/createMapping.js";
import { createIndexTemplate } from "../src/tools/createIndexTemplate.js";
import { reindex } from "../src/tools/reindex.js";
import { bulk } from "../src/tools/bulk.js";
import { search } from "../src/tools/search.js";
import { logHistogram } from "../src/tools/ecs/logHistogram.js";
import { isCredentialRejection, toolError } from "../src/toolResult.js";
import {
  nodesCarryCredentials,
  plaintextNodes,
} from "../src/config/schema.js";
import {
  capture,
  createMockedClient,
  firstRequest,
  isFailure,
  textOf,
} from "./support/mockClient.js";

/**
 * What a second pass over the first pass found.
 *
 * Every case here is a defect in a *fix* — either one this branch introduced,
 * or one it left half-closed while its commit message said otherwise. They are
 * collected rather than filed under each tool because that is the finding: the
 * shapes repeat. A guard written in one file and required of tools in another
 * gets applied to one of them. A strip list that names the keys a caller might
 * misuse misses the two the client reads before it looks at any of them. And a
 * fix that is easier to state than to check gets stated.
 */

describe("createIndex keeps the settings it was given", () => {
  /**
   * The regression this branch introduced. `stripRequestParameters` removes the
   * key `index` — right for `putMapping`, which spreads the caller's record
   * into the request and would let it rewrite the path — and wrong here, where
   * `index` is a legitimate top-level key of `IndicesIndexSettings` and
   * `{"settings":{"index":{"number_of_shards":2}}}` is the canonical spelling.
   * Verified on 9.1.0: accepted, and read back as 2.
   *
   * The existing tests could not see it. They all used the *bare* form,
   * `settings: { number_of_shards: 2 }` — the one shape the strip cannot touch.
   */
  it("passes a nested index settings block through untouched", async () => {
    const { client, mock } = createMockedClient();
    const sent = capture(mock, { method: "PUT", path: "/logs-2026" }, {
      acknowledged: true,
      shards_acknowledged: true,
      index: "logs-2026",
    });

    await createIndex(client, "logs-2026", {
      index: { number_of_shards: 2, number_of_replicas: 0 },
    });

    const body = firstRequest(sent).body as {
      settings?: { index?: Record<string, unknown> };
    };
    expect(body.settings?.index?.number_of_shards).toBe(2);
  });

  it("still sends the bare form, which was never at risk", async () => {
    const { client, mock } = createMockedClient();
    const sent = capture(mock, { method: "PUT", path: "/logs-2026" }, {
      acknowledged: true,
      shards_acknowledged: true,
      index: "logs-2026",
    });

    await createIndex(client, "logs-2026", { number_of_shards: 3 });

    const body = firstRequest(sent).body as {
      settings?: Record<string, unknown>;
    };
    expect(body.settings?.number_of_shards).toBe(3);
  });
});

describe("the strip list covers the two keys the client reads first", () => {
  /**
   * `search.js` copies `params.querystring` and `params.body` at the top of the
   * function, before the accepted-key loop, and the loop then skips them by
   * name (`key !== 'body' && key !== 'querystring'`). So every key the list
   * named was being sorted by that loop, and the two that bypass it entirely
   * were not on the list.
   *
   * Both were live. `querystring: { scroll: "10m" }` opened a scroll context —
   * the exact leak the `scroll` entry at this call site refuses by name, taken
   * from the other direction — and `body` replaced the request body wholesale,
   * so the search that ran was not the one the summary described.
   */
  it("does not let querystring reach the wire", async () => {
    const { client, mock } = createMockedClient();
    const sent = capture(mock, { method: "POST", path: "/logs-app/_search" }, {
      took: 1,
      hits: { total: { value: 0, relation: "eq" }, hits: [] },
    });

    await search(client, "logs-app", {
      query: { match_all: {} },
      querystring: { scroll: "10m" },
    } as never);

    expect(JSON.stringify(firstRequest(sent).querystring)).not.toContain(
      "scroll"
    );
  });

  /**
   * `body` does not hijack `query` — the loop writes the tool's own keys over
   * the seed, and a first version of this test assumed otherwise and passed
   * against the unfixed code. What it does is inject every key the tool did
   * *not* set, and `size` is the one that matters: the clamp reads
   * `queryBody.size`, so `body.size` is a different key and 9 999 hits go
   * straight through. 500 was measured at 127 716 bytes.
   */
  it("does not let body smuggle a size past the clamp", async () => {
    const { client, mock } = createMockedClient();
    const sent = capture(mock, { method: "POST", path: "/logs-app/_search" }, {
      took: 1,
      hits: { total: { value: 0, relation: "eq" }, hits: [] },
    });

    await search(client, "logs-app", {
      query: { match: { message: "timeout" } },
      body: { size: 9999, aggs: { smuggled: { terms: { field: "f" } } } },
    } as never);

    const body = firstRequest(sent).body as Record<string, unknown>;
    expect(body.size).toBeUndefined();
    expect(body.aggs).toBeUndefined();
    expect(body.query).toEqual({ match: { message: "timeout" } });
  });

  /**
   * And the three that were being stripped and should not have been. All three
   * are declared top-level fields of `SearchRequest`, so removing them took
   * away options the caller was entitled to — while `SearchBody`, which this
   * server exports, went on advertising them. They belong on the write path,
   * where they widen what one named target resolves to.
   */
  it("leaves a search's own index-resolution options alone", async () => {
    const { client, mock } = createMockedClient();
    const sent = capture(mock, { method: "POST", path: "/logs-*" }, {
      took: 1,
      hits: { total: { value: 0, relation: "eq" }, hits: [] },
    });

    await search(client, "logs-*", {
      query: { match_all: {} },
      ignore_unavailable: true,
      expand_wildcards: "open",
    });

    const query = JSON.stringify(firstRequest(sent).querystring);
    expect(query).toContain("ignore_unavailable");
    expect(query).toContain("expand_wildcards");
  });
});

describe("the alias guard reaches every tool that writes", () => {
  /**
   * C-1, which the first pass reported closed and had not closed. The string
   * check refuses `*`, `?`, a comma and `_all`; an alias carries none of them
   * and reaches every index behind it. `delete_by_query` learned this and the
   * rule was written down — in destructive.ts, as applying to every tool that
   * writes — and then applied to `delete_by_query` alone.
   *
   * Measured on 9.1.0 before the fix: three indices, one alias, one
   * `create_mapping` against the alias name, and the field appeared on all
   * three while the result said `Updated mapping for index "probe-malias"`.
   */
  const threeIndexAlias = (mock: ReturnType<typeof createMockedClient>["mock"]) =>
    capture(mock, { method: "GET", path: "/_resolve/index/logs-current" }, {
      indices: [],
      aliases: [{ name: "logs-current", indices: ["logs-1", "logs-2", "logs-3"] }],
      data_streams: [],
    });

  it("stops create_mapping before the write", async () => {
    const { client, mock } = createMockedClient();
    threeIndexAlias(mock);
    const written = capture(mock, { method: "PUT", path: "/logs-current" }, {
      acknowledged: true,
    });

    const result = await createMapping(client, "logs-current", {
      properties: { injected: { type: "keyword" } },
    });

    expect(isFailure(result)).toBe(true);
    expect(textOf(result)).toContain("logs-1, logs-2, logs-3");
    expect(textOf(result)).toContain("Writing a mapping through it");
    expect(written.requests).toHaveLength(0);
  });

  it("stops a reindex whose destination is one", async () => {
    const { client, mock } = createMockedClient();
    capture(mock, { method: "GET", path: "/_resolve/index/logs-archive" }, {
      indices: [{ name: "logs-archive", aliases: [] }],
      aliases: [],
      data_streams: [],
    });
    threeIndexAlias(mock);
    const written = capture(mock, { method: "POST", path: "/_reindex" }, {
      task: "node:1",
    });

    const result = await reindex(client, "logs-archive", "logs-current");

    expect(isFailure(result)).toBe(true);
    expect(textOf(result)).toContain("Reindexing into it");
    expect(written.requests).toHaveLength(0);
  });

  /**
   * The source is deliberately not guarded: reading *from* a many-index alias
   * is a normal thing to want, and it is a read. Only the destination is a
   * write, so only the destination is refused.
   */
  it("lets a reindex read from one", async () => {
    const { client, mock } = createMockedClient();
    threeIndexAlias(mock);
    capture(mock, { method: "GET", path: "/_resolve/index/logs-archive" }, {
      indices: [{ name: "logs-archive", aliases: [] }],
      aliases: [],
      data_streams: [],
    });
    const written = capture(mock, { method: "POST", path: "/_reindex" }, {
      task: "node:1",
    });

    const result = await reindex(client, "logs-current", "logs-archive");

    expect(isFailure(result)).toBe(false);
    expect(written.requests).toHaveLength(1);
  });

  /**
   * A single-index alias is allowed through — it names one index, so it is one
   * deliberate decision — and then `getMapping` keys its answer by the concrete
   * index, not by the alias. The old lookup missed, and the branch that ran
   * said the absence was "expected when it is an alias or a pattern": a
   * reassurance offered on the one signal that the write had gone somewhere
   * other than the name in the summary.
   */
  it("echoes the mapping back through a single-index alias", async () => {
    const { client, mock } = createMockedClient();
    capture(mock, { method: "GET", path: "/_resolve/index/logs-write" }, {
      indices: [],
      aliases: [{ name: "logs-write", indices: ["logs-000042"] }],
      data_streams: [],
    });
    capture(mock, { method: "HEAD", path: "/logs-write" }, "");
    capture(mock, { method: "PUT", path: "/logs-write/_mapping" }, {
      acknowledged: true,
    });
    capture(mock, { method: "GET", path: "/logs-write/_mapping" }, {
      "logs-000042": { mappings: { properties: { level: { type: "keyword" } } } },
    });

    const rendered = textOf(
      await createMapping(client, "logs-write", {
        properties: { level: { type: "keyword" } },
      })
    );

    expect(rendered).toContain("level");
    expect(rendered).not.toContain("expected when it is an alias");
  });
});

describe("create_index_template", () => {
  /**
   * `EVERY_INDEX` was a set of two literals, so it compared spellings rather
   * than reach. `**` is not in it, and measured on 9.1.0 a template with
   * `index_patterns: ["**"]` applied `number_of_replicas: 7` at priority 900 to
   * a fresh, unrelated index created afterwards.
   */
  it.each(["**", "***", "*", "?*", " ** "])(
    "refuses the pattern %j, which matches every index there will be",
    async (pattern) => {
      const { client, mock } = createMockedClient();
      const written = capture(
        mock,
        { method: "PUT", path: "/_index_template/t" },
        { acknowledged: true }
      );

      const result = await createIndexTemplate(client, "t", [pattern], {});

      expect(isFailure(result)).toBe(true);
      expect(written.requests).toHaveLength(0);
    }
  );

  it("still allows the pattern the tool exists for", async () => {
    const { client, mock } = createMockedClient();
    capture(mock, { method: "GET", path: "/_index_template/t" }, {
      index_templates: [],
    });
    const written = capture(
      mock,
      { method: "PUT", path: "/_index_template/t" },
      { acknowledged: true }
    );

    expect(isFailure(await createIndexTemplate(client, "t", ["logs-*"], {}))).toBe(
      false
    );
    expect(written.requests).toHaveLength(1);
  });

  /**
   * The name check was a regex over the cluster's prose. It is a pre-flight
   * now, because what the caller needs to be told is not that the name is taken
   * — the cluster says that much — but that this call replaces rather than
   * merges, so a `lifecycle` block they did not pass would be gone.
   *
   * Keying on `error.type` instead was tried and was wrong: measured on 9.1.0,
   * a duplicate template answers `400 illegal_argument_exception`, the same
   * type an invalid pattern gets, with the distinguishing fact only in the
   * prose. That version would have turned the branch off in silence.
   */
  it("refuses a name that exists, before sending the replacement", async () => {
    const { client, mock } = createMockedClient();
    capture(mock, { method: "GET", path: "/_index_template/logs" }, {
      index_templates: [
        { name: "logs", index_template: { index_patterns: ["logs-*"] } },
      ],
    });
    const written = capture(
      mock,
      { method: "PUT", path: "/_index_template/logs" },
      { acknowledged: true }
    );

    const result = await createIndexTemplate(client, "logs", ["logs-*"], {});

    expect(isFailure(result)).toBe(true);
    expect(textOf(result)).toContain("rather than merged into it");
    expect(written.requests).toHaveLength(0);
  });

  it("sends the replacement when overwrite says so, without the pre-flight", async () => {
    const { client, mock } = createMockedClient();
    const looked = capture(mock, { method: "GET", path: "/_index_template/logs" }, {
      index_templates: [],
    });
    const written = capture(
      mock,
      { method: "PUT", path: "/_index_template/logs" },
      { acknowledged: true }
    );

    await createIndexTemplate(client, "logs", ["logs-*"], {}, undefined, undefined, true);

    expect(looked.requests).toHaveLength(0);
    expect(written.requests).toHaveLength(1);
  });
});

describe("bulk", () => {
  /**
   * The data-loss case, and the reason it is a refusal rather than a fallback.
   * `doc[idField]` is `unknown` and `String({})` is `"[object Object]"`, so a
   * composite key — what a caller reaches for when no single field is the id —
   * gave every document in the batch the same `_id`. They overwrote one
   * another: reproduced at 20 documents, of which the cluster kept one, while
   * the tool reported twenty successes. Each `index` operation really did
   * succeed, which is why nothing downstream noticed.
   */
  it("refuses an object-valued id field and sends nothing", async () => {
    const { client, mock } = createMockedClient();
    const sent = capture(mock, { method: "POST", path: "/_bulk" }, {
      took: 1,
      errors: false,
      items: [],
    });

    const result = await bulk(
      client,
      "tenants",
      [
        { tenant: { region: "eu", id: 1 }, v: 1 },
        { tenant: { region: "eu", id: 2 }, v: 2 },
      ],
      "tenant"
    );

    expect(isFailure(result)).toBe(true);
    expect(textOf(result)).toContain("an object");
    expect(textOf(result)).toContain("overwrite");
    expect(sent.requests).toHaveLength(0);
  });

  it("accepts a number as readily as a string", async () => {
    const { client, mock } = createMockedClient();
    const sent = capture(mock, { method: "POST", path: "/_bulk" }, {
      took: 1,
      errors: false,
      items: [{ index: { _id: "7", status: 201 } }],
    });

    expect(isFailure(await bulk(client, "t", [{ n: 7 }], "n"))).toBe(false);
    expect(JSON.stringify(firstRequest(sent).body)).toContain('"_id":"7"');
  });

  /**
   * Nothing landed, and the result said "Bulk import completed". `errors` was
   * true and every document was rejected, so a result without `isError` tells
   * the calling model the import worked. The partial case stays a success on
   * purpose: some documents are on the cluster, and the counts say how many.
   */
  it("fails the call when every document was rejected", async () => {
    const { client, mock } = createMockedClient();
    capture(mock, { method: "POST", path: "/_bulk" }, {
      took: 2,
      errors: true,
      items: [
        {
          index: {
            _id: "1",
            status: 400,
            error: { type: "mapper_parsing_exception", reason: "failed to parse" },
          },
        },
      ],
    });

    const result = await bulk(client, "t", [{ a: 1 }]);

    expect(isFailure(result)).toBe(true);
    expect(textOf(result)).toContain("mapper_parsing_exception");
  });

  it("still reports a partial import as a success", async () => {
    const { client, mock } = createMockedClient();
    capture(mock, { method: "POST", path: "/_bulk" }, {
      took: 2,
      errors: true,
      items: [
        { index: { _id: "1", status: 201 } },
        {
          index: {
            _id: "2",
            status: 400,
            error: { type: "mapper_parsing_exception", reason: "failed to parse" },
          },
        },
      ],
    });

    const result = await bulk(client, "t", [{ a: 1 }, { a: "x" }]);

    expect(isFailure(result)).toBe(false);
    expect(textOf(result)).toContain("Successfully imported: 1");
  });

  // `bulk` writes and was the one tool in the always-on set with no target
  // guard at all — and its action lines carry `_index` per document, so
  // `logs-*` does not fail, it creates an index named `logs-*`.
  it.each(["logs-*", "a,b", "_all"])("refuses the target %j", async (index) => {
    const { client, mock } = createMockedClient();
    const sent = capture(mock, { method: "POST", path: "/_bulk" }, {
      took: 1,
      errors: false,
      items: [],
    });

    expect(isFailure(await bulk(client, index, [{ a: 1 }]))).toBe(true);
    expect(sent.requests).toHaveLength(0);
  });
});

describe("search reports a page it can actually be paged from", () => {
  /**
   * `size` was coerced with `Number()` for exactly this reason, and `from` two
   * dozen lines below it was not. The schema is a free record, so `from: "10"`
   * arrives as a string, and `"10" + 100` is `"10100"` — a paging hint off by a
   * factor of a hundred, in the sentence whose whole job is to say how to ask
   * for the next page.
   */
  it("adds to from rather than concatenating onto it", async () => {
    const { client, mock } = createMockedClient();
    capture(mock, { method: "POST", path: "/logs-app/_search" }, {
      took: 1,
      hits: { total: { value: 900, relation: "eq" }, hits: [] },
    });

    const rendered = textOf(
      await search(client, "logs-app", {
        query: { match_all: {} },
        from: "10",
        size: "500",
      } as never)
    );

    expect(rendered).toContain("from=110");
    expect(rendered).not.toContain("from=10100");
  });

  // The fourth inline copy of `hitTotal`, which also disagreed with the shared
  // one: it advised `track_total_hits: true`, the trade hitTotal.ts exists to
  // argue against.
  it("says at least, and points at the count tool", async () => {
    const { client, mock } = createMockedClient();
    capture(mock, { method: "POST", path: "/logs-app/_search" }, {
      took: 1,
      hits: { total: { value: 10_000, relation: "gte" }, hits: [] },
    });

    const rendered = textOf(
      await search(client, "logs-app", { query: { match_all: {} } })
    );

    expect(rendered).toContain("at least 10000");
    expect(rendered).toContain("count tool");
    expect(rendered).not.toContain("track_total_hits");
  });
});

describe("log_histogram's bucket guard covers both spellings", () => {
  /**
   * `resolveBound` accepts `2d` and `now-2d` and turns the first into the
   * second, so they are one request — but the guard was built on a function
   * that read only the bare form. `since: "2d"` was refused while
   * `since: "now-2d"` went through: measured on 9.1.0, 172 800 buckets and a
   * `too_many_buckets_exception`, because `min_doc_count: 0` materialises every
   * bucket between the first and last matching event.
   *
   * A guard the documented alternative spelling walks around is not a guard.
   */
  it.each(["2d", "now-2d"])("refuses 1s over %j", async (since) => {
    const { client, mock } = createMockedClient();
    const attempted = capture(mock, { method: "POST", path: "/logs-app-*" }, {
      took: 1,
      aggregations: {},
    });

    const result = await logHistogram(client, "logs-app-*", {
      since,
      interval: "1s",
    });

    expect(isFailure(result)).toBe(true);
    expect(textOf(result)).toContain("buckets");
    expect(attempted.requests).toHaveLength(0);
  });
});

describe("a credential rejection is narrower than an auth failure", () => {
  /**
   * `isAuthRejection` accepted 403, and 403 is what Elasticsearch answers when
   * the identity is perfectly good and simply lacks a privilege on that index —
   * the commonest error a read-only key produces. Treating it as a dead bearer
   * dropped the cached token and fetched an identical one, which then failed
   * identically: measured, five calls against an index the token cannot read
   * made five token requests, and would have made one per call forever.
   *
   * The challenge header is what separates the two. RFC 6750 §3.1 is how an
   * OAuth resource server says `insufficient_scope`; an Elasticsearch
   * `security_exception` carries no such header.
   */
  const rejection = (statusCode: number, headers?: Record<string, string>) =>
    Object.assign(new Error("rejected"), { statusCode, headers });

  it("counts a 401", () => {
    expect(isCredentialRejection(rejection(401))).toBe(true);
  });

  it("counts a 403 that carries a challenge", () => {
    expect(
      isCredentialRejection(
        rejection(403, { "www-authenticate": 'Bearer error="insufficient_scope"' })
      )
    ).toBe(true);
  });

  it("does not count a plain 403 from the cluster", () => {
    expect(isCredentialRejection(rejection(403))).toBe(false);
  });

  // The marker is what `clientRunner` reads, so the narrowing has to reach it.
  it("marks the result only for the rejections that are about the credential", () => {
    expect(toolError("x", rejection(401))._meta).toBeDefined();
    expect(toolError("x", rejection(403))._meta).toBeUndefined();
  });
});

describe("the plaintext warning does not print what it is warning about", () => {
  /**
   * `plaintextNodes` returned the raw URL and its one caller prints the result
   * to stderr — so `http://elastic:hunter2@es.internal:9200` put the cluster
   * password into the startup log, from the one warning whose entire subject is
   * a credential that must not be seen.
   */
  it("names the node by origin, not by URL", () => {
    expect(plaintextNodes(["http://elastic:hunter2@es.internal:9200"])).toEqual([
      "http://es.internal:9200",
    ]);
  });

  it("still excepts loopback, which is the documented dev endpoint", () => {
    expect(plaintextNodes(["http://localhost:9200"])).toEqual([]);
    expect(plaintextNodes(["https://es.internal:9200"])).toEqual([]);
  });

  /**
   * And the inverted twin. The caller decides whether a credential is at stake
   * by looking at `apiKey`, `username`/`password` and `oauth` — and an operator
   * who wrote the URL above set none of the three, so the one spelling that
   * puts a password on the wire most directly produced no warning at all.
   */
  it("sees a credential in the URL itself", () => {
    expect(nodesCarryCredentials(["http://elastic:hunter2@es.internal:9200"])).toBe(
      true
    );
    expect(nodesCarryCredentials(["http://es.internal:9200"])).toBe(false);
  });
});
