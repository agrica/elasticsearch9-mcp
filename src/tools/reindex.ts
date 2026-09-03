import { Client, estypes } from "@elastic/elasticsearch";
import { textFragment, toolError, type ToolResult } from "../toolResult.js";

export async function reindex(
  esClient: Client,
  sourceIndex: string,
  destIndex: string,
  script?: estypes.Script,
  query?: estypes.QueryDslQueryContainer
): Promise<ToolResult> {
  try {
    // Typing the request means a misspelt key — `dest.indx` — fails to compile
    // rather than at the cluster.
    const request: Omit<estypes.ReindexRequest, "body" | "querystring"> = {
      wait_for_completion: false, // async, so large indices do not time out
      source: {
        index: sourceIndex,
        ...(query ? { query } : {}),
      },
      dest: {
        index: destIndex,
      },
      ...(script ? { script } : {}),
    };

    const response = await esClient.reindex(request);

    const taskId = response.task;

    return {
      content: [
        textFragment(`Reindex operation started. Task ID: ${taskId}`),
        textFragment(
          `Source index: ${sourceIndex} -> Destination index: ${destIndex}`
        ),
        textFragment(`Use Task API to monitor progress: GET _tasks/${taskId}`),
      ],
    };
  } catch (error) {
    return toolError("Reindex operation failed", error);
  }
}
