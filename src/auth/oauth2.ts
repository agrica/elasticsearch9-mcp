/**
 * An OAuth2 `client_credentials` token, kept fresh.
 *
 * This module knows nothing about Elasticsearch or MCP: it turns a client id and
 * a secret into a bearer token that is currently valid. What it deliberately
 * does *not* do is store anything — `client_credentials` returns no refresh
 * token (RFC 6749 §4.4.3 says one SHOULD NOT be included), so renewing means
 * asking again, and the whole component is one cache and one in-flight promise.
 *
 * The MCP authorization specification is explicit that this is the right shape
 * for a server in this position: "If the MCP server makes requests to upstream
 * APIs, it may act as an OAuth client to them. The access token used at the
 * upstream API is a separate token, issued by the upstream authorization
 * server." A stdio server receives no token from its client, so the accompanying
 * MUST NOT — never pass the client's token through — holds by construction. Do
 * not add a path that forwards a caller-supplied token; that is the token
 * passthrough anti-pattern the same specification forbids.
 */

/** Which of the two form-based client authentication methods to use. */
export type OAuthAuthStyle = "post" | "basic";

export type OAuthConfig = {
  tokenUrl: string;
  clientId: string;
  clientSecret: string;
  scope?: string;
  audience?: string;
  authStyle: OAuthAuthStyle;
};

export type TokenProvider = {
  /** A token that is valid now, fetching or renewing one if needed. */
  access(): Promise<string>;
  /**
   * Forget a token the cluster has stopped accepting.
   *
   * `expires_in` says when the provider intends a token to die, not when it
   * actually does: a revocation, a rotated signing key or a scope withdrawn
   * mid-session all make a cached token useless while the clock still calls it
   * valid. Without this the cache re-sends the dead token on every call until
   * its nominal expiry, and `client_credentials` means a fresh one is one
   * request away.
   *
   * The token is passed so a concurrent refresh is not thrown away: only a
   * cache still holding *that* token is cleared.
   */
  invalidate(token: string): void;
};

/**
 * The token request's own timeout, deliberately not `ES_REQUEST_TIMEOUT`: the
 * identity provider is a different service from the cluster, and a long
 * Elasticsearch aggregation timeout says nothing about how long a token endpoint
 * should be allowed to hang.
 */
const TOKEN_REQUEST_TIMEOUT_MS = 10_000;

/**
 * Assumed lifetime when the response carries no `expires_in`, which RFC 6749
 * recommends but does not require. Five minutes errs on the side of asking
 * again: the cost of a needless token request is one HTTP round trip, and the
 * cost of serving a dead token is a failed tool call.
 */
const DEFAULT_LIFETIME_SECONDS = 300;

/** Renew this long before expiry — see `marginFor`. */
const MAX_MARGIN_SECONDS = 60;

/**
 * How early to renew.
 *
 * A flat minute would make a 30-second token permanently expired, so the margin
 * never exceeds half the lifetime. Both terms matter: the minute absorbs clock
 * skew between this host and the identity provider, and the half keeps a
 * short-lived token usable.
 */
function marginFor(lifetimeSeconds: number): number {
  return Math.min(MAX_MARGIN_SECONDS, lifetimeSeconds / 2);
}

/** The subset of a token response this code reads. */
type TokenResponse = {
  access_token?: unknown;
  token_type?: unknown;
  expires_in?: unknown;
  error?: unknown;
  error_description?: unknown;
};

/** How much provider-written text is worth carrying into a tool result. */
const MAX_ERROR_DESCRIPTION = 200;

/**
 * What an error at the token endpoint is allowed to say.
 *
 * The docblock here used to claim the response body is never copied. It was
 * copied: `error_description` is body, it is free text the provider writes, and
 * the thing this module says it will not do is exactly what several providers
 * do with it. Reproduced end to end against a stub issuer that echoes the form
 * it received — `client_secret=hunter2-…` arrived in the tool result and in the
 * startup log, from the function whose comment promised it could not.
 *
 * Three bounds now, in order of how much they are relied on:
 *
 * - **The secret is redacted by identity, not by pattern.** This module holds
 *   it, so every occurrence can be replaced exactly rather than guessed at. A
 *   heuristic would be the weaker half of this and is not what carries it.
 * - **`client_secret=…` and `assertion=…` are scrubbed anyway**, for a provider
 *   that echoes a *mangled* copy — url-encoded differently, truncated, or the
 *   value it parsed rather than the one sent — which exact matching misses.
 * - **The text is capped**, because it is unbounded and lands in the model's
 *   context. `error`, the RFC 6749 §5.2 code, is a closed vocabulary and is
 *   carried whole.
 */
function describeFailure(
  tokenUrl: string,
  status: number,
  payload: TokenResponse | undefined,
  clientSecret: string
): string {
  const code = typeof payload?.error === "string" ? payload.error : undefined;
  const detail =
    typeof payload?.error_description === "string"
      ? redactSecrets(payload.error_description, clientSecret)
      : undefined;

  return (
    `Token endpoint ${tokenUrl} answered ${status}` +
    (code ? `: ${code}` : "") +
    (detail ? ` (${detail})` : "")
  );
}

