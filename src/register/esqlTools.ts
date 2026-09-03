import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ClientSource } from "../auth/clientSource.js";
import { clientRunner } from "./clientRunner.js";
import { requiredText } from "./schemas.js";
import { ESQL_QUERY_OUTPUT } from "./outputSchemas.js";
import {
  esqlQuery,
  ESQL_IMPLICIT_ROW_LIMIT,
  ESQL_MAX_ROWS,
} from "../tools/esql.js";

/**
 * The ES|QL tool set: one tool, gated by ES_ESQL_TOOLS.
 *
 * Read-only, so it is safe to enable in production like the diagnostic set —
 * and that is measured rather than assumed: the parser's error for an invented
 * command enumerates all 17, none of which writes. It is gated all the same,
 * because the tool costs real schema bytes in every session and assumes the
 * calling model knows a query language.
 */
export function registerEsqlTools(server: McpServer, source: ClientSource): void {
  const call = clientRunner(source);

  server.registerTool(
    "esql_query",
    {
      title: "ES|QL query",
      // Five claims, each measured, each of which a caller gets wrong
      // unprompted. Nothing here restates what the name already says.
      description:
        "Run an ES|QL query and get a table back. Read-only: no ES|QL command writes. " +
        "FROM takes an index, a wildcard, an alias, or a data stream by its logical name — " +
        "which is the only way to reach one here, since list_indices reports backing indices instead. " +
        "There is no highlighting. Without an explicit LIMIT the answer stops at " +
        `${ESQL_IMPLICIT_ROW_LIMIT} rows and still reports itself complete, so pass one (up to ` +
        `${ESQL_MAX_ROWS}) or aggregate with STATS. COMPLETION needs an inference endpoint, ` +
        "which a basic licence refuses.",
      inputSchema: {
        query: requiredText(
          'ES|QL query, e.g. FROM logs-* | WHERE log.level == "ERROR" | STATS n = COUNT(*) BY service.name | SORT n DESC',
          "An ES|QL query is required"
        ),

        params: z
          .array(z.any())
          .optional()
          .describe(
            "Values for the ? placeholders in the query, in order. Use these instead of building values into the query text."
          ),
      },
      outputSchema: ESQL_QUERY_OUTPUT,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ query, params }, extra) => call(extra, (es) => esqlQuery(es, query, params))
  );
}
