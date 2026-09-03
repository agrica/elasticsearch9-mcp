import { describe, expect, it } from "vitest";
import { listIndices } from "../src/tools/listIndices.js";
import {
  capture,
  createMockedClient,
  firstRequest,
  hasErrorFragment,
  textOf,
} from "./support/mockClient.js";

describe("listIndices", () => {
  it("reads the `docs.count` key, not the camelCase type alias", async () => {
    // Regression test: `docsCount` exists in estypes as a type-level alias only,
    // so reading it returned undefined for every index.
    const { client, mock } = createMockedClient();
    capture(mock, { method: "GET", path: "/_cat/indices/*" }, [
      {
        index: "logs-2026",
        health: "green",
        status: "open",
        "docs.count": "1204",
        "store.size": "5242880",
      },
    ]);

    const compact = textOf(await listIndices(client));

    // "1 index", not "1 indices" — the rewritten headline pluralizes correctly
    // now that it also has to say "N data streams".
    expect(compact).toContain("Found 0 data streams and 1 index");
    // The default rendering is one compact line per index — 365 daily indices
    // came to 54 KB as pretty JSON, and this tool's JSON was its only content,
    // so the size was the answer rather than optional detail.
    expect(compact).toContain("docs=1204");
    expect(compact).toContain("bytes=5242880");
    expect(compact).not.toContain('"docsCount"');

    // verbose brings the parseable form back.
    const { client: other, mock: otherMock } = createMockedClient();
    capture(otherMock, { method: "GET", path: "/_cat/indices/*" }, [
      {
        index: "logs-2026",
        health: "green",
        status: "open",
        "docs.count": "1204",
        "store.size": "5242880",
      },
    ]);
    const verbose = textOf(await listIndices(other, undefined, true));

    expect(verbose).toContain('"docsCount": "1204"');
    expect(verbose).not.toContain('"docsCount": null');
    expect(verbose).toContain('"storeSizeBytes": "5242880"');
  });

  it("defaults the pattern to `*` and forwards a caller's pattern verbatim", async () => {
    // `/_cat/indices/*` is a catch-all route here, so the assertion is on the
    // path the tool actually requested. The pattern reaches the cat API as an
    // ES wildcard — despite the tool description calling it a regex.
    const { client, mock } = createMockedClient();
    const cat = capture(mock, { method: "GET", path: "/_cat/indices/*" }, []);

    await listIndices(client);
    await listIndices(client, "log-*");

    expect(cat.requests.map((request) => request.path)).toEqual([
      "/_cat/indices/*",
      "/_cat/indices/log-*",
    ]);
  });

  it("asks the cat API for JSON", async () => {
    const { client, mock } = createMockedClient();
    const cat = capture(mock, { method: "GET", path: "/_cat/indices/*" }, []);
    await listIndices(client);
    expect(firstRequest(cat).querystring.format).toBe("json");
    // bytes=b keeps the size machine-comparable rather than "4.7gb"
    expect(firstRequest(cat).querystring.bytes).toBe("b");
  });

  it("reports a cluster failure as an Error fragment", async () => {
    const { client } = createMockedClient();
    expect(hasErrorFragment(await listIndices(client))).toBe(true);
  });

  describe("data streams", () => {
    const CAT_ROUTE = { method: "GET", path: "/_cat/indices/logs-*" };
    // The wildcard is the last character, which is what find-my-way 9 requires.
    const DS_ROUTE = { method: "GET", path: "/_data_stream/logs-*" };

    const CAT_ROWS = [
      {
        index: ".ds-logs-app-2026.09.03-000001",
        health: "yellow",
        status: "open",
        "docs.count": "40",
        "store.size": "5120",
      },
      {
        index: "logs-legacy-2026.08",
        health: "green",
        status: "open",
        "docs.count": "7",
        "store.size": "900",
      },
    ];

    const DS_BODY = {
      data_streams: [
        {
          name: "logs-app",
          status: "YELLOW",
          generation: 1,
          template: "logs-app-tpl",
          indices: [{ index_name: ".ds-logs-app-2026.09.03-000001", index_uuid: "u1" }],
        },
      ],
    };

    it("reports a data stream by its logical name", async () => {
      const { client, mock } = createMockedClient();
      capture(mock, CAT_ROUTE, CAT_ROWS);
      capture(mock, DS_ROUTE, DS_BODY);

      const text = textOf(await listIndices(client, "logs-*"));

      // The name a caller can actually query — search, count and get_mappings all
      // accept it, and _cat/indices never shows it.
      expect(text).toContain("logs-app");
      expect(text).toContain("logs-legacy-2026.08");
    });

    it("hides backing indices by default and says how many it hid", async () => {
      const { client, mock } = createMockedClient();
      capture(mock, CAT_ROUTE, CAT_ROWS);
      capture(mock, DS_ROUTE, DS_BODY);

      const text = textOf(await listIndices(client, "logs-*"));

      expect(text).not.toContain(".ds-logs-app-2026.09.03-000001");
      expect(text).toContain("1 backing index hidden");
    });

    it("lists backing indices under verbose", async () => {
      const { client, mock } = createMockedClient();
      capture(mock, CAT_ROUTE, CAT_ROWS);
      capture(mock, DS_ROUTE, DS_BODY);

      const text = textOf(await listIndices(client, "logs-*", true));

      expect(text).toContain(".ds-logs-app-2026.09.03-000001");
    });

    it("carries the data streams in the structured payload", async () => {
      const { client, mock } = createMockedClient();
      capture(mock, CAT_ROUTE, CAT_ROWS);
      capture(mock, DS_ROUTE, DS_BODY);

      const result = await listIndices(client, "logs-*");

      expect(result.structuredContent).toMatchObject({
        dataStreams: [{ name: "logs-app", backingIndices: 1 }],
      });
    });

    it("treats a 404 from the data stream API as 'there are none'", async () => {
      // A pattern matching no data stream answers 404, which is a legitimate empty
      // answer here rather than a failure — the same tolerance get_index_template
      // needs, and for the same reason.
      const { client, mock } = createMockedClient();
      capture(mock, CAT_ROUTE, CAT_ROWS);
      // DS_ROUTE deliberately unregistered: the mock answers an unknown route 404.

      const result = await listIndices(client, "logs-*");

      expect(result.isError).toBeUndefined();
      expect(textOf(result)).toContain("logs-legacy-2026.08");
    });
  });
});
