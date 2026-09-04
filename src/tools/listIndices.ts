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
 * `{ ignore: [404] }` because a *concrete* name that is not a data stream
 * answers 404, and that is "there is none" rather than a failure — the same
 * tolerance `get_index_template` needs. Measured on 9.1.0: a wildcard matching
 * nothing does not 404, it answers 200 with an empty `data_streams` list, and a
 * concrete name that 404s here makes `_cat/indices` 404 too. The options object
 * is merged, not replaced, by the cancellation wrapper, so `ignore` and
 * `signal` coexist.
 *
 * Any *other* failure degrades instead of propagating. `_cat/indices` needs
 * `monitor` while this needs `view_index_metadata`, so an API key provisioned
 * for read-only exploration can be authorised for the first and get a 403 on
 * the second — and an always-on tool must not lose all function because an
 * optional enrichment failed. The reason is returned so the caller can be told:
 * a caller told nothing concludes there are no data streams, which is a wrong
 * answer rather than a partial one.
 */
async function dataStreamsFor(
  esClient: Client,
  target: string
): Promise<{
  streams: DataStreamInfo[];
  backing: Set<string>;
  failure?: string;
}> {
  const streams: DataStreamInfo[] = [];
  const backing = new Set<string>();

  let response;
  try {
    response = await esClient.indices.getDataStream(
      { name: target },
      { ignore: [404] }
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // stderr, never stdout: stdout carries the MCP protocol.
    console.error(`Failed to list data streams for "${target}": ${message}`);
    return { streams, backing, failure: message };
  }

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

    const [response, { streams, backing, failure }] = await Promise.all([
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

    // Data streams are judged too, by their own name.
    //
    // The headline used to count only `listed`, so on a data-stream cluster a
    // red backing index reached it never: hidden by default, and named by a
    // `.ds-` string the caller cannot query even with `verbose`. The row below
    // did carry the status — `_data_stream` reports the worst of the backing
    // indices — but the headline is the line that survives a trim and the line
    // a model reads first, and it said everything was green.
    //
    // Named as data streams rather than as backing indices, for the reason the
    // rest of this tool folds them away: the logical name is the one that can
    // be searched, counted and mapped. `_data_stream` answers in upper case
    // where `_cat/indices` answers in lower, hence the fold.
    const sickStreams = streams.filter(
      (stream) =>
        stream.status !== undefined && stream.status.toLowerCase() !== "green"
    );

    // `listed.length`, not `plain.length`: when `verbose` is on, backing
    // indices are printed below, so the count that opens the sentence has to
    // agree with the rows and with `unhealthy` — otherwise the headline can
    // name a backing index as "not green" while claiming zero indices exist.
    const counted =
      `Found ${streams.length} data stream${streams.length === 1 ? "" : "s"} and ` +
      `${listed.length} ind${listed.length === 1 ? "ex" : "ices"}`;

    const notGreen = [
      ...sickStreams.map(
        (stream) => `${stream.name} (data stream, ${stream.status?.toLowerCase()})`
      ),
      ...unhealthy.map((index) => `${index.index} (${index.health})`),
    ];

    const baseHeadline =
      counted +
      (notGreen.length > 0
        ? `, ${notGreen.length} not green: ${notGreen.join(", ")}`
        : "") +
      (hidden > 0 && !verbose
        ? `\n${hidden} backing ${hidden === 1 ? "index" : "indices"} hidden; ` +
          `pass verbose to list them. Query the data stream by its own name.`
        : "");

    const hint = "Narrow `pattern` (e.g. `logs-2026.08.*`) to see fewer indices.";

    // The degraded path announces itself, in the summary so the budget cannot
    // trim it away. "0 data streams" with no explanation is a wrong answer; a
    // caller that is told the enrichment failed can still use the indices, and
    // knows to ask an operator about the privilege.
    const degraded =
      failure === undefined
        ? []
        : [
            textFragment(
              `Data streams could not be listed, so the count of 0 above is a ` +
                `failure and not an empty cluster: ${failure}\n` +
                `\`_cat/indices\` needs \`monitor\` where listing data streams ` +
                `needs \`view_index_metadata\`, so a key can be authorised for ` +
                `one and not the other. The index rows are unaffected.`
            ),
          ];

    // Data streams go through the same budget as `indices`, and go first:
    // they are the names a caller can actually query, so they have priority
    // over index rows for whatever room the text left. Nothing bounds how
    // many data streams a cluster can have, so they are not included on
    // trust — the indices get whatever room remains after the streams are
    // laid out.
    const buildStructured = (room: number) => {
      const { included: includedStreams, omitted: dataStreamsOmitted } =
        fitRecords(streams, room);
      const streamsBytes = Buffer.byteLength(
        JSON.stringify(includedStreams),
        "utf8"
      );
      const { included, omitted } = fitRecords(
        listed,
        Math.max(0, room - streamsBytes)
      );
      return {
        pattern: target,
        total: listed.length,
        returned: included.length,
        omitted,
        indices: included,
        dataStreams: includedStreams,
        dataStreamsOmitted,
      };
    };

    const assemble = (headline: string) =>
      budgeted({
        summary: [
          textFragment(headline),
          ...degraded,
          textFragment([...streamLines, ...indexLines].join("\n")),
        ],
        // The raw JSON is a superset of the lines above, so it is detail:
        // worth having when a caller wants to parse it, first to go when
        // space runs out.
        detail: verbose ? chunkedJson(indicesInfo) : [],
        hint,
        structured: buildStructured,
      });

    const noticeFor = (n: number) =>
      `\n${n} data stream${n === 1 ? "" : "s"} omitted from the structured ` +
      `payload; narrow \`pattern\` to see the rest.`;

    // Whether the structured payload had to drop a data stream is only known
    // once `budgeted` fits it against the real room left after the text
    // above — which is only known once that text exists. So: assemble, check,
    // and if streams were cut, assemble again with the announcement folded
    // into the headline. A trim is always announced, and that applies to a
    // stream cut from the structured half exactly as it does to a truncated
    // summary or a dropped detail section.
    //
    // The announcement itself is text, so adding it shrinks the room left for
    // the structured payload, which can change how many streams fit — the
    // number that belongs in the notice is a moving target until the two
    // stop disagreeing. The state space here is a handful of digit-length and
    // singular/plural boundaries, so this always settles in a few passes;
    // bailing out after five is a safety valve, not an expected outcome.
    let headline = baseHeadline;
    let result = assemble(headline);

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const omitted =
        (result.structuredContent as { dataStreamsOmitted?: number } | undefined)
          ?.dataStreamsOmitted ?? 0;
      if (omitted === 0) return result;

      const nextHeadline = baseHeadline + noticeFor(omitted);
      if (nextHeadline === headline) return result;

      headline = nextHeadline;
      result = assemble(headline);
    }

    return result;
  } catch (error) {
    return toolError("Failed to list indices", error);
  }
}
