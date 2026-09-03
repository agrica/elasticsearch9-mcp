import { Client } from "@elastic/elasticsearch";
import { textFragment, toolError, type ToolResult } from "../toolResult.js";
import { budgeted, chunkedLines } from "../outputBudget.js";

/**
 * Cluster health, and per-index health when asked for.
 *
 * Budgeted, because `includeIndices` makes the answer linear in the index
 * count: measured on a year of daily indices, 52 417 bytes — 1.6x the budget —
 * and 143 222 on a thousand indices. That overrun was hidden for a while by a
 * fixture whose 365 rows carried only 84 distinct names, which mattered here
 * and nowhere else because this is the one response keyed *by index name*. See
 * the fixture assertion in test/outputScale.test.ts.
 *
 * The cluster-level block is the summary and never goes: a caller that loses
 * the status has lost the thing it asked about. The per-index blocks are
 * detail.
 */
export async function getClusterHealth(
  esClient: Client,
  includeIndices: boolean = false
): Promise<ToolResult> {
  try {
    const health = await esClient.cluster.health({
      level: includeIndices ? "indices" : "cluster",
    });

    // cluster-level overview
    const summary: ToolResult["content"] = [
      textFragment(
        `Cluster Name: ${health.cluster_name}\nStatus: ${health.status}\nNodes: ${health.number_of_nodes}\nData Nodes: ${health.number_of_data_nodes}\nActive Shards: ${health.active_shards}\nActive Primary Shards: ${health.active_primary_shards}\nRelocating Shards: ${health.relocating_shards}\nInitializing Shards: ${health.initializing_shards}\nUnassigned Shards: ${health.unassigned_shards}\nPending Tasks: ${health.number_of_pending_tasks}\n`
      ),
    ];

    // index-level detail, only when asked for
    const entries = includeIndices ? Object.entries(health.indices ?? {}) : [];

    // The indices that are not green go in the summary by name, for the
    // `list_indices` reason: on a large cluster the useful line is the one
    // naming what is broken, and letting the budget cut it while keeping 200
    // green ones would answer the wrong question.
    const unhealthy = entries.filter(([, index]) => index.status !== "green");
    if (unhealthy.length > 0) {
      summary.push(
        textFragment(
          `${unhealthy.length} of ${entries.length} indices not green: ` +
            unhealthy
              .map(([indexName, index]) => `${indexName} (${index.status})`)
              .join(", ")
        )
      );
    }

    const described = entries
      .map(
        ([indexName, indexHealth]) =>
          `Index: ${indexName}\n  Status: ${indexHealth.status}\n  Primary Shards: ${indexHealth.number_of_shards}\n  Replicas: ${indexHealth.number_of_replicas}\n  Active Shards: ${indexHealth.active_shards}\n  Active Primary Shards: ${indexHealth.active_primary_shards}\n  Unassigned Shards: ${indexHealth.unassigned_shards}`
      )
      .join("\n\n");

    return budgeted({
      summary,
      detail:
        described.length > 0
          ? chunkedLines(`Indices Health Status:\n${described}`)
          : [],
      hint:
        "Omit includeIndices for the cluster answer alone, or use list_indices " +
        "with a pattern to look at a subset.",
    });
  } catch (error) {
    return toolError("Failed to get cluster health", error);
  }
}
