/**
 * Reading a field out of an ECS `_source`, in one place.
 *
 * An ECS document can arrive either shape: `{"service.name": "billing"}` from a
 * pipeline that flattens, or `{"service": {"name": "billing"}}` from one that
 * does not. Both are valid ECS and both occur on the same cluster, so every
 * renderer has to try the dotted key first and then walk.
 *
 * This lived as three copies — byte-identical in `searchLogs.ts` and
 * `traceRequest.ts`, and rolled a third time inline in `errorSummary.ts`. That
 * is the failure mode `fields.ts` exists to prevent, one level up: a field that
 * cannot be read returns `undefined`, which renders as a dash, which a calling
 * model reads as "that field is empty" rather than "this renderer disagrees
 * with the other two". `fields.ts` made every field *name* live once; this
 * makes the resolution of those names live once too.
 */
export type EcsSource = Record<string, unknown>;

/** `a.b.c` out of a `_source` that may be nested or flattened. */
export function read(source: EcsSource, path: string): unknown {
  if (path in source) return source[path];

  let cursor: unknown = source;
  for (const segment of path.split(".")) {
    if (typeof cursor !== "object" || cursor === null) return undefined;
    cursor = (cursor as Record<string, unknown>)[segment];
  }
  return cursor;
}

/**
 * The same, rendered.
 *
 * An absent field becomes `""` rather than `"undefined"`, and a non-string —
 * `error.stack_trace` arriving as an array, a numeric `http.response.status` —
 * becomes its JSON rather than `[object Object]`.
 */
export function text(source: EcsSource, path: string): string {
  const value = read(source, path);
  if (value === undefined || value === null) return "";
  return typeof value === "string" ? value : JSON.stringify(value);
}
