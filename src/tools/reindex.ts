import { Client, estypes } from "@elastic/elasticsearch";
import {
  textFragment,
  toolError,
  toolRefusal,
  type ToolResult,
} from "../toolResult.js";
import { refuseMultiIndexAlias, rejectBulkTarget } from "./destructive.js";

/**
 * What a reindex script is allowed to touch.
 *
 * In the reindex context Painless does not merely transform a document: `ctx`
 * exposes `_index`, `_id`, `_routing`, `_version` and `op`, so a script decides
 * *where* each document lands and whether it is written or deleted. Measured on
 * 9.1.0 — `ctx._index = "victim"; ctx._id = "keepme"; ctx.op = "delete"` on a
 * reindex declared `src` to `dst` removed the document from `victim`, which the
 * caller never named, and the response reported `"deleted": 1`. This tool is in
 * the set that is always registered, so that happened with
 * `ES_ALLOW_DESTRUCTIVE` unset: the whole point of the destructive gate,
 * bypassed by a string.
 *
 * So the rule is an allowlist: `ctx` may be followed by `._source` and by
 * nothing else. A list of forbidden names would be the obvious shape and the
 * wrong one — `ctx["_index"]` spells the same thing without the dot, and
 * `def k = "_ind" + "ex"; ctx[k] = …` spells it without the name at all. Aliasing
 * (`def c = ctx`) is caught too, because `ctx` is then followed by `;`.
 *
 * What it costs: a script mentioning `ctx` in a comment or a string literal is
 * refused. That is the safe direction, and the refusal says what the rule is.
 * What remains available is exactly the tool's documented purpose — transform
 * each document while copying — which needs `ctx._source` and nothing more.
 */
const CTX_BEYOND_SOURCE = /\bctx\b(?!\s*\.\s*_source\b)/;

export async function reindex(
  esClient: Client,
  sourceIndex: string,
  destIndex: string,
  script?: estypes.Script,
  query?: estypes.QueryDslQueryContainer,
  overwrite?: boolean
): Promise<ToolResult> {
  try {
    // Both ends are guarded, and for different reasons. A wildcard source
    // copies the whole cluster into one index; a wildcard destination is not a
    // destination at all.
    const sourceRefusal = rejectBulkTarget(sourceIndex);
    if (sourceRefusal) return toolRefusal(`Source: ${sourceRefusal}`);

    const destRefusal = rejectBulkTarget(destIndex);
    if (destRefusal) return toolRefusal(`Destination: ${destRefusal}`);

    // The destination gets the cluster-side check too, for the reason
    // `delete_by_query` and `create_mapping` do: an alias carries none of the
    // characters the string check looks for and still reaches many indices.
    // Only the destination — reindexing *from* a many-index alias is a normal
    // thing to want, and it is a read. Writing into one is not: Elasticsearch
    // resolves the alias's write index if it has one and fails confusingly if
    // it does not, and neither outcome is the index the caller named.
    const destAlias = await refuseMultiIndexAlias(
      esClient,
      destIndex,
      "Reindexing into it"
    );
    if (destAlias) return toolRefusal(`Destination: ${destAlias}`);

    const scriptSource = typeof script?.source === "string" ? script.source : "";
    if (CTX_BEYOND_SOURCE.test(scriptSource)) {
      return toolRefusal(
        `This script reaches past \`ctx._source\`, and a reindex script that does ` +
          `can write to and delete from indices this call never named — including ` +
          `with the destructive tools switched off. A script here may read and ` +
          `write \`ctx._source\` only. Rewrite the transformation in those terms, ` +
          `or copy without a script and change the documents afterwards.`
      );
    }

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
        // `op_type` defaults to `index` at the cluster, which silently replaces
        // any document sharing an `_id` with one being copied. "Copy documents
        // between indices" does not warn a caller that the copy can destroy
        // what is already in the target, so the default here is the safe one
        // and overwriting is something a caller asks for.
        ...(overwrite ? {} : { op_type: "create" as const }),
      },
      ...(script ? { script } : {}),
    };

    const response = await esClient.reindex(request);

    const taskId = response.task;

    // Without the task id there is nothing to poll, and printing `undefined`
    // into the follow-up command sends the model to `GET _tasks/undefined`.
    // `delete_by_query` already had this branch; this tool did not.
    if (taskId === undefined || taskId === null || taskId === "") {
      return {
        content: [
          textFragment(
            `Reindex from "${sourceIndex}" to "${destIndex}" was accepted, but ` +
              `Elasticsearch returned no task id, so its progress cannot be ` +
              `followed. Check the cluster's task list with list_tasks.`
          ),
        ],
      };
    }

    return {
      content: [
        textFragment(`Reindex operation started. Task ID: ${taskId}`),
        textFragment(
          `Source index: ${sourceIndex} -> Destination index: ${destIndex}` +
            (overwrite
              ? "\nOverwriting: a document already in the destination is replaced when a copied document shares its _id."
              : "\nDocuments already in the destination are kept: a copied document sharing an _id is reported as a version conflict rather than replacing it.")
        ),
        textFragment(`Use Task API to monitor progress: GET _tasks/${taskId}`),
      ],
    };
  } catch (error) {
    return toolError("Reindex operation failed", error);
  }
}
