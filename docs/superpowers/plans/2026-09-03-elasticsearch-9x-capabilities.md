# Elasticsearch 9.x capabilities — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Expose ES|QL as a gated tool, move `top_values` onto it, and make `list_indices` report data streams by their logical name.

**Architecture:** Three independent changes over the existing three-layer shape. A new tool set (`src/tools/esql.ts` + `src/register/esqlTools.ts`) behind `ES_ESQL_TOOLS`, following the pattern of the three existing gated sets. `top_values` keeps its exported signature and rendered lines but swaps its engine, carrying its twelve existing filters across as Query DSL through `EsqlQueryRequest.filter` rather than translating them. `list_indices` gains a second round trip to `indices.getDataStream` and folds backing indices behind `verbose`.

**Tech Stack:** TypeScript 5/7 with `tsc --strict`, `@elastic/elasticsearch` 9.5.1, `@modelcontextprotocol/sdk` (`registerTool`), zod 4, vitest 4 with `@elastic/elasticsearch-mock` 2.x, pnpm 11.22.0, Node 24.19.0.

**Spec:** `docs/superpowers/specs/2026-09-03-elasticsearch-9x-capabilities-design.md`

## Global Constraints

- **pnpm only.** `pnpm install`, `pnpm test`, `pnpm run typecheck`, `pnpm run build`. Never npm — it writes a second lockfile and a flat tree nothing was tested against.
- **Node 24.19.0** (`.nvmrc`). `nvm use` first.
- **`.js` extensions are mandatory on every relative import** (`./tools/esql.js`), because `module`/`moduleResolution` are `Node16` with `"type": "module"`.
- **English throughout** — code, comments, user-facing strings, commit messages.
- **Tools never throw.** Every tool function returns `Promise<ToolResult>`; failures come back as a `text` fragment beginning `Error:` with `isError: true`, via `toolError(context, error)` or `toolRefusal(message)` from `src/toolResult.js`.
- **Never write to stdout.** Diagnostics go to `console.error`; stdout carries the MCP protocol.
- **Never use the `body` escape hatch.** Requests take top-level fields; responses are unwrapped. Derive request types as `Omit<estypes.XRequest, "body" | "querystring">`.
- **`noUncheckedIndexedAccess` is on**, so `row[0]` is `T | undefined` and needs a `??` or a guard. `noUnusedLocals` and `noUnusedParameters` are on too: a deleted function's leftover import fails the build.
- **`exactOptionalPropertyTypes` is off.** Do not turn it on.
- **zod 4**: a record needs a key schema — `z.record(z.string(), z.any())`, never `z.record(z.any())`.
- **Gating happens at registration, never inside a handler.** A tool that is not registered is absent from `tools/list` and costs the caller nothing.
- **Feature flags take no un-prefixed fallback.** `readFlag(process.env.ES_ESQL_TOOLS)` only; an ambient `ESQL_TOOLS` must not decide this server's surface.
- **Row limits, measured on 9.1.0:** `esql.query.result_truncation_default_size = 1000` (the implicit cap, applied with no `LIMIT` clause and reported as `is_partial: false`), `esql.query.result_truncation_max_size = 10000` (the ceiling an explicit `LIMIT` buys).
- **vitest does not type-check.** `pnpm run typecheck` (which uses `tsconfig.test.json` and so covers `test/**` and `src/**`) is a separate gate and must pass.

---

### Task 1: The `ES_ESQL_TOOLS` flag

**Files:**
- Modify: `src/config/schema.ts` (add to `ConfigSchema` after `ecsIndexPattern`, ~line 137; add to `loadConfigFromEnv` after `ecsIndexPattern`, ~line 379)
- Modify: `Dockerfile:111` (after the `ES_ECS_INDEX_PATTERN` block)
- Modify: `smithery.yaml` (three places: `configSchema.properties`, the `env` object in `commandFunction`, `exampleConfig`)
- Test: `test/config.test.ts`

**Interfaces:**
- Consumes: `readFlag(value: string | undefined): boolean`, already in `src/config/schema.ts`
- Produces: `ElasticsearchConfig.esqlTools: boolean`, defaulting to `false`. Tasks 3 and 6 read it as `validated.esqlTools`.

- [ ] **Step 1: Add the environment keys to the test file's cleanup list**

In `test/config.test.ts`, the `KEYS` array (~line 170-187) is what `beforeEach` clears and `afterEach` restores. A test that sets a variable not in this list leaks into every later test. Add both names — the un-prefixed one so the fallback test below is meaningful:

```ts
  "ES_ECS_TOOLS", "ECS_TOOLS",
  "ES_ECS_INDEX_PATTERN", "ECS_INDEX_PATTERN",
  "ES_ESQL_TOOLS", "ESQL_TOOLS",
];
```

- [ ] **Step 2: Write the failing tests**

Add to `test/config.test.ts`, beside the existing `ES_ADMIN_TOOLS` cases:

```ts
  it.each([
    ["true", true],
    ["TRUE", true],
    [" 1 ", true],
    ["yes", false],
    ["false", false],
    ["", false],
  ])("reads ES_ESQL_TOOLS=%j as %s", (value, expected) => {
    process.env.ES_ESQL_TOOLS = value;

    expect(loadConfigFromEnv().esqlTools).toBe(expected);
  });

  it("ignores an un-prefixed ESQL_TOOLS", () => {
    // The ES_ADMIN_TOOLS reason: an ambient variable must never decide which
    // tools this server exposes.
    process.env.ESQL_TOOLS = "true";

    expect(loadConfigFromEnv().esqlTools).toBe(false);
  });
```

- [ ] **Step 3: Run the tests to verify they fail**

Run: `pnpm test test/config.test.ts`
Expected: FAIL — the `"true"`, `"TRUE"` and `" 1 "` cases report `undefined` where `true` was expected, because `esqlTools` is not in the config yet.

- [ ] **Step 4: Add the field to `ConfigSchema`**

In `src/config/schema.ts`, immediately after the `ecsIndexPattern` field:

```ts
    esqlTools: z
      .boolean()
      .default(false)
      .describe("Expose the ES|QL query tool (esql_query)"),
```

- [ ] **Step 5: Read it in `loadConfigFromEnv`**

In the same file, immediately after the `ecsIndexPattern` line:

```ts
    // No un-prefixed fallback, for the ES_ADMIN_TOOLS reason.
    esqlTools: readFlag(process.env.ES_ESQL_TOOLS),
```

- [ ] **Step 6: Run the tests and the type-check**

Run: `pnpm test test/config.test.ts && pnpm run typecheck`
Expected: PASS, and `tsc` silent.

- [ ] **Step 7: Add the Docker default**

In `Dockerfile`, after the `ENV ES_ECS_INDEX_PATTERN=""` line:

```dockerfile
# The ES|QL tool. Read-only — no command in the language writes — so it is safe
# to enable in production. It is gated because it costs schema bytes in every
# session and assumes the calling model knows the query language.
ENV ES_ESQL_TOOLS="false"
```

- [ ] **Step 8: Add the Smithery key**

In `smithery.yaml`, after the `esEcsIndexPattern` property:

```yaml
      esEsqlTools:
        type: boolean
        default: false
        description: Expose the ES|QL query tool (esql_query). Read-only - no ES|QL
          command writes - and it is the only way to query a data stream by its
          logical name. Assumes the calling model knows ES|QL.
```

In the `commandFunction` `env` object, after the `ES_ECS_INDEX_PATTERN` line (note: that line has no trailing comma today, so add one):

```js
        ES_ECS_INDEX_PATTERN: config.esEcsIndexPattern || '',
        ES_ESQL_TOOLS: config.esEsqlTools ? 'true' : 'false'
```

In `exampleConfig`, after `esEcsIndexPattern`:

```yaml
    esEsqlTools: true
```

- [ ] **Step 9: Commit**

```bash
git add src/config/schema.ts test/config.test.ts Dockerfile smithery.yaml
git commit -m "Add the ES_ESQL_TOOLS gate, off by default"
```

---

### Task 2: The `esql_query` tool function

**Files:**
- Create: `src/tools/esql.ts`
- Test: `test/esql.test.ts`

**Interfaces:**
- Consumes: `textFragment`, `toolError`, `type ToolResult`, `type TextFragment` from `../toolResult.js`; `budgeted`, `fitRecords` from `../outputBudget.js`
- Produces:
  - `ESQL_IMPLICIT_ROW_LIMIT = 1000` and `ESQL_MAX_ROWS = 10_000` — Task 3 quotes both in the tool description, Task 4 uses `ESQL_MAX_ROWS` as its query's `LIMIT`
  - `hasExplicitLimit(query: string): boolean`
  - `esqlQuery(esClient: Client, query: string, params?: estypes.EsqlSingleOrMultiValue[]): Promise<ToolResult>` — the result carries `structuredContent` shaped `{ columns: {name,type}[], rows: unknown[][], total: number, returned: number, omitted: number }`

- [ ] **Step 1: Write the failing tests**

