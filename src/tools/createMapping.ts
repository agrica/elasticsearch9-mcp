import { Client, estypes } from "@elastic/elasticsearch";
import {
  textFragment,
  toolError,
  toolRefusal,
  type ToolResult,
} from "../toolResult.js";
import { budgeted, chunkedLines } from "../outputBudget.js";
import { refuseMultiIndexAlias, rejectBulkTarget } from "./destructive.js";
import {
  INDEX_RESOLUTION_PARAMETERS,
  stripRequestParameters,
} from "./requestFields.js";

/**
 * The request parameters of `putMapping` that are not mapping fields.
 *
 * `timeout` and `write_index_only` are on top of the shared set because they
 * are query parameters here while `timeout` is a legitimate body field on other
 * APIs — see src/tools/requestFields.ts.
 */
const NOT_MAPPING_FIELDS = [
  "timeout",
  "write_index_only",
  ...INDEX_RESOLUTION_PARAMETERS,
] as const;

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

    // And the string check is not the whole guard, for the reason
    // `delete_by_query` learned it: an alias contains no wildcard, no comma and
    // is not `_all`, and reaches every index behind it. Measured on 9.1.0 —
    // three indices, one alias, one `create_mapping` against the alias name,
    // and the field appeared on all three while the summary named the alias.
    // This rule was written in destructive.ts, documented as applying to every
    // tool that writes, and then applied to one.
    const aliasRefusal = await refuseMultiIndexAlias(
      esClient,
      index,
      "Writing a mapping through it"
    );
    if (aliasRefusal) {
      return toolRefusal(aliasRefusal);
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

    // Echo back what the cluster now holds. getMapping keys its response by the
    // concrete indices the name resolved to, so a lookup under the name the
    // caller passed misses whenever that name is an alias — including the
    // single-index alias the guard above allows through on purpose.
    const updatedMappings = await esClient.indices.getMapping({ index });

    const resolvedNames = Object.keys(updatedMappings);
    const soleName = resolvedNames.length === 1 ? resolvedNames[0] : undefined;
    const currentMapping =
      updatedMappings[index]?.mappings ??
      (soleName ? updatedMappings[soleName]?.mappings : undefined);

    // What this branch used to say — "expected when it is an alias or a
    // pattern" — was reassurance offered on the one signal that the write had
    // landed somewhere other than the name in the summary. It states where the
    // write went now, and says how to check.
    if (!currentMapping) {
      summary.push(
        textFragment(
          resolvedNames.length > 0
            ? `\nMapping applied. "${index}" resolved to ${resolvedNames.length} ` +
                `indices (${resolvedNames.slice(0, 10).join(", ")}), so no single ` +
                `mapping is echoed below. Read one of them with get_mappings.`
            : `\nMapping applied, but the cluster echoed no mapping back for ` +
                `"${index}". Read it with get_mappings to confirm what was stored.`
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
