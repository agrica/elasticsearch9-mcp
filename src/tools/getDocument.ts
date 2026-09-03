import { Client } from "@elastic/elasticsearch";
import { textFragment, toolError, type ToolResult } from "../toolResult.js";

export async function getDocument(
  esClient: Client,
  index: string,
  id: string
): Promise<ToolResult> {
  try {
    // A missing document is an answer, not a failure: 404 is tolerated so the
    // caller reads "not found" instead of an `Error:` fragment.
    // The generic is the document type: `get<TDocument>` resolves to
    // `GetGetResult<TDocument>`, so the response *is* the document envelope.
    const document = await esClient.get<Record<string, unknown>>(
      { index, id },
      { ignore: [404] }
    );

    if (!document.found) {
      return {
        content: [textFragment(`Document "${id}" not found in "${index}".`)],
      };
    }

    return {
      content: [
        textFragment(
          `Document "${id}" in "${index}" (version ${document._version ?? "unknown"})`
        ),
        textFragment(JSON.stringify(document._source ?? {}, null, 2)),
      ],
    };
  } catch (error) {
    return toolError("Get document failed", error);
  }
}