Create `test/esql.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import {
  esqlQuery,
  ESQL_IMPLICIT_ROW_LIMIT,
  hasExplicitLimit,
} from "../src/tools/esql.js";
import {
  capture,
  createMockedClient,
  failEveryRoute,
  firstRequest,
  hasErrorFragment,
  textOf,
} from "./support/mockClient.js";

// A static route, so the find-my-way 9 rule that a wildcard must be a route's
// last character does not apply here.
const ROUTE = { method: "POST", path: "/_query" };

function table(
  columns: [string, string][],
  values: unknown[][],
  extra: Record<string, unknown> = {}
) {
  return {
    took: 7,
    is_partial: false,
    columns: columns.map(([name, type]) => ({ name, type })),
    values,
    ...extra,
  };
}

const ONE_COLUMN: [string, string][] = [["n", "long"]];

describe("esqlQuery", () => {
  it("sends the query as a top-level field, not under the body escape hatch", async () => {
    const { client, mock } = createMockedClient();
    const captured = capture(mock, ROUTE, table(ONE_COLUMN, [[1]]));

    await esqlQuery(client, "FROM logs-* | STATS n = COUNT(*)");
    const body = firstRequest(captured).body;

    expect(body.query).toBe("FROM logs-* | STATS n = COUNT(*)");
    expect(body.body).toBeUndefined();
  });

  it("sends params when the caller supplies them", async () => {
    const { client, mock } = createMockedClient();
    const captured = capture(mock, ROUTE, table(ONE_COLUMN, [[1]]));

    await esqlQuery(client, "FROM logs-* | WHERE n > ? | STATS n = COUNT(*)", [5]);

    expect(firstRequest(captured).body.params).toEqual([5]);
  });

  it("leaves params out entirely when there are none", async () => {
    const { client, mock } = createMockedClient();
    const captured = capture(mock, ROUTE, table(ONE_COLUMN, [[1]]));

    await esqlQuery(client, "FROM logs-* | LIMIT 1");

    expect(firstRequest(captured).body.params).toBeUndefined();
  });

  it("names each column with its type and aligns the rows", async () => {
    const { client, mock } = createMockedClient();
    capture(
      mock,
      ROUTE,
      table(
        [
          ["service.name", "keyword"],
          ["n", "long"],
        ],
        [
          ["checkout", 12],
          ["billing-service", 3],
        ]
      )
    );

    const text = textOf(
      await esqlQuery(client, "FROM logs-* | STATS n = COUNT(*) BY service.name")
    );

    expect(text).toContain("2 rows, 2 columns in 7 ms");
    expect(text).toContain("service.name:keyword  n:long");
    // A regex rather than a counted run of spaces: asserting the exact padding
    // would test the arithmetic of padEnd, not the behaviour, and would break
    // on any unrelated column-width change.
    expect(text).toMatch(/checkout\s+12/);
    expect(text).toContain("billing-service  3");
  });

  it("warns that a thousand rows with no LIMIT is the engine's own cap", async () => {
    const { client, mock } = createMockedClient();
    const rows = Array.from({ length: ESQL_IMPLICIT_ROW_LIMIT }, (_, i) => [i]);
    capture(mock, ROUTE, table(ONE_COLUMN, rows));

    const text = textOf(await esqlQuery(client, "FROM logs-* | KEEP n"));

    expect(text).toContain("implicit 1000-row cap");
    expect(text).toContain("STATS");
  });

  it("does not warn when the caller set its own LIMIT", async () => {
    const { client, mock } = createMockedClient();
    const rows = Array.from({ length: ESQL_IMPLICIT_ROW_LIMIT }, (_, i) => [i]);
    capture(mock, ROUTE, table(ONE_COLUMN, rows));

    const text = textOf(await esqlQuery(client, "FROM logs-* | KEEP n | LIMIT 1000"));

    expect(text).not.toContain("implicit");
  });

  it("says so when the cluster reports a partial result", async () => {
    const { client, mock } = createMockedClient();
    capture(mock, ROUTE, table(ONE_COLUMN, [[1]], { is_partial: true }));

    expect(textOf(await esqlQuery(client, "FROM logs-* | LIMIT 1"))).toContain(
      "Partial result"
    );
  });

  it("renders a null cell as a marker rather than a blank", async () => {
    // A null grouping key is exactly the bucket the query DSL would have
    // dropped in silence, so it must be visible.
    const { client, mock } = createMockedClient();
    capture(
      mock,
      ROUTE,
      table(
        [
          ["lvl", "keyword"],
          ["n", "long"],
        ],
        [[null, 4]]
      )
    );

    expect(
      textOf(await esqlQuery(client, "FROM logs-* | STATS n = COUNT(*) BY lvl"))
    ).toContain("(null)");
  });

  it("joins a multi-valued cell", async () => {
    // Typed as impossible — `values` is FieldValue[][] and a FieldValue is
    // never an array — but measured on 9.1.0: VALUES() returns exactly this.
    const { client, mock } = createMockedClient();
    capture(mock, ROUTE, table([["msg", "keyword"]], [[["boom un", "boom deux"]]]));

    expect(
      textOf(await esqlQuery(client, "FROM logs-* | STATS msg = VALUES(msg)"))
    ).toContain("boom un, boom deux");
  });

  it("returns the columns and rows as structured content", async () => {
    const { client, mock } = createMockedClient();
    capture(mock, ROUTE, table(ONE_COLUMN, [[1], [2]]));

    const result = await esqlQuery(client, "FROM logs-* | KEEP n | LIMIT 2");

    expect(result.structuredContent).toMatchObject({
      columns: [{ name: "n", type: "long" }],
      rows: [[1], [2]],
      total: 2,
      returned: 2,
      omitted: 0,
    });
  });

  it("returns the failure as content rather than throwing", async () => {
    const { client, mock } = createMockedClient();
    failEveryRoute(mock);

    const result = await esqlQuery(client, "FROM logs-* | LIMIT 1");

    expect(hasErrorFragment(result)).toBe(true);
    expect(result.isError).toBe(true);
  });
});

describe("hasExplicitLimit", () => {
  it.each([
    ["FROM x | LIMIT 10", true],
    ["FROM x | limit 10", true],
    ["FROM x | KEEP n", false],
    // A word boundary, so a column called `limits` is not mistaken for the
    // clause. A false positive here would only suppress a warning.
    ["FROM x | KEEP limits", false],
  ])("reads %j as %s", (query, expected) => {
    expect(hasExplicitLimit(query)).toBe(expected);
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `pnpm test test/esql.test.ts`
Expected: FAIL — `Cannot find module '../src/tools/esql.js'`.

- [ ] **Step 3: Write the tool**

Create `src/tools/esql.ts`:

```ts
import { Client, estypes } from "@elastic/elasticsearch";
import {
  textFragment,
  toolError,
  type TextFragment,
  type ToolResult,
} from "../toolResult.js";
import { budgeted, fitRecords } from "../outputBudget.js";

/**
 * ES|QL's own row cap when a query carries no `LIMIT`.
 *
 * This is the load-bearing number of this tool. Measured on 9.1.0: 1 500
 * documents, no `LIMIT` clause, 1 000 rows returned — and `is_partial: false`,
 * so the engine truncates and declares itself complete. A caller handed 1 000
 * rows with no notice concludes there are 1 000 matching documents, which is a
 * wrong answer rather than a partial one.
 *
 * It is the cluster setting `esql.query.result_truncation_default_size`, so a
 * cluster may differ; equality with the row count is the only signal the
 * response offers, and that is what the warning tests.
 */
export const ESQL_IMPLICIT_ROW_LIMIT = 1000;

/**
 * `esql.query.result_truncation_max_size` — the ceiling an explicit `LIMIT`
 * buys, past which the cluster truncates whatever the query asked for.
 */
export const ESQL_MAX_ROWS = 10_000;

/** Rows per detail fragment, for the `log_histogram` reason. */
const ROWS_PER_FRAGMENT = 25;

/**
 * How a null cell is rendered.
 *
 * Not an empty string. A null grouping key is precisely the bucket a `terms`
 * aggregation would have dropped without a word, and being shown it is one of
 * the reasons to prefer ES|QL here; rendering it blank would hide the thing
 * worth seeing.
 */
const NULL_CELL = "(null)";

type EsqlRequest = Omit<estypes.EsqlQueryRequest, "body" | "querystring">;

/**
 * Whether the query already caps its own rows.
 *
 * Deliberately crude — a word-boundary match on the keyword. Its only use is
 * deciding whether to warn about the implicit cap, so a false positive
 * suppresses a warning on a query that already carries a `LIMIT`, which is
 * harmless, and a false negative adds a warning that is merely redundant.
 * Parsing ES|QL to do better would be a parser this server has no other use
 * for.
 */
export function hasExplicitLimit(query: string): boolean {
  return /\blimit\b/i.test(query);
}

