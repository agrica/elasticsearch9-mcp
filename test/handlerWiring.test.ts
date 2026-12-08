import { describe, expect, it } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registerDataTools } from "../src/register/dataTools.js";
import { registerDestructiveTools } from "../src/register/destructiveTools.js";
import { capture, createMockedClient, firstRequest } from "./support/mockClient.js";

/**
 * What the handlers actually pass, and in what order.
 *
 * Every register module's handler is a one-liner forwarding zod-validated
 * fields into a tool function *positionally*. Nothing checked that the
 * positions line up: both sides are typed, so a swap between two parameters of
 * the same type compiles, and every tool test calls the function directly and
 * therefore cannot see the handler at all. CLAUDE.md flags the sharpest case
 * itself — `reindex`'s schema is declared `query, script` while the function
 * takes `script, query` — and asks the reader to keep the two in step
 * "mentally". This is that, in a test.
 *
 * The assertion is the request on the wire, for the reason the whole suite
 * mocks at the connection layer: a swap that never reaches the cluster is not
 * a swap worth catching, and one that does is invisible anywhere else.
 */
async function session(
  register: (server: McpServer, source: () => Promise<any>) => void,
  esClient: unknown
) {
  const server = new McpServer({ name: "wiring-test", version: "0.0.0" });
  register(server, async () => esClient as any);

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new McpClient({ name: "test-client", version: "1.0.0" });
  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);

  return client;
}

describe("data tool handlers pass their arguments to the right parameters", () => {
  /**
   * The one the codebase warns about. `script` and `query` are both
   * `Record<string, any>`, so transposing them type-checks, and the result is a
   * reindex that filters on the script and runs the filter as a script — which
   * fails on the cluster, asynchronously, after the tool has already reported
   * a task id as a success.
   */
  it("reindex sends the script as the script and the query as the query", async () => {
    const { client: esClient, mock } = createMockedClient();
    const captured = capture(mock, { method: "POST", path: "/_reindex" }, { task: "node:1" });
    const client = await session(registerDataTools, esClient);

    await client.callTool({
      name: "reindex",
      arguments: {
        sourceIndex: "old-logs",
        destIndex: "new-logs",
        script: { source: "ctx._source.tag = 'moved'" },
        query: { term: { level: "error" } },
      },
    });

    const body = firstRequest(captured).body;
    expect(body.script).toEqual({ source: "ctx._source.tag = 'moved'" });
    expect(body.source.query).toEqual({ term: { level: "error" } });
    expect(body.source.index).toBe("old-logs");
    expect(body.dest.index).toBe("new-logs");
  });

  // `settings` and `mappings` are the other same-typed pair in the default set.
  // Transposed, an index is created with its mapping as its settings, which
  // Elasticsearch rejects — but only after the caller has been told what to
  // expect.
  it("create_index keeps settings and mappings apart", async () => {
    const { client: esClient, mock } = createMockedClient();
    const captured = capture(mock, { method: "PUT", path: "/orders" }, { acknowledged: true });
    const client = await session(registerDataTools, esClient);

    await client.callTool({
      name: "create_index",
      arguments: {
        index: "orders",
        settings: { number_of_shards: 3 },
        mappings: { properties: { sku: { type: "keyword" } } },
      },
    });

    const body = firstRequest(captured).body;
    expect(body.settings).toEqual({ number_of_shards: 3 });
    expect(body.mappings).toEqual({ properties: { sku: { type: "keyword" } } });
  });

  // Two strings, and the URL is the only place the order shows.
  it("get_document reads the id from the id and the index from the index", async () => {
    const { client: esClient, mock } = createMockedClient();
    const captured = capture(
      mock,
      { method: "GET", path: "/orders/_doc/order-99" },
      { _index: "orders", _id: "order-99", found: true, _source: { sku: "a" } }
    );
    const client = await session(registerDataTools, esClient);

    await client.callTool({
      name: "get_document",
      arguments: { index: "orders", id: "order-99" },
    });

    expect(firstRequest(captured).path).toBe("/orders/_doc/order-99");
  });

  it("create_index_template keeps the name, the patterns and the template apart", async () => {
    const { client: esClient, mock } = createMockedClient();
    const captured = capture(
      mock,
      { method: "PUT", path: "/_index_template/logs-template" },
      { acknowledged: true }
    );
    const client = await session(registerDataTools, esClient);

    await client.callTool({
      name: "create_index_template",
      arguments: {
        name: "logs-template",
        indexPatterns: ["logs-*", "audit-*"],
        template: { settings: { number_of_shards: 1 } },
        priority: 200,
      },
    });

    const body = firstRequest(captured).body;
    expect(body.index_patterns).toEqual(["logs-*", "audit-*"]);
    expect(body.template).toEqual({ settings: { number_of_shards: 1 } });
    expect(body.priority).toBe(200);
  });

  it("bulk sends the documents it was given to the index it was given", async () => {
    const { client: esClient, mock } = createMockedClient();
    const captured = capture(mock, { method: "POST", path: "/_bulk" }, { errors: false, items: [] });
    const client = await session(registerDataTools, esClient);

    await client.callTool({
      name: "bulk",
      arguments: { index: "orders", documents: [{ sku: "a" }, { sku: "b" }] },
    });

    // The mock hands back the parsed NDJSON: action lines and document lines
    // interleaved, which is the shape the wire actually carries.
    const sent = JSON.stringify(firstRequest(captured).body);
    expect(sent).toContain('"orders"');
    expect(sent).toContain('"sku":"a"');
    expect(sent).toContain('"sku":"b"');
  });
});

describe("destructive tool handlers pass their arguments to the right parameters", () => {
  it("delete_document targets the id, not the index name", async () => {
    const { client: esClient, mock } = createMockedClient();
    const captured = capture(
      mock,
      { method: "DELETE", path: "/orders/_doc/order-99" },
      { result: "deleted" }
    );
    const client = await session(registerDestructiveTools, esClient);

    await client.callTool({
      name: "delete_document",
      arguments: { index: "orders", id: "order-99" },
    });

    expect(firstRequest(captured).path).toBe("/orders/_doc/order-99");
  });

  it("delete_by_query sends the query it was given", async () => {
    const { client: esClient, mock } = createMockedClient();
    capture(mock, { method: "GET", path: "/_resolve/index/orders" }, {
      indices: [{ name: "orders", attributes: ["open"] }],
      aliases: [],
      data_streams: [],
    });
    const captured = capture(
      mock,
      { method: "POST", path: "/orders/_delete_by_query" },
      { task: "node:1" }
    );
    const client = await session(registerDestructiveTools, esClient);

    await client.callTool({
      name: "delete_by_query",
      arguments: { index: "orders", query: { term: { status: "cancelled" } } },
    });

    expect(firstRequest(captured).body.query).toEqual({ term: { status: "cancelled" } });
  });
});
