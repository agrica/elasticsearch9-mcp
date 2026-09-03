import { describe, expect, it } from "vitest";
import { getMappings } from "../src/tools/getMappings.js";
import { createMapping } from "../src/tools/createMapping.js";
import type { estypes } from "@elastic/elasticsearch";
import {
  capture,
  createMockedClient,
  firstRequest,
  hasErrorFragment,
  textOf,
} from "./support/mockClient.js";

describe("getMappings", () => {
  it("unwraps the mapping through `.body[index].mappings`", async () => {
    const { client, mock } = createMockedClient();
    capture(mock, { method: "GET", path: "/logs/_mapping" }, {
      logs: {
        mappings: {
          properties: {
            message: { type: "text" },
            kubernetes: { properties: { pod: { properties: { name: { type: "text" } } } } },
          },
        },
      },
    });

    const result = await getMappings(client, "logs");
    const text = textOf(result);

    // The field listing is the answer, and a nested field is named by the
    // dotted path a query would use.
    expect(text).toContain("2 fields");
    expect(text).toContain("message: text");
    expect(text).toContain("kubernetes.pod.name: text");
    // The raw mapping still follows, for whoever wants the analyzers.
    expect(text).toContain('"type": "text"');
    expect(result.structuredContent).toMatchObject({
      index: "logs",
      found: true,
      total: 2,
      omitted: 0,
      fields: [
        { path: "message", type: "text" },
        { path: "kubernetes.pod.name", type: "text" },
      ],
    });
  });

  it("says the index was not in the response rather than showing an empty mapping", async () => {
    // A wildcard or an alias comes back keyed by the concrete indices it
    // resolved to, so `body[index]` is absent — which used to render as
    // `mapping: {}`, indistinguishable from an index that genuinely has no
    // fields.
    const { client, mock } = createMockedClient();
    capture(mock, { method: "GET", path: "/logs/_mapping" }, {});

    const result = await getMappings(client, "logs");

    expect(textOf(result)).toContain("No mapping returned");
    expect(result.structuredContent).toMatchObject({ found: false, total: 0 });
  });

  it("reports a cluster failure as an Error fragment", async () => {
    const { client } = createMockedClient();
    expect(hasErrorFragment(await getMappings(client, "logs"))).toBe(true);
  });
});

describe("createMapping", () => {
  // Annotated, so the fixture itself is checked against Elasticsearch's
  // mapping types rather than being a loose object literal.
  const MAPPINGS: estypes.MappingTypeMapping = {
    properties: { level: { type: "keyword" } },
  };

  it("updates the mapping when the index exists", async () => {
    const { client, mock } = createMockedClient();
    mock.add({ method: "HEAD", path: "/logs" }, () => "");
    const put = capture(mock, { method: "PUT", path: "/logs/_mapping" }, { acknowledged: true });
    capture(mock, { method: "GET", path: "/logs/_mapping" }, { logs: { mappings: MAPPINGS } });

    const text = textOf(await createMapping(client, "logs", MAPPINGS));

    // putMapping takes the mapping as the body itself, not wrapped in `mappings`.
    expect(firstRequest(put).body).toEqual(MAPPINGS);
    expect(text).toContain('Updated mapping for index "logs"');
    expect(text).toContain("Current mapping structure:");
  });

  it("creates the index when it does not exist — a HEAD 404 must not throw", async () => {
    // `indices.exists` is declared as returning a boolean, so a 404 comes back
    // as `false` rather than throwing - which is what makes this branch
    // reachable. No HEAD route is registered, so the mock answers 404.
    const { client, mock } = createMockedClient();
    const create = capture(mock, { method: "PUT", path: "/fresh" }, {
      acknowledged: true,
      shards_acknowledged: true,
      index: "fresh",
    });
    capture(mock, { method: "GET", path: "/fresh/_mapping" }, { fresh: { mappings: MAPPINGS } });

    const text = textOf(await createMapping(client, "fresh", MAPPINGS));

    expect(firstRequest(create).body).toEqual({ mappings: MAPPINGS });
    expect(text).toContain('Index "fresh" does not exist. Created new index');
  });

  it("reports a cluster failure as an Error fragment", async () => {
    const { client, mock } = createMockedClient();
    mock.add({ method: "HEAD", path: "/logs" }, () => "");
    // PUT is left unregistered, so the mapping update fails.
    expect(hasErrorFragment(await createMapping(client, "logs", MAPPINGS))).toBe(true);
  });
});