/**
 * One cell, as text.
 *
 * `Array.isArray` is checked even though `EsqlEsqlResult` types `values` as
 * `FieldValue[][]`, where a `FieldValue` is `long | double | string | boolean |
 * null` and so can never be an array. A multi-valued field really does arrive
 * as one: measured, `VALUES(msg)` returned `["boom un","boom deux"]` in a
 * single cell. This is the third place in this codebase where the generated
 * types and the cluster disagree — the others being the `_cat` camelCase
 * aliases that are `undefined` at runtime, and `documents_found`, which the
 * runtime sends and the type omits — so the check follows the cluster.
 */
function renderCell(value: unknown): string {
  if (value === null || value === undefined) return NULL_CELL;
  if (Array.isArray(value)) return value.map(renderCell).join(", ");
  return String(value);
}

/**
 * The table as aligned rows, chunked.
 *
 * Alignment is computed per fragment rather than across the whole table, and
 * that is deliberate: the budget drops whole fragments from the end, so a
 * table-wide column width would leave the surviving rows padded for content the
 * caller never receives. Per fragment, every fragment that arrives is aligned
 * to its own rows.
 */
function tableFragments(
  cells: string[][],
  perFragment = ROWS_PER_FRAGMENT
): TextFragment[] {
  const fragments: TextFragment[] = [];

  for (let start = 0; start < cells.length; start += perFragment) {
    const slice = cells.slice(start, start + perFragment);

    const widths: number[] = [];
    for (const row of slice) {
      row.forEach((cell, column) => {
        widths[column] = Math.max(widths[column] ?? 0, cell.length);
      });
    }

    const rendered = slice
      .map((row) =>
        row
          .map((cell, column) => cell.padEnd(widths[column] ?? 0))
          .join("  ")
          .trimEnd()
      )
      .join("\n");

    fragments.push(
      textFragment(
        `[rows ${start + 1}–${start + slice.length} of ${cells.length}]\n${rendered}`
      )
    );
  }

  return fragments;
}

/**
 * Run an ES|QL query and render the table it answers with.
 *
 * Synchronous on purpose. The asynchronous precedent in this server —
 * `reindex` and `delete_by_query` — exists because both are destructive: run
 * synchronously they blocked past the request timeout and reported a failure
 * while the cluster carried on deleting. No ES|QL command writes, verified
 * against the parser's own list of 17, so a timeout here is only a timeout, and
 * cancellation already works through `withCancellation`.
 */
export async function esqlQuery(
  esClient: Client,
  query: string,
  params?: estypes.EsqlSingleOrMultiValue[]
): Promise<ToolResult> {
  try {
    const request: EsqlRequest = { query };
    // Only when there is something to send: no parameters at all is a different
    // request from an empty list of them.
    if (params !== undefined && params.length > 0) request.params = params;

    const response = await esClient.esql.query(request);

    const columns = response.columns ?? [];
    const rows = response.values ?? [];

    const header = columns.map((column) => `${column.name}:${column.type}`).join("  ");
    const cells = rows.map((row) => row.map((value) => renderCell(value)));

    let headline =
      `${rows.length} row${rows.length === 1 ? "" : "s"}, ` +
      `${columns.length} column${columns.length === 1 ? "" : "s"}` +
      (response.took === undefined ? "" : ` in ${response.took} ms`) +
      `.\n${header}`;

    // The engine's own silent trim. Every other cap in this server announces
    // itself; this one has to be inferred, because the response reports the
    // truncated result as complete.
    if (rows.length === ESQL_IMPLICIT_ROW_LIMIT && !hasExplicitLimit(query)) {
      headline +=
        `\nThis is ES|QL's implicit ${ESQL_IMPLICIT_ROW_LIMIT}-row cap, not the end ` +
        `of the data — the response reports itself complete either way. Add an ` +
        `explicit LIMIT (up to ${ESQL_MAX_ROWS}) or aggregate with STATS.`;
    }

    if (response.is_partial === true) {
      headline +=
        "\nPartial result: some shards failed, so these rows are incomplete. " +
        "Check cluster health before drawing a conclusion from them.";
    }

    return budgeted({
      summary: [textFragment(headline)],
      detail: tableFragments(cells),
      hint: "Add a narrower WHERE, or aggregate with STATS, to return fewer rows.",
      // The same table, machine-readable, in whatever room the text left. Cells
      // keep their own shape — a multi-valued cell stays an array — because the
      // point of the structured half is that a parser need not undo a display
      // decision.
      structured: (room) => {
        const { included, omitted } = fitRecords(rows, room);
        return {
          columns,
          rows: included,
          total: rows.length,
          returned: included.length,
          omitted,
        };
      },
    });
  } catch (error) {
    return toolError("ES|QL query failed", error);
  }
}
```

- [ ] **Step 4: Run the tests and the type-check**

Run: `pnpm test test/esql.test.ts && pnpm run typecheck`
Expected: PASS, and `tsc` silent.

- [ ] **Step 5: Commit**

```bash
git add src/tools/esql.ts test/esql.test.ts
git commit -m "Add the esql_query tool, and break the two silences it inherits"
```

---

### Task 3: Register `esql_query`, gated, with the fifth output schema

**Files:**
- Modify: `src/register/outputSchemas.ts` (add `ESQL_QUERY_OUTPUT`; correct the header comment, which says "Four, not twenty-six")
- Create: `src/register/esqlTools.ts`
- Modify: `src/server.ts` (import at ~line 14, tool re-export block ~line 58-92, register-function re-export block ~line 94-100, registration ~line 160, startup log ~line 205-213)
- Modify: `test/server.test.ts` (new `ESQL_TOOLS` list beside `ECS_TOOLS` at line 46, and the gating assertions)
- Modify: `test/toolContract.test.ts` (one row in the `TOOLS` table)
- Modify: `test/outputSchemas.test.ts` (validate the new payload against the new schema)
- Modify: `scripts/smoke.mjs` (one check)

**Interfaces:**
- Consumes: `esqlQuery`, `ESQL_IMPLICIT_ROW_LIMIT`, `ESQL_MAX_ROWS` from `../tools/esql.js`; `clientRunner(source)` from `./clientRunner.js`; `requiredText(description, message)` from `./schemas.js`; `validated.esqlTools` from Task 1
- Produces: `registerEsqlTools(server: McpServer, source: ClientSource): void`, and `ESQL_QUERY_OUTPUT` as a `z.ZodRawShape`

- [ ] **Step 1: Write the failing gating tests**

In `test/server.test.ts`, after the `ECS_TOOLS` array (line 46-52), add:

```ts
const ESQL_TOOLS = ["esql_query"];
```

Then add these tests beside the existing gating tests. The `connectedClient` helper at line 61 takes config flags; it points at `http://127.0.0.1:1`, which cannot be bound, so no cluster is contacted:

```ts
  it("hides the ES|QL tool unless ES_ESQL_TOOLS is on", async () => {
    const { client } = await connectedClient();

    const { tools } = await client.listTools();
    const names = tools.map((tool) => tool.name).sort();

    // The default list is asserted exactly, so a tool registered in the wrong
    // set fails here rather than at review.
    expect(names).toEqual(DATA_TOOLS);
    await client.close();
  });

  it("registers the ES|QL tool when the flag is on", async () => {
    const { client } = await connectedClient({ esqlTools: true });

    const names = (await client.listTools()).tools.map((tool) => tool.name).sort();

    expect(names).toEqual([...DATA_TOOLS, ...ESQL_TOOLS].sort());
    await client.close();
  });

  it("tells the caller what it cannot infer about ES|QL", async () => {
    // These four claims are measured, and a caller gets each of them wrong
    // unprompted: that no ES|QL command writes, that FROM reaches a data stream
    // by its logical name, that there is no highlighting, and that a missing
    // LIMIT caps the answer at 1000 rows while reporting itself complete.
    const { client } = await connectedClient({ esqlTools: true });

    const { tools } = await client.listTools();
    const esql = tools.find((tool) => tool.name === "esql_query");

    expect(esql?.description).toContain("Read-only");
    expect(esql?.description).toContain("data stream");
    expect(esql?.description).toContain("1000");
    expect(esql?.description).toContain("highlight");

    await client.close();
  });
```

`connectedClient` returns `{ client, server }` — there is no `close` in it, and every existing test ends with `await client.close()`. The default-list test above duplicates the existing "exposes only the data tools by default" at line 89; keep only one of the two, whichever reads better where you put it.

- [ ] **Step 1b: Extend the two existing tests that count the whole surface**

Two tests already assert facts about *every* registered tool, and neither enables the new flag, so both would keep passing while quietly not covering `esql_query`. Passing-but-blind is worse than failing here, because the fifth output schema is exactly the thing those tests exist to catch.

In the test at line 111, "declares an output schema on the tabular tools and nowhere else": turn the flag on and add the fifth name. Its comment opens "Four, not twenty-six" and has to move too:

