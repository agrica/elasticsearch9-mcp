import { Client } from "@elastic/elasticsearch";
import { textFragment, toolError, type ToolResult } from "../toolResult.js";
import { budgeted, chunkedLines } from "../outputBudget.js";

/**
 * Fetch one document by id.
 *
 * Budgeted, and the reason is the same one that caught `get_mappings`: this was
 * unbounded. `http.max_content_length` defaults to 100 MB, so a cluster really
 * does hold documents of several megabytes, and measured on a 2 MB one this
 * returned 2 000 125 bytes — sixty-one times the budget — in a single result.
 *
 * The identity line is the summary and the `_source` is chunked detail, which
 * puts this tool in the one shape where chunking earns its keep: the blob *is*
 * the answer, so dropping it whole would leave a caller with a header and an
 * apology. Chunked, they get as much of the document as fits and are told how
 * much did not.
 */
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

    return budgeted({
      summary: [
        textFragment(
          `Document "${id}" in "${index}" (version ${document._version ?? "unknown"})`
        ),
      ],
      detail: chunkedLines(JSON.stringify(document._source ?? {}, null, 2)),
      hint:
        "Use search with `_source` filtering on this document's id to return " +
        "only the fields you need.",
    });
  } catch (error) {
    return toolError("Get document failed", error);
  }
}
