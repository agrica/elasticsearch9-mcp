import type { Client } from "@elastic/elasticsearch";
import type { TokenProvider } from "./oauth2.js";

/**
 * Where a tool's client comes from.
 *
 * A function rather than a `Client`, because with OAuth2 the answer changes: the
 * bearer token expires, and the client that carries it has to be replaced. Every
 * register module asks for the client per call, so the rotation is invisible to
 * the tools — none of their signatures mentions authentication, and that is the
 * point.
 */
export type ClientSource = () => Promise<Client>;

/**
 * Build the source for this deployment.
 *
 * Without a token provider this is the trivial path: one client, forever, and
 * the promise is already resolved. With one, each token gets a child client.
 *
 * `child()` is what makes rotation cheap: it shares the parent's connection
 * pool, so a rotation opens no new socket and keeps keep-alive.
 *
 * **The header is set directly, not through `auth`, and that is not a style
 * choice.** `Client.child()` merges its options over the parent's and then calls
 * `prepareHeaders(options.headers, options.auth)`, which assigns an
 * `authorization` header *only when one is not already there*
 * (`BaseConnection.js:188`). A parent carrying `auth: { apiKey }` has already
 * put its own `authorization` into those inherited options, so
 * `child({ auth: { bearer } })` is silently ignored and the request goes out as
 * the API key — verified, and the wrong identity is exactly the failure this
 * whole module exists to prevent. Setting `headers.authorization` outright is
 * what wins, because nothing downstream overwrites a header that is present.
 *
 * The cost of doing it this way: `child()` replaces the parent's `headers`
 * object wholesale rather than merging key by key, so a custom header on the
 * base client would not reach a bearer child. Nothing sets one today; a future
 * caller that does has to merge them here.
 *
 * The alternatives were worse. Rebuilding the client from scratch each rotation
 * loses keep-alive. Injecting the header per request through a Proxy does work
 * in 9.x, but the token is only available asynchronously while the client's
 * methods are called synchronously, so every call would have to be deferred
 * behind a promise the cancellation wrapper then has to reach through.
 */
export function createClientSource(
  base: Client,
  tokens?: TokenProvider
): ClientSource {
  if (!tokens) return async () => base;

  let current: { token: string; client: Client } | undefined;

  return async () => {
    const token = await tokens.access();

    // Memoised on the token string: a child per rotation, not per call.
    if (!current || current.token !== token) {
      current = {
        token,
        client: base.child({ headers: { authorization: `Bearer ${token}` } }),
      };
    }

    return current.client;
  };
}
