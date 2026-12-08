# Elasticsearch 9.x MCP Server

[![CI](https://github.com/agrica/elasticsearch9-mcp/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/agrica/elasticsearch9-mcp/actions/workflows/ci.yml)
[![Release](https://github.com/agrica/elasticsearch9-mcp/actions/workflows/release.yml/badge.svg)](https://github.com/agrica/elasticsearch9-mcp/actions/workflows/release.yml)
[![GitHub release](https://img.shields.io/github/v/release/agrica/elasticsearch9-mcp)](https://github.com/agrica/elasticsearch9-mcp/releases/latest)
[![Package](https://img.shields.io/badge/GitHub%20Packages-%40agrica%2Felasticsearch9--mcp-blue?logo=github)](https://github.com/agrica/elasticsearch9-mcp/pkgs/npm/elasticsearch9-mcp)
[![Elasticsearch](https://img.shields.io/badge/Elasticsearch-9.x-005571?logo=elasticsearch)](https://www.elastic.co/guide/en/elasticsearch/reference/current/index.html)
[![Node.js](https://img.shields.io/badge/Node.js-24%20LTS-339933?logo=nodedotjs&logoColor=white)](.nvmrc)
[![MCP](https://img.shields.io/badge/MCP-2025--06--18-6E56CF)](https://modelcontextprotocol.io/specification/2025-06-18)
[![License: MIT](https://img.shields.io/github/license/agrica/elasticsearch9-mcp)](LICENSE)

MCP Server for connecting to your Elasticsearch cluster directly from any MCP Client (like Claude Desktop, Cursor).

> [!IMPORTANT]
> **This targets Elasticsearch 9.x only.** It is the 9.x port of
> [agrica/elasticsearch7-mcp](https://github.com/agrica/elasticsearch7-mcp), which remains
> the maintained build for Elasticsearch 7.x clusters — point a 7.x cluster there rather
> than at a tag of this repository.
>
> The two cannot be interchanged. This build pins the `@elastic/elasticsearch` 9.x client,
> whose product check requires the `x-elastic-product` response header and which negotiates
> `compatible-with=9` media types; neither is satisfied by a 7.x server.

This server connects agents to your Elasticsearch data using the Model Context Protocol. It allows you to interact with your Elasticsearch indices through natural language conversations.

## Feature Overview

Tools come in five sets. Only the first is always exposed; the other four are
opt-in through an environment variable, so a production deployment can offer
diagnostics without offering deletes. Gating happens at registration: a disabled
tool never appears in `tools/list`, so the model cannot call it and it costs
nothing in the agent's context.

> **The always-on set is not read-only.** It writes documents, creates indices,
> and holds three tools that change a cluster irreversibly: `create_mapping`
> (Elasticsearch cannot unmake a field or retype one), `reindex` (it runs a
> Painless script on the cluster) and `create_index_template` (a template write
> is a total replacement of cluster-wide policy, not a merge). All three are
> annotated `destructiveHint: true`, so a well-behaved client asks you before
> calling them, and all of them — plus `create_index` and `bulk` — refuse a
> wildcard, a comma-separated list and `_all` before sending anything. If you
> need a genuinely read-only deployment, say so in the credential: give the
> cluster an API key with read privileges. No flag in this server can be
> trusted for that, and none of them claims to be.

### Always available — read and write data

#### Cluster
* `elasticsearch_health`: cluster health, optionally down to index level
* `cluster_info`: cluster name, Elasticsearch version and build flavour

#### Index operations
* `list_indices`: list indices and data streams, filtered by an Elasticsearch wildcard (`log-*`). A data stream is reported by its logical name — the only name that can be queried — with its backing indices folded away unless `verbose` is set. **Surface change:** backing indices used to be listed by default; see [Surface changes](#surface-changes).
* `create_index`: create an index with optional settings and mappings
* `reindex`: copy an index, optionally filtered by a query or transformed by a script. **Asynchronous** — you get a task id, not a finished copy. It will not overwrite a document whose id already exists in the destination unless you pass `overwrite`, and it refuses a script that touches `ctx` outside `ctx._source`.
* `get_aliases`: which aliases point at which indices

#### Mappings
* `get_mappings`: the fields of an index, as dotted paths with their types, then the raw mapping
* `create_mapping`: create or update the mapping of an index — it creates the index when absent, and cannot change an existing field's type

#### Search and data
* `search`: run a query DSL search, with highlighting injected over every text field — nested ones included — unless the query brings its own `highlight`
* `count`: how many documents match, without transferring any
* `get_document`: fetch one document by id
* `bulk`: index many documents at once. `idField` must name a field holding a string or a number — see [Surface changes](#surface-changes)

#### Templates
* `create_index_template`: create or update a composable index template. An existing name is refused unless you pass `overwrite`, because writing a template replaces it whole rather than merging — and `*` as a pattern is refused outright, that being cluster-wide policy.
* `get_index_template`: read index templates

#### Fields
* `field_caps`: which fields exist across an index **pattern**, and whether each is searchable and aggregatable. Takes a wildcard, unlike `get_mappings` — and it is the only way to see a field mapped as two different types across indices, which makes an aggregation over it silently partial rather than failing.
* `analyze`: the terms a text is broken into, which is what a query must produce to match. This is the answer to "my search returns nothing and I do not know why".

#### Tasks
* `get_task`: progress of a long-running task, such as the one `reindex` returns

### `ES_ADMIN_TOOLS=true` — diagnostics (read-only)

These only read, so they are safe to enable in production — and are the point of
this set: an agent can then explain *why* an index is unhealthy without anyone
logging into the cluster.

* `explain_allocation`: why a shard is unassigned, with each allocator's decision
* `list_shards`: shard-level state, leading with the copies that are not `STARTED`
* `list_nodes`: heap, CPU, load and disk pressure per node
* `get_node_stats`: garbage collection, thread pool queues and rejections, tripped breakers — the counters `list_nodes` cannot show
* `get_index_stats`: per-index counters — size, segments, indexing, search, merges
* `get_index_settings`: an index's settings (`refresh_interval`, replicas, read-only blocks)
* `get_cluster_settings`: cluster settings that were overridden at runtime
* `list_tasks`: what the cluster is currently running

### `ES_ALLOW_DESTRUCTIVE=true` — irreversible

Intended for a staging environment, and off by default so production cannot
reach them at all.

* `delete_index`: delete an index and its data
* `delete_document`: delete one document by id
* `delete_by_query`: delete every document matching a query — **asynchronous**, it returns a task id and the deletion continues in the background
* `delete_index_template`: delete an index template

Even with the flag on, all four refuse a wildcard, a comma-separated list, `*`
and `_all`: they act on one named target at a time — one index, or for
`delete_index_template` one template. A model that mistakes `logs-*` for a
single index gets a refusal instead of an emptied cluster, and nothing is sent
to the cluster when it does.

That last point covers `delete_index_template` too, which is worth saying
because the API behind it does not: `DELETE /_index_template/<name>` accepts a
comma-separated list and wildcards, so `*` there would remove every composable
template on the cluster. This server refuses it.

### `ES_ECS_TOOLS=true` — ECS log search (read-only)

Five tools for clusters whose application logs are in
[ECS](https://www.elastic.co/docs/reference/ecs/ecs-field-reference). They take
named parameters instead of a query DSL and answer in log lines instead of JSON
documents, because the schema is known in advance — which is also what lets them
request only the fields they print.

They need **`ES_ECS_INDEX_PATTERN`**, which has no default: the server refuses to
start with the flag on and the pattern missing. A guess like `logs-*` would sweep
whichever indices happen to match on your cluster and answer confidently from the
wrong data.

* `search_logs`: recent events, newest first, one line each — filter by `service`, `env`, `levels`/`minLevel`, `host`, `logger`, `dataset`, `traceId`, `requestId` and free text, over a window given as `15m`, `2h`, `7d`
* `log_histogram`: counts per time bucket, to see when something started, peaked or stopped. The bucket width is derived from the window, and empty buckets are kept because a gap is part of the answer
* `error_summary`: errors grouped by `error.type`, with counts, first and last occurrence, affected services and a sample message
* `trace_request`: one request across every service that handled it, oldest first, with the chain of services it travelled through and its failing events. Matches `trace.id` **or** `http.request.id`, so it works whether or not your stack emits distributed traces
* `top_values`: the most frequent values of a field — what your cluster actually indexes, before you filter on a guess. Runs as an ES|QL `STATS` query, which answers on an analysed field instead of refusing it (**surface change**, see [Surface changes](#surface-changes)); it warns instead, when nearly every event turns out to have its own value

> [!TIP]
> **`env` matters on a shared logging cluster.** Where several environments are
> collected into one set of indices, omitting `env` sums them, and nothing in the
> answer says that it is a sum. Measured on one such cluster: a service reporting
> 390 errors over a day was 210 from integration, 179 from acceptance and 1 from
> qualification. Run `top_values` on `service.environment` to see whether yours is
> arranged that way.
>
> **`trace_request` is the "where did this come from" tool.** The other four
> aggregate across requests, so none of them can attribute a failure to a call two
> services further down. It reads oldest-first, because a chain is followed
> forwards, and its chain and failing events come from aggregations — so they stay
> complete even when the timeline is capped by `limit`.

> [!NOTE]
> **These target current ECS field types**, verified against the ECS field
> reference and against a live 9.1.0 cluster:
>
> | ECS field | Type |
> |---|---|
> | `message` | `match_only_text` |
> | `error.message` | `match_only_text` |
> | `error.stack_trace` | `wildcard`, plus a `.text` multi-field |
> | `error.type` | `keyword` |
>
> ECS 1.12 moved the first three to those types, and the previous 7.8 target could
> not express them at all — `match_only_text` arrived in 7.14 and `wildcard` in 7.9 —
> so these tools were originally written against ECS 1.11 typing.
>
> One consequence survives the change and is worth stating, because it is easy to
> expect otherwise: **errors still cannot be grouped by message.**
> `match_only_text` is a text type with no doc_values and no `keyword` sub-field,
> exactly like the `text` it replaced. So `error_summary` groups by `error.type`,
> and gives events lacking one their own reported bucket rather than dropping them.
>
> What the newer typing does change is `error.stack_trace`. As `wildcard` it has no
> `ignore_above`, so aggregating it no longer silently drops traces longer than
> 1024 characters the way the old `keyword` typing did — `top_values` on it is
> correct now, if rarely wise. And its `.text` multi-field is included in the
> `query` free-text search, so a stack trace can be searched. Mind the
> tokenisation: a dotted Java name indexes as **one** token, so search
> `java.lang.OutOfMemoryError`, not `OutOfMemoryError`.

Enabling this set adds about **12.6 KB** to the `tools/list` response every
session — measured with `pnpm run measure`, 13 949 bytes for 17 tools against
26 840 for 22, so 12 891 bytes — which is why it is a flag: a cluster whose logs are not in ECS
would pay for five tool schemas that can only return nothing.

### `ES_ESQL_TOOLS=true` — ES|QL query (read-only)

One tool, `esql_query`, for a cluster on at least a basic licence — verified on
a live 9.1.0 container, where `_xpack?categories=features` reports ES|QL as
`available=true enabled=true`. It runs whatever ES|QL query the model writes
and returns the resulting table.

Five things the tool description states, because a caller gets each one wrong
without being told:

* **It is read-only.** No command in the ES|QL language writes — measured by
  provoking the parser with an invented command, whose error enumerates all 17
  real ones (`change_point, enrich, completion, dissect, eval, grok, limit,
  sample, sort, stats, where, fork, lookup, mv_expand, drop, keep, rename`),
  none of which is a write.
* **`FROM` reaches an index, a wildcard, an alias, or a data stream by its
  logical name** — the same name `list_indices` cannot show unless `verbose`
  is set. This is the one way a model can query a data stream by the name it
  is actually allowed to use.
* **There is no highlighting.** `unknown field [highlight]` — measured, not
  assumed. `search`'s automatic highlighting stays where it is; it cannot move
  here.
* **Without an explicit `LIMIT` the answer stops at 1 000 rows and still
  reports itself complete.** Measured: 1 500 documents, no `LIMIT`, 1 000 rows
  back, `is_partial: false`. The tool detects this case and says so, naming an
  explicit `LIMIT` (up to **10 000** — `esql.query.result_truncation_max_size`)
  or a `STATS` aggregation as the way out.
* **`COMPLETION` needs an inference endpoint, which a basic licence refuses
  outright** — `security_exception: current license is non-compliant for
  [inference]`, measured against a live cluster.

`esql_query` declares an `outputSchema` and returns `structuredContent`,
making it the **fifth** tool to do so — see [Result size](#result-size), which
otherwise limits this to four. The reason: an ES|QL result is a typed table by
construction (`columns: [{name, type}]` and rows of values), which is exactly
the shape that rule exists to reward rather than the shape it was written to
turn away — and the schema is paid for only in a session where `ES_ESQL_TOOLS`
is on.

Measured cost: `tools/list` grows from 13 949 bytes (17 tools) to 15 603 (18)
— **1 654 bytes**, about 413 tokens, for one tool with a five-field output
schema.

### How It Works

1. The MCP Client analyzes your request and determines which Elasticsearch operations are needed.
2. The MCP server carries out these operations (listing indices, fetching mappings, performing searches).
3. The MCP Client processes the results and presents them in a user-friendly format.

## Getting Started

### Prerequisites

* An Elasticsearch 9.x instance (the 9.x client supports 8.x and 9.x servers)
* Elasticsearch credentials — an API key, or a username and password
* An MCP client: Claude Code, Claude Desktop, Codex, Cursor, or anything else that speaks MCP over stdio

### Authenticate to GitHub Packages, once

> [!IMPORTANT]
> This package is published to **GitHub Packages**, not npmjs.com, and GitHub
> Packages requires a token even for public packages. Until you add one, every
> install below fails with a 401. Put it in your **user-level** `~/.npmrc`:
>
> ```
> @agrica:registry=https://npm.pkg.github.com
> //npm.pkg.github.com/:_authToken=YOUR_GITHUB_TOKEN
> ```
>
> `YOUR_GITHUB_TOKEN` is a personal access token with the `read:packages` scope.
>
> Keep it in your own `~/.npmrc` rather than a project file — a token committed
> to a repository is a leaked token, and some package managers refuse to read one
> from there at all.

### Connect it to your client

Every example below sets `ES_HOST` and `ES_API_KEY`. Swap in
`ES_USERNAME`/`ES_PASSWORD` for basic auth or the `ES_OAUTH_*` variables for
OAuth2 (see [OAuth2](#oauth2)), add `ES_ADMIN_TOOLS=true` to get
the diagnostic tools, and set `ES_INSTANCE_LABEL` when more than one instance is
declared — see [Configuration Options](#configuration-options).

<details open>
<summary><strong>Claude Code</strong> — <code>claude mcp add</code></summary>

```bash
claude mcp add elasticsearch9 \
  --env ES_HOST=https://your-cluster:9200 \
  --env ES_API_KEY=your-api-key \
  --env ES_ADMIN_TOOLS=true \
  -- npx -y @agrica/elasticsearch9-mcp
```

Then `/mcp` in a session lists the server and its tools.

Two details that are easy to get wrong:

* Everything after `--` is the command that runs the server; without it, Claude
  Code would try to parse `-y` as one of its own flags.
* Do not put the server name straight after `--env` — the CLI reads it as
  another `KEY=value` pair and rejects it. Above, the name comes first, which is
  why it works.

The server is added at local scope, so it loads in the current project only. Add
`--scope user` to get it everywhere, or `--scope project` to write it into
`.mcp.json` and share it with your team — mind that a committed `.mcp.json`
would carry your API key, so prefer user scope for credentials.

</details>

<details>
<summary><strong>Claude Desktop</strong> — <code>claude_desktop_config.json</code></summary>

Edit `claude_desktop_config.json` — **Settings > Developer > Edit Config** opens
it, or find it at `%APPDATA%\Claude\` on Windows and
`~/Library/Application Support/Claude/` on macOS:

```json
{
  "mcpServers": {
    "elasticsearch9": {
      "command": "npx",
      "args": ["-y", "@agrica/elasticsearch9-mcp"],
      "env": {
        "ES_HOST": "https://your-cluster:9200",
        "ES_API_KEY": "your-api-key",
        "ES_ADMIN_TOOLS": "true"
      }
    }
  }
}
```

Restart Claude Desktop afterwards; it only reads that file at startup.

</details>

<details>
<summary><strong>Codex</strong> — <code>codex mcp add</code> or <code>config.toml</code></summary>

```bash
codex mcp add elasticsearch9 \
  --env ES_HOST=https://your-cluster:9200 \
  --env ES_API_KEY=your-api-key \
  -- npx -y @agrica/elasticsearch9-mcp
```

Or write it into `~/.codex/config.toml` by hand. Note that Codex spells the
table `mcp_servers` with an underscore, and that the environment goes in its own
sub-table rather than inline:

```toml
[mcp_servers.elasticsearch9]
command = "npx"
args = ["-y", "@agrica/elasticsearch9-mcp"]

[mcp_servers.elasticsearch9.env]
ES_HOST = "https://your-cluster:9200"
ES_API_KEY = "your-api-key"
ES_ADMIN_TOOLS = "true"
```

`/mcp` inside Codex confirms the server is loaded.

</details>

<details>
<summary><strong>Any other MCP client</strong> — stdio, no port</summary>

The server is a plain stdio MCP server, so anything on the
[MCP client list](https://modelcontextprotocol.io/clients) works. It needs three
things: the command `npx`, the arguments `-y @agrica/elasticsearch9-mcp`, and the
`ES_*` variables in its environment. It never listens on a port, and writes
nothing but MCP protocol to stdout — diagnostics go to stderr.

</details>

### Configuration Options

The Elasticsearch MCP Server supports configuration options to connect to your Elasticsearch:

> [!NOTE]
> You must provide either an API key or both username and password for authentication.

| Environment Variable | Description | Required |
|---------------------|-------------|----------|
| `ES_HOST` | Your Elasticsearch instance URL(s) - supports single URL or comma-separated multiple URLs (also supports legacy `HOST`) | Yes |
| `ES_API_KEY` | Elasticsearch API key for authentication (also supports legacy `API_KEY`) | No |
| `ES_USERNAME` | Elasticsearch username for basic authentication (also supports legacy `USERNAME`) | No |
| `ES_PASSWORD` | Elasticsearch password for basic authentication (also supports legacy `PASSWORD`) | No |
| `ES_CA_CERT` | Path to custom CA certificate for Elasticsearch SSL/TLS (also supports legacy `CA_CERT`) | No |
| `ES_OAUTH_TOKEN_URL` | OAuth2 token endpoint. Setting it turns on OAuth2, which then takes precedence over the API key and basic auth. Must be `https://` (plain `http://` is accepted only for `localhost`). | No |
| `ES_OAUTH_CLIENT_ID` | OAuth2 client id. Required once `ES_OAUTH_TOKEN_URL` is set. | No |
| `ES_OAUTH_CLIENT_SECRET` | OAuth2 client secret. Required once `ES_OAUTH_TOKEN_URL` is set, unless the `_FILE` form is used. | No |
| `ES_OAUTH_CLIENT_SECRET_FILE` | Path to a file holding the secret, for a mounted Docker secret. Read and trimmed at startup. | No |
| `ES_OAUTH_SCOPE` | Scope to request, if the provider needs one. | No |
| `ES_OAUTH_AUDIENCE` | Audience to request. Auth0 needs it to issue a JWT; Keycloak and Azure AD use `ES_OAUTH_SCOPE` instead. | No |
| `ES_OAUTH_AUTH_STYLE` | `post` (default) sends the credentials in the form body; `basic` sends them in an HTTP Basic header. | No |
| `ES_REQUEST_TIMEOUT` | Per-request timeout in milliseconds. Default `30000` — raise it if aggregations over many indices time out. Must be a whole number of 1 or more. | No |
| `ES_MAX_RETRIES` | Retries per request. Default `3`; `0` disables them. Must be a whole number of 0 or more. | No |
| `ES_MAX_RESULT_BYTES` | Ceiling on one tool result. Default `32768`. Past it, detail is omitted and the result says so. Must be a whole number of 1 or more. | No |
| `ES_INSTANCE_LABEL` | Free-text name of this deployment, e.g. `production`. Shown as the server title, so several instances declared side by side are distinguishable. | No |
| `ES_ADMIN_TOOLS` | `true` to also expose the read-only diagnostic tools. Default off. | No |
| `ES_ALLOW_DESTRUCTIVE` | `true` to also expose the irreversible tools. Default off. | No |
| `ES_ECS_TOOLS` | `true` to also expose the ECS log search tools. Default off. | No |
| `ES_ECS_INDEX_PATTERN` | Index pattern the ECS log tools query, e.g. `logs-app-*`. **No default**: with `ES_ECS_TOOLS` on and this unset, the server refuses to start. | Only with `ES_ECS_TOOLS` |
| `ES_ESQL_TOOLS` | `true` to also expose the read-only ES|QL query tool. Default off. | No |

> [!WARNING]
> `ES_ADMIN_TOOLS`, `ES_ALLOW_DESTRUCTIVE`, `ES_ECS_TOOLS` and `ES_ESQL_TOOLS` have **no
> un-prefixed legacy alias**, unlike the connection variables above. That is deliberate: a
> bare `ADMIN_TOOLS` or `ALLOW_DESTRUCTIVE` in an environment is far too easy to set by
> accident for something that decides whether deletes are reachable.
>
> All four accept `true` or `1` (case-insensitive, trimmed); anything else, including an
> unset variable, means off.

> [!NOTE]
> `ES_USERNAME` and `ES_PASSWORD` are resolved **as a pair**, from whichever tier
> supplies both. Setting `ES_PASSWORD` alone no longer completes itself from the
> un-prefixed `USERNAME` — which on Windows is always set by the OS, so a
> forgotten `ES_USERNAME` sent the real cluster password under your Windows
> account name.

### OAuth2

Set `ES_OAUTH_TOKEN_URL`, `ES_OAUTH_CLIENT_ID` and `ES_OAUTH_CLIENT_SECRET` and
the server obtains a `client_credentials` token, renews it before it expires, and
sends it as `Authorization: Bearer …` on every request. It takes precedence over
`ES_API_KEY` and `ES_USERNAME`/`ES_PASSWORD`, and says so on stderr at startup if
those are still set — so you can see which identity is really talking to the
cluster.

**What it is for.** A cluster reached through a **gateway that validates the token**
and forwards the request. Point `ES_HOST` at the gateway.

Note that on 9.x this is no longer the only option, as it was under the 7.x target:
Elasticsearch has had a JWT realm since 8.2, so a 9.x cluster can be configured to
validate a third-party token itself. `ES_OAUTH_*` remains the answer when that
configuration is not yours to make, or when a gateway already terminates the token.

**Keep the secret out of the config file.** A project `.mcp.json` is checked into
version control, so reference the secret instead of pasting it:

```json
{
  "mcpServers": {
    "elasticsearch": {
      "command": "npx",
      "args": ["-y", "@agrica/elasticsearch9-mcp"],
      "env": {
        "ES_HOST": "https://es-gateway.internal",
        "ES_OAUTH_TOKEN_URL": "https://idp.internal/realms/data/protocol/openid-connect/token",
        "ES_OAUTH_CLIENT_ID": "mcp-elasticsearch",
        "ES_OAUTH_CLIENT_SECRET": "${ES_OAUTH_CLIENT_SECRET}",
        "ES_OAUTH_SCOPE": "es:read"
      }
    }
  }
}
```

`${VAR}` is expanded from your own environment. The alternatives are a
user-scoped server entry (`claude mcp add --scope local`, stored outside the
repository) or `ES_OAUTH_CLIENT_SECRET_FILE` pointing at a mounted file.

**Ask for the scope you can use.** Request the narrowest scope the deployment
actually needs — a wider one buys nothing and widens what the secret is worth if
it leaks. Note that "no `ES_ALLOW_DESTRUCTIVE`" does not mean read-only: the
always-on set writes documents and creates indices, so a read-only scope will
break those tools. When the gateway refuses a request for want of a scope, the
error names the one it asked for.

**When the cluster rejects the token, it is fetched again.** `expires_in` says
when your provider intends a token to die, not when it stops working — a
revocation or a rotated signing key leaves a cached token that every call then
carries until its nominal expiry. A 401 or 403 now drops the cached token and
the connection carrying it, so the next call obtains a fresh one. The failing
call still fails: this is not a retry, because a retry cannot conjure a missing
scope.

**`ES_OAUTH_TOKEN_URL` may not carry credentials.** `https://id:secret@idp/token`
is refused at startup. It parses, and `fetch` then refuses to build the request
with an error naming the whole URL — which would carry your client secret into
the calling model's context.

**A credential crossing the network in the clear is named at startup.** If any
authentication factor is configured and `ES_HOST` names a non-loopback `http://`
node, stderr says so: the bearer, key or password reaches the cluster
unencrypted on every call and is replayable by anyone on that path.

### Result size

A tool result is capped at 32 KB (`ES_MAX_RESULT_BYTES`). This matters on a
logging cluster: before the cap, one `list_shards` call over a year of daily
indices returned 385 KB — around 96 000 tokens — in a single answer, which is
more than most sessions can hold.

When a result is trimmed it says so, says how much went, and says how to ask a
smaller question. Three tools shape their answers around it:

* `list_indices` and `list_shards` return a readable summary; the same rows as
  text are behind `verbose`.
* `search` caps `size` at 100 per call and tells you the `from` to page with.
* `get_mappings` lists the fields first and the raw mapping second, so a
  thousand-field index still answers the question it was asked.

The cap is a cap on the **whole** result, the structured payload included. That
was not always true: the trim notice used to be written without being charged
against the budget, an over-large structured payload could take a result to
3.2x the ceiling, and a fragment bounded by lines rather than bytes doubled in
size on accented text. One thing the budget deliberately will not do is drop a
structured payload it cannot fit — the protocol rejects a successful result
that omits one when the tool declares an output schema — so it says so instead,
in the answer and on stderr.

Four tools — `list_indices`, `list_shards`, `get_index_settings` and
`get_mappings` — also return their answer as typed structured output, so a
client can read the rows instead of parsing the text. It is assembled from
whatever room the readable answer left, and reports `returned` against `total`
so a partial listing is visible as a number. `esql_query` is a **fifth**, behind
`ES_ESQL_TOOLS`: an ES|QL result is a typed table by construction, which is the
case that rule exists to reward, and its schema costs bytes only in a session
where the flag is on.

Run `pnpm run measure` against the built output to see the current figures for
your own configuration.

### Surface changes

Changes to tools already published in earlier releases, recorded together
because this is what a reader most needs told.

* **A capped hit count now says it is capped.** Elasticsearch stops counting
  matches at 10 000 by default and reports that in the response; `search`,
  `search_logs`, `error_summary` and `trace_request` read the number and printed
  it as a fact, so a window matching three million events answered
  "10000 matching events". They now answer "at least 10000", and the three ECS
  tools add a sentence pointing at `count` for an exact figure. Nothing changes
  below the ceiling. The worst case was `error_summary`, whose capped headline
  sat above bucket counts that are *not* capped — the result contradicted
  itself and said nothing about it.

* **`delete_by_query` refuses an alias covering several indices.** The wildcard
  guard reads the target string, and an alias contains no wildcard while
  reaching every index behind it — measured, three indices deleted through one
  alias name. It now asks the cluster what the name resolves to and names the
  indices in the refusal. A **data stream** is still allowed, because its older
  backing indices reject writes and "name one index instead" would be advice
  that does not work; the result says what it started against instead:
  `Deletion started on "logs-app" (a data stream over 4 backing indices)`.

* **`reindex` will not overwrite an existing document unless you ask.** It now
  sends `op_type: "create"` by default, so a colliding id is a version conflict
  in the task report rather than a silent replacement; pass `overwrite` for the
  old behaviour. It also refuses a script that touches `ctx` outside
  `ctx._source` — the reindex context exposes `ctx._index`, `ctx._id` and
  `ctx.op`, which together let a script write to, or delete from, any index on
  the cluster from a tool whose stated reach is two named indices.

* **`create_index_template` refuses an existing name unless you pass
  `overwrite`,** and passes your `template` object through whole. Writing a
  template replaces it rather than merging, so overwriting one silently dropped
  whatever keys the tool did not know about — `lifecycle` among them, which on a
  data-stream template is the retention policy.

* **An inverted or zero-width time window is refused** across all five ECS
  tools. `since: "2026-09-01"` with `until: "2026-08-01"` used to return zero
  events, and zero events reads as "nothing happened" rather than "your window
  was empty".

* **`trace_request` reports the whole trace's span,** not the span of the events
  it fetched. Capped at `limit` (200 by default), a 5 000-event trace used to
  report the latency of its opening moments under a heading that reads as the
  request's duration. Its service chain and level breakdown now say when they
  were truncated, and `log_histogram`'s per-bucket breakdown carries `+N other`
  so each row adds up.

* **`log_histogram` refuses an interval that would ask for millions of
  buckets** — every bucket in the window is materialised whether or not it holds
  an event, so `since: "3650d"` with `interval: "1s"` is 315 million of them.

* **`list_indices` names an unhealthy data stream in its headline**, by the
  logical name. Backing indices are hidden by default, so a red data stream used
  to reach the headline never.

* **`get_aliases` counts the indices that carry an alias**, not every index.
  **`list_shards`'s structured payload gains `listed`**, which is what
  `returned` and `omitted` are a fraction of — reported against `total`, a
  healthy cluster read `total: 2190, returned: 0`.

Four earlier changes, kept here because they are still what a returning reader
asks about:

* **`bulk` now refuses an `idField` that does not hold a string or a number.**
  It used to coerce with `String(...)`, so a field holding an object — a
  composite key, which is what you reach for when no single field is the id —
  gave **every** document the id `"[object Object]"`. They overwrote one
  another: a 1000-document batch left one document on the cluster, and the tool
  reported 1000 successful imports, because each individual write really did
  succeed. If you relied on that call "succeeding", it was losing your data; it
  now returns an error naming the document and the field. A numeric id still
  works, and omitting `idField` still lets Elasticsearch generate ids.

* **Eight tools now trim a large answer instead of returning all of it.**
  `get_document`, `get_aliases`, `get_index_template`, `elasticsearch_health`
  and `create_mapping`, plus `list_tasks`, `explain_allocation` and `get_task`
  behind `ES_ADMIN_TOOLS`, went through the same output budget the rest of the
  server already used. They were unbounded: a 2 MB document came back as
  2 000 125 bytes — about 500 000 tokens — in one result, and
  `elasticsearch_health` with `includeIndices` came to 52 417 over a year of
  daily indices. Each now caps at `ES_MAX_RESULT_BYTES` (32 KiB by default) and
  says so with a `[Result budget: …]` notice when something was cut.

  Two details a consumer will notice. **The count moved into the summary**, so
  it survives the trim: `get_aliases` opens with "5000 indices carry an alias"
  and `get_index_template` with "500 index templates", which is what lets a
  shortened list be told from a complete one. And `get_index_template` no
  longer returns one fragment per template — the templates arrive in chunks,
  and `elasticsearch_health` additionally names the not-green indices up front,
  so the line that says what is broken cannot be the line the budget drops.

* **`list_indices` no longer lists backing indices by default.** It now also
  calls `indices.getDataStream`, so a data stream appears as an entry in its
  own right — by the logical name that `search`, `count`, `get_mappings`,
  `get_index_settings` and `field_caps` can all be pointed at, and that
  `_cat/indices` never reports. Its backing indices (`.ds-name-2026.09.03-000001`)
  fold behind `verbose`: a year of daily logs is 365 of them, and listing them
  by default would bury the one useful new line in 365 unqueryable ones.
* **`top_values` answers on an analysed field instead of refusing it.** It now
  runs an ES|QL `STATS` query rather than a `terms` aggregation, and ES|QL
  aggregates `text`, `match_only_text`, and a `keyword` with
  `doc_values: false` — all three of which the query DSL refused, which is what
  the old "analysed text" refusal message was translating. There is no longer
  an error to translate, so in its place the tool warns when nearly every event
  has its own value (cardinality, not the mapping, is the test): verified on a
  live cluster, a field with 2 distinct values across 40 events reports
  categories silently, while one with 40 distinct across 40 carries the
  warning and still answers.
* **`top_values` now fails loudly on an `ES_ECS_INDEX_PATTERN` that matches
  nothing**, where the other four ECS tools answer "nothing found". Measured on
  9.1.0: an ES|QL `FROM` over a wildcard resolving to no index is an error
  (`Unknown index`), while a `search` over the same pattern returns an empty
  result. So with a mis-set or momentarily-empty pattern `top_values` returns
  `Error:` and `search_logs`, `log_histogram`, `error_summary` and
  `trace_request` still report zero events. The loud failure is the better
  outcome — a misconfiguration should not read as an empty cluster — but one
  tool of five behaving differently is worth knowing when you hit it.

### Labelling several instances

Most setups declare this server more than once — one entry per cluster. The
entries are otherwise identical, so a client shows two servers with the same
name and nothing to tell them apart. `ES_INSTANCE_LABEL` becomes the server's
display title, and it is the natural place to say which environment an entry
reaches:

```json
{
  "mcpServers": {
    "es7-prod": {
      "command": "npx",
      "args": ["-y", "@agrica/elasticsearch9-mcp"],
      "env": {
        "ES_HOST": "https://es-prod:9200",
        "ES_API_KEY": "prod-key",
        "ES_INSTANCE_LABEL": "production",
        "ES_ADMIN_TOOLS": "true"
      }
    },
    "es7-staging": {
      "command": "npx",
      "args": ["-y", "@agrica/elasticsearch9-mcp"],
      "env": {
        "ES_HOST": "https://es-staging:9200",
        "ES_API_KEY": "staging-key",
        "ES_INSTANCE_LABEL": "staging",
        "ES_ADMIN_TOOLS": "true",
        "ES_ALLOW_DESTRUCTIVE": "true"
      }
    }
  }
}
```

That pair is the intended shape: **diagnostics on both, deletes only on
staging.** Production keeps the tools that explain an unhealthy index and never
exposes one that can remove data — the model cannot call what was never
registered.

The label is also printed to stderr at startup, which is where to look when a
client reports a connection but you cannot tell which cluster answered.

### Multiple URLs Configuration

You can configure multiple Elasticsearch nodes for high availability and load balancing:

```json
{
  "mcpServers": {
    "elasticsearch9-mcp": {
      "command": "npx",
      "args": [
        "-y",
        "@agrica/elasticsearch9-mcp"
      ],
      "env": {
        "ES_HOST": "https://es-node1:9200,https://es-node2:9200,https://es-node3:9200",
        "ES_API_KEY": "your-api-key"
      }
    }
  }
}
```

The client will automatically handle failover and load balancing between the configured nodes.

## Running with Docker

Each release publishes a multi-arch image (`linux/amd64`, `linux/arm64`) to the
GitHub Container Registry:

```bash
docker pull ghcr.io/agrica/elasticsearch9-mcp:latest
```

The server speaks stdio, so the container needs an interactive stdin and no
published port. In an MCP client:

```json
{
  "mcpServers": {
    "elasticsearch9-mcp": {
      "command": "docker",
      "args": [
        "run", "--rm", "-i",
        "-e", "ES_HOST",
        "-e", "ES_API_KEY",
        "ghcr.io/agrica/elasticsearch9-mcp:latest"
      ],
      "env": {
        "ES_HOST": "your-elasticsearch-host",
        "ES_API_KEY": "your-api-key"
      }
    }
  }
}
```

> [!NOTE]
> Like the npm package, the image lives in GitHub Packages: pulling it requires a
> token with the `read:packages` scope, even though the repository is public.

The image needs no port published and no volume: it speaks stdio, and the MCP
client owns its stdin and stdout.

Every tool gate defaults to off in the image, which removes the deletes and the
diagnostics. It does **not** leave a read-only server — see the note at the top
of [Feature Overview](#feature-overview). Before each release the image is
checked the way CI checks it: no credential-shaped `ENV` carrying a value, and
an MCP handshake answered with the expected tool list. A tag push does not run
CI, so those checks live in the release workflow too rather than being assumed.

## Example Queries

> [!TIP]
> Here are some natural language queries you can try with your MCP Client.

#### Cluster Management
* "What is the health status of my Elasticsearch cluster?"
* "How many active nodes are in my cluster?"

#### Index Operations
* "What indices do I have in my Elasticsearch cluster?"
* "Create a new index called 'users' with 3 shards and 1 replica."
* "Reindex data from 'old_index' to 'new_index'."

#### Mapping Management
* "Show me the field mappings for the 'products' index."
* "Add a keyword type field called 'tags' to the 'products' index."

#### Search & Data Operations
* "Find all orders over $500 from last month."
* "Which products received the most 5-star reviews?"
* "Bulk import these customer records into the 'customers' index."

#### Template Management
* "Create an index template for logs with pattern 'logs-*'."
* "Show me all my index templates."

#### Diagnostics (needs `ES_ADMIN_TOOLS=true`)
* "The 'logs-2026' index is yellow — why are its shards unassigned?"
* "Is any node close to a disk watermark?"
* "Is the cluster rejecting writes, or spending its time in garbage collection?"
* "Which of my indices is the largest, and how much of it is deleted documents?"
* "Has anyone disabled shard allocation on this cluster?"
* "Is a reindex still running?"

#### ECS logs (needs `ES_ECS_TOOLS=true`)
* "What errors has the billing service logged in the last hour?"
* "When did the 5xx spike start, and is it still going?"
* "Which hosts are producing these timeouts?"
* "What log levels does this cluster actually index?"
* "Follow request aowQJmtrwvjJOWI3TyL_SAAAAA4 — which service did it fail in?"
* "How many errors on the billing service in acceptance, not counting the other environments?"

#### Destructive (needs `ES_ALLOW_DESTRUCTIVE=true`)
* "Delete the 'smoke-test-source' index."
* "Remove every document older than 2024 from 'logs-archive'."

## Troubleshooting

| Symptom | Cause |
|---|---|
| `npm error code E401` on install or `npx` | No GitHub Packages token in your user-level `~/.npmrc`. See [Authenticate to GitHub Packages](#authenticate-to-github-packages-once). |
| `Server error: ... invalid url` at startup | `ES_HOST` is unset or malformed. It is validated at startup on purpose, rather than failing later on the first query. |
| `Server error: ... ES_OAUTH_CLIENT_SECRET ... is required` | An `ES_OAUTH_*` variable is set but the block is incomplete. A half-configured factor is refused rather than falling back to another identity. |
| `Error: Authentication failed before any request was sent: …` on every tool | The token endpoint could not be reached, or refused the credentials. The message carries the provider's own `error` field. Nothing was sent to the cluster. |
| `Error: … error="insufficient_scope", and asks for scope "…"` | The gateway wants a scope the token does not carry. Add it to `ES_OAUTH_SCOPE`. |
| The client connects, but a diagnostic or delete tool is missing | That set is gated. Set `ES_ADMIN_TOOLS=true` or `ES_ALLOW_DESTRUCTIVE=true` and restart the client. |
| `Server error: ... ES_ECS_INDEX_PATTERN is required` | `ES_ECS_TOOLS` is on with no pattern. There is deliberately no default — set it to the pattern holding your ECS logs. |
| Every tool times out, and `ES_HOST` carries a path prefix such as `https://host/es/` | A reverse proxy that maps only some request paths under the prefix will time out on the rest. Map the whole prefix through to the cluster, and check the proxy's own logs for the paths it rejected. |
| `search_logs` returns nothing, with no error | A keyword filter did not match the indexed spelling. `service.name`, `log.level` and the rest are exact and case-sensitive; run `top_values` on the field to see the real values. |
| `top_values` warns that a field looks like free text or an identifier | It still answers — it no longer refuses an analysed field (see [Surface changes](#surface-changes)) — but nearly every event has its own value, so the values are individual rather than groups. Ask `field_caps` which fields the pattern reports as aggregatable if you wanted a category instead. |
| `Refusing to act on the pattern "logs-*"` | Working as intended: destructive tools take one concrete index name, never a pattern, even with the flag on. |
| A connection error mentioning the product check | The cluster is 7.x, or unreachable. The 9.x client requires the `x-elastic-product` response header, which a 7.x server does not send. This build talks to 8.x and 9.x only. |

Found a bug or want a tool that is missing? Open an issue on the GitHub
repository. To work on the code, start from
[CONTRIBUTING.md](CONTRIBUTING.md).