function redactSecrets(text: string, clientSecret: string): string {
  let scrubbed = text;

  if (clientSecret.length > 0) {
    scrubbed = scrubbed.split(clientSecret).join("[redacted]");
    // And the form-encoded spelling of it, which is what an echo of the request
    // body carries when the secret holds a `+`, a `/` or a `=`.
    const encoded = encodeURIComponent(clientSecret);
    if (encoded !== clientSecret) {
      scrubbed = scrubbed.split(encoded).join("[redacted]");
    }
  }

  scrubbed = scrubbed.replace(
    /\b(client_secret|assertion|client_assertion)=[^\s&"']+/gi,
    "$1=[redacted]"
  );

  return scrubbed.length > MAX_ERROR_DESCRIPTION
    ? `${scrubbed.slice(0, MAX_ERROR_DESCRIPTION)}… (truncated)`
    : scrubbed;
}

/** Parse a JSON body without letting a malformed one mask the status code. */
async function readPayload(
  response: Response
): Promise<TokenResponse | undefined> {
  try {
    return (await response.json()) as TokenResponse;
  } catch {
    return undefined;
  }
}

/**
 * RFC 6749 §2.3.1: for HTTP Basic client authentication both values are
 * form-urlencoded before being base64-encoded. Skipping this is invisible until
 * a secret contains a character that needs escaping, and then it fails as
 * `invalid_client` with nothing pointing at the cause.
 */
function basicCredentials(clientId: string, clientSecret: string): string {
  const encoded = `${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`;
  return `Basic ${Buffer.from(encoded).toString("base64")}`;
}

export function createTokenProvider(
  config: OAuthConfig,
  now: () => number = Date.now
): TokenProvider {
  let cached: { token: string; expiresAt: number } | undefined;
  let inFlight: Promise<string> | undefined;
  let warnedAboutLifetime = false;

  async function fetchToken(): Promise<string> {
    const body = new URLSearchParams({ grant_type: "client_credentials" });
    if (config.scope) body.set("scope", config.scope);
    if (config.audience) body.set("audience", config.audience);

    const headers: Record<string, string> = {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
    };

    if (config.authStyle === "basic") {
      headers.authorization = basicCredentials(
        config.clientId,
        config.clientSecret
      );
    } else {
      body.set("client_id", config.clientId);
      body.set("client_secret", config.clientSecret);
    }

    const response = await fetch(config.tokenUrl, {
      method: "POST",
      headers,
      body,
      // A redirect is a misconfiguration here, and following one defeats the
      // https check outright: it validates the first hop only, and a 307 or 308
      // re-sends the POST body — `client_secret` included, under the default
      // `post` style — to whatever host and scheme the `Location` names.
      // Measured against two local servers: undici strips the `Authorization`
      // header across origins but re-sends the body intact. RFC 6749 token
      // endpoints do not redirect, so this surfaces as the error it is.
      redirect: "error",
      signal: AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS),
    });

    const payload = await readPayload(response);

    if (!response.ok) {
      throw new Error(
        describeFailure(
          config.tokenUrl,
          response.status,
          payload,
          config.clientSecret
        )
      );
    }

    const token = payload?.access_token;
    if (typeof token !== "string" || token.length === 0) {
      throw new Error(
        `Token endpoint ${config.tokenUrl} returned no access_token.`
      );
    }

    // A token that is not a bearer must not be sent as one: the request would
    // be rejected with a 401 whose cause is invisible from either end.
    const tokenType =
      typeof payload?.token_type === "string"
        ? payload.token_type.toLowerCase()
        : undefined;
    if (tokenType !== undefined && tokenType !== "bearer") {
      throw new Error(
        `Token endpoint ${config.tokenUrl} issued a "${tokenType}" token; only bearer tokens can be used here.`
      );
    }

    let lifetime = DEFAULT_LIFETIME_SECONDS;
    if (typeof payload?.expires_in === "number" && payload.expires_in > 0) {
      lifetime = payload.expires_in;
    } else if (!warnedAboutLifetime) {
      // stderr, never stdout: stdout carries the MCP protocol. Once, because a
      // provider that omits it omits it every time.
      warnedAboutLifetime = true;
      console.error(
        `Token endpoint ${config.tokenUrl} returned no expires_in; assuming ${DEFAULT_LIFETIME_SECONDS}s.`
      );
    }

    cached = {
      token,
      expiresAt: now() + (lifetime - marginFor(lifetime)) * 1000,
    };

    return token;
  }

  return {
    async access() {
      if (cached && now() < cached.expiresAt) return cached.token;

      // Single-flight. Without it, N tool calls arriving after expiry send N
      // token requests, which some providers rate limit and all of them log.
      if (inFlight) return inFlight;

      inFlight = fetchToken().finally(() => {
        inFlight = undefined;
      });

      return inFlight;
    },

    invalidate(token: string) {
      if (cached?.token === token) cached = undefined;
    },
  };
}
