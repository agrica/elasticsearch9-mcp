import { Client, estypes } from "@elastic/elasticsearch";
import { textFragment, toolError, type ToolResult } from "../toolResult.js";
import { budgeted, chunkedLines } from "../outputBudget.js";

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
    // `IndicesExistsResponse` is `boolean`, so a missing index yields `false`
    // here instead of throwing on the 404. The 7.x client needed an explicit
    // `<boolean>` generic to say this — without it the response typed as a
    // record, which is always truthy. In 9.x the API declares it.
    const indexExists = await esClient.indices.exists({ index });

    const summary: ToolResult["content"] = [];

    if (!indexExists) {
      await esClient.indices.create({ index, mappings });

      summary.push(
        textFragment(
          `Index "${index}" does not exist. Created new index and applied mapping.`
        )
      );
    } else {
      // putMapping spreads the mapping's own fields — `properties`, `dynamic`
      // and the rest — alongside `index`, rather than nesting them.
      await esClient.indices.putMapping({ index, ...mappings });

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