```ts
    // Five, not twenty-six: an output schema is paid for in every session's
    // `tools/list`, and earns it only where a caller would otherwise parse
    // prose. The fifth is esql_query, whose result is a typed table by
    // construction, and whose cost is paid only behind its own flag. This is
    // also the guard for the pairing — the SDK rejects a successful result that
    // has a schema but no structured payload, so a schema added here without
    // one in the tool is a runtime protocol error.
    const { client } = await connectedClient({ adminTools: true, esqlTools: true });

    const { tools } = await client.listTools();
    const structured = tools
      .filter((tool) => tool.outputSchema)
      .map((tool) => tool.name)
      .sort();

    expect(structured).toEqual([
      "esql_query",
      "get_index_settings",
      "get_mappings",
      "list_indices",
      "list_shards",
    ]);
```

In the test at line 270, the one asserting the total count and that all four behaviour hints are declared on every tool, add the flag and the term:

```ts
    const { client } = await connectedClient({
      adminTools: true,
      allowDestructive: true,
      ecsTools: true,
      ecsIndexPattern: "logs-app-*",
      esqlTools: true,
    });
    const { tools } = await client.listTools();

    expect(tools).toHaveLength(
      DATA_TOOLS.length +
        ADMIN_TOOLS.length +
        ECS_TOOLS.length +
        DESTRUCTIVE_TOOLS.length +
        ESQL_TOOLS.length
    );
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `pnpm test test/server.test.ts`
Expected: FAIL — `esql_query` is in no tool list, so the second and third tests fail while the first passes vacuously.

- [ ] **Step 3: Add the fifth output schema**

In `src/register/outputSchemas.ts`, append:

```ts
/**
 * The fifth, and a deliberate exception to the rule stated above.
 *
 * That rule says a schema earns its bytes only where a caller would otherwise
 * parse prose — and an ES|QL result is a typed table, `columns` naming a type
 * per column and `values` carrying rows, which is the case the rule was written
 * for rather than against. Unlike `search` hits, whose shape is whatever the
 * documents happen to be, this shape is fixed by the API. Its cost is also paid
 * only when ES_ESQL_TOOLS is set.
 *
 * A cell is `z.any()` because it genuinely can be a string, a number, a
 * boolean, null, or an array of those — a multi-valued field arrives as an
 * array, whatever the client's own types say.
 */
export const ESQL_QUERY_OUTPUT = {
  total: z.number(),
  returned: z.number(),
  omitted: z.number(),
  columns: z.array(z.object({ name: z.string(), type: z.string() })),
  rows: z.array(z.array(z.any())),
};
```

Then correct the file's header comment, which currently opens "The output schemas of the four tools whose answer is genuinely tabular. / Four, not twenty-six." Replace those two sentences with:

```ts
 * The output schemas of the five tools whose answer is genuinely tabular.
 *
 * Five, not twenty-six. An `outputSchema` is paid for on every session, in the
```

- [ ] **Step 4: Write the register module**

Create `src/register/esqlTools.ts`:

```ts
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ClientSource } from "../auth/clientSource.js";
import { clientRunner } from "./clientRunner.js";
import { requiredText } from "./schemas.js";
import { ESQL_QUERY_OUTPUT } from "./outputSchemas.js";
import {
  esqlQuery,
  ESQL_IMPLICIT_ROW_LIMIT,
  ESQL_MAX_ROWS,
} from "../tools/esql.js";

/**
 * The ES|QL tool set: one tool, gated by ES_ESQL_TOOLS.
 *
 * Read-only, so it is safe to enable in production like the diagnostic set —
 * and that is measured rather than assumed: the parser's error for an invented
 * command enumerates all 17, none of which writes. It is gated all the same,
 * because the tool costs real schema bytes in every session and assumes the
 * calling model knows a query language.
 */
export function registerEsqlTools(server: McpServer, source: ClientSource): void {
  const call = clientRunner(source);

  server.registerTool(
    "esql_query",
    {
      title: "ES|QL query",
      // Five claims, each measured, each of which a caller gets wrong
      // unprompted. Nothing here restates what the name already says.
      description:
        "Run an ES|QL query and get a table back. Read-only: no ES|QL command writes. " +
        "FROM takes an index, a wildcard, an alias, or a data stream by its logical name — " +
        "which is the only way to reach one here, since list_indices reports backing indices instead. " +
        "There is no highlighting. Without an explicit LIMIT the answer stops at " +
        `${ESQL_IMPLICIT_ROW_LIMIT} rows and still reports itself complete, so pass one (up to ` +
        `${ESQL_MAX_ROWS}) or aggregate with STATS. COMPLETION needs an inference endpoint, ` +
        "which a basic licence refuses.",
      inputSchema: {
        query: requiredText(
          'ES|QL query, e.g. FROM logs-* | WHERE log.level == "ERROR" | STATS n = COUNT(*) BY service.name | SORT n DESC',
          "An ES|QL query is required"
        ),

        params: z
          .array(z.any())
          .optional()
          .describe(
            "Values for the ? placeholders in the query, in order. Use these instead of building values into the query text."
          ),
      },
      outputSchema: ESQL_QUERY_OUTPUT,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ query, params }, extra) => call(extra, (es) => esqlQuery(es, query, params))
  );
}
```

- [ ] **Step 5: Wire it into the server**

In `src/server.ts`, four edits.

Add the imports beside the other register modules and tools:

```ts
import { registerEsqlTools } from "./register/esqlTools.js";
```

```ts
import { esqlQuery } from "./tools/esql.js";
```

Add `esqlQuery` to the tool re-export block (the one ending `traceRequest,`) — this is what `scripts/smoke.mjs` and any library consumer import:

```ts
  traceRequest,
  esqlQuery,
};
```

Add `registerEsqlTools` to the register-function re-export block:

```ts
export {
  registerDataTools,
  registerAdminTools,
  registerDestructiveTools,
  registerEcsTools,
  registerEsqlTools,
};
```

Register it after the ECS block:

```ts
  // Read-only, so this gate is about context cost rather than safety: the tool
  // assumes the calling model knows ES|QL, and its schema is paid for in every
  // session that enables it.
  if (validated.esqlTools) {
    registerEsqlTools(server, clientSource);
  }
```

- [ ] **Step 6: Name the set in the startup log**

In the same file, extend the `Tool sets:` line so an operator can see the gate without calling `tools/list`. Add a final clause inside the template literal, after the ECS one:

```ts
    } | ES|QL ${validated.esqlTools ? "ON" : "OFF (set ES_ESQL_TOOLS=true)"}`
```

- [ ] **Step 7: Add the never-throws contract row**

In `test/toolContract.test.ts`, import the tool and add a row to the `TOOLS` table beside `trace_request`:

```ts
import { esqlQuery } from "../src/tools/esql.js";
```

```ts
  ["esql_query", (c) => esqlQuery(c, "FROM logs-* | LIMIT 1")],
```

- [ ] **Step 8: Validate the structured payload against the declared schema**

In `test/outputSchemas.test.ts`, add the import and a case. This is the check the SDK itself runs on every successful call of a tool declaring an `outputSchema`, and it answers with a protocol error rather than a tool result, so a mismatch does not degrade gracefully:

```ts
import { ESQL_QUERY_OUTPUT } from "../src/register/outputSchemas.js";
import { esqlQuery } from "../src/tools/esql.js";
```

```ts
  it("esql_query", async () => {
    const { client, mock } = createMockedClient();
    capture(mock, { method: "POST", path: "/_query" }, {
      took: 4,
      is_partial: false,
      columns: [
        { name: "service.name", type: "keyword" },
        { name: "n", type: "long" },
      ],
      // A null and a multi-valued cell in the fixture on purpose: both occur,
      // and both have to satisfy the declared schema.
      values: [["checkout", 12], [null, 3], [["a", "b"], 1]],
    });

    const result = await esqlQuery(client, "FROM logs-* | STATS n = COUNT(*) BY service.name");

    validate(ESQL_QUERY_OUTPUT, result.structuredContent);
  });
```

- [ ] **Step 9: Add the smoke check**

In `scripts/smoke.mjs`, import `esqlQuery` from the built server alongside the other tools, and add a check. Place it after the ECS block and before the diagnostics block, following the existing `check(label, fn)` idiom. ES|QL is read-only, so it runs against any cluster including production:

```js
// ES|QL, read-only whatever the flags say: no command in the language writes.
// `FROM *` with a LIMIT is the smallest query that proves the endpoint answers
// and the renderer handles a real table.
await check("esql_query (FROM *)", () =>
  esqlQuery(esClient, "FROM * | STATS n = COUNT(*) | LIMIT 1")
);
```

- [ ] **Step 10: Run everything**

Run: `pnpm run typecheck && pnpm test`
Expected: `tsc` silent, all tests pass. The suite was 348 tests before this plan; it should now be higher and none should fail.

- [ ] **Step 11: Verify against the live cluster**

Run: `pnpm run build && ES_HOST=http://localhost:9200 ES_ESQL_TOOLS=true pnpm run smoke`
Expected: every check passes, including `esql_query (FROM *)`. A failure here that the mocked suite missed is the point of this step — the mock cannot tell you that `_query` rejects a field you sent.

- [ ] **Step 12: Commit**

```bash
git add src/register/esqlTools.ts src/register/outputSchemas.ts src/server.ts \
        test/server.test.ts test/toolContract.test.ts test/outputSchemas.test.ts \
        scripts/smoke.mjs
git commit -m "Register esql_query behind ES_ESQL_TOOLS, with a fifth output schema"
```

