import { Client } from "@elastic/elasticsearch";
import type { BaseConnection } from "@elastic/elasticsearch";
import { createRequire } from "node:module";
import elasticsearchMock from "@elastic/elasticsearch-mock";

/**
 * `ResponseError` taken from the CommonJS copy of the client, which is the one
 * the mock sees.
 *
 * The mock turns a resolver's return value into an HTTP failure by testing
 * `payload instanceof ResponseError` against the class it required itself. The
 * 9.x client ships both an ESM and a CommonJS entry point, and under vitest the
 * two load as separate module instances — so an error built from the ESM
 * `import` fails that test, and the mock serialises it as a **200 response body**
 * instead. That is a silent inversion: every "reports a cluster failure rather
 * than throwing" test passes a success into a tool and then asserts it failed.
 *
 * It did not arise under the 7.x client because that one was CommonJS only, so
 * both paths reached the same object. Requiring it here is what keeps the class
 * identity the mock is comparing against.
 */
const require_ = createRequire(import.meta.url);
const { errors } = require_(
  "@elastic/elasticsearch"
) as typeof import("@elastic/elasticsearch");

/**
 * Minimal surface of @elastic/elasticsearch-mock that these tests use.
 *
 * The package declares an ESM `export default` in its .d.ts while index.js is
 * CommonJS, so TypeScript resolves the import to the module namespace and no
 * import form is constructable. The value is right at runtime — only its type
 * needs help, so the cast is done once, here. Still true of mock 2.x: the
 * mismatch was never fixed, only inherited.
 *
 * Note the version constraint, now pointing the other way. Mock 2.x extends
 * `BaseConnection` and is developed against the 9.x client; mock 1.x extended
 * the 7.x client's `Connection`, which 9.x does not export.
 */
export interface MockPattern {
  method: string | string[];
  path: string | string[];
  querystring?: Record<string, string>;
  body?: Record<string, any> | Record<string, any>[];
}

export interface ClientMock {
  add(pattern: MockPattern, resolver: (params: CapturedRequest) => unknown): ClientMock;
  clear(pattern: Pick<MockPattern, "method" | "path">): ClientMock;
  clearAll(): ClientMock;
  getConnection(): typeof BaseConnection;
}

const ClientMockCtor = elasticsearchMock as unknown as new () => ClientMock;

/**
 * A `GET /` payload shaped like the target cluster's. Identifiers are
 * placeholders on purpose — this repository is public.
 *
 * Unlike its 7.x predecessor this payload is not what makes the client accept
 * the cluster. The 9.x product check reads the `x-elastic-product` response
 * header, which the mock sets on every response, rather than validating the
 * `tagline` and `version.build_flavor` of `GET /` the way the 7.x check did for
 * pre-7.14 servers. The payload is still realistic because `get_cluster_info`
 * renders it and a test asserts what the tools simulate.
 */
export const INFO_9_1_0 = {
  name: "es-node-1",
  cluster_name: "logging-cluster",
  cluster_uuid: "AAAAAAAAAAAAAAAAAAAAAA",
  version: {
    number: "9.1.0",
    build_flavor: "default",
    build_type: "docker",
    build_hash: "757314695644ea9a1dc2fecd26d1a43856725e65",
    build_date: "2025-07-16T10:14:02.204321Z",
    build_snapshot: false,
    lucene_version: "10.2.2",
    minimum_wire_compatibility_version: "8.19.0",
    minimum_index_compatibility_version: "8.0.0",
  },
  tagline: "You Know, for Search",
};

/** What every tool function resolves to: the MCP content shape. */
export type ToolResult = {
  content: { type: "text"; text: string }[];
  isError?: boolean;
};

/** Request as the mock hands it to a resolver, after deserialization. */
export type CapturedRequest = {
  method: string;
  path: string;
  body: any;
  querystring: Record<string, string>;
  /**
   * The headers that actually went on the wire. The mock's resolver receives the
   * connection's own request params, so this is the real merged set — which is
   * what lets a test assert *which* credential a request carried.
   */
  headers?: Record<string, any>;
};

/**
 * A client wired to an in-process mock instead of a real cluster.
 *
 * `GET /` is pre-registered because `info()` is reachable through the tools and
 * through the cancellation tests; an unregistered route would answer 404 there.
 * It is no longer the product check's business — see `INFO_9_1_0`.
 */
export function createMockedClient(
  options: Partial<ConstructorParameters<typeof Client>[0]> = {}
): { client: Client; mock: ClientMock; sentHeaders: Record<string, string>[] } {
  const mock = new ClientMockCtor();
  mock.add({ method: "GET", path: "/" }, () => INFO_9_1_0);

  // Headers are recorded at the connection, not in the route resolver: the mock
  // normalises the request down to method, path, body and querystring before
  // calling the resolver, so headers are not visible there. The connection's
  // `request` is where the merged set exists — the same place the real client
  // would send from — so this is what makes "which credential did this request
  // carry" an answerable question. Subclassing the mock's own connection is its
  // supported extension point; the `any` is the same concession the cast above
  // documents.
  const sentHeaders: Record<string, string>[] = [];
  const MockConnection = mock.getConnection();

  class RecordingConnection extends MockConnection {
    // Promise-returning in transport 9, where the 7.x connection took a
    // callback. The signature is the only thing that changed: the recording is
    // still a push and a delegation.
    request(params: any, options: any): any {
      sentHeaders.push({ ...(params?.headers ?? {}) });
      return (super.request as any)(params, options);
    }

    // `BaseConnection.close()` throws unless a subclass implements it, and the
    // mock's connection does not — so `client.close()` fails against a mocked
    // cluster rather than resolving. There is nothing to close here: the mock
    // holds no socket.
    async close(): Promise<void> {}
  }

  const client = new Client({
    node: "http://localhost:9200",
    Connection: RecordingConnection as unknown as typeof BaseConnection,
    ...options,
  });

  return { client, mock, sentHeaders };
}

