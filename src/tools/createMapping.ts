import { Client, estypes } from "@elastic/elasticsearch";
import {
  textFragment,
  toolError,
  toolRefusal,
  type ToolResult,
} from "../toolResult.js";
import { budgeted, chunkedLines } from "../outputBudget.js";
import { rejectBulkTarget } from "./destructive.js";
import { stripRequestParameters } from "./requestFields.js";

/**
 * The request parameters of `putMapping` that are not mapping fields.
 *
 * `timeout` and `write_index_only` are on top of the shared set because they
 * are query parameters here while `timeout` is a legitimate body field on other
 * APIs — see src/tools/requestFields.ts.
 */
const NOT_MAPPING_FIELDS = ["timeout", "write_index_only"] as const;

/**
 * Add or update fields on an index, creating the index when it does not exist.
 *
 * Budgeted for the `get_mappings` reason, arrived at the same way — by
 * measuring: echoing the resulting mapping back returned 77 976 bytes on a
 * thousand-field logging index, 2.4x the budget. `get_mappings` was found and
 * fixed; this one echoes the same object and was missed.
 *
 * What the write did is the summary, and it must never be what a budget cuts:
 * a caller told only that a blob was trimmed cannot tell whether the mapping
 * was applied. The echoed mapping is chunked detail.
 */
export async function createMapping(
  esClient: Client,
  index: string,
  mappings: estypes.MappingTypeMapping
): Promise<ToolResult> {
  try {
    // A mapping change cannot be undone: Elasticsearch removes no field and
    // retypes none. `PUT /logs-*/_mapping` is therefore a worse accident than a
    // delete, which at least leaves reindexing from a snapshot open — and this
    // tool is registered whatever `ES_ALLOW_DESTRUCTIVE` says, so the guard is
    // the only thing standing between a mistyped argument and every index the
    // pattern matches.
    const refusal = rejectBulkTarget(index);
    if (refusal) {
      return toolRefusal(refusal);
    }

    // The mapping arrives as a free record, and `putMapping` takes its fields
    // spread alongside `index` — so a key named `index` inside it used to
    // rewrite the path this write went to while the summary below went on
    // naming the index the caller asked for. See src/tools/requestFields.ts.
    const fields = stripRequestParameters(mappings, NOT_MAPPING_FIELDS);

    // `IndicesExistsResponse` is `boolean`, so a missing index yields `false`
    // here instead of throwing on the 404. The 7.x client needed an explicit
    // `<boolean>` generic to say this — without it the response typed as a
    // record, which is always truthy. In 9.x the API declares it.
    const indexExists = await esClient.indices.exists({ index });

    const summary: ToolResult["content"] = [];

    if (!indexExists) {
      await esClient.indices.create({ index, mappings: fields });

      summary.push(
        textFragment(
          `Index "${index}" does not exist. Created new index and applied mapping.`
        )
      );
    } else {
      // putMapping spreads the mapping's own fields — `properties`, `dynamic`
      // and the rest — alongside `index`, rather than nesting them. `index`
      // goes last so that nothing the filter above missed can displace it.
      await esClient.indices.putMapping({ ...fields, index });

      summary.push(textFragment(`Updated mapping for index "${index}".`));
    }

    // Echo back what the cluster now holds. getMapping keys its response by
    // concrete index names, so this is absent when `index` is an alias, a
    // wildcard or date math — the write above still succeeded, and reporting it
    // as a failure would be wrong.
    const updatedMappings = await esClient.indices.getMapping({ index });

    const currentMapping = updatedMappings[index]?.mappings;

    // The "no mapping came back" case is a sentence, not a blob, and it
    // qualifies what the write means — so it belongs in the summary beside the
    // line that reported the write, not in detail the budget may drop.
    if (!currentMapping) {
      summary.push(
        textFragment(
          `\nMapping applied. The cluster returned no mapping for "${index}" — expected when it is an alias or a pattern rather than a concrete index.`
        )
      );
    }

    return budgeted({
      summary,
      detail: currentMapping
        ? chunkedLines(
            `Current mapping structure:\n${JSON.stringify(currentMapping, null, 2)}`
          )
        : [],
      hint: "Call get_mappings for the field listing, which is far smaller than the raw mapping.",
    });
  } catch (error) {
    return toolError("Failed to set mapping", error);
  }
}
