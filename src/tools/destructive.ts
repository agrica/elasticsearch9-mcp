import { Client, estypes } from "@elastic/elasticsearch";
import {
  textFragment,
  toolError,
  toolRefusal,
  type ToolResult,
} from "../toolResult.js";

/**
 * These tools are registered only when ES_ALLOW_DESTRUCTIVE is set. The guard
 * below applies anyway: the environment variable says "deleting is allowed
 * here", not "delete whatever a pattern happens to match". A wildcard reaching
 * `indices.delete` is how one mistyped argument removes every log index, and
 * Elasticsearch will not ask for confirmation.
 *
 * `noun` exists because this guard is not only about indices. Every destructive
 * tool in this server must call it, and one of them — `delete_index_template`,
 * which lives in `createIndexTemplate.ts` beside the tools it belongs with —
 * addresses templates. The API there takes `Names`: a comma-separated list with
 * wildcards supported, so `*` deletes every composable template on the cluster.
 * Keeping the wording accurate is what makes the refusal actionable, and
 * keeping the check in one place is what stops the next destructive tool from
 * shipping without it.
 */
export function rejectBulkTarget(
  name: string,
  noun = "index",
  plural = "indices"
): string | null {
  const target = name.trim();

  if (target.includes("*") || target.includes("?")) {
    return `Refusing to act on the pattern "${target}": name one concrete ${noun}. A wildcard here could match far more than intended.`;
  }
  if (target.includes(",")) {
    return `Refusing to act on a list of ${plural} ("${target}"): call this once per ${noun}, so each one is a deliberate decision.`;
  }
  // Lowercased, and `*` is not retested here: the wildcard branch above has
  // already returned for it, so `|| target === "*"` was a line that could not
  // run. Elasticsearch rejects an uppercase index name, but `_all` is not an
  // index name — it is an API keyword, and `_ALL` reaches the same API.
  if (target.toLowerCase() === "_all") {
    return `Refusing to act on "${target}": that is every ${noun} on the cluster.`;
  }
  return null;
}

/**
 * How many concrete indices a target name actually reaches.
 *
 * `rejectBulkTarget` refuses a name that *looks* like more than one index — a
 * wildcard, a comma list, `_all`. An alias contains none of those characters
 * and reaches every index it covers, so it walks straight through. Measured on
 * a live 9.1.0 cluster: three indices behind one alias, one `_delete_by_query`
 * against the alias name, `"deleted": 3` across all three. The guard's own
 * stated contract — "call this once per index, so each one is a deliberate
 * decision" — was satisfied on the string and defeated on the cluster.
 *
 * Only `delete_by_query` needs this, and that is a finding rather than an
 * oversight: Elasticsearch refuses the other two itself, verified on the same
 * cluster. `DELETE /<alias>` answers "matches an alias, specify the
 * corresponding concrete indices instead"; `DELETE /<alias>/_doc/<id>` answers
 * "no write index is defined for alias" unless the alias designates one, and a
 * write index is one index. Pre-flighting those would spend a round trip to
 * reproduce a refusal the cluster already gives.
 *
 * A data stream is deliberately *not* refused. It reaches every backing index
 * too, but unlike an alias there is no narrower call to redirect the caller to
 * — a data stream's older backing indices reject writes, so "name one index
 * instead" would be advice that does not work. It is named in the result
 * instead, so the blast radius is stated rather than assumed.
 */
export type DeleteTarget =
  | { kind: "index" }
  | { kind: "alias"; indices: string[] }
  | { kind: "dataStream"; backingIndices: number };

/** Names listed in a refusal before it starts costing more than it explains. */
const NAMES_IN_REFUSAL = 10;

function asArray(indices: string | string[] | undefined): string[] {
  if (indices === undefined) return [];
  return Array.isArray(indices) ? indices : [indices];
}

export async function resolveDeleteTarget(
  esClient: Client,
  name: string
): Promise<DeleteTarget> {
  // 404 means the name does not exist, which is not this guard's business:
  // letting the request through gives the caller Elasticsearch's own
  // index_not_found_exception rather than a second opinion about it.
  const resolved = await esClient.indices.resolveIndex(
    { name },
    { ignore: [404] }
  );

  const alias = resolved.aliases?.[0];
  if (alias) {
    return { kind: "alias", indices: asArray(alias.indices as any) };
  }

  const stream = resolved.data_streams?.[0];
  if (stream) {
    return {
      kind: "dataStream",
      backingIndices: asArray(stream.backing_indices as any).length,
    };
  }

  return { kind: "index" };
}

/**
 * The refusal for a name that is an alias over more than one index, or nothing.
 *
 * Factored out of `delete_by_query` because it was written there, documented as
 * a rule, and then applied nowhere else — the same shape as the
 * `rejectBulkTarget` lapse that let `delete_index_template` take a wildcard for
 * four releases. `create_mapping` and `reindex`'s destination are writes with
 * exactly the same reach: measured on 9.1.0, `PUT /<alias>/_mapping` over a
 * three-index alias added the field to all three, and the tool reported
 * `Updated mapping for index "<alias>"`.
 *
 * `action` names what is being refused, so the sentence reads as the tool's own
 * — "Writing a mapping through it", "Reindexing into it" — rather than as a
 * generic guard the caller has to map onto what they asked for.
 */
