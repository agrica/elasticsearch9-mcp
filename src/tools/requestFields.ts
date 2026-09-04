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
  "allow_no_indices",
  "expand_wildcards",
  "ignore_unavailable",
  "master_timeout",
  "error_trace",
  "filter_path",
  "human",
  "pretty",
]);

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
