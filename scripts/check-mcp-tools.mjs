#!/usr/bin/env node
/**
 * Assert that an MCP server answered `tools/list` with the expected tool set.
 *
 * Reads a JSON-RPC response stream (one message per line) from the file given
 * as the first argument. Used by CI to check that the Docker image really
 * serves the protocol, not merely that it builds — but it works against any
 * transport that produced a response file.
 *
 * Usage:
 *   node scripts/check-mcp-tools.mjs mcp-response.jsonl
 */

import { readFileSync } from "node:fs";

/**
 * The default tool set — what the image serves with no flag set.
 *
 * The check is exact in both directions: a tool missing here fails, and so does
 * one that appears unexpectedly. That second half is the valuable one, because
 * it is what catches a diagnostic or destructive tool leaking into a default
 * deployment. `delete_index_template` is deliberately absent: it moved behind
 * ES_ALLOW_DESTRUCTIVE, and so are the four ECS log tools, which need
 * ES_ECS_TOOLS and an index pattern.
 */
const EXPECTED_TOOLS = [
  "analyze",
  "bulk",
  "cluster_info",
  "count",
  "create_index",
  "create_index_template",
  "create_mapping",
  "elasticsearch_health",
  "field_caps",
  "get_aliases",
  "get_document",
  "get_index_template",
  "get_mappings",
  "get_task",
  "list_indices",
  "reindex",
  "search",
];

const path = process.argv[2];

if (!path) {
  console.error("usage: node scripts/check-mcp-tools.mjs <response.jsonl>");
  process.exit(2);
}

function fail(message) {
  console.error(`FAIL: ${message}`);
  process.exit(1);
}

let messages;
try {
  messages = readFileSync(path, "utf8")
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line, index) => {
      try {
        return JSON.parse(line);
      } catch {
        fail(`line ${index + 1} of ${path} is not JSON: ${line.slice(0, 120)}`);
      }
    });
} catch (error) {
  fail(`cannot read ${path}: ${error.message}`);
}

// The handshake sends initialize as id 1 and tools/list as id 2.
const initialized = messages.find((message) => message.id === 1);
if (!initialized) fail("the server never answered initialize");
if (initialized.error) fail(`initialize failed: ${JSON.stringify(initialized.error)}`);

const serverInfo = initialized.result?.serverInfo;
if (serverInfo) {
  console.log(`server: ${serverInfo.name} ${serverInfo.version}`);
}

const listed = messages.find((message) => message.id === 2);
if (!listed) fail("the server never answered tools/list");
if (listed.error) fail(`tools/list failed: ${JSON.stringify(listed.error)}`);

const names = (listed.result?.tools ?? []).map((tool) => tool.name).sort();

const missing = EXPECTED_TOOLS.filter((name) => !names.includes(name));
const unexpected = names.filter((name) => !EXPECTED_TOOLS.includes(name));

if (missing.length > 0) fail(`missing tools: ${missing.join(", ")}`);
if (unexpected.length > 0) fail(`unexpected tools: ${unexpected.join(", ")}`);

// A tool with no description is unusable: it is what the calling model reads.
const undescribed = (listed.result?.tools ?? [])
  .filter((tool) => !tool.description || !tool.inputSchema)
  .map((tool) => tool.name);
if (undescribed.length > 0) {
  fail(`tools without a description or input schema: ${undescribed.join(", ")}`);
}

// Annotations are how a client decides whether to ask the user before running a
// tool. Missing ones are not a protocol error, so nothing else would notice.
const unannotated = (listed.result?.tools ?? [])
  .filter((tool) => !tool.annotations || !tool.title)
  .map((tool) => tool.name);
if (unannotated.length > 0) {
  fail(`tools without annotations or a title: ${unannotated.join(", ")}`);
}

// The tabular tools declare an output schema, and the SDK then rejects any
// successful result of theirs that carries no structured payload — so this
// assertion is also what proves the pair was not half-removed.
const STRUCTURED_TOOLS = ["get_mappings", "list_indices"];
const unstructured = STRUCTURED_TOOLS.filter(
  (name) =>
    !(listed.result?.tools ?? []).some(
      (tool) => tool.name === name && tool.outputSchema
    )
);
if (unstructured.length > 0) {
  fail(`tools that should declare an output schema do not: ${unstructured.join(", ")}`);
}

/**
 * The default tool set does hold three tools that change a cluster
 * irreversibly, and this check names them rather than denying them.
 *
 * It used to assert that the default image exposed *nothing* destructive, which
 * was the claim an audit disproved: `create_mapping` cannot remove a field or
 * change its type once written, `reindex` runs a Painless script against the
 * cluster, and `create_index_template` replaces cluster-wide policy — none of
 * them behind a flag, because a server that cannot write is not what this
 * server is for. Annotating them `destructiveHint: true` is what tells a client
 * to ask the user first; a check that forbade the annotation was pressure to
 * keep them mislabelled.
 *
 * So the list is exact in both directions, exactly like EXPECTED_TOOLS above. A
 * fourth destructive tool arriving in the default set still fails here, which
 * is the half worth having. Anything that *deletes* still belongs behind
 * ES_ALLOW_DESTRUCTIVE and is absent from the list entirely.
 */
const DESTRUCTIVE_BY_DESIGN = ["create_index_template", "create_mapping", "reindex"];

const destructive = (listed.result?.tools ?? [])
  .filter((tool) => tool.annotations?.destructiveHint === true)
  .map((tool) => tool.name)
  .sort();

const unexpectedlyDestructive = destructive.filter((name) => !DESTRUCTIVE_BY_DESIGN.includes(name));
if (unexpectedlyDestructive.length > 0) {
  fail(
    `the default tool set gained a destructive tool: ${unexpectedlyDestructive.join(", ")}. ` +
      `Gate it behind ES_ALLOW_DESTRUCTIVE, or add it to DESTRUCTIVE_BY_DESIGN here ` +
      `with the reason it has to be always-on.`
  );
}

const unmarked = DESTRUCTIVE_BY_DESIGN.filter((name) => !destructive.includes(name));
if (unmarked.length > 0) {
  fail(
    `these change the cluster irreversibly but no longer declare ` +
      `destructiveHint: ${unmarked.join(", ")}. That hint is what tells a client ` +
      `to ask the user before calling them.`
  );
}

const readOnly = (listed.result?.tools ?? []).filter(
  (tool) => tool.annotations?.readOnlyHint === true
).length;
console.log(
  `annotations: ${readOnly} read-only, ${destructive.length} destructive ` +
    `(${destructive.join(", ")})`
);

console.log(`OK: ${names.length} tools exposed — ${names.join(", ")}`);
