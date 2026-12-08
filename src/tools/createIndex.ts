import { Client, estypes } from "@elastic/elasticsearch";
import {
  textFragment,
  toolError,
  toolRefusal,
  type ToolResult,
} from "../toolResult.js";
import { rejectBulkTarget } from "./destructive.js";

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

    // No strip here, deliberately, where `create_mapping` and `search` need
    // one. Neither object is *spread* into the request — each is assigned to
    // its own key — so nothing in them can reach the request path or the
    // querystring. And `index` is a legitimate top-level key of
    // `IndicesIndexSettings`: `{"settings":{"index":{"number_of_shards":2}}}`
    // is the canonical nested spelling, accepted by 9.1.0 and confirmed by
    // reading the setting back. Stripping it dropped every such block in
    // silence, which is a settings loss reported as a success.
    const response = await esClient.indices.create({
      index,
      ...(settings ? { settings } : {}),
      ...(mappings ? { mappings } : {}),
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
