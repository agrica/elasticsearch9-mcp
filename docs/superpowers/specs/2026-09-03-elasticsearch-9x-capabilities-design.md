# Using what Elasticsearch 9.x actually offers

**Date:** 2026-09-03
**Status:** design approved, not implemented
**Follows:** `2026-09-03-elasticsearch-9x-migration-design.md`, which ported this
server to the 9.x client and deliberately excluded every new capability so that
a failing test still said which change broke it. This spec picks up the
follow-up it named.

## Scope, as the four answers fixed it

| Question | Answer | Consequence |
|---|---|---|
| Licence of the target clusters | **basic** | The whole semantic family is out. Not deprioritised — refused by the cluster. |
| Which capability first | **ES\|QL** | One new tool, plus the internal moves it makes worthwhile. |
| Are production logs in data streams | **both, or unknown** | The design must work either way, without the calling model knowing which. |
| New tools only, or existing internals too | **internals too** | Accepted, and narrowed by measurement rather than by preference. |

The fourth answer went against the migration spec's own advice — "adding them
here would have mixed a port with a feature so that a failing test no longer
told you which". That is the operator's call and it stands; what follows manages
the risk instead of re-arguing it, by moving one tool's internals rather than
three and by keeping every rendered contract byte-identical under the existing
fixtures.

## Verified facts

Every row was measured on a live 9.1.0 container on a **basic** licence, not
read from documentation. Where a claim decided a design choice, the measurement
is quoted again in the section that uses it.

| Fact | Measurement |
|---|---|
| ES\|QL under basic | `available=true enabled=true` in `_xpack?categories=features` |
| Inference / ML under basic | `ml available=false`; `POST _inference/...` answers `security_exception: current license is non-compliant for [inference]` |
| ES\|QL command vocabulary | 17 commands, none of which writes. The parser error for an invented command enumerates them: `change_point, enrich, completion, dissect, eval, grok, limit, sample, sort, stats, where, fork, lookup, mv_expand, drop, keep, rename` |
| `_cat/indices` on a data stream | Reports `.ds-probe-ds-app-2026.09.03-000001` only. The logical name never appears, with or without a matching pattern. |
| ES\|QL reading a data stream | `FROM probe-ds-app` resolves the logical name and answers |
| Response size, 4 rows | ES\|QL 204 bytes, `search`+`aggs` 373 — 45% less |
| Response size, 100 rows | ES\|QL 1 961 bytes, `search`+`aggs` 3 854 — **49% less** |
| Scaling shape | ES\|QL is columnar: types are named once in `columns`, and a row carries values only. `terms` repeats `key` and `doc_count` per bucket. |
| Unknown column | `line 1:43: Unknown column [log.levl]` — position and name |
| Unknown index | `line 1:1: Unknown index [nexiste-pas]` |
| Full text in ES\|QL | `WHERE message : "payload"` and `MATCH(message, "payload")` both work |
| Highlighting in ES\|QL | Rejected: `[esql/query] unknown field [highlight]` |
| Implicit row limit | 1 500 documents, no `LIMIT` clause: **1 000 rows returned with `is_partial: false`** |
| Row ceilings | `esql.query.result_truncation_default_size = 1000`, `esql.query.result_truncation_max_size = 10000` |
| Empty buckets | `date_histogram` with `min_doc_count: 0` gives `10:00=2 11:00=0 12:00=0 13:00=2`; ES\|QL `DATE_TRUNC` plus `STATS` gives `10:00=2 13:00=2` |
| Nulls in a grouping | `terms` drops them silently; ES\|QL `STATS ... BY lvl` keeps a `(null)` row natively |
| Per-group document sample | `VALUES(msg)` works, and returns **every** value of the group: `[2,["boom un","boom deux"],"ERROR"]` |
| `index.mode: logsdb` | Accepted, and reads back as `logsdb` |
| Data streams under basic | `available=true` |

Two of these rows carry the design.

**The vocabulary is entirely read-only.** Measured rather than assumed, and it is
what puts an ES|QL tool outside the destructive gate. It also means the async
precedent does not transfer — see below.

**Highlighting is impossible in ES|QL.** That draws the boundary of the internal
moves by itself: `search` and its automatic highlighting, with the four rules
`src/tools/search.ts` and `src/tools/mappingFields.ts` earned the hard way,
cannot move.

