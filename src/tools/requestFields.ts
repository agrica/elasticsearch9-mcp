/**
 * Keys that address the *request* rather than the payload it carries.
 *
 * Several tools take a caller-supplied object — a mapping, a query body, a
 * template — whose fields the 9.x client spreads alongside the request's own.
 * The zod schema behind each of those is `z.record(z.string(), z.any())`,
 * because the shapes are open-ended and enumerating them would be a second
 * copy of `estypes` maintained by hand. That openness is the hazard: a key the
 * caller chose lands in the same object as the key the tool chose.
 *
 * The worst of them is `index`, and it was live. `putMapping({ index,
 * ...mappings })` spreads *after* the index, so `mappings: { index: "*" }`
 * rewrote the path a write went to — a `_mapping` write against the wildcard,
 * so across the whole cluster — while the tool's summary went on naming the one
 * index the caller had asked for. `search` had the same shape, read-only but
 * equally mis-reported.
 *
 * Two mechanisms rather than one, because either alone is thin. This function
 * removes the keys, and each call site writes its own `index` *last* so that
 * nothing left in the record can win. Belt and braces is right here: the list
 * below is the part that has to be maintained as Elasticsearch grows
 * parameters, and the ordering is the part that holds regardless.
 *
 * The base set is the parameters common to the APIs this server calls. What is
 * a request parameter in one API is a body field in another — `timeout` is a
 * query parameter on `putMapping` and a legitimate member of a search body —
 * so the per-call additions are an argument rather than more entries here.
 */
const REQUEST_PARAMETERS = new Set([
  "index",
  // `body` and `querystring` are not two more entries on this list; they are
  // the two the list existed to stop and did not. Every other key here is
  // sorted by the client's accepted-key loop, which each API generates. These
  // two are read *before* that loop runs and are then skipped by it — in
  // `search.js`, `params.querystring` and `params.body` are copied at the top
  // of the function and the loop's own condition is `key !== 'body' && key !==
  // 'querystring'`.
  //
  // What each one does, measured rather than assumed. `querystring` is merged
  // into the outgoing query string whatever it holds: `{ querystring: {
  // scroll: "10m" } }` opened a scroll context, which is the exact leak the
  // `scroll` entry at the `search` call site refuses by name, arrived at from
  // the other direction. `body` *seeds* the request body, and the loop then
  // writes the tool's own keys over it — so it does not hijack `query`, and
  // the first attempt at a test here assumed it did and passed against the
  // unfixed code. It injects every key the tool did **not** set, which is
  // worse than it sounds: `{ body: { size: 9999 } }` walks straight past
  // `MAX_SEARCH_SIZE`, because the clamp reads `queryBody.size` and this is a
  // different key. Stripping the named parameters while leaving the raw
  // override open was a guard with a door beside it.
  "body",
  "querystring",
  "master_timeout",
  "error_trace",
  "filter_path",
  "human",
  "pretty",
]);

/**
 * The index-resolution parameters, for the tools that write.
 *
 * These three are *legitimate* top-level fields of `SearchRequest` — the client
 * declares all three — so stripping them from a search body removed options the
 * caller was entitled to, and the type this server exports as `SearchBody` went
 * on advertising them. They belong on the write path instead, where they widen
 * what a single named target resolves to and `rejectBulkTarget`'s string check
 * is the only other thing standing in the way.
 */
export const INDEX_RESOLUTION_PARAMETERS = [
  "allow_no_indices",
  "expand_wildcards",
  "ignore_unavailable",
] as const;

/**
 * The record without the keys that would steer the request.
 *
 * Returns a new object; the caller's is never mutated, because two of the call
 * sites hand this straight back to the model in an echo of what was applied.
 */
export function stripRequestParameters<T extends object>(
  record: T,
  also: readonly string[] = []
): T {
  const forbidden = also.length === 0 ? REQUEST_PARAMETERS : new Set([...REQUEST_PARAMETERS, ...also]);

  const kept: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (!forbidden.has(key)) kept[key] = value;
  }
  return kept as T;
}
