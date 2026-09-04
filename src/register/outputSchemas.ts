import { z } from "zod";

/**
 * The output schemas of the five tools whose answer is genuinely tabular.
 *
 * Five, not thirty-five. An `outputSchema` is paid for on every session, in the
 * `tools/list` payload, and earns that only where a caller would otherwise parse
 * prose: rows of indices, rows of shards, an index's settings, an index's
 * fields. `search` hits are documents of arbitrary shape, `bulk` returns a
 * report, `reindex` returns a task id — none of those is a table, and a schema
 * describing them would cost bytes to say `object`.
 *
 * They are collected here rather than inlined so the one property that matters
 * across them is visible at a glance: every listing reports `total`, `returned`
 * and `omitted`, so a caller can tell a complete answer from a trimmed one by
 * comparing two numbers instead of reading the notice meant for a human.
 *
 * Descriptions are deliberately absent. The property names carry a table, and
 * `tools/list` is measured — see `pnpm run measure`.
 */

/** A `_cat` row: every value arrives as a string, and some columns can be absent. */
const catString = z.string().optional();

export const LIST_INDICES_OUTPUT = {
  pattern: z.string(),
  total: z.number(),
  returned: z.number(),
  omitted: z.number(),
  indices: z.array(
    z.object({
      index: catString,
      health: catString,
      status: catString,
      docsCount: catString,
      storeSizeBytes: catString,
    })
  ),
  // Data streams are the names a caller can query; `_cat/indices` reports only
  // their backing indices, whose names carry a date and a generation number and
  // are no use to anyone. Fit through the same `fitRecords` budget as `indices`
  // — with priority, since the name is the useful part — rather than included
  // unconditionally: nothing bounds how many data streams a cluster can have,
  // so trusting them to "stay in the tens" is exactly the assumption this
  // project's output budget exists not to make. `total`, `returned` and
  // `omitted` above continue to describe `indices` alone; `dataStreamsOmitted`
  // is that same number for `dataStreams`.
  dataStreams: z.array(
    z.object({
      name: z.string(),
      status: z.string().optional(),
      generation: z.number().optional(),
      backingIndices: z.number(),
    })
  ),
  dataStreamsOmitted: z.number(),
};

export const LIST_SHARDS_OUTPUT = {
  index: z.string().optional(),
  total: z.number(),
  notStarted: z.number(),
  // Three counts, not two, because they answer different questions. `total` is
  // every shard on the cluster; `listed` is how many rows this call set out to
  // carry, which without `verbose` is the not-started ones; `returned` and
  // `omitted` split `listed` at the byte budget. Reported as a fraction of
  // `total`, a healthy cluster read `total: 2190, returned: 0`, which a parser
  // takes for a result trimmed to nothing.
  listed: z.number(),
  returned: z.number(),
  omitted: z.number(),
  // Loose, because the row carries `unassigned.reason` — a dotted key, which is
  // the whole reason a shard listing is worth reading when something is broken.
  shards: z.array(
    z.looseObject({
      index: catString,
      shard: catString,
      prirep: catString,
      state: catString,
      node: catString,
    })
  ),
};

export const GET_INDEX_SETTINGS_OUTPUT = {
  index: z.string(),
  found: z.boolean(),
  settings: z.record(z.string(), z.any()).optional(),
};

export const GET_MAPPINGS_OUTPUT = {
  index: z.string(),
  found: z.boolean(),
  total: z.number(),
  returned: z.number(),
  omitted: z.number(),
  // Dotted paths, so a nested field is addressable as the query DSL wants it.
  fields: z.array(z.object({ path: z.string(), type: z.string() })),
};

/**
 * The fifth, and a deliberate exception to the rule stated above.
 *
 * That rule says a schema earns its bytes only where a caller would otherwise
 * parse prose — and an ES|QL result is a typed table, `columns` naming a type
 * per column and `values` carrying rows, which is the case the rule was written
 * for rather than against. Unlike `search` hits, whose shape is whatever the
 * documents happen to be, this shape is fixed by the API. Its cost is also paid
 * only when ES_ESQL_TOOLS is set.
 *
 * A cell is `z.any()` because it genuinely can be a string, a number, a
 * boolean, null, or an array of those — a multi-valued field arrives as an
 * array, whatever the client's own types say.
 */
export const ESQL_QUERY_OUTPUT = {
  total: z.number(),
  returned: z.number(),
  omitted: z.number(),
  columns: z.array(z.object({ name: z.string(), type: z.string() })),
  // A wide result can exhaust the byte budget on the column list alone —
  // measured on a live 800-field index, `KEEP *` returned 68 691 bytes of
  // columns against a 32 768-byte ceiling. When that happens the rows are
  // dropped rather than sent half-described: a row is an array positioned
  // against `columns`, so a truncated column list makes every value ambiguous.
  columnsOmitted: z.number(),
  rows: z.array(z.array(z.any())),
};
