# Migrating to the Elasticsearch 9.x client

*2026-09-03*

This repository is the 9.x port of `agrica/elasticsearch7-mcp`, which continues to
be maintained for 7.x clusters; both descend from `@awesome-ai/elasticsearch-mcp`.
The git remote had already been renamed `agrica/elasticsearch9-mcp` while the code
still ran on the 7.17 client; this is the change that makes the code match the name.

Superseded by this document: the 7.x direction recorded in
`2026-08-24-elasticsearch-7x-compat-design.md`. That file is kept because the
reasoning in it is what the guard in `CONTRIBUTING.md` now inverts, and a guard
whose reasons have been deleted is a guard nobody trusts.

## Decisions taken before any code moved

| Question | Decision |
|---|---|
| Keep 7.x working too? | **No.** 9.x only, clean break. 7.x users stay on `agrica/elasticsearch7-mcp`, which is maintained; the snapshot this port started from is tagged here as `port-base-0.4.1` (not `v0.4.1` — see `CLAUDE.md`, that name would publish the 7.x package out of this repository). Dual support would mean abandoning the precise `estypes` typing on every tool, because the two clients' generated types are mutually incompatible, and maintaining two sets of mocks. |
| Scope | **Port at identical surface.** The 34 tools keep their names, signatures and rendering. `tools/list` must come out unchanged. ES\|QL and data-stream tools, which 9.x would make possible, are deliberately not in this change. |
| Verification | Mocked tests plus `typecheck` first, with no real cluster — then, once Docker was available, a live `elasticsearch:9.1.0` container. The live run is what found three further defects; see *Verified against a real cluster*. |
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

## Verified against a real cluster

The migration was first landed on mocked tests alone, with the product-check
handshake, media-type negotiation, authentication and TLS listed as unverified.
A live `docker.elastic.co/elasticsearch/elasticsearch:9.1.0` container then
closed most of that, and the run earned its keep: **it found three defects the
mocked suite could not.**

What passed: `pnpm run smoke` read-only, `--write` over `create_index`,
`create_mapping`, `bulk`, `search`, `reindex`, the index-template tools,
`get_document`, `delete_document`, `delete_by_query` and `delete_index`; and all
five ECS tools against an index mapped with current ECS types. The product check
and the `compatible-with=9` negotiation are proven by any of it working at all.

### 1. Auto-highlighting had silently stopped working

`textFieldPaths` selected `field.type === "text"`. Current ECS types `message`
and `error.message` as `match_only_text`, which is a **distinct type name**, not
a parameter of `text` — so the selector matched nothing and `search` highlighted
nothing, with no error anywhere. Verified on the cluster that Elasticsearch does
highlight `match_only_text`, so this was the selector being wrong rather than the
engine refusing. The fix selects the text family; two tests pin it.

This is the same defect class the module's own comment already records — "reading
top-level `properties` only meant the feature mostly did not fire on the logging
mappings it existed for" — with a new cause.

### 2. The guardrail smoke check could never pass

Pre-existing, and unrelated to the client bump: `smoke.mjs` asserted that
`delete_index` refuses a wildcard, then returned the refusal unchanged. A refusal
carries `isError: true`, which `failed()` reads as a failure like any other, so a
working guardrail was reported as a broken one. The check now states its
assertion and hands back only the verdict — and additionally requires the flag,
which the old version ignored.

### 3. Free-text search did not reach stack traces

`logQuery.ts` carried a comment saying "a stack-trace-only match is still the
event the caller was looking for", while the `multi_match` field list held only
`message` and `error.message`. The comment described an intent the code did not
implement. `error.stack_trace.text` is now in the list — the `.text` multi-field,
not the parent, which is keyword-family and would have to match an entire trace
exactly.

One nuance came out of the cluster and is now in the tool description, because a
model would otherwise draw the wrong conclusion: the standard analyser keeps a
dotted Java name as **one** token, so `java.lang.OutOfMemoryError` matches and
`OutOfMemoryError` does not. The qualified form is what `error.type` holds and
what `error_summary` prints, so the natural workflow works.

