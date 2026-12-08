import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

/** A single text fragment of a tool's answer. */
export type TextFragment = { type: "text"; text: string };

/**
 * What every tool function returns. Deliberately narrower than the protocol's
 * `CallToolResult` — this server only ever emits text — but checked against it
 * just below, so an SDK change that breaks the shape fails the build instead of
 * surfacing as an opaque protocol error at runtime.
 *
 * `isError` is what the specification requires of a failed tool call, and it is
 * the only machine-readable signal a client has: without it, telling a failure
 * from a success means string-matching the text, which is not a contract.
 * Omitted on success — the protocol defaults it to false.
 *
 * `structuredContent` is the machine-readable answer, present only on the five
 * tools whose result is genuinely tabular — `esql_query` joined the original
 * four, an ES|QL result being a typed table by construction. It is not optional
 * decoration there: the SDK rejects a successful result that omits it when the
 * tool declared an `outputSchema`, so the two go together or neither does. It
 * also counts against the byte budget, because it reaches the caller's context
 * exactly like the text does — see src/outputBudget.ts.
 */
export type ToolResult = {
  content: TextFragment[];
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
  /**
   * Protocol-level metadata. One key is set here: `authRejected`, when the
   * cluster answered 401 or 403. It exists so the layer that holds the
   * credential can hear about it — a tool catches its own errors, so without a
   * machine-readable marker the only way up is to match the message text, and
   * that is not a contract. See `AUTH_REJECTED` below.
   */
  _meta?: { [key: string]: unknown };
};

/** The `_meta` key set on a result the cluster rejected as unauthenticated. */
export const AUTH_REJECTED = "authRejected";

type Assert<T extends true> = T;
export type ToolResultMatchesProtocol = Assert<
  ToolResult extends CallToolResult ? true : false
>;

export function textFragment(text: string): TextFragment {
  return { type: "text", text };
}

/**
 * What an authentication challenge is allowed to add to an error message.
 *
 * A 401 or a 403 from Elasticsearch — or from a gateway in front of it — carries
 * `WWW-Authenticate`, and the MCP specification normalises the useful case:
 * `403` with `error="insufficient_scope"` and the `scope` the caller lacks.
 * Surfacing those two fields turns "403 Forbidden" into a message naming the
 * scope to add, which is why this server does not retry a rejected token: a
 * retry cannot fix a missing scope, and a message can.
 *
 * Two named fields, never the header set. This function sits in the module that
 * already decides what an error may leak — see the note in `toolError` about
 * `meta` — and the same restraint applies to what it adds.
 */
/** How much of an upstream challenge field may reach the model. */
const CHALLENGE_FIELD_MAX = 200;

/**
 * The largest error message this server will put into a tool result.
 *
 * The one result path that never went through the output budget. It looked
 * fixed-size, and for an Elasticsearch error it is — but the 9.x transport sets
 * `message = JSON.stringify(meta.body)` for any body that is not shaped like an
 * Elasticsearch error (`errors.js:156`), so a gateway answering with a large
 * JSON document put the whole document into the model's context. The full text
 * still reaches stderr, where the operator can act on it.
 */
const MESSAGE_MAX = 4_000;

/** Did the cluster reject this as unauthenticated or unauthorised? */
export function isAuthRejection(error: unknown): boolean {
  const status = (error as { statusCode?: unknown } | null)?.statusCode;
  return status === 401 || status === 403;
}

/**
 * Is this a rejection *of the credential*, as opposed to of the request?
 *
 * The distinction the first version did not draw, and it cost a token request
 * per call. Elasticsearch answers 403 `security_exception` when the identity is
 * perfectly good and simply lacks a privilege on that index — the commonest
 * error a read-only key produces. Treating it as a dead bearer dropped the
 * cached token and fetched an identical one from the provider, which then
 * failed identically: measured, five calls against an index the token cannot
 * read made five token requests, and would have made one per call forever.
 *
 * 401 is unambiguous — RFC 7235 defines it as "your credential, again or
 * better". A 403 counts only when the response carries a `WWW-Authenticate`
 * challenge, which is how an OAuth resource server says `insufficient_scope`
 * (RFC 6750 §3.1) and is precisely what an Elasticsearch `security_exception`
 * does not carry. So the challenge header decides, rather than the status
 * alone.
 *
 * The 403 hint in `authChallengeHint` is deliberately *not* narrowed with it:
 * naming the scope in the message costs nothing and helps whether or not the
 * credential is at fault. What is narrowed is the side effect.
 */
