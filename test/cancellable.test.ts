import { describe, expect, it } from "vitest";
import { withCancellation } from "../src/cancellable.js";
import { getDocument } from "../src/tools/getDocument.js";
import { listIndices } from "../src/tools/listIndices.js";
import {
  capture,
  createMockedClient,
  failRouteWithBody,
  textOf,
} from "./support/mockClient.js";

/**
 * Cancellation exists so that a client which stops listening also stops the
 * work. The MCP SDK aborts the handler's signal on `notifications/cancelled`,
 * and the 9.x client takes an `AbortSignal` in its per-request options — so the
 * Proxy's job is to put one there on every call.
 *
 * Two risks are worth a test each. A Proxy can work at the top level and
 * silently do nothing one namespace down, where most of the API lives. And
 * injecting an options argument can silently *replace* the one a tool passed,
 * which is how a cancellation wrapper ends up changing what a missing document
 * means.
 */
describe("withCancellation", () => {
  it("aborts a namespaced call, which is where most of the API lives", async () => {
    const { client } = createMockedClient();
    const controller = new AbortController();
    controller.abort();

    // cat.indices, not a top-level method: the Proxy has to follow the
    // namespace or this resolves normally and cancellation is a no-op.
    await expect(
      withCancellation(client, controller.signal).cat.indices({ format: "json" })
    ).rejects.toThrow(/abort/i);
  });

  it("aborts a top-level call too", async () => {
    const { client } = createMockedClient();
    const controller = new AbortController();
    controller.abort();

    await expect(
      withCancellation(client, controller.signal).info()
    ).rejects.toThrow(/abort/i);
  });

  it("aborts a request that is already in flight", async () => {
    const { client } = createMockedClient();
    const controller = new AbortController();

    const pending = withCancellation(client, controller.signal).cat.indices({
      format: "json",
    });
    controller.abort();

    await expect(pending).rejects.toThrow(/abort/i);
  });

  it("leaves an uncancelled call completely alone", async () => {
    const { client, mock } = createMockedClient();
    // listIndices defaults `pattern` to "*", so the path carries it.
    capture(mock, { method: "GET", path: "/_cat/indices/*" }, [
      { index: "logs", "docs.count": "5", "store.size": "1024", health: "green", status: "open" },
    ]);
    const controller = new AbortController();

    // The whole tool runs through the wrapper — including the response
    // unwrapping — so this also proves the Proxy does not disturb the shape of
    // what a call returns.
    const text = textOf(await listIndices(withCancellation(client, controller.signal)));

    expect(text).toContain("logs");
    expect(text).not.toContain("Error:");
  });

  it("passes through a method that is not a request", async () => {
    // close() takes no arguments. It is named in NOT_A_REQUEST rather than
    // being handed an options object JavaScript would quietly discard.
    const { client } = createMockedClient();
    const controller = new AbortController();

    await expect(
      withCancellation(client, controller.signal).close()
    ).resolves.not.toThrow();
  });

  it("keeps the options a tool passed, instead of replacing them", async () => {
    // get_document tolerates 404 through `{ ignore: [404] }`, so a missing
    // document is an answer rather than an `Error:` fragment. Setting the
    // options object here instead of merging into it would drop that — the
    // wrapper would change what "not found" means, and nothing else would say
    // so.
    //
    // The fixture has to be a real 404. A resolver returning a plain object is
    // served as 200, so the previous version of this test exercised none of the
    // 404 handling it named: dropping `ignore` entirely would have passed it.
    const { client, mock } = createMockedClient();
    const route = { method: "GET", path: "/logs/_doc/missing" };
    failRouteWithBody(mock, route, 404, {
      _index: "logs",
      _id: "missing",
      found: false,
    });
    const controller = new AbortController();

    const result = await getDocument(
      withCancellation(client, controller.signal),
      "logs",
      "missing"
    );

    // The whole point: a 404 that reached the tool as an answer rather than as
    // an exception, which only happens if the wrapper merged `{ ignore: [404] }`
    // rather than replacing it.
    expect(textOf(result)).toContain("not found");
    expect(result.isError).toBeUndefined();
  });
});
