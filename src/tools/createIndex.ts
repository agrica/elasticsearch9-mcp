import { Client, estypes } from "@elastic/elasticsearch";
import {
  textFragment,
  toolError,
  toolRefusal,
  type ToolResult,
} from "../toolResult.js";
import { rejectBulkTarget } from "./destructive.js";
import { stripRequestParameters } from "./requestFields.js";

export async function createIndex(
  esClient: Client,
  index: string,
  settings?: estypes.IndicesIndexSettings,
  mappings?: estypes.MappingTypeMapping
): Promise<ToolResult> {
  try {
    // Elasticsearch refuses these itself — an index name may not contain `*`,
    // `?` or a comma — but the refusal comes back in cluster vocabulary, about
    // invalid characters, for what is really the same mistake the other write
    // tools name properly. Guarding here keeps the rule in one place rather
    // than in one place plus whatever each API happens to enforce.
    const refusal = rejectBulkTarget(index);
    if (refusal) {
      return toolRefusal(refusal);
    }

    const response = await esClient.indices.create({
      index,
      ...(settings ? { settings: stripRequestParameters(settings) } : {}),
      ...(mappings ? { mappings: stripRequestParameters(mappings) } : {}),
    });

    if (response.acknowledged) {
      return {
        content: [
          textFragment(
            `Index "${index}" created successfully!\nShards: ${
              response.shards_acknowledged
                ? "acknowledged"
                : "awaiting acknowledgement"
            }`
          ),
        ],
      };
    }

    return {
      content: [
        textFragment(
          `Index "${index}" creation request was sent but not acknowledged. Check the cluster status.`
        ),
      ],
    };
  } catch (error) {
    return toolError("Create index failed", error);
  }
}
