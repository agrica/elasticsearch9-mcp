import { Client, estypes } from "@elastic/elasticsearch";
import {
  textFragment,
  toolError,
  toolRefusal,
  type ToolResult,
} from "../toolResult.js";
import { budgeted, chunkedLines } from "../outputBudget.js";
import { rejectBulkTarget } from "./destructive.js";

export async function createIndexTemplate(
  esClient: Client,
  name: string,
  indexPatterns: string[],
  template: estypes.IndicesPutIndexTemplateIndexTemplateMapping,
  priority?: number,
  version?: number
): Promise<ToolResult> {
  try {
    // Typing the request means a misspelt key fails to compile rather than at
    // the cluster.
    const request: Omit<
      estypes.IndicesPutIndexTemplateRequest,
      "body" | "querystring"
    > = {
      name,
      index_patterns: indexPatterns,
      template: {
        settings: template.settings || {},
        mappings: template.mappings || {},
        aliases: template.aliases || {},
      },
    };

    if (priority !== undefined) {
      request.priority = priority;
    }

    if (version !== undefined) {
      request.version = version;
    }

    const response = await esClient.indices.putIndexTemplate(request);

    return {
      content: [
        textFragment(`Index template "${name}" created successfully.`),
        textFragment(`Index patterns: ${indexPatterns.join(", ")}`),
        textFragment(
          response.acknowledged
            ? "Template was acknowledged by the cluster."
            : "Template was not acknowledged. Check cluster status."
        ),
      ],
    };
  } catch (error) {
    return toolError("Create index template failed", error);
  }
}

export async function getIndexTemplate(
  esClient: Client,
  name?: string
): Promise<ToolResult> {
  try {
    const params: { name?: string } = {};
    if (name) {
      params.name = name;
    }

    // Elasticsearch answers a missing named template with 404. Tolerating it
    // turns that into the "no template found" message below instead of an
    // `Error:` fragment. The cast is what keeps that honest: on the tolerated
    // 404 the cluster returns an error document, so `index_templates` is absent
    // at runtime while the generated type declares it required.
    const response = (await esClient.indices.getIndexTemplate(params, {
      ignore: [404],
    })) as Partial<estypes.IndicesGetIndexTemplateResponse>;

    const templates = response.index_templates ?? [];

    if (templates.length === 0) {
      return {
        content: [
          textFragment(
            name
              ? `No template found with name "${name}"`
              : "No index templates found"
          )
        ],
      };
    }

    const described = templates
      .map((template) => {
        const patterns = template.index_template.index_patterns || [];
        const version = template.index_template.version || "Not specified";
        const priority = template.index_template.priority || "Not specified";

        const patternsText = Array.isArray(patterns)
          ? patterns.join(", ")
          : patterns;

        return (
          `Template: ${template.name}\nIndex patterns: ${patternsText}\n` +
          `Version: ${version}\nPriority: ${priority}`
        );
      })
      .join("\n\n");

    // Budgeted, and chunked rather than one fragment per template. Measured on
    // 500 templates: 57 183 bytes across 500 fragments, where one fragment per
    // template also made the trim granularity one template — fine — but left
    // the count nowhere a caller could read it once the trim happened. The
    // count is now the summary, so a shortened list still says how many
    // templates the cluster holds.
    return budgeted({
      summary: [
        textFragment(
          `${templates.length} index template${templates.length === 1 ? "" : "s"}`
        ),
      ],
      detail: chunkedLines(described),
      hint: "Pass `name` to fetch one template instead of every one.",
    });
  } catch (error) {
    return toolError("Get index template failed", error);
  }
}

/**
 * Delete one composable index template.
 *
 * Registered in the destructive set, and guarded like the rest of it. The API
 * takes `Names` — the client's own generated documentation says "Comma-separated
 * list of index template names used to limit the request. Wildcard (*)
 * expressions are supported" — so an unguarded `*` here deletes every
 * composable template on the cluster, and Elasticsearch acknowledges it without
 * a word. The guard is the same one the three tools in `destructive.ts` call,
 * for the same reason: `ES_ALLOW_DESTRUCTIVE` says deleting is permitted here,
 * not that a pattern may decide the blast radius.
 */
export async function deleteIndexTemplate(
  esClient: Client,
  name: string
): Promise<ToolResult> {
  try {
    const refusal = rejectBulkTarget(name, "template", "templates");
    if (refusal) {
      return toolRefusal(refusal);
    }

    const response = await esClient.indices.deleteIndexTemplate({ name });

    return {
      content: [
        textFragment(
          response.acknowledged
            ? `Index template "${name}" deleted successfully.`
            : `Index template delete request sent, but not acknowledged. Check cluster status.`
        ),
      ],
    };
  } catch (error) {
    return toolError("Delete index template failed", error);
  }
}
