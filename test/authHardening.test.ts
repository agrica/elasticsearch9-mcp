import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ConfigSchema,
  createClientOptions,
  loadConfigFromEnv,
  plaintextNodes,
} from "../src/config/schema.js";

/**
 * The authentication guarantees that had no test.
 *
 * Every case here failed, or passed for the wrong reason, before the fix. They
 * live in their own file rather than in `test/config.test.ts` because what they
 * check is a security property rather than a mapping: what the loader refuses,
 * and what it must never let reach a message.
 */

const OWNED = [
  "ES_HOST",
  "ES_USERNAME",
  "ES_PASSWORD",
  "ES_API_KEY",
  "USERNAME",
  "PASSWORD",
  "API_KEY",
  "HOST",
  "ES_OAUTH_TOKEN_URL",
  "ES_OAUTH_CLIENT_ID",
  "ES_OAUTH_CLIENT_SECRET",
  "ES_OAUTH_CLIENT_SECRET_FILE",
  "ES_OAUTH_SCOPE",
  "ES_OAUTH_AUDIENCE",
  "ES_OAUTH_AUTH_STYLE",
  "ES_MAX_RESULT_BYTES",
  "ES_REQUEST_TIMEOUT",
  "ES_MAX_RETRIES",
];

let saved: Record<string, string | undefined> = {};

beforeEach(() => {
  saved = {};
  for (const name of OWNED) {
    saved[name] = process.env[name];
    delete process.env[name];
  }
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  for (const name of OWNED) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
  vi.restoreAllMocks();
});

const oauthBase = {
  urls: ["https://es.example:9200"],
  oauth: {
    tokenUrl: "https://idp.example/token",
    clientId: "mcp",
    clientSecret: "s3cr3t",
  },
};

describe("the token endpoint may not carry credentials", () => {
  /**
   * `new URL("https://id:secret@idp/token")` parses, and the scheme check
   * passed it. `fetch` then refuses to construct the request with a `TypeError`
   * naming the whole URL, and that message travels through `clientRunner` into
   * a tool result — so the client secret reached the calling model's context
   * and the startup log, in a module whose stated rule is that nothing logs the
   * secret.
   */
  it.each([
    "https://id:s3cr3t@idp.example/token",
    "https://id@idp.example/token",
    "http://id:s3cr3t@localhost:8080/token",
  ])("refuses %s", (tokenUrl) => {
    const result = ConfigSchema.safeParse({
      ...oauthBase,
      oauth: { ...oauthBase.oauth, tokenUrl },
    });

    expect(result.success).toBe(false);
  });

  it("still accepts an ordinary https endpoint", () => {
    expect(ConfigSchema.safeParse(oauthBase).success).toBe(true);
  });

  it("still accepts loopback over http", () => {
    const result = ConfigSchema.safeParse({
      ...oauthBase,
      oauth: { ...oauthBase.oauth, tokenUrl: "http://localhost:8080/token" },
    });
    expect(result.success).toBe(true);
  });

  // The refusal must not itself carry the secret onward.
  it("does not echo the secret in the validation error", () => {
    const result = ConfigSchema.safeParse({
      ...oauthBase,
      oauth: {
        ...oauthBase.oauth,
        tokenUrl: "https://id:hunter2@idp.example/token",
      },
    });

    expect(JSON.stringify(result.error?.issues ?? [])).not.toContain("hunter2");
  });
});

describe("basic auth is resolved as a pair", () => {
  /**
   * Windows always sets `USERNAME`. The `username && password` guard is what
   * makes the legacy fallback harmless, and it only works if both halves come
   * from the same tier — which they did not: an operator setting `ES_PASSWORD`
   * and forgetting `ES_USERNAME` got the real cluster password sent under their
   * Windows account name, to the cluster and into its audit log.
   */
  it("does not complete a prefixed password with an ambient username", () => {
    process.env.ES_HOST = "https://es.example:9200";
    process.env.ES_PASSWORD = "the-real-password";
    process.env.USERNAME = "jmori"; // as Windows always sets it

    const options = createClientOptions(loadConfigFromEnv());

    expect(options.auth).toBeUndefined();
  });

  it("does not complete a prefixed username with an ambient password", () => {
    process.env.ES_HOST = "https://es.example:9200";
    process.env.ES_USERNAME = "service-account";
    process.env.PASSWORD = "something-else";

    const options = createClientOptions(loadConfigFromEnv());

    expect(options.auth).toBeUndefined();
  });

  it("uses the prefixed pair when both are set", () => {
    process.env.ES_HOST = "https://es.example:9200";
    process.env.ES_USERNAME = "service-account";
    process.env.ES_PASSWORD = "the-real-password";

    const options = createClientOptions(loadConfigFromEnv());

    expect(options.auth).toEqual({
      username: "service-account",
      password: "the-real-password",
    });
  });

  // The legacy pair still works, as a pair, for whoever depended on it.
  it("still honours the un-prefixed pair when neither prefixed one is set", () => {
    process.env.ES_HOST = "https://es.example:9200";
    process.env.USERNAME = "legacy";
    process.env.PASSWORD = "legacy-password";

    const options = createClientOptions(loadConfigFromEnv());

    expect(options.auth).toEqual({
      username: "legacy",
      password: "legacy-password",
    });
  });
});

describe("numeric settings never hand zod a value zod refuses", () => {
  /**
   * The function's own comment says the loader must never do that, because a
   * zod refusal from here is fatal through `main()`'s catch — a dead entry in
   * the client's server list over a mistyped byte ceiling. Only the low half of
   * the domain was closed.
   */
  it.each([
    ["ES_MAX_RESULT_BYTES", "1e21"],
    ["ES_MAX_RESULT_BYTES", "9007199254740993"],
    ["ES_REQUEST_TIMEOUT", "1e400"],
    ["ES_MAX_RETRIES", "-1"],
    ["ES_MAX_RETRIES", "3.5"],
    ["ES_REQUEST_TIMEOUT", "three"],
  ])("degrades %s=%s to the default rather than dying", (name, value) => {
    process.env.ES_HOST = "https://es.example:9200";
    process.env[name] = value;

    expect(() => ConfigSchema.parse(loadConfigFromEnv())).not.toThrow();
  });
});

describe("plaintext exposure is named at startup", () => {
  it("flags a non-loopback http node", () => {
    expect(plaintextNodes(["http://es-gateway.corp:9200"])).toEqual([
      "http://es-gateway.corp:9200",
    ]);
  });

  // The documented development endpoint must not warn, or the warning becomes
  // noise that operators learn to skip past.
  it.each([
    "http://localhost:9200",
    "http://127.0.0.1:9200",
    "http://[::1]:9200",
    "https://es.example:9200",
  ])("says nothing about %s", (url) => {
    expect(plaintextNodes([url])).toEqual([]);
  });

  it("names each offending node when several are configured", () => {
    expect(
      plaintextNodes([
        "https://a.example:9200",
        "http://b.corp:9200",
        "http://c.corp:9200",
      ])
    ).toEqual(["http://b.corp:9200", "http://c.corp:9200"]);
  });
});