---

### Task 4: Move `top_values` onto ES|QL

**Files:**
- Modify: `src/tools/ecs/topValues.ts` (rewritten inside; exported signature unchanged)
- Modify: `test/topValues.test.ts` (four request-shape tests rewritten, the analysed-field describe block replaced)

**Interfaces:**
- Consumes: `ESQL_MAX_ROWS` from `../esql.js`; `buildLogQuery(filters)` from `./logQuery.js`, unchanged, returning `{ ok: true, query, described }` or `{ ok: false, reason }`; `KEYWORD_FIELDS` from `./fields.js`
- Produces: `topValues(esClient, indexPattern, field, filters)` — same signature, same `DEFAULT_TOP_VALUES` (10) and `MAX_TOP_VALUES` (100) exports. The private `isTextFieldRefusal` is deleted.

**Two measured facts this task rests on, both verified on 9.1.0:**

1. **`EsqlQueryRequest.filter` accepts Query DSL and really applies it.** `FROM … | STATS …` with `filter: { bool: { filter: [{ terms: { "service.name": ["checkout"] } }] } }` returned two rows; the same query with a non-matching term returned none. So the twelve filters `buildLogQuery` already builds carry across untranslated, which is the part of this tool set most expensive to get wrong.
2. **ES|QL aggregates analysed fields that the DSL refuses.** `STATS … BY message` on `match_only_text` answered `[[2,"probe ERROR event"],[1,"probe INFO event"]]`; the same grouping works on a plain `text` field and on a `keyword` with `doc_values: false`, all three of which the DSL rejects with a fielddata error. **There is therefore no ES|QL error to translate,** and `isTextFieldRefusal` becomes unreachable. Per the approved decision, the tool now answers and warns instead of refusing.

- [ ] **Step 1: Rewrite the four request-shape tests**

The existing tests at `test/topValues.test.ts:32-70` assert the DSL request body — `body.aggs.values.terms.field`, `body.size`, `terms.missing`, `terms.size`. None of those survives an engine change, so they are rewritten rather than kept. Replace the `ROUTE` constant and the `values` helper at lines 14-29 with:

```ts
const PATTERN = "logs-app-*";
const ROUTE = { method: "POST", path: "/_query" };

/**
 * An ES|QL answer to `STATS n = COUNT(*) BY <field>`.
 *
 * The count comes first and the grouping key second, in the order the query
 * names them — which is what the tool relies on when it reads the rows.
 */
function table(entries: [string | null, number][]) {
  return {
    took: 3,
    is_partial: false,
    columns: [
      { name: "n", type: "long" },
      { name: "value", type: "keyword" },
    ],
    values: entries.map(([key, count]) => [count, key]),
  };
}
```

Then replace the first four tests with:

```ts
  it("groups the requested field with STATS", async () => {
    const { client, mock } = createMockedClient();
    const captured = capture(mock, ROUTE, table([]));

    await topValues(client, PATTERN, "log.level", {});
    const body = firstRequest(captured).body;

    expect(body.query).toContain("FROM logs-app-*");
    expect(body.query).toContain("STATS n = COUNT(*) BY log.level");
    expect(body.query).toContain("SORT n DESC");
  });

  it("carries the shared filters as Query DSL rather than WHERE clauses", async () => {
    // `filter` on the ES|QL request takes a query container, so the twelve
    // filters buildLogQuery already produces travel untranslated. Verified
    // against 9.1.0, control included: a non-matching filter empties the result.
    const { client, mock } = createMockedClient();
    const captured = capture(mock, ROUTE, table([]));

    await topValues(client, PATTERN, "log.level", { service: "billing", since: "6h" });
    const filters = firstRequest(captured).body.filter.bool.filter;

    expect(filters).toContainEqual({ terms: { "service.name": ["billing"] } });
    expect(filters).toContainEqual({ range: { "@timestamp": { gte: "now-6h" } } });
  });

  it("asks for the row ceiling, not the caller's size", async () => {
    // The residual that replaces sum_other_doc_count is the sum over every
    // distinct value, so capping the query at `size` would make it wrong rather
    // than missing.
    const { client, mock } = createMockedClient();
    const captured = capture(mock, ROUTE, table([]));

    await topValues(client, PATTERN, "log.level", { size: 5 });

    expect(firstRequest(captured).body.query).toContain("LIMIT 10000");
  });

  it("clamps how many values it reports to the ceiling", async () => {
    const { client, mock } = createMockedClient();
    const many: [string, number][] = Array.from(
      { length: 150 },
      (_, i) => [`value-${i}`, 150 - i]
    );
    capture(mock, ROUTE, table(many));

    const text = textOf(await topValues(client, PATTERN, "log.level", { size: 10_000 }));

    expect(text).toContain("100 distinct values of log.level");
    expect(text).not.toContain("value-100 ");
  });

  it("labels documents where the field is absent", async () => {
    // ES|QL keeps a null grouping key natively, where `terms` dropped it and
    // needed a `missing` parameter. The rendered label is unchanged.
    const { client, mock } = createMockedClient();
    capture(mock, ROUTE, table([["INFO", 3], [null, 2]]));

    expect(textOf(await topValues(client, PATTERN, "service.name", {}))).toContain(
      "(missing)"
    );
  });
```

- [ ] **Step 2: Replace the analysed-field test with the warning, and add the two new cases**

Delete the whole `describe("topValues on an analysed field")` block at lines 113-144 — there is no error to translate any more — and delete the now-unused `failRouteWith` import. Add:

```ts
describe("topValues on a field that is not a category", () => {
  /**
   * The DSL refused this outright: `terms` on an analysed field answers with a
   * fielddata error, and the old tool translated it into advice. ES|QL simply
   * aggregates — measured on text, match_only_text and a keyword with
   * doc_values off — so refusing what the engine can do would be preserving a
   * message born of a limit that no longer exists. A warning replaces it, and
   * it tests cardinality rather than the mapping: that needs no extra round
   * trip, and it catches a near-unique keyword such as trace.id just as well as
   * it catches `message`.
   */
  it("warns when nearly every event has its own value", async () => {
    const { client, mock } = createMockedClient();
    const nearlyUnique: [string, number][] = Array.from(
      { length: 90 },
      (_, i) => [`message number ${i}`, 1]
    );
    capture(mock, ROUTE, table(nearlyUnique));

    const text = textOf(await topValues(client, PATTERN, "message", {}));

    expect(text).toContain("Nearly every event has its own value");
    expect(text).toContain("field_caps");
  });

  it("stays quiet on a field that really is a category", async () => {
    const { client, mock } = createMockedClient();
    capture(mock, ROUTE, table([["INFO", 750], ["ERROR", 250]]));

    expect(textOf(await topValues(client, PATTERN, "log.level", {}))).not.toContain(
      "Nearly every event"
    );
  });

  it("reports floors rather than counts when the row ceiling is reached", async () => {
    const { client, mock } = createMockedClient();
    const ceiling: [string, number][] = Array.from(
      { length: 10_000 },
      (_, i) => [`id-${i}`, 1]
    );
    capture(mock, ROUTE, table(ceiling));

    const text = textOf(await topValues(client, PATTERN, "trace.id", {}));

    expect(text).toContain("at least");
    expect(text).toContain("10000 distinct values");
  });

  it("refuses a field name it cannot safely interpolate, before sending anything", async () => {
    // ES|QL parameters substitute values, never identifiers, so the field name
    // has to reach the query as syntax. This is the only place in this server
    // where a model-supplied string does that.
    const { client, mock } = createMockedClient();
    const captured = capture(mock, ROUTE, table([]));

    const result = await topValues(client, PATTERN, "log.level | DROP x", {});

    expect(isFailure(result)).toBe(true);
    expect(captured.requests).toHaveLength(0);
  });
});
```

Keep the two existing rendering tests — "reports each value with its count and share" and "says how many events hold a value it did not list" — but rebuild their fixtures on the new `table` helper. The second one now has to state the residual through the rows, since there is no `sum_other_doc_count`:

```ts
  it("reports each value with its count and share", async () => {
    const { client, mock } = createMockedClient();
    capture(mock, ROUTE, table([["INFO", 750], ["ERROR", 250]]));

    const text = textOf(await topValues(client, PATTERN, "log.level", {}));

    expect(text).toContain("2 distinct values of log.level across 1000 events");
    expect(text).toContain("INFO   750  (75%)");
    expect(text).toContain("ERROR  250  (25%)");
  });

  it("says how many events hold a value it did not list", async () => {
    // Eleven distinct values, a default size of ten: the eleventh is the
    // residual that sum_other_doc_count used to report.
    const { client, mock } = createMockedClient();
    const entries: [string, number][] = [
      ...Array.from({ length: 10 }, (_, i) => [`kept-${i}`, 100] as [string, number]),
      ["dropped", 992],
    ];
    capture(mock, ROUTE, table(entries));

    expect(textOf(await topValues(client, PATTERN, "service.name", {}))).toContain(
      "events hold a value outside the top 10"
    );
  });
```