A third row inverts a hazard this repository is built around, and is worth
naming for that reason. An aggregation on a misspelt field returns zero buckets
and no message — the silence `src/tools/ecs/fields.ts` exists to prevent, where a
calling model reads "there is nothing" and answers confidently from an empty
result. ES|QL answers `Unknown column [log.levl]` with a character position, so
the model corrects itself. For a server whose whole job is to be called by a
model, that is a larger win than the byte count.

## Deliberately excluded

- **The semantic family** — `semantic_text`, ELSER, `text_similarity_reranker`,
  inference-backed `knn`. Refused by a basic licence, measured above. Note that
  `retriever` itself is accepted and `dense_vector` is a basic feature, so
  pre-computed vectors would work; generating them on the cluster does not.
  Revisit only if a target cluster gains a platinum licence.
- **`enrich` and `transform`** — available under basic, but neither answers a
  question a read-only MCP caller asks. Adding them would be capability for its
  own sake.
- **Query rules, synonyms, search applications, behavioural analytics** —
  relevance engineering. A different product from this one.
- **Async ES|QL** — excluded with a reason below, not by omission.
- **LogsDB as a tool set.** `index.mode` is worth reporting where an index is
  already being described; it is not worth a tool. Folded into the follow-ups.

## Section 1: the ES|QL tool set

### One tool, `esql_query`, synchronous

The repository's async precedent is `reindex` and `delete_by_query`, and it does
not transfer. Both went async because they are **destructive**: run
synchronously they blocked past the request timeout and reported
`Error: Request timed out` while the cluster carried on deleting — telling the
model a destructive operation had failed while it was succeeding. ES|QL writes
nothing, so a timeout is only a timeout. Cancellation already works:
`withCancellation` merges `{ signal }` into the options argument of every call,
and `esql.query(params, options)` takes options like any other API.

Async would also cost three tools rather than one. `esql.asyncQuery` returns an
id that **`get_task` cannot read** — it needs `esql.asyncQueryGet` — plus
`keep_alive` lifetime management and `esql.asyncQueryDelete`. That is a lot of
surface for a capability nobody has asked for. It stays a follow-up.

### Input schema: two fields

- `query` (required string) — the ES|QL query.
- `params` (optional array) — values for the `?` placeholders.

`params` is not a convenience. The client's own type says why it exists: "To
avoid any attempts of hacking or code injection, extract the values in a
separate list of parameters." Without it the calling model concatenates values
into the query string, which is the same class of mistake in a different
language.

`filter` is **not** exposed, though `EsqlQueryRequest` accepts a
`QueryDslQueryContainer` there. It duplicates what `WHERE` already does inside
the language, and a second way to say the same thing costs schema bytes in every
session that enables the flag.

There is no `verbose`. In `list_shards` the rows are optional detail; here the
rows are the answer.

### Output

A summary fragment, then the table as aligned rows chunked **25 to a fragment**,
on the `log_histogram` pattern and for its reason: one fragment per row makes the
fragment envelopes the payload, and one fragment for everything gets dropped
whole by the budget.

Two cell shapes need deciding up front, because ES|QL produces both and a
renderer that assumes scalars would print `[object Object]` at the first one:

- **A cell can be multi-valued.** `VALUES(msg)` returned
  `["boom un","boom deux"]` in a single cell, and any multi-valued source field
  does the same without an aggregation. Render these joined by `, ` in the text,
  and keep the array as-is in `structuredContent` — the whole point of the
  structured half is that a parser does not have to undo a display decision.
- **A cell can be `null`,** and that is meaningful rather than missing: it is
  exactly the grouping bucket the DSL would have dropped in silence. Render it
  as a distinct marker, not as an empty string, or the ES|QL advantage this
  design leans on becomes invisible in the output.

Column alignment is computed over the rows that actually survive the budget, not
over all of them, so a trimmed table stays aligned instead of carrying the
column widths of rows the caller never sees.

`esql_query` declares an `outputSchema` and returns `structuredContent`, making
it the **fifth**, against a rule that says four:

> Four rather than twenty-six, because a schema is paid for in every session's
> `tools/list` and earns it only where a caller would otherwise parse prose.

An ES|QL result is a typed table — `columns: [{name, type}]` and `values` — so a
caller parsing prose is precisely the outcome to avoid, and the shape is stable
in a way `search` hits are not. The cost is also paid only when `ES_ESQL_TOOLS`
is on. Shape:

```
{ columns: [{ name, type }], rows, total, returned, omitted }
```

The budget rule holds unchanged: the text is assembled first, and
`structured: (room) => ...` gets what is left, through `fitRecords`.

### Two silences to break

