import { z } from "zod";
import { ClientOptions } from "@elastic/elasticsearch";
import fs from "fs";
import { DEFAULT_MAX_RESULT_BYTES } from "../outputBudget.js";

/**
 * The loopback hosts that may be reached over plain HTTP.
 *
 * `new URL("http://[::1]:8080").hostname` keeps the brackets, so both spellings
 * are listed rather than normalised.
 */
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

/**
 * OAuth 2.1 §1.5, restated by the MCP specification: "All authorization server
 * endpoints MUST be served over HTTPS."
 *
 * The exposure here is not SSRF — this URL comes from the operator, not from an
 * untrusted party — it is the `client_secret` crossing the network in the clear.
 * Loopback is allowed because tests and local identity providers need it, and
 * there is deliberately no override flag: an `ES_OAUTH_INSECURE` would end up
 * set in production.
 */
function isSecureTokenEndpoint(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }

  // Credentials in the URL are refused, and this is the important half of the
  // check rather than a tidiness rule. `new URL("https://id:secret@idp/token")`
  // parses happily and passes the scheme test, and then `fetch` refuses to
  // construct a request from it with `TypeError: Request cannot be constructed
  // from a URL that includes credentials: <the whole URL>` — a message that
  // travels through `clientRunner` into a tool result, so the client secret
  // ends up in the calling model's context and in the startup log. The client
  // id and secret have their own variables; there is nothing this spelling can
  // express that they cannot.
  if (url.username !== "" || url.password !== "") return false;

  if (url.protocol === "https:") return true;
  return url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);
}

/**
 * The nodes that would carry a credential in the clear.
 *
 * The token-URL rule above goes to real trouble to keep the `client_secret` off
 * a cleartext hop, and there was no equivalent for the credentials that cross
 * the network on *every request* — the API key, the basic password, and the
 * bearer token that `clientSource` attaches. The bearer is the sharper case: a
 * secret sent once an hour against a token replayable for its whole lifetime.
 *
 * A warning rather than a refusal, because `http://localhost:9200` is this
 * project's documented development endpoint and refusing would break it. The
 * loopback exception is the same one the token-URL check uses.
 */
export function plaintextNodes(urls: string[]): string[] {
  const exposed: string[] = [];
  for (const raw of urls) {
    try {
      const url = new URL(raw);
      if (url.protocol !== "http:") continue;
      if (LOOPBACK_HOSTS.has(url.hostname)) continue;
      // `url.origin`, not `raw`. A node URL may carry its own credentials —
      // `http://elastic:hunter2@es.internal:9200` is a spelling the client
      // accepts — and the caller of this function prints what it returns to
      // stderr. Returning the raw string put the cluster password into the
      // startup log, from the one warning whose entire subject is a credential
      // that must not be seen. `origin` is scheme, host and port: everything
      // the operator needs to recognise the node, and nothing else.
      exposed.push(url.origin);
    } catch {
      continue;
    }
  }
  return exposed;
}

/**
 * Whether any node URL carries a credential in its userinfo.
 *
 * The inverted twin of the check above. A caller deciding whether a credential
 * is at stake looks at `apiKey`, `username`/`password` and `oauth` — and an
 * operator who wrote `http://elastic:hunter2@es.internal:9200` set none of the
 * three, so the warning stayed silent for the configuration that exposes a
 * password in the clear most directly. `ES_OAUTH_TOKEN_URL` refuses userinfo
 * outright; a node URL cannot, because the client has always accepted it.
 */
export function nodesCarryCredentials(urls: string[]): boolean {
  return urls.some((raw) => {
    try {
      const url = new URL(raw);
      return url.username !== "" || url.password !== "";
    } catch {
      return false;
    }
  });
}

/**
 * OAuth2 client_credentials, validated as a block.
 *
 * Every field is required because the loader builds this object as soon as *any*
 * `ES_OAUTH_*` variable is set: a half-configured authentication factor must
 * fail loudly rather than fall back to the API key, because the operator would
 * then be talking to the cluster as an identity they did not choose. That is the
 * opposite of how `ES_MAX_RETRIES` is treated, and the difference is that a
 * malformed retry count has a safe default while a substituted identity has not.
 */