Note that `SORT n DESC` happens on the cluster, so the fixture's own order is what the tool slices — put the rows in the order the cluster would return them.

- [ ] **Step 3: Run the tests to verify they fail**

Run: `pnpm test test/topValues.test.ts`
Expected: FAIL — the tool still sends a `_search` request to `/logs-app-*`, so `firstRequest` reports that no request reached `/_query`.

- [ ] **Step 4: Rewrite the tool**

Replace the whole body of `src/tools/ecs/topValues.ts` with:

```ts
import { Client } from "@elastic/elasticsearch";
import { textFragment, toolError, toolRefusal, type ToolResult } from "../../toolResult.js";
import { budgeted } from "../../outputBudget.js";
import { KEYWORD_FIELDS } from "./fields.js";
import { buildLogQuery, type LogFilters } from "./logQuery.js";
import { ESQL_MAX_ROWS } from "../esql.js";

export const DEFAULT_TOP_VALUES = 10;
export const MAX_TOP_VALUES = 100;

/** The label for documents where the field is absent. Wording unchanged. */
const MISSING = "(missing)";

/**
 * The ECS keyword fields this is most often asked about.
 *
 * A suggestion, not a permitted list: the cluster may carry keyword fields ECS
 * never defined, and refusing them would break a legitimate question to guard
 * against a mistake the cluster already reports.
 */
const SUGGESTED = Object.values(KEYWORD_FIELDS);

/**
 * What a field name may contain before it is interpolated into a query.
 *
 * ES|QL parameters substitute values, never identifiers, so the field name has
 * to reach the query as syntax — and this is the only place in this server
 * where a string the calling model chose does that. The pattern admits what a
 * field name is made of and nothing else. The blast radius would be bounded
 * anyway, since no ES|QL command writes, but bounded is not a reason to skip
 * the check: an injected `| DROP` or `| WHERE` would answer a different
 * question while looking like an answer to this one.
 */
const SAFE_FIELD = /^[A-Za-z_@][A-Za-z0-9_.@-]*$/;

/**
 * Above this share of distinct values, the field is not a category.
 *
 * The query DSL refused an analysed field outright; ES|QL aggregates it, so
 * the refusal is replaced by a warning — and the test is cardinality rather
 * than the mapping, which needs no extra round trip and catches a near-unique
 * keyword such as `trace.id` as well as it catches `message`.
 */
const NEARLY_UNIQUE = 0.5;

export async function topValues(
  esClient: Client,
  indexPattern: string,
  field: string,
  filters: LogFilters & { size?: number }
): Promise<ToolResult> {
  const built = buildLogQuery(filters);
  if (!built.ok) return toolRefusal(built.reason);

  if (!SAFE_FIELD.test(field)) {
    return toolRefusal(
      `"${field}" is not a usable field name. A field name may hold letters, digits, ` +
        `dots, underscores, hyphens and @. Try one of the ECS keyword fields: ` +
        `${SUGGESTED.join(", ")}, or ask field_caps what this index pattern reports.`
    );
  }

  const size = Math.min(Math.max(filters.size ?? DEFAULT_TOP_VALUES, 1), MAX_TOP_VALUES);

  try {
    // The filters travel as Query DSL through `filter`, untranslated: they are
    // the part of this tool set most expensive to get wrong, and the request
    // accepts a query container there. Verified on 9.1.0 with a control — a
    // non-matching filter empties the result, so it really is applied.
    //
    // The query asks for the ceiling rather than `size`, because the residual
    // that replaces `sum_other_doc_count` is the sum over every distinct value:
    // capping here would make it wrong rather than missing.
    const response = await esClient.esql.query({
      query:
        `FROM ${indexPattern} | STATS n = COUNT(*) BY ${field} ` +
        `| SORT n DESC | LIMIT ${ESQL_MAX_ROWS}`,
      filter: built.query,
    });

    const rows = response.values ?? [];
    const distinct = rows.length;

    // `STATS n = COUNT(*) BY f` returns the count first and the grouping key
    // second, in the order the query names them. A null key is kept — that is
    // the bucket `terms` used to drop, and it needed a `missing` parameter to
    // get back.
    const entries = rows.map((row) => {
      const key = row[1];
      return {
        key: key === null || key === undefined ? MISSING : String(key),
        count: Number(row[0] ?? 0),
      };
    });

    const total = entries.reduce((sum, entry) => sum + entry.count, 0);
    const shown = entries.slice(0, size);
    const others = total - shown.reduce((sum, entry) => sum + entry.count, 0);

    // At the ceiling the cluster truncated the groupings, so `total` and
    // `others` are both floors. Saying "1000 events" there would be a figure
    // the tool cannot stand behind.
    const truncated = distinct >= ESQL_MAX_ROWS;
    const atLeast = truncated ? "at least " : "";

    let headline =
      `${shown.length} distinct values of ${field} across ${atLeast}${total} events.\n` +
      `Filters: ${built.described}`;

    if (others > 0) {
      headline +=
        `\n${truncated ? "At least " : ""}${others} events hold a value outside ` +
        `the top ${size} — raise \`size\` to see them.`;
    }

    if (truncated) {
      headline +=
        `\nThis field has at least ${ESQL_MAX_ROWS} distinct values, which is ES|QL's ` +
        `row ceiling, so the totals above are floors rather than counts.`;
    } else if (total > 0 && distinct > size && distinct / total >= NEARLY_UNIQUE) {
      headline +=
        `\nNearly every event has its own value here (${distinct} distinct across ` +
        `${total}), so this field reads as free text or an identifier rather than a ` +
        `category. The values below are individual, not groups. field_caps says which ` +
        `fields are keywords.`;
    }

    const widest = shown.reduce((width, entry) => Math.max(width, entry.key.length), 0);

    const lines = shown.map((entry) => {
      const share = total > 0 ? Math.round((entry.count / total) * 100) : 0;
      return textFragment(
        `${entry.key.padEnd(widest)}  ${entry.count}  (${share}%)`
      );
    });

    return budgeted({
      summary: [textFragment(headline)],
      detail: lines,
      hint: "Lower `size` to return fewer values.",
    });
  } catch (error) {
    return toolError("Top values failed", error);
  }
}
```

- [ ] **Step 5: Run the tests and the type-check**

Run: `pnpm test test/topValues.test.ts && pnpm run typecheck`
Expected: PASS, and `tsc` silent. If `tsc` reports an unused import in the test file, delete it — `noUnusedLocals` is on.

- [ ] **Step 6: Run the whole suite**

Run: `pnpm test`
Expected: PASS. `test/toolContract.test.ts` exercises `top_values` through `failEveryRoute`, and `test/server.test.ts` lists it among the ECS tools; both must still hold.

- [ ] **Step 7: Verify against the live cluster**

Run: `pnpm run build && ES_HOST=http://localhost:9200 ES_ECS_TOOLS=true ES_ECS_INDEX_PATTERN='ecs-smoke-*' pnpm run smoke`
Expected: `top_values (ecs-smoke-*, log.level)` passes. Then try the case the mock cannot prove, by hand:

```bash
node -e '
import("./dist/src/server.js").then(async (m) => {
  const { Client } = await import("@elastic/elasticsearch");
  const es = new Client({ node: "http://localhost:9200" });
  for (const field of ["log.level", "message"]) {
    const r = await m.topValues(es, "ecs-smoke-*", field, { since: "30d" });
    console.log("=== " + field + " ===");
    console.log(r.content.map((f) => f.text).join("\n"));
  }
});'
```

Expected: `log.level` reports categories with no warning; `message` reports values **and** carries the "Nearly every event has its own value" line, because every smoke document has a distinct message.

- [ ] **Step 8: Commit**

```bash
git add src/tools/ecs/topValues.ts test/topValues.test.ts
git commit -m "Group top_values with ES|QL, and warn where the DSL used to refuse"
```

---

### Task 5: Report data streams in `list_indices`, and fold backing indices behind `verbose`

