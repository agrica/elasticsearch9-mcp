import { Client, estypes } from "@elastic/elasticsearch";
import { textFragment, toolError, type ToolResult } from "../toolResult.js";
import { budgeted } from "../outputBudget.js";
import { unwrapClient } from "../cancellable.js";
import { textFieldPaths } from "./mappingFields.js";
import { stripRequestParameters } from "./requestFields.js";

/**
 * A search body: query DSL plus paging, sorting and highlighting.
 *
 * Derived from the request type with the routing keys removed, rather than from
 * `SearchRequest["body"]` as it was under the 7.x client. In 9.x that key still
 * exists but means the opposite thing — a raw escape hatch whose every known
 * field is typed `never` — so the old alias now describes precisely what this
 * type must not be. `body` and `querystring` are excluded for the same reason:
 * this server sends the DSL as top-level fields, and keeping those two out of
 * the type is what lets the compiler enforce it rather than a convention.
 */
export type SearchBody = Omit<
  estypes.SearchRequest,
  "index" | "body" | "querystring"
>;

/**
 * The largest `size` this tool will pass through.
 *
 * A model asking for 500 hits of log data was measured returning 127 716 bytes —
 * roughly 32 000 tokens — in one result. Clamping is better than letting the
 * byte budget trim the tail, because a clamp is visible in the reported count
 * and paging from there is exact, whereas a trimmed tail leaves the caller
 * guessing where it stopped.
 */
export const MAX_SEARCH_SIZE = 100;

/** What `highlight.fields` wants: a path per field, options per path. */
type HighlightFields = Record<string, estypes.SearchHighlightField>;

/**
 * The highlightable fields of an index, remembered for the life of the client.
 *
 * Every search used to pay a mapping request, whose answer changes about as
 * often as someone edits the mapping. Caching it trades one risk for the cost:
 * a field added mid-session is not highlighted until the process restarts. That
 * is the right trade, because the failure is a missing `<em>` on a new field —
 * the hits, the counts and the aggregations are unaffected. An invalidation
 * scheme would be more machinery than the mistake it prevents.
 *
 * Keyed on the client, so it is per *cluster* rather than per process, and
 * `unwrapClient` is what makes that key stable across calls — see
 * src/cancellable.ts.
 */
const highlightCache = new WeakMap<Client, Map<string, HighlightFields>>();

async function highlightFieldsFor(
  esClient: Client,
  index: string
): Promise<HighlightFields> {
  const cluster = unwrapClient(esClient);
  let perIndex = highlightCache.get(cluster);
  if (!perIndex) {
    perIndex = new Map();
    highlightCache.set(cluster, perIndex);
  }

  const cached = perIndex.get(index);
  if (cached) return cached;

  const mappingResponse = await esClient.indices.getMapping({ index });

  // `index` may be an alias or a wildcard, and then the response is keyed by
  // the concrete indices it resolved to, so a `[index]` lookup is absent —
  // which is how the old version silently returned no fields for exactly the
  // callers most likely to want them. Take the union: a field that is `text` in
  // any matched index is worth highlighting.
  const fields: HighlightFields = {};
  for (const entry of Object.values(mappingResponse)) {
    for (const path of textFieldPaths(entry?.mappings?.properties)) {
      fields[path] = {};
    }
  }

  perIndex.set(index, fields);
  return fields;
}