This is the load-bearing part of the tool.

**The implicit 1 000-row cap.** Measured: 1 500 documents, no `LIMIT` clause,
1 000 rows returned, `is_partial: false`. ES|QL truncates and declares itself
complete. A model handed 1 000 rows with no notice concludes there are 1 000
matching documents. So when the row count equals
`result_truncation_default_size` and the query carries no explicit `LIMIT`, the
summary must say this is ES|QL's own cap rather than the end of the data, and
name the two ways out — an explicit `LIMIT` up to 10 000, or a `STATS` that
aggregates instead of listing. Detecting "no explicit `LIMIT`" is a
case-insensitive search for a `limit` token in the query string; a false positive
there only suppresses the warning on a query that already carries a `LIMIT`,
which is the harmless direction.

**`is_partial`.** Shard failures yield partial results, and
`esql.query.allow_partial_results` defaults to `true` on this cluster, so the
partial case is the *default* behaviour rather than an opt-in. The field is
declared on `EsqlEsqlResult`; it must reach the summary.

### Gating

A new flag, `ES_ESQL_TOOLS`, accepted as `true` or `1` (case-insensitive,
trimmed), applied at registration like the other three, and with **no
un-prefixed fallback** for the `USERNAME` reason.

The counter-argument deserves recording, because it is the one that placed
`field_caps`: that tool went into the always-on data set because `get_mappings`
was already there and separating them would have been incoherent. The same could
be argued for `esql_query` beside `search`. The flag wins because the tool costs
real schema bytes in every session and assumes the caller knows a query language
— a deployment that does not want it should not pay for it. Being read-only, it
is safe to enable in production, like the diagnostic set.

### A typing trap for whoever implements this

The real response carries `documents_found` and `values_loaded`. Neither is
declared on `EsqlEsqlResult`, which has `took`, `is_partial`, `all_columns`,
`columns`, `values`, `_clusters` and `profile`. This is the mirror of the
`list_indices` lesson, where the camelCase aliases existed in the type and were
`undefined` at runtime: here the fields are real at runtime and absent from the
type. **Do not read them.** `took` and the row count are declared and answer the
same question.

Derive the request type as
`Omit<estypes.EsqlQueryRequest, "body" | "querystring">`, per the repository
rule, and never touch `body` — its every known field is typed `never`, which is
what keeps `tsc` able to catch a mis-nested request.

### What the description must say

Five claims, each measured, each of which a caller gets wrong otherwise:

- it is **read-only** — no command in the language writes;
- `FROM` accepts an index, a wildcard, an alias **and a data stream by its
  logical name**, the last being the thing `list_indices` cannot show;
- there is **no highlighting**;
- without an explicit `LIMIT` the result stops at **1 000 rows** and reports
  itself complete;
- `COMPLETION` needs an inference endpoint and **fails on a basic licence**.

Do not restate what the name says, and do not prefix a field description with
"Optional".

## Section 2: moving internals, narrowed by measurement

The approved intent was to move the three aggregation-shaped ECS tools. Reading
their code and measuring the ES|QL equivalents cut that to one.

### `top_values` moves, and gains

- ES|QL keeps nulls natively, so the `missing: "(missing)"` parameter and the
  reasoning behind it disappear rather than being ported.
- The grand total, each value's count and its share come out of one pass.
- What the tool *returns* is bounded by `MAX_TOP_VALUES` (100), so the rendered
  answer is never near a row ceiling.

Two things must be rebuilt rather than carried across:

- **`sum_other_doc_count` has no ES|QL equivalent.** After
  `SORT n DESC | LIMIT n` there is no residual. Recover it by aggregating
  without a `LIMIT` and computing both the top slice and the residual client
  side.

  Note carefully that this is where the row ceiling *does* apply, even though
  the returned answer is capped at 100: the intermediate result carries one row
  per **distinct value of the field**, not per returned value. On a
  high-cardinality field — `host.name` across a large fleet, `url.path`,
  `trace.id` — that exceeds the 1 000 implicit cap and can reach the 10 000
  hard one, and a truncated intermediate makes the residual wrong rather than
  missing. So the implementation must pass an explicit `LIMIT 10000`, compare
  the row count against it, and when they are equal report the residual as a
  floor ("at least N events fall outside the top 100") instead of a figure it
  cannot stand behind. The "no silent caps" rule is not negotiable here — the
  current tool already warns, and the replacement must warn at least as
  precisely.
