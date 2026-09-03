# Migrating to the Elasticsearch 9.x client

*2026-09-03*

This repository was a fork of `@awesome-ai/elasticsearch-mcp` retargeted at
Elasticsearch 7.x, and is now retargeted at 9.x. The git remote had already been
renamed `agrica/elasticsearch9-mcp` while the code still ran on the 7.17 client;
this is the change that makes the code match the name.

Superseded by this document: the 7.x direction recorded in
`2026-08-24-elasticsearch-7x-compat-design.md`. That file is kept because the
reasoning in it is what the guard in `CONTRIBUTING.md` now inverts, and a guard
whose reasons have been deleted is a guard nobody trusts.

## Decisions taken before any code moved

| Question | Decision |
|---|---|
| Keep 7.x working too? | **No.** 9.x only, clean break. The 7.x build stays reachable as the `v0.4.1` tag. Dual support would mean abandoning the precise `estypes` typing on every tool, because the two clients' generated types are mutually incompatible, and maintaining two sets of mocks. |
| Scope | **Port at identical surface.** The 34 tools keep their names, signatures and rendering. `tools/list` must come out unchanged. ES\|QL and data-stream tools, which 9.x would make possible, are deliberately not in this change. |
| Verification | Mocked tests plus `typecheck`, with **no real cluster**. This is a stated residual risk: see *What is not verified*. |
| Package identity | `@agrica/elasticsearch7-mcp` → `@agrica/elasticsearch9-mcp`, version `0.5.0`, binary `elasticsearch9-mcp`. The scope must equal the repository owner or GitHub Packages answers 403. |

## What the 9.x client actually changes

Every row below was verified against the published `9.5.1` package rather than
recalled, because the cost of being wrong is a runtime failure in a tool that
compiles.

| Change | Where verified |
|---|---|
| `body` still exists but is **inverted**: a raw escape hatch whose every known field is typed `never`. `search({ body: { query } })` no longer compiles. | `lib/api/types.d.ts:99` |
| Responses are **unwrapped**. `client.search()` resolves to `SearchResponse`, not `{ body, statusCode, … }`. The envelope is available with `{ meta: true }`. | `lib/api/api/search.d.ts` |
| **The generic moved.** `search<TDocument>` types the document, where the 7.x client's first generic typed the whole response. | same |
| `TransportRequestOptions.signal?: AbortSignal` — cancellation is a supported option. Transport rechecks `signal.aborted` before every attempt. | `@elastic/transport/lib/Transport.d.ts:80`, `Transport.js:504` |
| `tls` on `ClientOptions` is the client-wide TLS option; `ssl` exists but on `NodeOptions`, per node. The 7.x client called the client-wide one `ssl`. | `lib/client.d.ts:19,81` |
| `IndicesExistsResponse = boolean`, so the explicit `<boolean>` generic is gone. | `types.d.ts:24239` |
| `QueryDslQueryContainer` is `ExactlyOne<…>` over an all-optional type, so **the union includes `undefined`** and reading a clause off one needs guarding. | `types.d.ts:10,10874` |
| `nodes.stats` takes an array of enumerated metrics, not a comma-separated string. | `types.d.ts:39400` |
| `field_caps` sends `fields` in the **body**: it is accepted in both body and query, and the generated client fills the body first. | `lib/api/api/field_caps.js:45` |
| `date_histogram`'s plain `interval` was removed in 8.0. The code already used `fixed_interval`. | — |
| `child(opts)` still shares the parent's connection pool. | `lib/client.d.ts:156` |

### The one change the compiler cannot catch

Everything above surfaces as a type error except the generic's move. In 7.x,
`search<estypes.SearchResponse<Doc>>(…)` typed the response; in 9.x the same
expression still compiles and types every `_source` as a search response. So the
generic call sites were re-read rather than mechanically de-`.body`-ed, and the
comment at `src/tools/search.ts` says why for whoever reads it next.

The scale is worth recording: the bump produced **110 type errors across 24
`src/` files and 5 test files**, and the inverted `body` key is what made that
list exhaustive rather than a matter of grep coverage.

## Design changes, and why each was forced

### Cancellation: the boundary stays, the mechanism changes

`src/abortable.ts` is **deleted**. It wrapped the returned promise so that
`.abort()` could be called on it, and 9.x returns a plain promise.

`src/cancellable.ts` keeps its public surface — `withCancellation(client,
signal)` and `unwrapClient(client)`. The reason it exists has not changed:
threading a trailing `signal` through 43 tool functions that `src/server.ts`
re-exports would change every public signature to say one thing about the
client. What changed is that the Proxy now merges `{ signal }` into the
**options argument** instead of wrapping the return value.

Merging rather than setting is load-bearing. Four call sites pass
`{ ignore: [404] }`, and for them a 404 is an answer. An options object *set*
here would drop that and turn "document not found" into an `Error:` fragment — a
cancellation wrapper quietly changing what a missing document means. There is a
test for exactly that.

Two client methods are named in a `NOT_A_REQUEST` set: `child` and `close` do
not take `(params, options)`, and JavaScript would discard the injected argument
silently. A wrapper that is harmless by accident is one refactor from not being.

### OAuth2: the injection point had to change, and it failed silently

The bearer used to be attached with `base.child({ auth: { bearer } })`. Under
9.x that is **silently ignored** when the base client carries an API key.

`Client.child()` merges its options over the parent's and then calls
`prepareHeaders(options.headers, options.auth)`, which assigns `authorization`
**only if one is not already present** (`BaseConnection.js:188`). A parent with
`auth: { apiKey }` has already put its own `authorization` into the options a
child inherits, so the child's `auth` never applies and the request leaves as
the API key.

