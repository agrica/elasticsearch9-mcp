import { describe, expect, it } from "vitest";
import {
  INFO_9_1_0,
  createMockedClient,
} from "./support/mockClient.js";
import { capture, textOf } from "./support/mockClient.js";
import { getClusterHealth } from "../src/tools/getClusterHealth.js";
import { getClusterInfo } from "../src/tools/settings.js";

/**
 * The reason this project pins the 9.x client, and what that pin depends on.
 *
 * The 9.x product check is a response-header check: every response must carry
 * `x-elastic-product: Elasticsearch`, which Elasticsearch emits from 7.14
 * onward. It replaces the 7.x check, which read `GET /` and validated the
 * `tagline` and `version.build_flavor` for servers older than that. The two are
 * not interchangeable in either direction — a 9.x client cannot talk to a 7.x
 * cluster, because it also negotiates `compatible-with=9` media types that a
 * 7.x server rejects.
 *
 * So the first test is not a formality. It is the only place that fails if the
 * header stops being honoured, and a failure there means every tool is
 * unreachable rather than one being wrong.
 */
describe("9.x cluster compatibility", () => {
  it("accepts a cluster whose responses carry the product header", async () => {
    const { client, mock } = createMockedClient();
    capture(mock, { method: "GET", path: "/_cluster/health" }, {
      cluster_name: "logging-cluster",
      status: "green",
      number_of_nodes: 3,
      number_of_data_nodes: 2,
      active_primary_shards: 1,
      active_shards: 1,
      relocating_shards: 0,
      initializing_shards: 0,
      unassigned_shards: 0,
      number_of_pending_tasks: 0,
    });

    // Succeeding at all means the product check passed.
    expect(textOf(await getClusterHealth(client))).toContain("Cluster Name: logging-cluster");
  });

  /**
   * This used to assert the literal contents of `INFO_9_1_0` against itself —
   * three expectations, no source exercised, and it would have passed with
   * every tool in the repository deleted. What is worth checking is that the
   * fixture reaches a caller through the client: `GET /` goes through the same
   * transport and the same product check as everything else, and
   * `cluster_info` is the tool that reads it.
   */
  it("reports the simulated cluster's version through the tool that reads it", async () => {
    const { client } = createMockedClient();

    const reported = textOf(await getClusterInfo(client));

    expect(reported).toContain(INFO_9_1_0.version.number);
    expect(reported).toContain(INFO_9_1_0.cluster_name);
    // 9.x, deliberately: the guard the whole port rests on.
    expect(INFO_9_1_0.version.number.startsWith("9.")).toBe(true);
  });
});