**Files:**
- Modify: `src/tools/listIndices.ts`
- Modify: `src/register/outputSchemas.ts` (`LIST_INDICES_OUTPUT` grows a `dataStreams` array)
- Modify: `test/listIndices.test.ts`
- Modify: `test/outputSchemas.test.ts` (the `list_indices` case now needs the data-stream route registered, or the tool's second call answers 404)
- Modify: `test/outputScale.test.ts` (the default answer gets smaller, so its ceiling moves)

**Interfaces:**
- Consumes: `esClient.indices.getDataStream({ name }, { ignore: [404] })`, whose response is `{ data_streams: { name, status, generation, indices: { index_name }[], template }[] }`
- Produces: `listIndices(esClient, pattern?, verbose?)` — same signature. `structuredContent` grows `dataStreams: { name, status?, generation?, backingIndices }[]`; `total`, `returned` and `omitted` continue to describe `indices` only.

**The measured defect:** given a data stream `probe-ds-app`, `_cat/indices` reports only `.ds-probe-ds-app-2026.09.03-000001`, with or without a matching pattern. `search`, `count`, `get_mappings`, `get_index_settings` and `field_caps` all work when handed the logical name, so a caller who knows the name is fine — but a caller exploring the cluster never learns it, and has no reason to think a name carrying a date and a generation number is usable.

- [ ] **Step 1: Write the failing tests**

```ts
const CAT_ROUTE = { method: "GET", path: "/_cat/indices/logs-*" };
// The wildcard is the last character, which is what find-my-way 9 requires.
const DS_ROUTE = { method: "GET", path: "/_data_stream/logs-*" };

const CAT_ROWS = [
  {
    index: ".ds-logs-app-2026.09.03-000001",
    health: "yellow",
    status: "open",
    "docs.count": "40",
    "store.size": "5120",
  },
  {
    index: "logs-legacy-2026.08",
    health: "green",
    status: "open",
    "docs.count": "7",
    "store.size": "900",
  },
];

const DS_BODY = {
  data_streams: [
    {
      name: "logs-app",
      status: "YELLOW",
      generation: 1,
      template: "logs-app-tpl",
      indices: [{ index_name: ".ds-logs-app-2026.09.03-000001", index_uuid: "u1" }],
    },
  ],
};

it("reports a data stream by its logical name", async () => {
  const { client, mock } = createMockedClient();
  capture(mock, CAT_ROUTE, CAT_ROWS);
  capture(mock, DS_ROUTE, DS_BODY);

  const text = textOf(await listIndices(client, "logs-*"));

  // The name a caller can actually query — search, count and get_mappings all
  // accept it, and _cat/indices never shows it.
  expect(text).toContain("logs-app");
  expect(text).toContain("logs-legacy-2026.08");
});

it("hides backing indices by default and says how many it hid", async () => {
  const { client, mock } = createMockedClient();
  capture(mock, CAT_ROUTE, CAT_ROWS);
  capture(mock, DS_ROUTE, DS_BODY);

  const text = textOf(await listIndices(client, "logs-*"));

  expect(text).not.toContain(".ds-logs-app-2026.09.03-000001");
  expect(text).toContain("1 backing index hidden");
});

it("lists backing indices under verbose", async () => {
  const { client, mock } = createMockedClient();
  capture(mock, CAT_ROUTE, CAT_ROWS);
  capture(mock, DS_ROUTE, DS_BODY);

  const text = textOf(await listIndices(client, "logs-*", true));

  expect(text).toContain(".ds-logs-app-2026.09.03-000001");
});

it("carries the data streams in the structured payload", async () => {
  const { client, mock } = createMockedClient();
  capture(mock, CAT_ROUTE, CAT_ROWS);
  capture(mock, DS_ROUTE, DS_BODY);

  const result = await listIndices(client, "logs-*");

  expect(result.structuredContent).toMatchObject({
    dataStreams: [{ name: "logs-app", backingIndices: 1 }],
  });
});

it("treats a 404 from the data stream API as 'there are none'", async () => {
  // A pattern matching no data stream answers 404, which is a legitimate empty
  // answer here rather than a failure — the same tolerance get_index_template
  // needs, and for the same reason.
  const { client, mock } = createMockedClient();
  capture(mock, CAT_ROUTE, CAT_ROWS);
  // DS_ROUTE deliberately unregistered: the mock answers an unknown route 404.

  const result = await listIndices(client, "logs-*");

  expect(result.isError).toBeUndefined();
  expect(textOf(result)).toContain("logs-legacy-2026.08");
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `pnpm test test/listIndices.test.ts`
Expected: FAIL — no data-stream request is made, so `logs-app` appears nowhere and the backing index is still listed.

- [ ] **Step 3: Grow the output schema**

In `src/register/outputSchemas.ts`, add to `LIST_INDICES_OUTPUT`, after `indices`:

```ts
  // Data streams are the names a caller can query; `_cat/indices` reports only
  // their backing indices, whose names carry a date and a generation number and
  // are no use to anyone. Included in full rather than through `fitRecords`,
  // because a cluster has data streams in the tens — one per log source — where
  // it has backing indices in the hundreds. `total`, `returned` and `omitted`
  // above continue to describe `indices` alone.
  dataStreams: z.array(
    z.object({
      name: z.string(),
      status: z.string().optional(),
      generation: z.number().optional(),
      backingIndices: z.number(),
    })
  ),
```

- [ ] **Step 4: Rewrite the tool**

Replace `src/tools/listIndices.ts` with:

```ts
import { Client } from "@elastic/elasticsearch";
import { textFragment, toolError, type ToolResult } from "../toolResult.js";
import { budgeted, chunkedJson, fitRecords } from "../outputBudget.js";

type DataStreamInfo = {
  name: string;
  status?: string;
  generation?: number;
  backingIndices: number;
};

/**
 * The data streams matching the pattern, and the backing indices they own.
 *
 * `{ ignore: [404] }` because a pattern matching no data stream answers 404,
 * and that is "there are none" rather than a failure — the same tolerance
 * `get_index_template` needs. The options object is merged, not replaced, by
 * the cancellation wrapper, so `ignore` and `signal` coexist.
 */
async function dataStreamsFor(
  esClient: Client,
  target: string
): Promise<{ streams: DataStreamInfo[]; backing: Set<string> }> {
  const response = await esClient.indices.getDataStream(
    { name: target },
    { ignore: [404] }
  );

  const streams: DataStreamInfo[] = [];
  const backing = new Set<string>();

  for (const stream of response.data_streams ?? []) {
    for (const index of stream.indices ?? []) backing.add(index.index_name);
    streams.push({
      name: stream.name,
      status: stream.status === undefined ? undefined : String(stream.status),
      generation: stream.generation,
      backingIndices: (stream.indices ?? []).length,
    });
  }

  return { streams, backing };
}

/**
 * List Elasticsearch indices and data streams, optionally filtered.
 *
 * `pattern` reaches both APIs as an Elasticsearch wildcard (`log-*`), not a
 * regex.
 *
 * Two calls rather than one, because `_cat/indices` cannot answer the question:
 * on a data stream it reports the backing index — `.ds-name-2026.09.03-000001`
 * — and never the logical name, which is the only name a caller can query. A
 * model exploring the cluster would otherwise never learn that the data stream
 * exists.
 */
export async function listIndices(
  esClient: Client,
  pattern?: string,
  verbose?: boolean
): Promise<ToolResult> {
  try {
    const target = pattern || "*";

    const [response, { streams, backing }] = await Promise.all([
      esClient.cat.indices({
        format: "json",
        index: target,
        // Sizes in bytes, so a caller can compare them instead of parsing "4.7gb".
        bytes: "b",
      }),
      dataStreamsFor(esClient, target),
    ]);

    const indicesInfo = response.map((index) => ({
      index: index.index,
      health: index.health,
      status: index.status,
      // The cat API returns dotted keys; the camelCase aliases exist only in
      // the type definitions and are undefined at runtime.
      docsCount: index["docs.count"],
      storeSizeBytes: index["store.size"],
    }));

    // Backing indices fold away unless asked for. A year of daily logs is 365
    // of them, and they are what fills the budget: adding the one useful data
    // stream line in the middle of 365 useless ones would make this worse, not
    // better. `verbose` already means "give me the rows" everywhere else here.
    const plain = indicesInfo.filter(
      (index) => index.index === undefined || !backing.has(index.index)
    );
    const listed = verbose ? indicesInfo : plain;
    const hidden = indicesInfo.length - plain.length;

    const streamLines = streams.map(
      (stream) =>
        `${stream.name}  ${stream.status ?? "?"}  data stream  ` +
        `backing=${stream.backingIndices}  generation=${stream.generation ?? "?"}`
    );

    const indexLines = listed.map(
      (index) =>
        `${index.index}  ${index.health ?? "?"} ${index.status ?? "?"}  ` +
        `docs=${index.docsCount ?? "?"}  bytes=${index.storeSizeBytes ?? "?"}`
    );

    const unhealthy = listed.filter(
      (index) => index.health !== "green" && index.health !== undefined
    );

    const counted =
      `Found ${streams.length} data stream${streams.length === 1 ? "" : "s"} and ` +
      `${plain.length} ind${plain.length === 1 ? "ex" : "ices"}`;

    let headline =
      counted +
      (unhealthy.length > 0
        ? `, ${unhealthy.length} not green: ${unhealthy
            .map((index) => `${index.index} (${index.health})`)
            .join(", ")}`
        : "");

    if (hidden > 0 && !verbose) {
      headline +=
        `\n${hidden} backing ${hidden === 1 ? "index" : "indices"} hidden; ` +
        `pass verbose to list them. Query the data stream by its own name.`;
    }

    return budgeted({
      summary: [
        textFragment(headline),
        textFragment([...streamLines, ...indexLines].join("\n")),
      ],
      // The raw JSON is a superset of the lines above, so it is detail: worth
      // having when a caller wants to parse it, first to go when space runs out.
      detail: verbose ? chunkedJson(indicesInfo) : [],
      hint: "Narrow `pattern` (e.g. `logs-2026.08.*`) to see fewer indices.",
      structured: (room) => {
        const { included, omitted } = fitRecords(listed, room);
        return {
          pattern: target,
          total: listed.length,
          returned: included.length,
          omitted,
          indices: included,
          dataStreams: streams,
        };
      },
    });
  } catch (error) {
    return toolError("Failed to list indices", error);
  }
}
```

- [ ] **Step 5: Run the new tests and the type-check**

Run: `pnpm test test/listIndices.test.ts && pnpm run typecheck`
Expected: PASS, and `tsc` silent. If `stream.indices` is typed as required rather than optional, drop the `?? []` that `tsc` then flags as unnecessary.

- [ ] **Step 6: Register the data-stream route in the two other test files**

`test/outputSchemas.test.ts` and `test/outputScale.test.ts` both drive `listIndices`, which now makes a second call. The mock answers an unregistered route with 404, which `{ ignore: [404] }` tolerates, so those tests will pass without a route — but they would then never exercise the data-stream path. Add a route to the `list_indices` case in `test/outputSchemas.test.ts` so the declared `dataStreams` shape is actually validated against a populated payload:

```ts
    capture(mock, { method: "GET", path: "/_data_stream/logs-*" }, {
      data_streams: [
        {
          name: "logs-app",
          status: "GREEN",
          generation: 3,
          template: "logs-app-tpl",
          indices: [{ index_name: ".ds-logs-app-000003", index_uuid: "u3" }],
        },
      ],
    });
```

- [ ] **Step 7: Move the output-scale ceiling**

Run: `pnpm test test/outputScale.test.ts`
Expected: the `list_indices` assertion fails, because the default answer no longer carries backing indices and so is smaller. Read the failure's reported byte count, then update that test's ceiling to the new measured figure and extend its comment to say why it moved — the file holds ceilings against the same 365/2190/500 fixtures the figures came from, so a changed number needs its reason recorded beside it.

If the fixture's 365 indices are not `.ds-` names, the figure will barely move; in that case add a second fixture whose indices are backing indices of one data stream, so the fold is actually measured. That is the case the change exists for.

- [ ] **Step 8: Run everything, then the live cluster**

Run: `pnpm run typecheck && pnpm test && pnpm run build`
Then, against the container that still holds the `probe-ds-app` data stream from the design work:

```bash
node -e '
import("./dist/src/server.js").then(async (m) => {
  const { Client } = await import("@elastic/elasticsearch");
  const es = new Client({ node: "http://localhost:9200" });
  for (const verbose of [false, true]) {
    const r = await m.listIndices(es, "probe-ds-*", verbose);
    console.log("=== verbose=" + verbose + " ===");
    console.log(r.content.map((f) => f.text).join("\n"));
  }
});'
```

Expected: with `verbose=false`, `probe-ds-app` is named and `.ds-probe-ds-app-…` is not, with a line saying one backing index was hidden. With `verbose=true`, both appear. If the data stream is gone, recreate it from the recipe in the spec's "Reproducing the fixtures" section.

- [ ] **Step 9: Commit**

```bash
git add src/tools/listIndices.ts src/register/outputSchemas.ts \
        test/listIndices.test.ts test/outputSchemas.test.ts test/outputScale.test.ts
git commit -m "Report data streams by name, and fold backing indices behind verbose"
```

---

### Task 6: Documentation, and the measured cost of the new flag

**Files:**
- Modify: `scripts/measure-output.mjs` (the `tools/list` configuration loop, ~line 249)
- Modify: `README.md`
- Modify: `CLAUDE.md`

**Interfaces:**
- Consumes: everything the previous five tasks produced
- Produces: no code. The measured `tools/list` figures that `CLAUDE.md` currently records by hand.

- [ ] **Step 1: Add the two missing configurations to the measurement script**

`CLAUDE.md` says the `ES_ECS_TOOLS` schema figure was "taken by hand" because the script "does not cover this configuration". The script does have a `tools/list` section; it simply lists three configurations. Extend the loop at `scripts/measure-output.mjs:249` so both flags are covered and the manual step retires:

```js
for (const [label, flags] of [
  ["data only (default)", {}],
  ["+ ES_ADMIN_TOOLS", { adminTools: true }],
  ["+ ES_ALLOW_DESTRUCTIVE (both)", { adminTools: true, allowDestructive: true }],
  // ECS needs its pattern, or the config refuses to validate — which is the
  // whole point of that .superRefine.
  ["+ ES_ECS_TOOLS", { ecsTools: true, ecsIndexPattern: "logs-app-*" }],
  ["+ ES_ESQL_TOOLS", { esqlTools: true }],
  [
    "everything on",
    {
      adminTools: true,
      allowDestructive: true,
      ecsTools: true,
      ecsIndexPattern: "logs-app-*",
      esqlTools: true,
    },
  ],
]) {
```

- [ ] **Step 2: Take the measurement**

Run: `pnpm run build && pnpm run measure`
Write down the byte figure and tool count for each row. The two that matter for the docs are `data only (default)` and `+ ES_ESQL_TOOLS`: their difference is what the flag buys back for a deployment that does not want ES|QL.

- [ ] **Step 3: Update `README.md`**

Three edits, using the figures from Step 2:

1. Add `ES_ESQL_TOOLS` to the configuration table, beside `ES_ECS_TOOLS`, described as read-only and off by default.
2. Add a section for the ES|QL tool covering the five claims from its description — read-only, `FROM` reaching a data stream by its logical name, no highlighting, the 1 000-row implicit cap, and `COMPLETION` failing on a basic licence — plus the measured schema cost.
3. Record the two surface changes under whatever heading the README uses for them: `list_indices` no longer lists backing indices unless `verbose` is set, and `top_values` now answers on an analysed field with a warning where it used to refuse.

- [ ] **Step 4: Update `CLAUDE.md`**

Five edits:

1. The tool-set table gains a row: `register/esqlTools.ts` | `ES_ESQL_TOOLS` | 1 read-only ES|QL tool.
2. The configuration section gains `ES_ESQL_TOOLS`, with the no-un-prefixed-fallback note the other flags carry.
3. The "Structured output on four tools, and only four" paragraph becomes five, with the reason: an ES|QL result is a typed table, and its schema is paid for only behind the flag.
4. Replace the paragraph saying the ECS schema figures "were taken by hand" and that adding them to the script is "worth adding" — the script now covers them. Put the new measured figures in.
5. Record the two behavioural facts a future reader would otherwise re-derive: that ES|QL aggregates `text`, `match_only_text` and a `doc_values: false` keyword, all of which the DSL refuses, which is why `top_values` warns instead of refusing; and that `EsqlQueryRequest.filter` takes Query DSL, which is how the twelve ECS filters reach an ES|QL query untranslated.

- [ ] **Step 5: Run the full gate**

Run: `pnpm run typecheck && pnpm test && pnpm run build`
Then the container check, so the documented behaviour is the observed one:

```bash
ES_HOST=http://localhost:9200 ES_ESQL_TOOLS=true ES_ECS_TOOLS=true \
  ES_ECS_INDEX_PATTERN='ecs-smoke-*' pnpm run smoke
```

Expected: every check passes.

- [ ] **Step 6: Commit**

```bash
git add scripts/measure-output.mjs README.md CLAUDE.md
git commit -m "Measure what the ES|QL flag costs, and document the two surface changes"
```

---

## Notes for whoever executes this

**Do not import `errors` from `@elastic/elasticsearch` in test support.** The ESM and CommonJS entry points are separate module instances under vitest, and the mock compares `payload instanceof ResponseError` against the class it `require`d itself. An error built from the ESM import fails that check and the mock serialises it as a **200 response body**, so a failure-path test would silently assert against a success. `test/support/mockClient.ts` already takes it through `createRequire`; leave that alone.

**Provoke failures with `failEveryRoute(mock)`, never by leaving a route unregistered.** The mock answers an unknown route with 404, and 404 is deliberately tolerated in places — including, now, `indices.getDataStream`. Task 5 Step 1 leaves a route unregistered *on purpose*, to test exactly that tolerance; everywhere else, use the helper.

**`find-my-way` 9 refuses a wildcard that is not a route's last character.** `/_data_stream/logs-*` is fine; `/_data_stream/logs-*/_stats` cannot be registered. `/_query` is static and needs no thought.

**Use `firstRequest(captured)`,** not `captured.requests[0]`: `noUncheckedIndexedAccess` rejects the raw index, and the helper fails with a message that says the tool sent no request at all.

**The tests must not depend on the host.** `test/server.test.ts` points at `http://127.0.0.1:1`, which cannot be bound. Do not point anything at `localhost:9200` — that is this project's documented dev endpoint, so a developer running Elasticsearch locally would break the failure-path assertions.

**Two things the spec lists as unverified** and that this plan does not close: ES|QL latency against a data stream of real size, which is what would justify the async follow-up, and `VALUES()` behaviour past its limit, which is why `error_summary` was deferred. Neither blocks any task here.
