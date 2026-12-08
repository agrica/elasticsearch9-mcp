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
  if (typeof value === "string") return value;

  // The primitives are listed rather than left to a trailing `String(value)`,
  // because TypeScript does not narrow the negative branch of a `typeof` test
  // on `unknown` — the fall-through would still be `unknown`, and `String()` on
  // an object silently yields "[object Object]": a table cell that looks like
  // data and carries none. `FieldValue` says an object cannot occur here; the
  // two type/runtime disagreements documented above say the type is not the
  // last word, so JSON is the readable answer if it ever does.
  if (
    typeof value === "number" ||
    typeof value === "boolean" ||
    typeof value === "bigint"
  ) {
    return String(value);
  }

  // `JSON.stringify` answers `undefined` for a function or a symbol, neither of
  // which can arrive from a JSON response — `NULL_CELL` is the honest rendering
  // if one somehow does, rather than a second coercion that would have the same
  // problem this branch exists to avoid.
  return JSON.stringify(value) ?? NULL_CELL;
}

/**
 * How much of the column list the headline may spend.
 *
 * Measured: `FROM idx | KEEP *` on a live 800-field index rendered a 30 KB
 * header, and because the headline is a summary fragment the budget kept it and
 * dropped every row — an answer that named the columns and showed none of the
 * data.
 */
const HEADER_MAX_BYTES = 1_500;

/** The column list as `name:type`, cut to `HEADER_MAX_BYTES` with a count. */
function describeColumns(
  columns: { name: string; type: string }[]
): string {
  const shown: string[] = [];
  let used = 0;

  for (const column of columns) {
    const piece = `${column.name}:${column.type}`;
    const size = Buffer.byteLength(piece, "utf8") + 2;
    if (used + size > HEADER_MAX_BYTES && shown.length > 0) break;
    shown.push(piece);
    used += size;
  }

  const rest = columns.length - shown.length;
  return (
    shown.join("  ") +
    (rest > 0
      ? `
… and ${rest} more column${rest === 1 ? "" : "s"} not named here. ` +
        `KEEP the ones you need, or STATS over them, to get an answer that fits.`
      : "")
  );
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

    // The header is a *summary* fragment, so the budget never trims it — which
    // means a wide result spent the whole ceiling naming columns and returned
    // no data at all. Bounded here instead: enough columns to see the shape of
    // the answer, and a count for the rest.
    const header = describeColumns(columns);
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
        // Columns first, and they are fitted too. They used to go out whole
        // beside fitted rows, which measured 68 691 bytes on a live 800-field
        // index against a 32 768-byte ceiling — the budget's one guarantee,
        // defeated by the half of the payload nobody measured.
        const { included: keptColumns, omitted: columnsOmitted } = fitRecords(
          columns,
          room
        );
        const columnBytes = Buffer.byteLength(
          JSON.stringify(keptColumns),
          "utf8"
        );

        // A row is an array positioned against `columns`. With the column list
        // cut, every value in every row becomes ambiguous — so the rows go
        // rather than arrive mislabelled, and `columnsOmitted` says why. The
        // table is still in the text, which is what the model reads.
        const { included, omitted } =
          columnsOmitted > 0
            ? { included: [] as typeof rows, omitted: rows.length }
            : fitRecords(rows, Math.max(0, room - columnBytes));

        return {
          columns: keptColumns,
          columnsOmitted,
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
