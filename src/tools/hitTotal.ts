import type { estypes } from "@elastic/elasticsearch";

/**
 * What `hits.total` actually says.
 *
 * It is not a count unless it says so. Elasticsearch stops counting at
 * `track_total_hits` — 10 000 by default — and reports that by setting
 * `relation` to `gte`, so a query matching three million events answers
 * `{ value: 10000, relation: "gte" }`. Four tools read `.value` and printed it
 * as an exact figure, which is the failure this codebase cares most about: a
 * confident, well-formatted, wrong answer. `error_summary` was the worst of
 * them, because that capped headline sat above bucket counts that are *not*
 * capped and sum to millions, so the result contradicted itself without a word.
 *
 * Every other cap in this server announces itself — the ES|QL implicit row
 * limit, the byte budget's trim, `top_values` at its ceiling. This one had to
 * be inferred, and nothing was inferring it.
 *
 * The alternative fix was `track_total_hits: true` on every query. That is the
 * wrong trade on a logging cluster: it turns a cheap top-N into a full count
 * over the same filter on every call, to produce a number the caller usually
 * did not ask for. Saying "at least" costs nothing and is true.
 */
export type HitTotal = {
  /** The number Elasticsearch returned, exact or not. */
  value: number;
  /** True when Elasticsearch stopped counting: the real number is higher. */
  isFloor: boolean;
};

export function hitTotal(
  total: estypes.SearchTotalHits | number | undefined
): HitTotal {
  if (typeof total === "number") return { value: total, isFloor: false };
  return {
    value: total?.value ?? 0,
    isFloor: total?.relation === "gte",
  };
}

/** `3421`, or `at least 10000` when the count was cut short. */
export function totalPhrase(total: HitTotal): string {
  return total.isFloor ? `at least ${total.value}` : `${total.value}`;
}

/**
 * The sentence that follows a floored total, or nothing.
 *
 * Named separately from `totalPhrase` because it belongs once per result, not
 * once per mention — several tools name the total more than once.
 */
export function totalCaveat(total: HitTotal): string {
  return total.isFloor
    ? `\nElasticsearch stopped counting matches at ${total.value}; the real ` +
        `number is higher. Use the count tool for an exact figure.`
    : "";
}
