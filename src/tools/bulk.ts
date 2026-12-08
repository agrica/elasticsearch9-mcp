import { Client } from "@elastic/elasticsearch";
import {
  textFragment,
  toolError,
  toolRefusal,
  type ToolResult,
} from "../toolResult.js";
import { budgeted } from "../outputBudget.js";
import { rejectBulkTarget } from "./destructive.js";

/** One ndjson action line of a bulk index operation. */
type BulkIndexAction = { index: { _index: string; _id?: string } };

/**
 * The most documents one call will carry.
 *
 * The array was unbounded, and `refresh` was always on — the expensive option —
 * so a model deciding to import fifty thousand documents in a single call would
 * try, and the cluster would wear it. A bound with a message that says to chunk
 * is more useful than a timeout halfway through.
 */
export const MAX_BULK_DOCUMENTS = 1000;

/**
 * What an unusable id field holds, said in a word a caller can act on.
 *
 * Named rather than interpolated, because interpolating the value is the very
 * mistake this message is reporting: a `${id}` here would print
 * "[object Object]" in the explanation of why "[object Object]" is a problem.
 */
function describeId(id: unknown): string {
  if (Array.isArray(id)) return "an array";
  if (typeof id === "object") return "an object";
  return `a ${typeof id}`;
}

export async function bulk(
  esClient: Client,
  index: string,
  documents: Record<string, unknown>[],
  idField?: string,
  refresh?: boolean
): Promise<ToolResult> {
  try {
    if (!documents || documents.length === 0) {
      return toolRefusal("No documents provided for import");
    }

    if (documents.length > MAX_BULK_DOCUMENTS) {
      return toolRefusal(
        `${documents.length} documents in one call exceeds the limit of ${MAX_BULK_DOCUMENTS}. ` +
          `Send them in batches of at most ${MAX_BULK_DOCUMENTS}; each batch is indexed independently.`
      );
    }

    // The index is guarded like every other write target. `bulk` is in the
    // always-on set and its action lines carry `_index` per document, so a
    // wildcard here is not merely refused by the cluster — `_index: "logs-*"`
    // creates an index literally named `logs-*`, which is worse than an error.
    const refusal = rejectBulkTarget(index);
    if (refusal) {
      return toolRefusal(refusal);
    }

    // build the ndjson action/document pairs
    const operations: (BulkIndexAction | Record<string, unknown>)[] = [];

    for (const [position, doc] of documents.entries()) {
      const action: BulkIndexAction = { index: { _index: index } };

      // when an idField is given and present on the document, use it as the
      // document id — Elasticsearch ids are strings
      const id = idField ? doc[idField] : undefined;
      if (id !== undefined && id !== null && id !== "") {
        // The type check is the fix for a silent data loss, not defensive
        // padding. `doc[idField]` is `unknown` — the schema is
        // `z.record(z.string(), z.any())` — and this was `String(id)`, which
        // renders every object as "[object Object]". A composite key, which is
        // what a caller reaches for when no single field is the id, therefore
        // gave every document the *same* id: they overwrote one another, a
        // 1000-document batch left one document on the cluster, and the call
        // reported 1000 successes because each `index` operation did succeed.
        //
        // Refusing rather than falling back to `JSON.stringify`: an object is
        // not an `_id` the caller chose, and inventing one for them is the same
        // wrong answer wearing a different hat. A boolean is refused for the
        // same reason as an object — it can only ever produce two ids.
        if (
          typeof id !== "string" &&
          typeof id !== "number" &&
          typeof id !== "bigint"
        ) {
          return toolRefusal(
            `Document ${position + 1} has "${idField}" holding ${describeId(id)}, ` +
              `which cannot be a document _id. Elasticsearch ids are strings, so ` +
              `every such document would be given the same id and overwrite the ` +
              `others — silently, since each write succeeds. Point idField at a ` +
              `field holding a string or a number, or omit it to let ` +
              `Elasticsearch generate ids. Nothing was sent.`
          );
        }
        action.index._id = String(id);
      }

      operations.push(action);
      operations.push(doc);
    }

    // Refresh defaults on, which is right for the small import a model makes
    // interactively — the documents are searchable straight away, so it can
    // verify its own work. It is wrong for a bulk load, where forcing a refresh
    // per batch is the expensive part, hence the switch.
    const refreshRequested = refresh ?? true;

    // `operations` is the named field the ndjson action/document pairs go in.
    const response = await esClient.bulk({
      refresh: refreshRequested,
      operations,
    });

    const items = response.items;
    const failed = items.filter((item) => item.index?.error);
    const successCount = items.length - failed.length;

    // Nothing landed. That is a failed call, not a completed one with a count
    // of zero: `response.errors` is true, every document was rejected, and a
    // result without `isError` tells the calling model the import worked. The
    // partial case stays a success on purpose — some documents are on the
    // cluster, and the counts say how many.
    if (successCount === 0 && failed.length > 0) {
      const first = failed[0]?.index?.error;
      return toolError(
        "Bulk import failed",
        new Error(
          `All ${failed.length} documents were rejected. First reason: ` +
            `${first?.type ?? "unknown"} — ${first?.reason ?? "no reason given"}`
        )
      );
    }

    const summary: ToolResult["content"] = [
      textFragment(
        `Bulk import completed:\nTotal documents: ${documents.length}\nSuccessfully imported: ${successCount}\nFailed: ${failed.length}\nProcessing time: ${response.took}ms` +
          (refreshRequested
            ? ""
            : "\nRefresh was skipped, so the documents are not searchable yet.")
      ),
    ];

    // a per-document failure is not a tool failure: report each one
    const detail: ToolResult["content"] = [];
    if (failed.length > 0) {
      const errors = failed.map((item) => {
        const error = item.index?.error;
        const id = item.index?._id || "unknown";
        return `ID: ${id} - Error type: ${error?.type}, Reason: ${error?.reason}`;
      });

      detail.push(textFragment(`Failed details:\n${errors.join("\n")}`));
    }

    // The counts are in the summary and survive; the per-document reasons are
    // detail. A thousand identical mapping errors do not need a thousand lines
    // to be acted on.
    return budgeted({
      summary,
      detail,
      hint: "Send a smaller batch to see every failure reason.",
    });
  } catch (error) {
    return toolError("Bulk import failed", error);
  }
}