/** The Authorization header of the last request that reached the connection. */
export function lastAuthorization(
  sentHeaders: Record<string, string>[]
): string | undefined {
  return sentHeaders[sentHeaders.length - 1]?.authorization;
}

/**
 * Register a route and capture what the tool actually sent. Asserting on the
 * captured request is the point of mocking at the connection layer: the body
 * recorded here is the one that went on the wire, so a query DSL the tool
 * failed to send — or sent under the 9.x `body` escape hatch instead of as
 * top-level fields — shows up as a failing assertion rather than as a passing
 * test against a client that never existed.
 */
export function capture(
  mock: ClientMock,
  pattern: { method: string | string[]; path: string },
  response: unknown
): { requests: CapturedRequest[] } {
  const requests: CapturedRequest[] = [];
  mock.add(pattern, (params) => {
    requests.push(params);
    return response;
  });
  return { requests };
}

export function textOf(result: ToolResult): string {
  return result.content.map((fragment) => fragment.text).join("\n");
}

/** Tools never throw: they report failure as an `Error:` fragment. */
export function hasErrorFragment(result: ToolResult): boolean {
  return result.content.some((fragment) => fragment.text.startsWith("Error:"));
}

/**
 * A failed call as the protocol defines one: `isError` set, and readable text
 * saying why.
 *
 * The flag is the part that matters. The `Error:` prefix is a convention this
 * server happens to follow; `isError` is what every client reads, and checking
 * only the text would let the flag be dropped without a single test noticing.
 */
export function isFailure(result: ToolResult): boolean {
  return result.isError === true && hasErrorFragment(result);
}

/**
 * Make every request fail with a server error.
 *
 * Failure paths must be provoked deliberately, not by leaving a route
 * unregistered: the mock answers an unknown route with 404, and a tool that
 * tolerates 404 — `getIndexTemplate` does, on purpose — would then look
 * successful. `GET /` stays registered so the failure is the API call, not the
 * client's own bookkeeping.
 */
export function failEveryRoute(mock: ClientMock): void {
  const serverError = () =>
    new errors.ResponseError({
      body: { error: { type: "internal_server_error", reason: "boom" } },
      statusCode: 500,
      headers: {},
      warnings: null,
      meta: {},
    } as never);

  for (const method of ["GET", "POST", "PUT", "DELETE", "HEAD"]) {
    mock.add({ method, path: "/*" }, serverError);
  }
}

/**
 * Make one route fail with a specific Elasticsearch error.
 *
 * `failEveryRoute` provokes a generic 500; this exists for the cases where the
 * *shape* of the error is the thing under test — a tool that translates a
 * cluster message into a usable one has to be given the real message, including
 * the `root_cause` nesting the reason actually arrives in.
 */
/**
 * Answer one route with a real HTTP status and a body of your choosing.
 *
 * The narrower sibling of `failRouteWith`, for the cases where the status code
 * itself is the thing under test rather than the error message — chiefly the
 * five tools that pass `{ ignore: [404] }`. A resolver returning a plain object
 * is served as 200, so a "not found" fixture written that way exercises none of
 * the 404 handling it appears to be testing, and a change that dropped `ignore`
 * would pass it.
 *
 * The `ResponseError` must come from the CommonJS copy required at the top of
 * this file; see the note there for what happens when it does not.
 */
export function failRouteWithBody(
  mock: ClientMock,
  pattern: { method: string | string[]; path: string },
  statusCode: number,
  body: Record<string, unknown>
): void {
  mock.add(pattern, () => {
    return new errors.ResponseError({
      body,
      statusCode,
      headers: {},
      warnings: null,
      meta: {},
    } as never);
  });
}

export function failRouteWith(
  mock: ClientMock,
  pattern: { method: string | string[]; path: string },
  statusCode: number,
  error: { type: string; reason: string; rootCause?: { type: string; reason: string } }
): void {
  mock.add(pattern, () => {
    const body: Record<string, any> = {
      error: { type: error.type, reason: error.reason },
      status: statusCode,
    };
    if (error.rootCause) body.error.root_cause = [error.rootCause];

    return new errors.ResponseError({
      body,
      statusCode,
      headers: {},
      warnings: null,
      meta: {},
    } as never);
  });
}

/**
 * The first request a route captured, with a message worth reading when the
 * tool sent none — indexing straight into the array would fail later, on a
 * property of undefined.
 */
export function firstRequest(captured: {
  requests: CapturedRequest[];
}): CapturedRequest {
  const request = captured.requests[0];
  if (!request) {
    throw new Error("expected the tool to send a request; none was captured");
  }
  return request;
}