That is the exact failure the module exists to prevent — a request going out as
an identity the operator did not choose. The fix is to set the header outright:

```ts
base.child({ headers: { authorization: `Bearer ${token}` } })
```

Verified against all three candidate mechanisms: `auth: { bearer }` loses,
`headers.authorization` wins, per-request `options.headers` also wins. The child
is kept over the per-request route for the reason it always was — the token is
only available asynchronously while the client's methods are called
synchronously.

In production this combination does not arise, because `createClientOptions`
gives the base client **no** `auth` at all when OAuth2 is in force. It is
defence in depth that was broken, not a live path. Leaving it broken would still
have been wrong: it is asserted by a test precisely so that the day someone
removes that precedence rule, it fails loudly.

### The safety net has lost its subject

`src/processSafetyNet.ts` tolerated one stray `RequestAbortedError` that the 7.x
client emitted from its product-check EventEmitter callback after a
cancellation. In 9.x the product check is a response-header check, so that path
is gone, and cancellation goes through `AbortSignal` rather than `.abort()` on a
settled promise.

**Measured: running the whole suite logs the net's message zero times.** The
module is kept — it costs nothing and the failure it prevents is losing an entire
MCP session — but its comment now says this outright, so that whoever removes it
does so deliberately rather than because it looked unused.

## Test infrastructure: three traps

`@elastic/elasticsearch-mock` goes from `1.x` to `2.1.0`, which is developed
against the 9.0.0 client and extends `BaseConnection`. That much was the easy
part. Three things bit.

1. **`find-my-way` 9 refuses a wildcard that is not the last character of a
   route.** Eleven route registrations looked like `/logs-app-*/_search`, which
   is now unregisterable. They became prefix wildcards — `/logs-app-*` — which
   route the same requests; the HTTP method still separates `_search` from
   `_mapping`, and static routes keep precedence over the wildcard. Verified
   against find-my-way `9.9.0` directly rather than assumed.

2. **`ResponseError` has two class identities under vitest, and the mock
   compares against the wrong one.** The mock turns a resolver's return value
   into an HTTP failure by testing `payload instanceof ResponseError` against
   the class it `require`d itself. The 9.x client ships both ESM and CommonJS
   entry points, which vitest loads as separate module instances, so an error
   built from the ESM `import` fails that test and **the mock serialises it as a
   200 response body instead**.

   That is a silent inversion, and it is the worst failure mode in this
   migration: every "reports a cluster failure rather than throwing" test would
   hand a *success* to a tool and then assert it failed. It did not arise under
   the 7.x client because that one was CommonJS only. `test/support/mockClient.ts`
   now takes `errors` through `createRequire`, which is the identity the mock
   compares against.

3. **`BaseConnection.close()` throws unless a subclass implements it**, and the
   mock's connection does not — so `client.close()` fails against a mocked
   cluster. The recording connection implements it as a no-op: there is no socket
   to close.

The mocked layer keeps its whole value through the migration, and this is worth
being explicit about. It intercepts at the *connection*, so the body a test
asserts on is the body that went on the wire. The claim in `CLAUDE.md` merely
inverts: tests used to fail when the DSL was **not** nested under `body`, and now
fail when the DSL does not reach the wire body from top-level fields. A
hand-rolled fake client would have accepted either.

## Surface changes a consumer can see

Three, all small, and none of them a tool's name or arguments:

- `create_index` with neither settings nor mappings now sends **no request body**
  rather than an empty object. Same outcome at the cluster.
- `get_cluster_info` reports a 9.x version, which is a fact about the cluster
  rather than a change here.
- The package, the binary and the `McpServer` name are renamed, and the server
  title reads `Elasticsearch 9.x`. The release guard requires the version in
  `src/server.ts` to match `package.json`; both are `0.5.0`.

`tools/list` is unchanged apart from one tool description: `create_index_template`
said "(Elasticsearch 7.8+)", which means nothing in a 9-only build, and now names
the API it calls — `` (`_index_template`) `` — for one byte less.

## What is not verified

**No cluster was contacted.** The mocked suite intercepts at the connection
layer, so it is strong evidence about request and response *shape* and says
nothing about:

- the product-check handshake against a real 9.x server,
- the `compatible-with=9` media-type negotiation,
- authentication against a real cluster or gateway, including the corrected
  bearer-header injection,
- TLS with a real CA through the renamed `tls` option.

Those are exactly the class of failure that broke 7→8 upgrades historically, so
the residual risk is real and not merely formal. `pnpm run smoke` against a 9.x
cluster is the check that closes it, and it should be run before a tag is pushed.

## Follow-up work this migration deliberately excluded

- **ES|QL and data-stream tools.** 9.x makes them available; each deserves its
  own spec, and adding them here would have mixed a port with a feature so that
  a failing test no longer told you which.
- **ECS 1.12+ field types.** The tools assume ECS 1.x typing. Under the 7.8
  target that was a hard constraint; on 9.x it is a conservative choice about the
  *data*, since these tools never own the mapping. A deployment whose logs are
  ECS 1.12+ could group errors by message and get a cheaper `error_summary`.
- **Removing `processSafetyNet.ts`**, once someone is willing to decide that the
  artifact cannot recur.
- **The `ES_ECS_TOOLS` schema-cost figure in `CLAUDE.md`** is still measured by
  hand, because `scripts/measure-output.mjs` does not cover that configuration.
- **The M8ven badge in `README.md`** still carries the slug
  `agrica-elasticsearch7-mcp-1yus5i`. That identifier belongs to an external
  service and cannot be renamed from here.