- **`isTextFieldRefusal` recognises three DSL strings** — `Fielddata is
  disabled`, `Text fields are not optimised`, `fielddata=true`. An ES|QL failure
  on an analysed field says none of them. That translation is one of the most
  useful things the tool does, so it needs an ES|QL counterpart written against
  a real error rather than a guessed one.

The exported signature, the rendered lines and the hint stay identical. The
existing tests are the contract.

### `error_summary` is deferred

It would gain the same native null handling, which would delete the `NO_TYPE`
machinery outright, and `MIN`/`MAX` per group are straightforward. But its
sample message comes from `top_hits` with `size: 1`, and the ES|QL equivalent is
`VALUES(msg)`, which returned **every** value of the group in the measurement
above. On a group of a million events that is the difference between a sample and
an incident. Not now.

### `log_histogram` is ruled out

Two independent blockers, both measured.

**ES|QL drops empty buckets.** The tool's own comment says why they are there:
"Empty buckets are kept (`min_doc_count: 0`) because a gap is an answer: 'it
stopped at 09:40' is usually what the caller is after, and a histogram that
skipped its zeros would read as continuous." Synthesising the gaps client side is
possible — the interval and the window are both known — but it rebuilds in
TypeScript what the DSL does correctly today.

**The 10 000-row ceiling is four times under the tool's documented worst case**
of 43 200 buckets, for a 1-minute interval over 30 days. The danger is not the
trimmed detail, which the output budget already handles: `total`, `peak` and
"first activity / last activity" are computed across *all* buckets, so a
truncated result would make the summary line silently wrong. A wrong summary is
worse than a trimmed list, which is the principle the whole output budget rests
on.

## Section 3: data streams

The measurement narrows this far more than expected. Given the logical name
`probe-ds-app`:

| Tool | Result |
|---|---|
| `search`, `count`, `get_mappings`, `get_index_settings`, `field_caps` | **Work.** Elasticsearch resolves the name; `search` returned all three documents. |
| `list_indices`, `list_shards` | **Wrong.** They report `.ds-probe-ds-app-2026.09.03-000001` and never the logical name. |

So there is nothing to change on the query side, and therefore **nothing to
change for the ECS tool set**: `ES_ECS_INDEX_PATTERN` pointed at a data stream
already works, because everything there goes through `search`. That answers the
"both, or unknown" case without a line of code.

The defect is confined to the two **listing** tools, and it matters in its own
way: a model exploring the cluster cannot discover that `probe-ds-app` exists or
that it can be queried. It sees an internal name carrying a date and a
generation number, which it has no reason to believe is usable.

### The change

`list_indices` additionally calls `indices.getDataStream({ name: pattern })` —
which returns the name, status, generation, backing index count and template —
and reports each data stream as a first-class entry.

**Backing indices fold behind `verbose`.** This is a surface change to a tool
already published in 0.5.0, and it is deliberate: a year of daily logs is 365
`.ds-` entries, and they are what fills the budget today. Without the fold the
fix makes the problem worse, adding one useful line in the middle of 365 useless
ones. It is also consistent with what `verbose` already means here — "give me
the rows".

Consequences to carry through: `list_indices` declares an `outputSchema`, so the
structured payload grows a data-stream section and `test/outputSchemas.test.ts`
must parse the new shape; and the `test/outputScale.test.ts` ceilings shift,
since the default answer gets smaller.

`list_shards` is **not** changed. A shard belongs to a backing index physically,
so the backing index is the right unit there. It names no data stream at all:
its summary line is a count (`N shards, M not STARTED`) and names no index
either. Passing a data stream's logical name still works, because `_cat/shards`
resolves it — measured on 9.1.0 — but every row comes back named by its backing
index. (An earlier draft of this section claimed the data stream was "named in
the summary line"; that was never true of this tool, and it reached `CLAUDE.md`
before the review caught it.)

The extra `getDataStream` call costs one round trip on every `list_indices`
invocation, and answers with an empty list on a cluster that has no data
streams. That is the accepted price of the tool not lying.

## Surface changes

Recorded together, because this repository treats them as the thing a reader most
needs told:

1. **`list_indices` no longer lists backing indices by default.** They return
   under `verbose`. Data streams appear as entries in their own right, in both
   the text and the structured payload.
2. **`top_values` keeps its rendered contract**, but its engine changes and its
   analysed-field refusal message is rewritten against an ES|QL error.
3. **A fifth `outputSchema`** exists, on `esql_query`, paid for only when
   `ES_ESQL_TOOLS` is set.

