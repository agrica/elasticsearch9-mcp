import { Client } from "@elastic/elasticsearch";
import { textFragment, toolError, type ToolResult } from "../toolResult.js";
import { budgeted, chunkedJson, fitRecords } from "../outputBudget.js";

type DataStreamInfo = {
  name: string;
  status?: string;
  generation?: number;
  backingIndices: number;
};

/**
 * The data streams matching the pattern, and the backing indices they own.
 *
 * `{ ignore: [404] }` because a pattern matching no data stream answers 404,
 * and that is "there are none" rather than a failure — the same tolerance
 * `get_index_template` needs. The options object is merged, not replaced, by
 * the cancellation wrapper, so `ignore` and `signal` coexist.
 */
async function dataStreamsFor(
  esClient: Client,
  target: string
): Promise<{ streams: DataStreamInfo[]; backing: Set<string> }> {
  const response = await esClient.indices.getDataStream(
    { name: target },
    { ignore: [404] }
  );

  const streams: DataStreamInfo[] = [];
  const backing = new Set<string>();

  for (const stream of response.data_streams ?? []) {
    for (const index of stream.indices ?? []) backing.add(index.index_name);
    streams.push({
      name: stream.name,
      status: stream.status === undefined ? undefined : String(stream.status),
      generation: stream.generation,
      backingIndices: (stream.indices ?? []).length,
    });
  }

  return { streams, backing };
}

/**
 * List Elasticsearch indices and data streams, optionally filtered.
 *
 * `pattern` reaches both APIs as an Elasticsearch wildcard (`log-*`), not a
 * regex.
 *
 * Two calls rather than one, because `_cat/indices` cannot answer the question:
 * on a data stream it reports the backing index — `.ds-name-2026.09.03-000001`
 * — and never the logical name, which is the only name a caller can query. A
 * model exploring the cluster would otherwise never learn that the data stream
 * exists.
 */
export async function listIndices(
  esClient: Client,
  pattern?: string,
  verbose?: boolean
): Promise<ToolResult> {
  try {
    const target = pattern || "*";

    const [response, { streams, backing }] = await Promise.all([
      esClient.cat.indices({
        format: "json",
        index: target,
        // Sizes in bytes, so a caller can compare them instead of parsing "4.7gb".
        bytes: "b",
      }),
      dataStreamsFor(esClient, target),
    ]);

    const indicesInfo = response.map((index) => ({
      index: index.index,
      health: index.health,
      status: index.status,
      // The cat API returns dotted keys; the camelCase aliases exist only in
      // the type definitions and are undefined at runtime.
      docsCount: index["docs.count"],
      storeSizeBytes: index["store.size"],
    }));

    // Backing indices fold away unless asked for. A year of daily logs is 365
    // of them, and they are what fills the budget: adding the one useful data
    // stream line in the middle of 365 useless ones would make this worse, not
    // better. `verbose` already means "give me the rows" everywhere else here.
    const plain = indicesInfo.filter(
      (index) => index.index === undefined || !backing.has(index.index)
    );
    const listed = verbose ? indicesInfo : plain;
    const hidden = indicesInfo.length - plain.length;

    const streamLines = streams.map(
      (stream) =>
        `${stream.name}  ${stream.status ?? "?"}  data stream  ` +
        `backing=${stream.backingIndices}  generation=${stream.generation ?? "?"}`
    );

    const indexLines = listed.map(
      (index) =>
        `${index.index}  ${index.health ?? "?"} ${index.status ?? "?"}  ` +
        `docs=${index.docsCount ?? "?"}  bytes=${index.storeSizeBytes ?? "?"}`
    );

    const unhealthy = listed.filter(
      (index) => index.health !== "green" && index.health !== undefined
    );

    const counted =
      `Found ${streams.length} data stream${streams.length === 1 ? "" : "s"} and ` +
      `${plain.length} ind${plain.length === 1 ? "ex" : "ices"}`;

    let headline =
      counted +
      (unhealthy.length > 0
        ? `, ${unhealthy.length} not green: ${unhealthy
            .map((index) => `${index.index} (${index.health})`)
            .join(", ")}`
        : "");

    if (hidden > 0 && !verbose) {
      headline +=
        `\n${hidden} backing ${hidden === 1 ? "index" : "indices"} hidden; ` +
        `pass verbose to list them. Query the data stream by its own name.`;
    }

    return budgeted({
      summary: [
        textFragment(headline),
        textFragment([...streamLines, ...indexLines].join("\n")),
      ],
      // The raw JSON is a superset of the lines above, so it is detail: worth
      // having when a caller wants to parse it, first to go when space runs out.
      detail: verbose ? chunkedJson(indicesInfo) : [],
      hint: "Narrow `pattern` (e.g. `logs-2026.08.*`) to see fewer indices.",
      structured: (room) => {
        const { included, omitted } = fitRecords(listed, room);
        return {
          pattern: target,
          total: listed.length,
          returned: included.length,
          omitted,
          indices: included,
          dataStreams: streams,
        };
      },
    });
  } catch (error) {
    return toolError("Failed to list indices", error);
  }
}
