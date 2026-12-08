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

/**
 * Below this many events the ratio says nothing, so it is not consulted.
 *
 * A quiet window makes every field look unique: 15 services over 20 events
 * clears 0.5, and `service.name` is the canonical category field — telling a
 * model it reads as free text is worse than saying nothing, because a model
 * acting on that stops filtering on it. 100 is chosen over the lower end of
 * the range because the two errors are not symmetric: a missed warning still
 * leaves the per-value counts of 1 visible in the answer, while a false one
 * contradicts the tool's own purpose. At the default `size` of 10 the smallest
 * window that can now trip the ratio holds 100 events, which is enough for a
 * real category to have repeated.
 */
const NEARLY_UNIQUE_MIN_EVENTS = 100;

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
    //
    // The field is backticked, which is ES|QL's own quoting for an identifier.
    // Unquoted, ES|QL parses a hyphen as subtraction: measured on 9.1.0,
    // grouping by `my-field` answers "Found 2 problems / Unknown column [my] /
    // Unknown column [field]" — two columns the caller never mentioned, which a
    // model reads as "this field does not exist". Backticks return the
    // identical result for a plain name such as `log.level`, and narrow the
    // injection surface `SAFE_FIELD` guards rather than replacing it.
    const response = await esClient.esql.query({
      query:
        `FROM ${indexPattern} | STATS n = COUNT(*) BY \`${field}\` ` +
        `| SORT n DESC | LIMIT ${ESQL_MAX_ROWS}`,
      filter: built.query,
    });

    const rows = response.values ?? [];
    const distinct = rows.length;

    // Columns by name, not by position. `STATS n = COUNT(*) BY f` happens to
    // return the count first today, and `columns` names both — so reading
    // `row[0]` as the count is an assumption the response itself contradicts if
    // the engine ever reorders. The failure would not be an error: `Number(...)`
    // of a string key is `NaN`, so every total would silently become `NaN`.
    const columns = response.columns ?? [];
    const countAt = columns.findIndex((column) => column.name === "n");
    const keyAt = columns.findIndex((column) => column.name !== "n");

    // A null key is kept — that is the bucket `terms` used to drop, and it
    // needed a `missing` parameter to get back.
    const entries = rows.map((row) => {
      const key = keyAt >= 0 ? row[keyAt] : undefined;
      return {
        key: key === null || key === undefined ? MISSING : String(key),
        count: Number((countAt >= 0 ? row[countAt] : undefined) ?? 0),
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

    // `distinct`, not `shown.length`: 150 distinct values with `size: 100` used
    // to open "100 distinct values", under-reporting the very fact the caller
    // asked for. How many are printed is what the residual sentence below says.
    let headline =
      `${truncated ? "At least " : ""}${distinct} distinct values of ${field} ` +
      `across ${atLeast}${total} events.\n` +
      `Filters: ${built.described}`;

    if (others > 0) {
      headline +=
        `\n${truncated ? "At least " : ""}${others} events hold a value outside ` +
        `the top ${size} — raise \`size\` to see them.`;
    }

    if (truncated) {
      headline +=
        `\n${ESQL_MAX_ROWS} is ES|QL's row ceiling, so this field has more distinct ` +
        `values than were counted and the totals above are floors.`;
    } else if (
      total >= NEARLY_UNIQUE_MIN_EVENTS &&
      distinct > size &&
      distinct / total >= NEARLY_UNIQUE
    ) {
      headline +=
        `\nNearly every event has its own value here (${distinct} distinct across ` +
        `${total}), so this field reads as free text or an identifier rather than a ` +
        `category. The values below are individual, not groups. field_caps says which ` +
        `fields are keywords.`;
    }

    // `esql.query.allow_partial_results` defaults to true, so partial is the
    // default behaviour rather than an edge case, and every count above is then
    // computed from a subset. Worded to match the sentence `esql_query` emits
    // for the same condition — one condition, one vocabulary.
    if (response.is_partial === true) {
      headline +=
        `\nPartial result: some shards failed, so these counts come from a subset ` +
        `and are floors. Check cluster health before drawing a conclusion from them.`;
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