export function isCredentialRejection(error: unknown): boolean {
  const status = (error as { statusCode?: unknown } | null)?.statusCode;
  if (status === 401) return true;
  if (status !== 403) return false;

  const candidate = error as {
    headers?: Record<string, unknown>;
    meta?: { headers?: Record<string, unknown> };
  } | null;
  const headers = candidate?.headers ?? candidate?.meta?.headers;
  return typeof headers?.["www-authenticate"] === "string";
}

function authChallengeHint(error: unknown): string {
  if (!isAuthRejection(error)) return "";
  // Narrowed rather than interpolated. `statusCode` is `unknown` here, and
  // `${unknown}` in the template below is the same class of defect
  // `no-base-to-string` found in `bulk` — a value that renders as
  // "[object Object]" in text a caller reads as fact. The linter flagged it in
  // the file that owns the error contract, which is the argument for the rule.
  const raw = (error as { statusCode?: unknown }).statusCode;
  const status = typeof raw === "number" ? raw : undefined;
  if (status === undefined) return "";

  // `ResponseError` exposes the response headers twice: directly, and through
  // `meta`. Both are read because the direct one is the documented convenience
  // and the other is where it comes from — an error constructed either way is
  // still recognised.
  const candidate = error as {
    headers?: Record<string, unknown>;
    meta?: { headers?: Record<string, unknown> };
  } | null;
  const headers = candidate?.headers ?? candidate?.meta?.headers;
  const challenge = headers?.["www-authenticate"];
  if (typeof challenge !== "string") return "";

  // Clipped, because what sits between those quotes is written by whatever
  // terminates TLS in front of the cluster — a gateway, a WAF, a corporate
  // proxy — and lands verbatim in the calling model's context. "Two named
  // fields, never the header set" was the rule; two named fields of unbounded
  // attacker-influenced text is not what it meant.
  const clip = (value: string | undefined) =>
    value === undefined
      ? undefined
      : value.length > CHALLENGE_FIELD_MAX
        ? `${value.slice(0, CHALLENGE_FIELD_MAX)}…`
        : value;

  const code = clip(/error="([^"]*)"/.exec(challenge)?.[1]);
  const scope = clip(/scope="([^"]*)"/.exec(challenge)?.[1]);
  if (!code && !scope) return "";

  return (
    ` The target answered ${status}` +
    (code ? ` with error="${code}"` : "") +
    (scope ? `, and asks for scope "${scope}"` : "") +
    (scope ? " — ES_OAUTH_SCOPE has to include it." : ".")
  );
}

/**
 * Tools never throw: a failure has to reach the calling model as readable
 * content, never as a transport-level exception. `context` prefixes the stderr
 * log — stdout belongs to the MCP protocol and must not be written to.
 */
export function toolError(context: string, error: unknown): ToolResult {
  const full = error instanceof Error ? error.message : String(error);
  console.error(`${context}: ${full}`);

  const message =
    full.length > MESSAGE_MAX
      ? `${full.slice(0, MESSAGE_MAX)}
… [truncated, ${
          full.length - MESSAGE_MAX
        } more characters; the full message is on stderr]`
      : full;
  // Only `error.message` reaches the model, never the error object: an ES
  // client error carries the connection in `meta`, and a node URL may embed
  // basic-auth credentials. The authentication hint is held to the same rule.
  return {
    content: [textFragment(`Error: ${message}${authChallengeHint(error)}`)],
    isError: true,
    // Not for the model — for `clientRunner`, which drops a credential the
    // cluster has stopped accepting rather than resending it until it expires.
    ...(isCredentialRejection(error)
      ? { _meta: { [AUTH_REJECTED]: true } }
      : {}),
  };
}

/**
 * A refusal: the tool declined to act, and nothing was sent to the cluster.
 *
 * Distinct from `toolError` only in that there is no exception to log — but it
 * is just as much a failed call, so it carries `isError` too. A refusal
 * reported as a success would let a model conclude a delete had happened.
 */
export function toolRefusal(message: string): ToolResult {
  return { content: [textFragment(`Error: ${message}`)], isError: true };
}
