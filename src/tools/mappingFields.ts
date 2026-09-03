/**
 * Walking a mapping, which two tools need and neither owns.
 *
 * `search` wants the text fields, to build a highlight block. `get_mappings`
 * wants every field, to summarise an index in a line each rather than a
 * pretty-printed blob. Both questions are the same walk, so it lives here.
 */

/**
 * The three keys of a mapping node this walk cares about.
 *
 * Described structurally rather than as `estypes.MappingProperty`: that type is
 * a union of some forty variants, and narrowing it to reach `properties` costs
 * more than it proves. The shape below is the part of the mapping format that
 * has been stable since 2.x.
 */
type MappingNode = {
  type?: string;
  properties?: Record<string, MappingNode>;
  fields?: Record<string, MappingNode>;
};

export type MappedField = { path: string; type: string };

/**
 * Flatten a mapping's `properties` into one entry per leaf field, named by its
 * dotted path.
 *
 * Recursion is the whole point. The previous version of the highlight scan read
 * top-level `properties` only, so on a mapping with `kubernetes.pod.name` as
 * `text` — which is what a logging mapping looks like — that field was absent
 * from the highlight block, and the feature mostly did not fire on the indices
 * it existed for.
 *
 * `fields` is followed too, because a multi-field is where the searchable copy
 * of a keyword lives: ECS maps `process.command_line` as `keyword` with a
 * `text` sub-field at `process.command_line.text`, and that sub-field is the
 * one a full-text query matches.
 *
 * Object and nested containers are not themselves emitted — only what they
 * contain. A caller asking which fields an index has does not mean the
 * intermediate nodes.
 */
export function flattenFields(properties: unknown, prefix = ""): MappedField[] {
  // One cast, at the boundary, for the reason given on MappingNode.
  const nodes = (properties ?? {}) as Record<string, MappingNode>;
  const fields: MappedField[] = [];

  for (const [name, node] of Object.entries(nodes)) {
    if (!node || typeof node !== "object") continue;

    const path = prefix ? `${prefix}.${name}` : name;
    const isContainer = node.type === undefined || node.type === "object" || node.type === "nested";

    if (!isContainer) fields.push({ path, type: node.type as string });
    if (node.properties) fields.push(...flattenFields(node.properties, path));
    if (node.fields) fields.push(...flattenFields(node.fields, path));
  }

  return fields;
}

/**
 * The text-family types, which are the ones worth highlighting.
 *
 * `match_only_text` has to be listed explicitly, and forgetting it is a silent
 * failure rather than a loud one. It is a distinct type name, not a parameter of
 * `text`, and current ECS uses it for `message`, `error.message` and
 * `error.stack_trace.text` - so a filter matching only `text` finds nothing to
 * highlight on exactly the logging mappings this feature exists for, and
 * `search` quietly stops highlighting with no error anywhere. Verified against a
 * real 9.1.0 cluster: highlighting a `match_only_text` field works, so this was
 * the selector being wrong rather than Elasticsearch refusing.
 *
 * Keyword-family types are deliberately absent. `keyword` and `wildcard` can be
 * highlighted, but highlighting every one of them would be noise, and
 * `error.stack_trace` is `wildcard` in current ECS - the largest field in an
 * error document, and the last thing to duplicate into a highlight block. That
 * exclusion is also what keeps a `dense_vector`, which cannot be highlighted at
 * all, out by construction.
 */
const HIGHLIGHTABLE_TYPES = new Set(["text", "match_only_text"]);

/** The dotted paths of every text-family field, which are the highlightable ones. */
export function textFieldPaths(properties: unknown): string[] {
  return flattenFields(properties)
    .filter((field) => HIGHLIGHTABLE_TYPES.has(field.type))
    .map((field) => field.path);
}