export const OAuthConfigSchema = z.object({
  tokenUrl: z
    .string()
    .trim()
    .min(1, "ES_OAUTH_TOKEN_URL is required to use OAuth2")
    .refine(isSecureTokenEndpoint, {
      message:
        "ES_OAUTH_TOKEN_URL must be an https:// URL (http:// is allowed only for localhost), so the client secret is not sent in the clear",
    })
    .describe("Token endpoint of the identity provider"),

  clientId: z
    .string()
    .trim()
    .min(1, "ES_OAUTH_CLIENT_ID is required to use OAuth2")
    .describe("OAuth2 client id"),

  clientSecret: z
    .string()
    .min(1, "ES_OAUTH_CLIENT_SECRET or ES_OAUTH_CLIENT_SECRET_FILE is required to use OAuth2")
    .describe("OAuth2 client secret"),

  scope: z.string().trim().optional().describe("Requested scope, if the provider needs one"),

  audience: z
    .string()
    .trim()
    .optional()
    .describe("Requested audience, which Auth0 needs to issue a JWT"),

  authStyle: z
    .enum(["post", "basic"])
    .default("post")
    .describe(
      "Client authentication: credentials in the form body (post) or in an HTTP Basic header (basic)"
    ),
});

// configuration validation schema
export const ConfigSchema = z
  .object({
    urls: z
      .union([
        z.string().trim().min(1, "Elasticsearch URL cannot be empty").url("Invalid Elasticsearch URL format"),
        z.array(z.string().trim().min(1, "Elasticsearch URL cannot be empty").url("Invalid Elasticsearch URL format"))
      ])
      .transform((val) => Array.isArray(val) ? val : [val])
      .describe("Elasticsearch server URLs (single URL or array of URLs)"),

    apiKey: z
      .string()
      .optional()
      .describe("API key for Elasticsearch authentication"),

    username: z
      .string()
      .optional()
      .describe("Username for Elasticsearch authentication"),

    password: z
      .string()
      .optional()
      .describe("Password for Elasticsearch authentication"),

    caCert: z
      .string()
      .optional()
      .describe("Path to custom CA certificate for Elasticsearch"),

    adminTools: z
      .boolean()
      .default(false)
      .describe("Expose the diagnostic tools (shards, allocation, node stats)"),

    allowDestructive: z
      .boolean()
      .default(false)
      .describe("Expose the tools that delete indices, documents or templates"),

    ecsTools: z
      .boolean()
      .default(false)
      .describe("Expose the ECS log search tools (search_logs, log_histogram, error_summary, top_values)"),

    ecsIndexPattern: z
      .string()
      .trim()
      .default("")
      .describe(
        "Index pattern the ECS log tools query, e.g. logs-app-*. Required when ecsTools is on, and deliberately without a default."
      ),

    esqlTools: z
      .boolean()
      .default(false)
      .describe("Expose the ES|QL query tool (esql_query)"),

    requestTimeoutMs: z
      .number()
      .int()
      .positive()
      .default(30_000)
      .describe(
        "Per-request timeout in milliseconds. The client's own default is 30000, which a legitimate aggregation over a year of daily indices exceeds routinely."
      ),

    maxRetries: z
      .number()
      .int()
      .min(0)
      .default(3)
      .describe("Retries per request. 0 disables them."),

    maxResultBytes: z
      .number()
      .int()
      .positive()
      .default(DEFAULT_MAX_RESULT_BYTES)
      .describe(
        "Ceiling on the size of one tool result. Beyond it, detail sections are omitted and the result says so."
      ),

    oauth: OAuthConfigSchema.optional().describe(
      "OAuth2 client_credentials, for a cluster reached through a gateway that validates bearer tokens"
    ),

    instanceLabel: z
      .string()
      .trim()
      .default("")
      .describe(
        "Free-text name of the deployment, e.g. production or staging. Surfaced as the server title so a client listing several instances can tell them apart."
      ),
  })
  /**
   * The ECS log tools have no default index pattern, and refuse to start without
   * one.
   *
   * This is deliberately the harsh treatment, the one a partial OAuth2 block
   * gets rather than the one a malformed `ES_MAX_RETRIES` gets. The difference is
   * whether a safe default exists. A guess like `logs-*` is not a default: it
   * would sweep whichever indices happen to match on this cluster and answer
   * confidently from the wrong data, which is worse than not starting.
   */
  .superRefine((config, ctx) => {
    if (config.ecsTools && config.ecsIndexPattern.length === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["ecsIndexPattern"],
        message:
          "ES_ECS_INDEX_PATTERN is required when ES_ECS_TOOLS is on, and has no default: " +
          "set it to the pattern holding your ECS logs, e.g. logs-app-*",
      });
    }
  });

