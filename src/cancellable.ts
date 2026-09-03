import type { Client } from "@elastic/elasticsearch";

/**
 * A view of the Elasticsearch client whose requests are aborted when the MCP
 * client cancels the call.
 *
 * Binding cancellation to the *client* rather than threading an `AbortSignal`
 * through every tool is deliberate. There are thirty-five tool functions, and
 * `src/server.ts` re-exports all of them as this package's library surface:
 * adding a trailing `signal` parameter to each would change every public
 * signature, every test call and `scripts/smoke.mjs`, to express one thing —
 * "this request belongs to a call that can be cancelled". That belongs to the
 * client the tool was handed, not to its argument list.
 *
 * The consequence to know: a tool reached through this wrapper cancels, and a
 * tool handed the bare client does not. The register modules are the only place
 * that decides, which is why the wrapping happens there and nowhere else.
 *
 * What the 9.x client changed is the mechanism, not the boundary. The 7.x client
 * had no `signal` option, so cancellation meant calling `.abort()` on the
 * promise it returned and the wrapper had to intercept the *return value*. In
 * 9.x `TransportRequestOptions.signal` is a supported option, so the wrapper
 * intercepts the *arguments* instead. Transport rechecks `signal.aborted` before
 * every attempt and forwards the signal to the connection, so an
 * already-cancelled call never opens a socket and a retry cannot outlive the
 * cancellation — none of which this module has to implement.
 */
export function withCancellation(client: Client, signal: AbortSignal): Client {
  return wrap(client, signal, 0) as Client;
}

/**
 * The one property a wrapper answers itself: the client it stands in front of.
 */
const TARGET = Symbol("elasticsearch9-mcp.proxyTarget");

/**
 * Recover the client behind a wrapper, or return a bare client unchanged.
 *
 * A wrapper exists per *call*, because the signal it binds belongs to that one
 * call. So anything wanting to remember something about the *cluster* across
 * calls cannot key on the object it was handed: two calls to the same cluster
 * arrive as two different objects, and a cache keyed on them never hits — it
 * silently degrades to no cache at all, which is the kind of defect that shows
 * up as a performance report months later rather than as a failing test.
 *
 * Keying on the index name in module state instead would be wrong for a
 * different reason: `scripts/measure-output.mjs` and the tests build several
 * clients against different fixtures under the same index names, and a
 * process-wide cache would hand one cluster's fields to another.
 */
export function unwrapClient(client: Client): Client {
  const target = (client as unknown as Record<symbol, unknown>)[TARGET];
  return (target as Client | undefined) ?? client;
}

/**
 * Client methods that are not API calls and must be handed their arguments
 * untouched.
 *
 * Every generated API method has the shape `(params?, options?)`, so merging a
 * signal into the second argument is always right for them. These two do not:
 * `child` takes `ClientOptions` and `close` takes nothing. JavaScript would
 * discard the extra argument silently, which is exactly why they are named here
 * — a wrapper that happens to be harmless is one refactor away from not being.
 */
const NOT_A_REQUEST = new Set(["child", "close"]);

/**
 * Merge the signal into a call's options argument.
 *
 * Merging rather than replacing is load-bearing. Five tools pass
 * `{ ignore: [404] }` as their options — `get_document`, `list_aliases`,
 * `get_index_template`, `list_indices` (on its data-stream call) and one
 * destructive path — and for them a 404 is an answer rather than a failure. An
 * options object *set* here instead of merged would drop that, turning
 * "document not found" into an `Error:` fragment: a cancellation wrapper
 * silently changing what a missing document means.
 *
 * A caller-supplied `signal` wins, for the same reason a caller-supplied
 * `highlight` block wins in `search`: the explicit argument is the one that was
 * meant. No tool passes one today; the rule is here so that one can.
 */
function withSignal(args: unknown[], signal: AbortSignal): unknown[] {
  const [params, options, ...rest] = args;
  const merged = { signal, ...(options as object | undefined) };
  return [params, merged, ...rest];
}

function wrap<T extends object>(target: T, signal: AbortSignal, depth: number): T {
  return new Proxy(target, {
    get(obj, property) {
      if (property === TARGET) return obj;

      // `obj`, not the proxy, is the receiver: a getter or a method that uses
      // `this` then sees the real client. That is what keeps the client's own
      // internals — transport, connection pool, serializer — entirely
      // unproxied, and this wrapper a view rather than a reimplementation.
      const value = Reflect.get(obj, property);

      if (typeof value === "function") {
        if (typeof property === "string" && NOT_A_REQUEST.has(property)) {
          return (...args: unknown[]) =>
            (value as (...a: unknown[]) => unknown).apply(obj, args);
        }

        return (...args: unknown[]) =>
          (value as (...a: unknown[]) => unknown).apply(
            obj,
            withSignal(args, signal)
          );
      }

      // The API lives in namespaces — indices, cat, cluster, tasks — so the
      // wrapper has to follow them one level down. The depth cap is a
      // safeguard, not a requirement: a property returning the client itself
      // would otherwise recurse without end.
      if (value !== null && typeof value === "object" && depth < 3) {
        return wrap(value, signal, depth + 1);
      }

      return value;
    },
  });
}