export async function refuseMultiIndexAlias(
  esClient: Client,
  name: string,
  action: string
): Promise<string | undefined> {
  return aliasRefusalFor(await resolveDeleteTarget(esClient, name), name, action);
}

/**
 * The same refusal, for a caller that has already resolved the name.
 *
 * `delete_by_query` reads the resolved target for its own result — a data
 * stream's backing-index count goes into the sentence it returns — so going
 * through the async wrapper there would ask `_resolve/index` twice for one
 * call.
 */
export function aliasRefusalFor(
  target: DeleteTarget,
  name: string,
  action: string
): string | undefined {
  if (target.kind !== "alias" || target.indices.length <= 1) return undefined;

  const listed = target.indices.slice(0, NAMES_IN_REFUSAL);
  const rest = target.indices.length - listed.length;
  return (
    `Refusing to act on "${name}": it is an alias covering ` +
    `${target.indices.length} indices (${listed.join(", ")}` +
    `${rest > 0 ? `, and ${rest} more` : ""}). ${action} would run against ` +
    `all of them at once. Name one concrete index, so each one is a ` +
    `deliberate decision.`
  );
}

export async function deleteIndex(
  esClient: Client,
  index: string
): Promise<ToolResult> {
  try {
    const refusal = rejectBulkTarget(index);
    if (refusal) {
      return toolRefusal(refusal);
    }

    const response = await esClient.indices.delete({ index });

    return {
      content: [
        textFragment(
          response.acknowledged
            ? `Index "${index}" deleted, with every document it held.`
            : `Delete request for "${index}" was not acknowledged. Check the cluster status.`
        ),
      ],
    };
  } catch (error) {
    return toolError("Delete index failed", error);
  }
}

export async function deleteDocument(
  esClient: Client,
  index: string,
  id: string
): Promise<ToolResult> {
  try {
    const refusal = rejectBulkTarget(index);
    if (refusal) {
      return toolRefusal(refusal);
    }

    // 404 is an answer here, not a failure: the document is already gone.
    const response = await esClient.delete(
      { index, id, refresh: true },
      { ignore: [404] }
    );

    return {
      content: [
        textFragment(
          response.result === "not_found"
            ? `Document "${id}" does not exist in "${index}"; nothing was deleted.`
            : `Document "${id}" deleted from "${index}".`
        ),
      ],
    };
  } catch (error) {
    return toolError("Delete document failed", error);
  }
}

export async function deleteByQuery(
  esClient: Client,
  index: string,
  query: estypes.QueryDslQueryContainer
): Promise<ToolResult> {
  try {
    const refusal = rejectBulkTarget(index);
    if (refusal) {
      return toolRefusal(refusal);
    }

    // The guard above reads the string; this one asks the cluster. See
    // resolveDeleteTarget: an alias is the way one name reaches many indices
    // without containing a single character the string check looks for.
    const target = await resolveDeleteTarget(esClient, index);
    const aliasRefusal = aliasRefusalFor(target, index, "Deleting through it");
    if (aliasRefusal) return toolRefusal(aliasRefusal);

    // wait_for_completion: false, and this is a correctness fix rather than a
    // performance one. Run synchronously, the call blocked until Elasticsearch
    // finished; past the client's request timeout it reported
    // `Error: Request timed out` while the cluster carried on deleting. The
    // model was told a destructive operation had failed while it was
    // succeeding — and a model that retries then deletes against a moving
    // target. `reindex` already worked this way; the most dangerous tool did
    // not.
    const response = await esClient.deleteByQuery({
      index,
      refresh: true,
      wait_for_completion: false,
      query,
    });

    const task = response.task;

    // A data stream is one name over many backing indices. It is allowed
    // through — see resolveDeleteTarget — but the caller is told what it just
    // started against, because "one index" is what the name looks like.
    const span =
      target.kind === "dataStream"
        ? ` (a data stream over ${target.backingIndices} backing ` +
          `${target.backingIndices === 1 ? "index" : "indices"}) `
        : " ";

    return {
      content: [
        textFragment(
          task
            ? `Deletion started on "${index}"${span}as task ${task}. It runs in the background: ` +
                `call get_task with this id to see progress, how many documents were ` +
                `deleted, and any failures. Documents are still being removed until it completes.`
            : `Deletion was accepted for "${index}" but Elasticsearch returned no task id, ` +
                `so its progress cannot be followed. Check the cluster's task list.`
        ),
      ],
    };
  } catch (error) {
    return toolError("Delete by query failed", error);
  }
}

// The synchronous branch's formatting — deleted / total / version conflicts /
// failures — is gone with it. Those counts now live in the task document, so
// `get_task` is where they are read, and keeping a second renderer here for a
// response shape this tool no longer receives would be dead code.
