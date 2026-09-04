import { Client } from "@elastic/elasticsearch";
import { textFragment, toolError, type ToolResult } from "../toolResult.js";
import { budgeted, chunkedLines } from "../outputBudget.js";

/**
 * Which aliases point where. A caller needs this to know whether a name it is
 * about to query is a concrete index or an alias — which changes what
 * `get_mappings` returns, and what a write would hit.
 *
 * Budgeted, because called without an index this is a whole-cluster listing and
 * nothing bounds how many indices carry an alias: measured over a year of daily
 * indices, 218 980 bytes. The count is the summary and the lines are detail, so
 * a trimmed answer still says how many aliases exist rather than implying that
 * what fit is all there is.
 */
export async function getAliases(
  esClient: Client,
  index?: string
): Promise<ToolResult> {
  try {
    const response = await esClient.indices.getAlias(
      { ...(index ? { index } : {}) },
      { ignore: [404] }
    );

    // `GET /_alias` answers with *every* index, each carrying an `aliases` key
    // — empty when it has none. Filtering on the key's presence therefore kept
    // every index on the cluster, so the friendly branch below was unreachable
    // except on a cluster with no indices at all, and the summary counted
    // indices rather than aliased ones. The count is what has to be right: it
    // is the line that survives a trim.
    const entries = Object.entries(response).filter(
      ([, value]) =>
        value &&
        typeof value === "object" &&
        Object.keys((value as { aliases?: object }).aliases ?? {}).length > 0
    );

    if (entries.length === 0) {
      return {
        content: [
          textFragment(
            index
              ? `No alias found for "${index}".`
              : "No alias defined on this cluster."
          ),
        ],
      };
    }

    const described = entries.flatMap(([indexName, value]) => {
      const aliases = Object.keys(value.aliases ?? {});
      return aliases.length > 0
        ? [`${indexName} <- ${aliases.join(", ")}`]
        : [];
    });

    return budgeted({
      summary: [textFragment(`${described.length} indices carry an alias`)],
      detail: chunkedLines(described.join("\n")),
      hint: "Pass `index` with a wildcard (`logs-2026.08.*`) to ask about fewer indices.",
    });
  } catch (error) {
    return toolError("Get aliases failed", error);
  }
}
