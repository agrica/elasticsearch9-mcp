import { describe, expect, it } from "vitest";
import { createClientSource } from "../src/auth/clientSource.js";
import type { TokenProvider } from "../src/auth/oauth2.js";
import { capture, createMockedClient, lastAuthorization } from "./support/mockClient.js";

/** A token provider that hands out whatever the test sets next. */
function fixedTokens(tokens: string[]): TokenProvider & { requests: number } {
  const state = {
    requests: 0,
    async access() {
      const token = tokens[Math.min(state.requests, tokens.length - 1)];
      state.requests += 1;
      return token as string;
    },
    invalidate() {},
  };
  return state;
}

describe("createClientSource", () => {
  it("hands back the base client untouched when there is no OAuth2", async () => {
    const { client } = createMockedClient();
    const source = createClientSource(client);

    expect(await source()).toBe(client);
    expect(await source()).toBe(client);
  });

  it("reuses one child per token, and builds a new one on rotation", async () => {
    const { client } = createMockedClient();
    const tokens = fixedTokens(["tok-1", "tok-1", "tok-2"]);
    const source = createClientSource(client, tokens);

    const first = await source();
    const second = await source();
    const third = await source();

    // Same token, same child: a child per call would allocate a transport per
    // request for no benefit.
    expect(second).toBe(first);
    expect(third).not.toBe(first);
    expect(first).not.toBe(client);
  });

  it("puts the token in the Authorization header of every request", async () => {
    const { client, mock, sentHeaders } = createMockedClient();
    capture(mock, { method: "GET", path: "/_cat/indices/*" }, []);
    const source = createClientSource(client, fixedTokens(["tok-1"]));

    await (await source()).cat.indices({ format: "json", index: "*" });

    expect(lastAuthorization(sentHeaders)).toBe("Bearer tok-1");
  });

  it("lets the bearer win over an API key on the base client", async () => {
    // A parent carrying an API key has already put an `authorization` header
    // into the options a child inherits, and `prepareHeaders` refuses to
    // overwrite one that is present. So `child({ auth: { bearer } })` is
    // silently ignored and the request leaves as the API key - the wrong
    // identity, which is the failure this module exists to prevent. Setting
    // the header outright is what wins, and this is the test that says so.
    const { client, mock, sentHeaders } = createMockedClient({
      auth: { apiKey: "base-key" },
    });
    capture(mock, { method: "GET", path: "/_cat/indices/*" }, []);
    const source = createClientSource(client, fixedTokens(["tok-1"]));

    await (await source()).cat.indices({ format: "json", index: "*" });

    expect(lastAuthorization(sentHeaders)).toBe("Bearer tok-1");
  });

  it("costs no new connection on rotation: the child shares the pool", async () => {
    // What the injection point rests on. In 9.x the product check is a
    // response-header check rather than the 7.x `GET /`, so there is no round
    // trip to skip any more - the fact that still matters is that a rotation
    // reuses the parent's connection pool instead of opening a socket, which
    // is what makes a child cheaper than rebuilding the client.
    const { client, mock } = createMockedClient();
    const root = capture(mock, { method: "GET", path: "/" }, {
      name: "es-node-1",
      cluster_name: "logging-cluster",
      cluster_uuid: "AAAAAAAAAAAAAAAAAAAAAA",
      version: { number: "9.1.0", build_flavor: "default", lucene_version: "10.2.2" },
      tagline: "You Know, for Search",
    });
    capture(mock, { method: "GET", path: "/_cat/indices/*" }, []);

    const source = createClientSource(client, fixedTokens(["tok-1", "tok-2"]));
    const first = await source();
    await first.cat.indices({ format: "json", index: "*" });
    const before = root.requests.length;

    const second = await source();
    await second.cat.indices({ format: "json", index: "*" });

    expect(second, "a rotation must produce a different client").not.toBe(first);
    expect(
      second.connectionPool,
      "a rotation must reuse the parent's connection pool"
    ).toBe(client.connectionPool);
    expect(root.requests.length, "a rotation must not add a round trip").toBe(before);
  });

  it("asks the provider on every call, so an expired token is renewed", async () => {
    const { client } = createMockedClient();
    const tokens = fixedTokens(["tok-1"]);
    const source = createClientSource(client, tokens);

    await source();
    await source();

    // Caching the token is the provider's job, not this module's: it holds the
    // expiry, and duplicating that here would give two places to get it wrong.
    expect(tokens.requests).toBe(2);
  });
});