### Measured: what `ignore_above` does and does not suppress

Two claims above rest on the same mapping detail, so both were measured on the
live cluster with a control in the same index rather than argued from the
documentation. `probe-wildcard-agg`, on 9.1.0, one 2673-character trace and one
40-character trace indexed into a `wildcard` field and a
`keyword`/`ignore_above: 1024` field at once:

```
terms agg on the wildcard field  -> 2 buckets, key lengths [40, 2673]
terms agg on the keyword field   -> 1 bucket,  key lengths [40]
exists on the wildcard field     -> both documents
exists on the keyword field      -> the short one only
```

So `wildcard` really does aggregate a trace of any length, and the control shows
the old typing dropping the long one — silently, which is what made it a hazard
rather than an inconvenience. A `wildcard` field also accepts no `ignore_above`
of its own; the mapping came back exactly as written.

The mirror question belongs to the 7.x project, which still has the ECS 1.x
typing, and was settled for it in a separate probe: a `keyword` parent's
`ignore_above` does **not** suppress its `text` multi-field. A token at character
2693 of a 2732-character value is findable through `<field>.text` while the
parent has no term, no `exists` and no bucket. Identical on 7.8.0 and 9.1.0, so
the behaviour is not a version difference. That is what justifies putting
`error.stack_trace.text` in the `multi_match` list here regardless of trace
length.

One methodological note, because it cost a false negative: the first run of that
probe reported the token unfindable, and the query was at fault rather than the
engine. The sentinels were `SentinelFrame` and `IllegalStateException`, each
sitting inside a dotted Java name that the standard analyser keeps as **one**
token — the very nuance this migration added to the tool description. The control
is what exposed it. A probe of this kind needs standalone sentinels, asserted
through `_analyze` before any null result is believed.

### Still not verified

- Authentication against a real cluster or gateway, including the corrected
  bearer-header injection: the container runs with `xpack.security.enabled=false`.
- TLS with a real CA through the renamed `tls` option.
- Multi-node behaviour: failover, `nodes[]`, and shard-level diagnostics on a
  cluster that has more than one node.

One environment note worth keeping: ES 9 ships a built-in `logs` index template
that creates **data streams only**, so a plain index cannot be created under
`logs-*`. It does not affect the tools, which only read, but it does mean a 9.x
deployment's ECS logs are probably a data stream rather than an index.

## Follow-up work this migration deliberately excluded

- **ES|QL and data-stream tools.** 9.x makes them available; each deserves its
  own spec, and adding them here would have mixed a port with a feature so that
  a failing test no longer told you which.
- **Removing `processSafetyNet.ts`**, once someone is willing to decide that the
  artifact cannot recur.
- **The `ES_ECS_TOOLS` schema-cost figure in `CLAUDE.md`** is still measured by
  hand, because `scripts/measure-output.mjs` does not cover that configuration.
- **Authentication and TLS against a real cluster**, which the container used
  here cannot exercise: it runs with `xpack.security.enabled=false` and no
  certificate. This is the one gap in the live verification that matters, because
  the bearer-header injection was corrected during this work.

### Closed since

- **ECS 1.12+ field types — done.** The tools now assume current ECS typing, and
  the claim made when this was deferred was **wrong**: grouping errors by message
  is *not* what the newer typing buys, because `match_only_text` has no
  doc_values and no `keyword` sub-field, exactly like the `text` it replaced.
  What it does buy is `error.stack_trace`: `wildcard` rather than
  `keyword`/`ignore_above`, so aggregating it no longer drops long traces
  silently, and its `.text` multi-field makes stack traces searchable. Both
  halves are measured, not reasoned — see below.
- **The M8ven badge — removed.** It carried the slug
  `agrica-elasticsearch7-mcp-1yus5i`, which identifies the `elasticsearch7-mcp`
  project on an external service, so it did not belong on this repository at all.