export async function search(
  esClient: Client,
  index: string,
  queryBody: SearchBody
): Promise<ToolResult> {
  try {
    // The body is a free record at the schema, so it can carry keys that steer
    // the *request* rather than describe the search. `index` is the one that
    // mattered: spread over the request it chose which index was searched,
    // while the summary below went on naming the one the caller asked for.
    // `scroll` goes too — nothing in this server ever calls `clearScroll`, so a
    // scroll opened here is a context leaked until the cluster times it out,
    // and repeated calls exhaust `search.max_open_scroll_context` cluster-wide.
    const searchBody: SearchBody = stripRequestParameters(queryBody, [
      "scroll",
      "scroll_id",
    ]);

    // `Number()` rather than `typeof === "number"`. The schema is a free
    // record, so `size: "500"` arrived as a string, sailed past a typeof test,
    // and was coerced by Elasticsearch — which meant the clamp did not apply
    // and the notice below never fired, on precisely the call that needed it.
    const requestedSize = Number(queryBody.size);
    const clamped =
      Number.isFinite(requestedSize) && requestedSize > MAX_SEARCH_SIZE;
    if (clamped) searchBody.size = MAX_SEARCH_SIZE;

    // A caller who brought their own highlight block keeps it, untouched. The
    // previous version overwrote it: a request carrying `pre_tags: ["**"]`
    // reached the cluster with `["<em>"]`, discarding an explicit instruction
    // without a word. Skipping the mapping request in that case is not an
    // optimisation, it is the same fact stated once: the caller has already
    // said what to highlight, so there is nothing to look up.
    if (searchBody.highlight === undefined) {
      // Its own `try`, because highlighting is an enrichment and the search is
      // the answer. `getMapping` needs `view_index_metadata` where `_search`
      // needs `read`, so an API key provisioned for search alone gets a 403
      // here — and before this the whole search failed on it. `list_indices`
      // degrades the same way for the same reason; this tool did not.
      try {
        const fields = await highlightFieldsFor(esClient, index);

        if (Object.keys(fields).length > 0) {
          searchBody.highlight = {
            fields,
            pre_tags: ["<em>"],
            post_tags: ["</em>"],
          };
        }
      } catch (error) {
        // stderr, never stdout: stdout carries the MCP protocol. Not surfaced
        // to the model — a missing `<em>` changes no hit, no count and no
        // aggregation, so saying so would spend the caller's context on
        // nothing.
        console.error(
          `Highlighting disabled for "${index}": ${
            error instanceof Error ? error.message : String(error)
          }`
        );
      }
    }

    // The generic is the *document* type in 9.x, where the 7.x client took the
    // whole response type. Passing `SearchResponse<…>` here would still compile
    // and would type every `_source` as a search response — the one part of this
    // migration the compiler cannot catch for you.
    // `index` last, so that nothing left in the body can displace it — see
    // src/tools/requestFields.ts for why both the filter and the ordering are
    // here rather than either alone.
    const result = await esClient.search<Record<string, unknown>>({
      ...searchBody,
      index,
    });

    const from = queryBody.from ?? 0;
    const { hits, aggregations } = result;

    // `hits.total` is not a count unless it says so. Elasticsearch stops
    // counting at `track_total_hits`, 10 000 by default, and reports that by
    // setting `relation` to `gte` — so a query matching three million events
    // answers `{ value: 10000, relation: "gte" }`. Reading `.value` alone
    // printed "Total search results: 10000", an exact-looking number wrong by
    // a factor of 300, and every other cap in this server announces itself.
    const total =
      typeof hits.total === "number" ? hits.total : hits.total?.value ?? 0;
    const totalIsFloor =
      typeof hits.total === "object" && hits.total?.relation === "gte";

    const contentFragments = hits.hits.map((hit) => {
      const highlightedFields = hit.highlight ?? {};
      const sourceData = hit._source ?? {};

      let content = "";

      for (const [field, highlights] of Object.entries(highlightedFields)) {
        if (highlights && highlights.length > 0) {
          content += `${field} (Highlight): ${highlights.join(" ... ")}\n`;
        }
      }

      for (const [field, value] of Object.entries(sourceData)) {
        if (!(field in highlightedFields)) {
          content += `${field}: ${JSON.stringify(value)}\n`;
        }
      }

      return textFragment(content.trim());
    });

    const summary: ToolResult["content"] = [
      textFragment(
        `Total search results: ${totalIsFloor ? "at least " : ""}${total}, ` +
          `Displaying ${hits.hits.length} records starting from position ${from}` +
          (totalIsFloor
            ? `
(Elasticsearch stopped counting at ${total}; the real number is higher. ` +
              `Pass track_total_hits: true in queryBody for an exact count, or use the count tool.)`
            : "") +
          (clamped
            ? `\n(size ${requestedSize} was clamped to ${MAX_SEARCH_SIZE}; page with from=${
                from + MAX_SEARCH_SIZE
              } for the next batch)`
            : "")
      ),
    ];

    // Aggregation results are structured data, so they are returned as JSON
    // rather than prose. Without this the whole point of a `size: 0` + `aggs`
    // request — the standard aggregation pattern — was computed and discarded.
    if (aggregations && Object.keys(aggregations).length > 0) {
      summary.push(
        textFragment(`Aggregations: ${JSON.stringify(aggregations, null, 2)}`)
      );
    }

    // Aggregations stay in the summary and the hits become detail. That order is
    // deliberate: an aggregation query asks for `size: 0`, so its answer is the
    // aggregation, and losing it to make room for documents nobody asked for
    // would discard the whole point of the call.
    return budgeted({
      summary,
      detail: contentFragments,
      hint: `Lower \`size\` or add \`_source\` filtering to return fewer fields per hit.`,
    });
  } catch (error) {
    return toolError("Search failed", error);
  }
}