No tool is renamed, none loses an argument, and the default `tools/list` grows by
nothing — the new tool is gated.

## Testing

- **Mock routes.** `/_query` is a static route, so the `find-my-way` 9 constraint
  that a wildcard must be a route's last character does not bite there. It will
  bite on data-stream routes: register `/_data_stream/*` as a prefix wildcard,
  never `/_data_stream/probe-*/_stats`.
- **Failure paths must use `failEveryRoute(mock)`**, not an unregistered route:
  the mock answers an unknown route with 404, and 404 is a tolerated status in
  parts of this codebase.
- **Do not import `errors` from `@elastic/elasticsearch` in test support.** The
  ESM and CommonJS entry points are separate module instances under vitest, and
  the mock compares `payload instanceof ResponseError` against the class it
  `require`d — an ESM-built error is serialised as a **200 response body**, so a
  failure-path test would silently assert against a success. `mockClient.ts`
  already takes it through `createRequire`; leave that alone.
- **New-tool checklist**, all of which `CLAUDE.md` already requires:
  `src/tools/esql.ts`; the re-export block in `src/server.ts`; a new
  `src/register/esqlTools.ts`; the `TOOLS` table in
  `test/toolContract.test.ts`; a new `ESQL_TOOLS` list in `test/server.test.ts`,
  whose gating tests compare the lists against `tools/list` exactly; a check in
  `scripts/smoke.mjs`; the fifth schema in `src/register/outputSchemas.ts`.
- **`test/outputScale.test.ts`** gains a ceiling for a wide ES|QL table. A
  measured starting point: 1 000 single-column rows are 6 016 bytes of raw
  response, so the 32 KiB budget is reached by roughly a five-column table at
  the implicit cap — exactly the case the chunked fragments and the trim
  announcement exist for.
- **Docs to keep in step**: `README.md`, `smithery.yaml` (a camelCase key for
  `ES_ESQL_TOOLS`), the `Dockerfile` env defaults, and `CLAUDE.md`'s tool-set
  table and configuration section.
- **`scripts/measure-output.mjs`** should cover the new flag. The
  `ES_ECS_TOOLS` figure in `CLAUDE.md` is still measured by hand, and this would
  add a second one; doing it here retires an existing follow-up instead of
  doubling it.

### Reproducing the fixtures

The data stream these measurements used, on a throwaway 9.1.0 container:

```
PUT _index_template/probe-ds-tpl
{ "index_patterns": ["probe-ds-*"], "data_stream": {},
  "template": { "mappings": { "properties": {
    "@timestamp": {"type":"date"},
    "log":     {"properties": {"level": {"type":"keyword"}}},
    "service": {"properties": {"name":  {"type":"keyword"}}},
    "message": {"type":"match_only_text"} }}}}

POST probe-ds-app/_doc?refresh=true
{ "@timestamp": "2026-09-03T10:00:00Z", "log": {"level": "ERROR"},
  "service": {"name": "checkout"}, "message": "probe ERROR event" }
```

ES 9 ships a built-in `logs` template that creates data streams only, so a plain
index cannot be created under `logs-*`. That is why these fixtures use
`probe-ds-*`.

## Still not verified

- **ES|QL against a data stream of real size.** Everything above was measured on
  fixtures of a few thousand documents at most. The 1 000-row cap and the 10 000
  ceiling are cluster settings and will behave identically, but query *latency* —
  which is what would justify the async follow-up — is unmeasured.
- **The ES|QL error for aggregating an analysed field**, which `top_values` needs
  in order to translate it. Provoke it on a real cluster before writing the
  replacement for `isTextFieldRefusal`; guessing the string is how the current
  one would have been wrong.
- **`VALUES()` behaviour past its limit.** The deferral of `error_summary` rests
  on the measured fact that it collects every value, not on a measured failure
  at scale.
- **Cross-cluster ES|QL** (`include_ccs_metadata`, `_clusters`). Out of scope,
  and untested.

## Follow-ups this design deliberately leaves open

- **Async ES|QL**, if a real query is ever slow enough to need it: three tools,
  `esql.asyncQuery`, `asyncQueryGet` and `asyncQueryDelete`, and `get_task`
  cannot serve them.
- **`error_summary` on ES|QL**, once there is a bounded way to take one sample
  document per group.
- **`index.mode` in the diagnostic output**, so an operator can see that an index
  is `logsdb` or `time_series`. Small, real, and not worth a tool.
- **The semantic family**, if a target cluster ever carries a licence that
  permits inference.
