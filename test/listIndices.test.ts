import { describe, expect, it } from "vitest";
import { listIndices } from "../src/tools/listIndices.js";
import { DEFAULT_MAX_RESULT_BYTES, setResultBudget } from "../src/outputBudget.js";
import {
  capture,
  createMockedClient,
  failRouteWith,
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
      // Without this, the assertion above passes even against the unfixed tool:
      // "logs-app" is also a substring of ".ds-logs-app-2026.09.03-000001", so
      // it proves nothing on its own. This is what makes the test able to fail
      // for the reason it exists.
      expect(text).not.toContain(".ds-logs-app");
    });

    it("agrees with itself under verbose: the headline counts what it prints", async () => {
      // Regression test: the headline used to count `plain.length` even when
      // `verbose` prints every backing index, so it could read "0 indices"
      // while naming a backing index as "not green" and listing it below.
      const { client, mock } = createMockedClient();
      capture(mock, CAT_ROUTE, CAT_ROWS);
      capture(mock, DS_ROUTE, DS_BODY);

      const text = textOf(await listIndices(client, "logs-*", true));

      // Two rows come back from `_cat/indices` — the backing index and the
      // plain one — and verbose keeps both, so the headline must count two.
      expect(text).toContain("Found 1 data stream and 2 indices");
      // Both, under verbose, because both rows are printed: the data stream by
      // its logical name and the backing index by the name the row carries.
      expect(text).toContain("logs-app (data stream, yellow)");
      expect(text).toContain(".ds-logs-app-2026.09.03-000001 (yellow)");
    });

    /**
     * The default is where this mattered. A backing index is hidden and named
     * by a `.ds-` string the caller cannot query, so a red one used to reach
     * the headline never — while the row below it, which a trim can cut, was
     * the only place the status appeared. The headline is the line a model
     * reads first and the line that survives a trim, and it said the cluster
     * was green.
     */
    it("names an unhealthy data stream in the headline without naming its backing index", async () => {
      const { client, mock } = createMockedClient();
      capture(mock, CAT_ROUTE, CAT_ROWS);
      capture(mock, DS_ROUTE, DS_BODY);

      const text = textOf(await listIndices(client, "logs-*"));

      expect(text).toContain("1 not green: logs-app (data stream, yellow)");
      // Still folded away: the logical name is the one that can be queried.
      expect(text).not.toContain(".ds-logs-app");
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
      // A 404 is silent: it means "there are none", which is distinct from the
      // degraded path below and must not carry its notice.
      expect(textOf(result)).not.toContain("could not be listed");
    });

    it("still lists indices when the data stream call is forbidden", async () => {
      // `_cat/indices` needs `monitor`; listing data streams needs
      // `view_index_metadata`. An API key provisioned for read-only exploration
      // can hold the first and not the second, and before this the whole tool
      // returned one `Error:` fragment — an always-on tool losing all function
      // because an optional enrichment failed. 403, not 404: a 404 is still
      // "there are none" and stays silent.
      const { client, mock } = createMockedClient();
      capture(mock, CAT_ROUTE, CAT_ROWS);
      // `root_cause` included on purpose: that is the nesting the reason
      // actually arrives in, and `ResponseError.message` carries only the error
      // type without it — so a fixture that omitted it would prove the notice
      // names a reason when it does not.
      failRouteWith(mock, DS_ROUTE, 403, {
        type: "security_exception",
        reason: "action [indices:admin/data_stream/get] is unauthorized",
        rootCause: {
          type: "security_exception",
          reason:
            "action [indices:admin/data_stream/get] is unauthorized for API key",
        },
      });

      const result = await listIndices(client, "logs-*");
      const text = textOf(result);

      expect(result.isError).toBeUndefined();
      expect(hasErrorFragment(result)).toBe(false);
      // The indices are the answer the caller had before this branch, and they
      // are still here.
      expect(text).toContain("logs-legacy-2026.08");
      expect(text).toContain(".ds-logs-app-2026.09.03-000001");
      // And the degradation is announced: silence would have a model conclude
      // there are no data streams, which is a wrong answer rather than a
      // partial one.
      expect(text).toContain("Data streams could not be listed");
      expect(text).toContain("unauthorized");
      expect(text).toContain("view_index_metadata");
    });

    it("keeps the degradation notice when the budget is too tight for detail", async () => {
      // The notice is a summary fragment, so the budget cannot trim it. A hint
      // in the detail would be the first thing dropped on exactly the large
      // cluster where it matters most.
      const { client, mock } = createMockedClient();
      capture(
        mock,
        CAT_ROUTE,
        Array.from({ length: 400 }, (_, i) => ({
          index: `logs-2026.08.${i}`,
          health: "green",
          status: "open",
          "docs.count": "10",
          "store.size": "100",
        }))
      );
      failRouteWith(mock, DS_ROUTE, 403, {
        type: "security_exception",
        reason: "action [indices:admin/data_stream/get] is unauthorized",
      });

      setResultBudget(2000);
      try {
        expect(textOf(await listIndices(client, "logs-*"))).toContain(
          "Data streams could not be listed"
        );
      } finally {
        setResultBudget(DEFAULT_MAX_RESULT_BYTES);
      }
    });

    it("fits data streams against the budget too, and announces a cut", async () => {
      // A single-stream fixture can never exercise this: fitting has nothing
      // to do until there is more to fit than the room allows. Twenty streams
      // and a deliberately tight budget is what forces `fitRecords` to drop
      // some of them, the way it already does for `indices`.
      const { client, mock } = createMockedClient();
      capture(mock, CAT_ROUTE, []);
      capture(mock, DS_ROUTE, {
        data_streams: Array.from({ length: 20 }, (_, i) => ({
          name: `logs-ds-${i}`,
          status: "GREEN",
          generation: 1,
          template: "logs-ds-tpl",
          indices: [{ index_name: `.ds-logs-ds-${i}-000001`, index_uuid: `u${i}` }],
        })),
      });

      setResultBudget(1500);
      try {
        const result = await listIndices(client, "logs-*");
        const structured = result.structuredContent as {
          dataStreams: unknown[];
          dataStreamsOmitted: number;
        };

        // Partial, not total: some streams fit and some do not, which is what
        // proves this is a real fit rather than an all-or-nothing drop.
        expect(structured.dataStreamsOmitted).toBeGreaterThan(0);
        expect(structured.dataStreams.length).toBeGreaterThan(0);
        expect(structured.dataStreams.length + structured.dataStreamsOmitted).toBe(20);

        // A trim is always announced — the structured-only cut gets a line in
        // the text a caller reads, not just a number in the payload.
        expect(textOf(result)).toContain(
          `${structured.dataStreamsOmitted} data stream`
        );
        expect(textOf(result)).toContain("omitted from the structured payload");
      } finally {
        // Module state: leaving it changed would make later tests depend on
        // the order this file ran in.
        setResultBudget(DEFAULT_MAX_RESULT_BYTES);
      }
    });
  });
});