/**
 * Config as a caller supplies it: `urls` may be a single string or an array,
 * which the schema normalises. This is what `createClientOptions` accepts,
 * because it validates its own input.
 */
export type ElasticsearchConfigInput = z.input<typeof ConfigSchema>;

/** Config after validation: `urls` is always an array. */
export type ElasticsearchConfig = z.output<typeof ConfigSchema>;

// build the client options from a configuration
export function createClientOptions(
  config: ElasticsearchConfigInput
): ClientOptions {
  const validatedConfig = ConfigSchema.parse(config);
  const { urls, apiKey, username, password, caCert, oauth } = validatedConfig;

  const clientOptions: ClientOptions = {
    nodes: urls,
    // Both were the client's defaults before being exposed. They are set
    // explicitly now so the value in the config is the value in force, rather
    // than one the client happens to agree with.
    requestTimeout: validatedConfig.requestTimeoutMs,
    maxRetries: validatedConfig.maxRetries,
  };

  // Authentication. OAuth2 wins, and when it does the base client is left with
  // *no* auth at all rather than a fallback: the bearer is attached per token by
  // `createClientSource`, and if that path ever breaks the request must fail
  // with a 401 instead of quietly succeeding as whatever identity ES_API_KEY
  // names. A silent substitution of identity is the failure mode worth spending
  // a branch to prevent.
  if (!oauth) {
    if (apiKey) {
      clientOptions.auth = { apiKey };
    } else if (username && password) {
      clientOptions.auth = { username, password };
    }
  }

  // TLS, when a certificate was provided
  if (caCert) {
    try {
      const ca = fs.readFileSync(caCert);
      // `tls`, not `ssl`. The 9.x client has both names but they sit at
      // different levels: `tls` on `ClientOptions` (client-wide, which is what
      // this is) and `ssl` on `NodeOptions` (per node). The 7.x client called
      // the client-wide one `ssl`, so the old name still type-checks against
      // the wrong target — assigning it here would compile and then do nothing,
      // leaving the CA unused and the connection unverified.
      clientOptions.tls = { ca };
    } catch (error) {
      console.error(
        `Failed to read certificate file: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }
  }

  return clientOptions;
}

/**
 * Read a numeric setting, falling back to the schema default when the variable
 * is absent or unusable.
 *
 * Returning `undefined` rather than a number is what lets zod's `.default()`
 * stay the single place the default is written. A malformed value is reported
 * and ignored: refusing to start because `ES_MAX_RETRIES=three` would take the
 * whole session down over a setting with a sane fallback.
 *
 * **`min` is why this takes a domain rather than only checking for a number.**
 * The rule above was half enforced: this function tested `Number.isFinite`, so
 * `three` was caught here while `-1`, `3.5` and `0` passed and were rejected by
 * zod's `.int().positive()` instead — which is fatal, through `main()`'s catch.
 * That asymmetry was accidental, not reasoned; nothing makes `-1` a more
 * meaningful retry count than `three`, and on a stdio server a fatal startup is
 * a dead entry in the client's server list.
 *
 * The distinction worth keeping is the one drawn elsewhere in this file: a
 * setting with a safe default degrades, an identity does not. A partial OAuth2
 * block stays fatal on purpose.
 *
 * Every consumer of these values wants a whole number — milliseconds, a retry
 * count, a byte ceiling — so a fractional value is refused here as well, rather
 * than being silently floored into a value the operator did not write.
 */
function readNumber(
  name: string,
  raw: string | undefined,
  min: number
): number | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;

  const value = Number(raw.trim());

  if (!Number.isFinite(value)) {
    console.error(`${name}="${raw}" is not a number; using the default.`);
    return undefined;
  }
  if (!Number.isInteger(value)) {
    console.error(`${name}="${raw}" is not a whole number; using the default.`);
    return undefined;
  }
  if (value < min) {
    console.error(`${name}="${raw}" is below the minimum of ${min}; using the default.`);
    return undefined;
  }
  // The top of the domain, for the same reason as the bottom. `1e21` is finite
  // and an integer, so it reached zod, which refuses anything past
  // `Number.MAX_SAFE_INTEGER` — and a zod refusal here is fatal through
  // `main()`'s catch. Closing only the low half was the accident this
  // function's own comment claims to have fixed.
  if (!Number.isSafeInteger(value)) {
    console.error(`${name}="${raw}" is too large to be exact; using the default.`);
    return undefined;
  }

  return value;
}

/**
 * Read the configuration from the environment.
 *
 * Returns the *input* shape, not the validated one: this function reads, it does
 * not validate. A numeric setting left unset comes back `undefined` so that
 * zod's `.default()` stays the single place each default is written, rather than
 * being repeated here where the two could drift.
 */
// build the configuration from environment variables
/**
 * Read a boolean feature flag. Only `true` and `1` enable it, so a typo leaves
 * the tools off rather than silently on. There is deliberately no un-prefixed
 * fallback: `ADMIN_TOOLS` in the ambient environment must never switch this on.
 */
function readFlag(value: string | undefined): boolean {
  const normalised = (value ?? "").trim().toLowerCase();
  return normalised === "true" || normalised === "1";
}

/**
 * Read the OAuth2 block, or nothing at all.
 *
 * The block is built as soon as *any* `ES_OAUTH_*` variable is set, so that a
 * forgotten one becomes a startup error from the schema rather than a silent
 * fallback to another authentication factor. There is deliberately no
 * un-prefixed alias for any of these: an ambient `CLIENT_SECRET` deciding which
 * identity this server presents is the `USERNAME` hazard documented in
 * CLAUDE.md, with worse consequences.
 *
 * The secret is trimmed from both sources. A secret pasted into an `mcpServers`
 * block arrives with a trailing newline often enough that Claude Code warns
 * about it, and a file written with `echo` always has one — untrimmed it
 * produces `invalid_client`, an error that says nothing about its cause.
 */
/**
 * The basic-auth pair, taken from one tier or the other but never mixed.
 *
 * `ES_USERNAME`/`ES_PASSWORD` wins whenever *either* is set, so a half-filled
 * prefixed pair fails the `username && password` guard downstream rather than
 * being completed from the ambient environment. Only when neither is set does
 * the legacy un-prefixed pair apply, and then both halves come from it.
 */
function basicAuthFromEnv(): { username: string; password: string } {
  const prefixedUser = (process.env.ES_USERNAME ?? "").trim();
  const prefixedPassword = (process.env.ES_PASSWORD ?? "").trim();

  if (prefixedUser !== "" || prefixedPassword !== "") {
    return { username: prefixedUser, password: prefixedPassword };
  }

  return {
    username: (process.env.USERNAME ?? "").trim(),
    password: (process.env.PASSWORD ?? "").trim(),
  };
}

function readOAuthFromEnv(): ElasticsearchConfigInput["oauth"] {
  const secretFile = (process.env.ES_OAUTH_CLIENT_SECRET_FILE ?? "").trim();

  const present = [
    process.env.ES_OAUTH_TOKEN_URL,
    process.env.ES_OAUTH_CLIENT_ID,
    process.env.ES_OAUTH_CLIENT_SECRET,
    process.env.ES_OAUTH_CLIENT_SECRET_FILE,
    process.env.ES_OAUTH_SCOPE,
    process.env.ES_OAUTH_AUDIENCE,
    process.env.ES_OAUTH_AUTH_STYLE,
  ].some((value) => (value ?? "").trim().length > 0);

  if (!present) return undefined;

  let clientSecret = (process.env.ES_OAUTH_CLIENT_SECRET ?? "").trim();

  if (secretFile) {
    if (clientSecret !== "") {
      // stderr, never stdout. Silent precedence is how the wrong identity
      // ships — the rule this module applies to the three auth factors applies
      // to the two spellings of one secret as well.
      console.error(
        "ES_OAUTH_CLIENT_SECRET_FILE is set, so ES_OAUTH_CLIENT_SECRET is ignored."
      );
    }

    // Throwing is right here, and it is a read failure rather than a validation
    // one: `main()` turns it into `Server error: …` and exits, which is what an
    // unreadable credential deserves. Continuing would mean starting a session
    // that cannot authenticate and cannot say why.
    try {
      clientSecret = fs.readFileSync(secretFile, "utf8").trim();
      if (clientSecret === "") {
        // Distinct from "you did not set it", which is what zod would say from
        // here: the file was found and read, and it is empty. Those call for
        // different fixes and cost a real debugging session to tell apart.
        throw new Error(
          `ES_OAUTH_CLIENT_SECRET_FILE at ${secretFile} is empty; it must hold the client secret.`
        );
      }
    } catch (error) {
      throw new Error(
        `Cannot read ES_OAUTH_CLIENT_SECRET_FILE at ${secretFile}: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }
  }

  const style = (process.env.ES_OAUTH_AUTH_STYLE ?? "").trim().toLowerCase();

  return {
    tokenUrl: (process.env.ES_OAUTH_TOKEN_URL ?? "").trim(),
    clientId: (process.env.ES_OAUTH_CLIENT_ID ?? "").trim(),
    clientSecret,
    scope: (process.env.ES_OAUTH_SCOPE ?? "").trim() || undefined,
    audience: (process.env.ES_OAUTH_AUDIENCE ?? "").trim() || undefined,
    // Left undefined when unset so the schema default is the single place the
    // value is written; an unknown value reaches zod and is refused there,
    // rather than being silently read as the default.
    ...(style ? { authStyle: style as "post" | "basic" } : {}),
  };
}

export function loadConfigFromEnv(): ElasticsearchConfigInput {
  const esHost = process.env.ES_HOST || process.env.HOST || "";
  
  // several URLs may be given, comma-separated
  const urls = esHost.split(',').map(url => url.trim()).filter(url => url.length > 0);
  
  return {
    urls: urls.length > 0 ? urls : [""],
    apiKey: process.env.ES_API_KEY || process.env.API_KEY || "",
    // Resolved as a pair, not field by field. The `username && password` guard
    // downstream is what neutralises Windows always setting `USERNAME`, and it
    // only works if the two come from the same tier: an operator who sets
    // `ES_PASSWORD` and forgets `ES_USERNAME` used to get
    // `{ username: <their Windows account>, password: <the real one> }`, which
    // passes the guard and sends the cluster password under an identity nobody
    // chose. The un-prefixed pair is now the fallback for the pair, or nothing.
    ...basicAuthFromEnv(),
    caCert: process.env.ES_CA_CERT || process.env.CA_CERT || "",
    adminTools: readFlag(process.env.ES_ADMIN_TOOLS),
    allowDestructive: readFlag(process.env.ES_ALLOW_DESTRUCTIVE),
    // No un-prefixed fallback, for the ES_ADMIN_TOOLS reason: an ambient
    // ECS_TOOLS must not decide this server's surface.
    ecsTools: readFlag(process.env.ES_ECS_TOOLS),
    ecsIndexPattern: process.env.ES_ECS_INDEX_PATTERN ?? "",
    // No un-prefixed fallback, for the ES_ADMIN_TOOLS reason.
    esqlTools: readFlag(process.env.ES_ESQL_TOOLS),
    instanceLabel: process.env.ES_INSTANCE_LABEL ?? "",
    // The minima mirror the schema's own bounds, which is the point: the loader
    // must not hand zod a value zod will refuse, because there the refusal is
    // fatal. `maxRetries` allows 0 — disabling retries is a real setting — and
    // the other two do not, since neither a zero-millisecond timeout nor a
    // zero-byte result ceiling is a configuration anyone means.
    requestTimeoutMs: readNumber("ES_REQUEST_TIMEOUT", process.env.ES_REQUEST_TIMEOUT, 1),
    maxRetries: readNumber("ES_MAX_RETRIES", process.env.ES_MAX_RETRIES, 0),
    maxResultBytes: readNumber("ES_MAX_RESULT_BYTES", process.env.ES_MAX_RESULT_BYTES, 1),
    oauth: readOAuthFromEnv(),
  };
} 