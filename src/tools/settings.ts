import { Client } from "@elastic/elasticsearch";
import { textFragment, toolError, type ToolResult } from "../toolResult.js";
import { budgeted, chunkedLines } from "../outputBudget.js";

/**
 * An index's settings. `refresh_interval`, `number_of_replicas` and
 * `blocks.read_only_allow_delete` are the three that explain most "why is this
 * index slow / not searchable / refusing writes" questions.
 */
export async function getIndexSettings(
  esClient: Client,
  index: string
): Promise<ToolResult> {
  try {
    const response = await esClient.indices.getSettings({ index });

    const settings = response[index]?.settings;

    if (!settings) {
      return budgeted({
        summary: [
          textFragment(
            `No settings returned for "${index}". It may be an alias or a pattern rather than a concrete index.`
          ),
        ],
        // Still structured, and still a success: the tool declares an
        // `outputSchema`, and the SDK rejects a successful result that omits the
        // payload. `found: false` is the honest way to say nothing came back.
        structured: () => ({ index, found: false }),
      });
    }

    return budgeted({
      summary: [
        textFragment(`Settings of "${index}"`),
        textFragment(JSON.stringify(settings, null, 2)),
      ],
      // `settings` is optional in the output schema, which is what lets it be
      // left out when it does not fit rather than pushing the result over the
      // budget it is measured against.
      structured: (room) =>
        Buffer.byteLength(JSON.stringify(settings), "utf8") < room
          ? { index, found: true, settings }
          : { index, found: true },
    });
  } catch (error) {
    return toolError("Get index settings failed", error);
  }
}

/**
 * Cluster settings that were overridden at runtime — a disabled allocation or a
 * lowered disk watermark lives here, and explains cluster-wide symptoms that no
 * index-level view accounts for. Defaults are excluded: they are large and
 * rarely the cause.
 */
export async function getClusterSettings(
  esClient: Client
): Promise<ToolResult> {
  try {
    const response = await esClient.cluster.getSettings({
      flat_settings: true,
    });

    const { persistent, transient } = response;
    const isEmpty = (value: unknown) =>
      !value || Object.keys(value as Record<string, unknown>).length === 0;

    if (isEmpty(persistent) && isEmpty(transient)) {
      return {
        content: [
          textFragment(
            "No cluster setting has been overridden; everything is at its default."
          ),
        ],
      };
    }

    // Budgeted, and this was the ninth tool of the class the second pass was
    // meant to catch. It was listed as "fixed-size by construction", which it
    // is not: its size is the number of settings an operator has overridden,
    // and `flat_settings` makes every key a full dotted path. Two whole blobs
    // in two fragments is also the all-or-nothing shape — over budget, both
    // would have been dropped and the answer would have been an apology.
    const persistentCount = Object.keys(persistent ?? {}).length;
    const transientCount = Object.keys(transient ?? {}).length;

    return budgeted({
      summary: [
        textFragment(
          `${persistentCount} persistent and ${transientCount} transient ` +
            `cluster ${persistentCount + transientCount === 1 ? "setting" : "settings"} ` +
            `are overridden.`
        ),
      ],
      detail: [
        ...chunkedLines(`Persistent: ${JSON.stringify(persistent ?? {}, null, 2)}`),
        ...chunkedLines(`Transient: ${JSON.stringify(transient ?? {}, null, 2)}`),
      ],
      hint: "Read one setting on the cluster directly if the listing is too large to return.",
    });
  } catch (error) {
    return toolError("Get cluster settings failed", error);
  }
}

/** Cluster name, Elasticsearch version and build flavour. */
export async function getClusterInfo(esClient: Client): Promise<ToolResult> {
  try {
    const info = await esClient.info();

    return {
      content: [
        textFragment(
          `Cluster: ${info.cluster_name}\n` +
            `Elasticsearch: ${info.version.number} (${info.version.build_flavor})\n` +
            `Lucene: ${info.version.lucene_version}\n` +
            `Node answering: ${info.name}`
        ),
      ],
    };
  } catch (error) {
    return toolError("Get cluster info failed", error);
  }
}
