import { Client } from "@elastic/elasticsearch";
import { textFragment, toolError, type ToolResult } from "../toolResult.js";
import { budgeted, chunkedLines } from "../outputBudget.js";

/**
 * Follow up an asynchronous operation. `reindex` returns a task id and finishes
 * later, so without this a caller has no way to learn whether the copy
 * completed, how far it got, or why it failed.
 *
 * Budgeted, and this one matters more than its size suggests: `reindex` and
 * `delete_by_query` both end by telling the caller to come here, so it is on
 * the path of every asynchronous operation this server starts. The status is
 * printed verbatim and nothing bounds it — a reindex into a conflicting mapping
 * fails per document and the failures land in `status.failures`.
 *
 * Whether the task finished, and what it is, are the summary. The status blob
 * and the failure are chunked detail.
 */
export async function getTask(
  esClient: Client,
  taskId: string
): Promise<ToolResult> {
  try {
    const response = await esClient.tasks.get({ task_id: taskId });

    const { completed, task, error } = response;
    const summary: ToolResult["content"] = [
      textFragment(
        `Task ${taskId}: ${completed ? "completed" : "still running"}`
      ),
    ];

    if (task) {
      const seconds = Math.round(
        Number(task.running_time_in_nanos ?? 0) / 1_000_000_000
      );
      summary.push(
        textFragment(
          `Action: ${task.action}\nRunning for: ${seconds}s\nCancellable: ${task.cancellable}`
        )
      );
    }

    const detail: ToolResult["content"] = [];

    // For a reindex this carries created/updated/total — the progress a caller
    // actually wants — and also `failures`, which is what makes it unbounded.
    if (task?.status) {
      detail.push(
        ...chunkedLines(`Status: ${JSON.stringify(task.status, null, 2)}`)
      );
    }

    if (error) {
      detail.push(
        ...chunkedLines(`The task failed: ${JSON.stringify(error, null, 2)}`)
      );
    }

    return budgeted({
      summary,
      detail,
      hint:
        "A long `status.failures` list is usually one repeated cause; fix that " +
        "and re-run rather than reading every entry.",
    });
  } catch (error) {
    return toolError("Get task failed", error);
  }
}

/**
 * Every task the cluster is running. Diagnostic rather than follow-up: this is
 * how a long-running search or a stuck reindex nobody kept the id of gets found.
 *
 * Budgeted, because a cluster serving real traffic has a task per in-flight
 * request: measured on 3 000 tasks, 211 971 bytes. The count survives the trim,
 * so a caller can tell "3000 tasks running, here are the first N" from "here
 * are all the tasks" — which is the difference between a partial answer and a
 * wrong one when the question is whether something is stuck.
 */
export async function listTasks(
  esClient: Client,
  actions?: string
): Promise<ToolResult> {
  try {
    const response = await esClient.tasks.list({
      detailed: true,
      ...(actions ? { actions } : {}),
    });

    const nodes = response.nodes ?? {};
    const rows: string[] = [];

    for (const [nodeId, node] of Object.entries(nodes)) {
      const nodeName = node.name ?? nodeId;
      for (const [taskId, task] of Object.entries(node.tasks ?? {})) {
        const seconds = Math.round(
          Number(task.running_time_in_nanos ?? 0) / 1_000_000_000
        );
        rows.push(
          `${taskId} on ${nodeName}: ${task.action} (${seconds}s${
            task.cancellable ? ", cancellable" : ""
          })`
        );
      }
    }

    if (rows.length === 0) {
      return {
        content: [
          textFragment(
            actions
              ? `No task running for actions matching "${actions}".`
              : "No task running."
          ),
        ],
      };
    }

    return budgeted({
      summary: [textFragment(`${rows.length} tasks running`)],
      detail: chunkedLines(rows.join("\n")),
      hint: "Pass `actions` with a pattern (`*reindex*`) to list fewer tasks.",
    });
  } catch (error) {
    return toolError("List tasks failed", error);
  }
}
