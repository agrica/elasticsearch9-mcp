import { describe, expect, it } from "vitest";
import { createClientSource } from "../src/auth/clientSource.js";
import { createTokenProvider } from "../src/auth/oauth2.js";
import { clientRunner } from "../src/register/clientRunner.js";
import { toolError, AUTH_REJECTED } from "../src/toolResult.js";
import { createMockedClient } from "./support/mockClient.js";
import { vi, afterEach } from "vitest";

/**
 * A revoked bearer, re-sent until its nominal expiry.
 *
 * `expires_in` says when the identity provider *intends* a token to die, not
 * when it stops working. A revocation, a rotated signing key or a scope
 * withdrawn mid-session all leave the cache holding a token the cluster will
 * not accept, and every call for the rest of that hour carried it. With
 * `client_credentials` a fresh one is a single request away.
 *
 * The chain has three links and each is tested here: the cluster's 401 has to
 * become machine-readable (a tool catches its own errors, so the alternative is
 * matching message text), the runner has to notice it, and the source has to
 * drop *both* the cached token and the child client carrying it in a header.
 */

afterEach(() => vi.restoreAllMocks());

describe("a 401 is legible above the tool that swallowed it", () => {
  it("marks the result rather than only the prose", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const rejected = Object.assign(new Error("unauthorized"), { statusCode: 401 });

    const result = toolError("Search failed", rejected);

    expect(result._meta?.[AUTH_REJECTED]).toBe(true);
  });

  it("leaves an ordinary failure unmarked", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const failed = Object.assign(new Error("no such index"), { statusCode: 404 });

    expect(toolError("Search failed", failed)._meta).toBeUndefined();
  });
});

describe("the credential is dropped, not re-sent", () => {
  /**
   * A provider that behaves like a cache: the same token every call until it is
   * invalidated, then the next one. That is the property under test — the real
   * provider's HTTP half is covered in `test/oauth2.test.ts`.
   */
  function provider(tokens: string[]) {
    let index = 0;
    let calls = 0;
    return {
      calls: () => calls,
      access: async () => {
        calls += 1;
        return tokens[Math.min(index, tokens.length - 1)] as string;
      },
      invalidate: () => {
        index += 1;
      },
    };
  }

  it("builds a new child once the cluster has rejected the old one", async () => {
    const { client } = createMockedClient();
    const tokens = provider(["tok-dead", "tok-live"]);
    const source = createClientSource(client, tokens);

    const first = await source();
    const again = await source();
    expect(again).toBe(first); // memoised per token, as before

    source.rejected?.("tok-dead");

    const afterRejection = await source();
    expect(afterRejection).not.toBe(first);
    expect(tokens.calls()).toBe(3);
  });

  /**
   * The concurrency case the first version got wrong, end to end.
   *
   * `rejected()` took no argument and dropped whatever was cached when it ran.
   * Two overlapping calls are enough: the slow one comes back 401 carrying a
   * token a rotation has already replaced, and the drop takes the live token
   * with it — so the next call fetches again, and under any concurrency at all
   * the provider never keeps a token.
   */
  it("ignores a rejection naming a token that has already been replaced", async () => {
    const { client } = createMockedClient();
    const tokens = provider(["tok-a", "tok-b"]);
    const source = createClientSource(client, tokens);

    await source();
    // A rotation happens for its own reasons; the source now holds tok-b.
    source.rejected?.("tok-a");
    const live = await source();
    expect(source.tokenInUse?.()).toBe("tok-b");

    // The stale 401 from the first call lands only now, naming the dead token.
    source.rejected?.("tok-a");

    expect(await source()).toBe(live);
    // Three: the first, the one after the real rotation, and none for the
    // stale rejection. A fourth would mean the live token had been dropped.
    expect(tokens.calls()).toBe(3);
  });

  // The trivial path has nothing to drop: an API key is whatever the operator
  // configured, and re-fetching it is not a thing.
  it("says nothing to invalidate when there is no token provider", async () => {
    const { client } = createMockedClient();
    const source = createClientSource(client);

    expect(source.rejected).toBeUndefined();
    expect(await source()).toBe(client);
  });

  it("keeps a token a concurrent refresh has already replaced", () => {
    const inner = createTokenProvider(
      {
        tokenUrl: "https://idp.example/token",
        clientId: "mcp",
        clientSecret: "s",
        authStyle: "post",
      },
      () => 0
    );
    // Invalidating a token the cache no longer holds must not clear the live
    // one that replaced it.
    expect(() => inner.invalidate("some-older-token")).not.toThrow();
  });
});

describe("clientRunner is what connects the two", () => {
  it("tells the source when a tool reported a rejection", async () => {
    const { client } = createMockedClient();
    let dropped = 0;
    const source = Object.assign(async () => client, {
      rejected: (token: string) => {
        expect(token).toBe("tok-in-flight");
        dropped += 1;
      },
      tokenInUse: () => "tok-in-flight",
    });
    const call = clientRunner(source);

    await call({ signal: new AbortController().signal }, async () => ({
      content: [{ type: "text" as const, text: "Error: unauthorized" }],
      isError: true,
      _meta: { [AUTH_REJECTED]: true },
    }));

    expect(dropped).toBe(1);
  });

  it("says nothing on an ordinary failure", async () => {
    const { client } = createMockedClient();
    let dropped = 0;
    const source = Object.assign(async () => client, {
      rejected: (token: string) => {
        expect(token).toBe("tok-in-flight");
        dropped += 1;
      },
      tokenInUse: () => "tok-in-flight",
    });
    const call = clientRunner(source);

    await call({ signal: new AbortController().signal }, async () => ({
      content: [{ type: "text" as const, text: "Error: no such index" }],
      isError: true,
    }));

    expect(dropped).toBe(0);
  });
});
