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
  /**
   * A cell that is an object renders as its content, not as "[object Object]".
   *
   * `EsqlEsqlResult` types a cell as `long | double | string | boolean | null`,
   * so in theory this cannot happen — but this file already documents two places
   * where the generated types and the cluster disagree, and the cost of being
   * wrong is a table cell reading "[object Object]" where the caller expected
   * data. Found by `typescript/no-base-to-string`, which is the class of defect
   * `tsc` cannot see: `String(unknown)` is perfectly legal.
   */
  it("renders an object cell as its content rather than [object Object]", async () => {
    const { client, mock } = createMockedClient();
    capture(mock, { method: "POST", path: "/_query" }, {
      took: 3,
      columns: [{ name: "loc", type: "geo_point" }],
      values: [[{ lat: 48.85, lon: 2.35 }]],
    });

    const text = textOf(await esqlQuery(client, "FROM places | KEEP loc"));

    expect(text).not.toContain("[object Object]");
    expect(text).toContain("48.85");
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
