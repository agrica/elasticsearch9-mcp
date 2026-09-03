import { Client, estypes } from "@elastic/elasticsearch";
import { textFragment, toolError, type ToolResult } from "../toolResult.js";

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
    const content: ToolResult["content"] = templates.map((template) => {
      const patterns = template.index_template.index_patterns || [];
      const version = template.index_template.version || "Not specified";
      const priority = template.index_template.priority || "Not specified";

      const patternsText = Array.isArray(patterns)
        ? patterns.join(", ")
        : patterns;

      return textFragment(
        `Template: ${template.name}\nIndex patterns: ${patternsText}\nVersion: ${version}\nPriority: ${priority}\n`
      );
    });

    if (content.length === 0) {
      content.push(
        textFragment(
          name
            ? `No template found with name "${name}"`
            : "No index templates found"
        )
      );
    }

    return { content };
  } catch (error) {
    return toolError("Get index template failed", error);
  }
}

export async function deleteIndexTemplate(
  esClient: Client,
  name: string
): Promise<ToolResult> {
  try {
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
