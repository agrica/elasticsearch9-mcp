import { describe, expect, it } from "vitest";
import { flattenFields, textFieldPaths } from "../src/tools/mappingFields.js";

/**
 * The walk two tools share. It is tested on its own because both callers depend
 * on the same two properties — dotted paths, and containers left out — and a
 * test through either tool would only prove it for that tool's question.
 */
describe("flattenFields", () => {
  it("names a nested field by the path a query would use", () => {
    expect(
      flattenFields({
        kubernetes: {
          properties: {
            pod: { properties: { name: { type: "text" }, uid: { type: "keyword" } } },
          },
        },
      })
    ).toEqual([
      { path: "kubernetes.pod.name", type: "text" },
      { path: "kubernetes.pod.uid", type: "keyword" },
    ]);
  });

  it("leaves out the containers, which are not fields anyone queries", () => {
    // `object` and `nested` nodes exist to hold other fields. Emitting them
    // would put `kubernetes: object` in a field listing, where it reads as a
    // field a caller could match on.
    const paths = flattenFields({
      explicit: { type: "object", properties: { leaf: { type: "long" } } },
      events: { type: "nested", properties: { at: { type: "date" } } },
      implicit: { properties: { leaf: { type: "long" } } },
    }).map((field) => field.path);

    expect(paths).toEqual(["explicit.leaf", "events.at", "implicit.leaf"]);
  });

  it("follows multi-fields, where the searchable copy of a keyword lives", () => {
    expect(
      flattenFields({
        command_line: { type: "keyword", fields: { text: { type: "text" } } },
      })
    ).toEqual([
      { path: "command_line", type: "keyword" },
      { path: "command_line.text", type: "text" },
    ]);
  });

  it("returns nothing for a mapping with no properties at all", () => {
    expect(flattenFields(undefined)).toEqual([]);
    expect(flattenFields({})).toEqual([]);
  });
});

describe("textFieldPaths", () => {
  it("keeps the text fields and nothing else, vectors included", () => {
    // A dense_vector cannot be highlighted, and neither can a keyword usefully.
    // Selecting the text family rather than excluding types by name is what
    // keeps that true without a list of exclusions someone has to maintain.
    expect(
      textFieldPaths({
        message: { type: "text" },
        level: { type: "keyword" },
        embedding: { type: "dense_vector", dims: 384 },
        nested: { properties: { body: { type: "text" } } },
      })
    ).toEqual(["message", "nested.body"]);
  });

  it("keeps match_only_text, which is what current ECS uses", () => {
    // The regression this guards. `match_only_text` is a separate type name, so
    // a filter matching only `text` returns nothing here - and `search` then
    // highlights nothing at all on an ECS mapping, silently. Verified against a
    // real 9.1.0 cluster that Elasticsearch does highlight the type.
    expect(
      textFieldPaths({
        message: { type: "match_only_text" },
        error: {
          properties: {
            type: { type: "keyword" },
            message: { type: "match_only_text" },
            stack_trace: {
              type: "wildcard",
              fields: { text: { type: "match_only_text" } },
            },
          },
        },
      })
    ).toEqual([
      "message",
      "error.message",
      "error.stack_trace.text",
    ]);
  });

  it("leaves the wildcard parent of a stack trace out", () => {
    // `wildcard` is keyword-family and can be highlighted, but a stack trace is
    // the largest field in an error document; duplicating it into a highlight
    // block is the opposite of what the output budget is for.
    expect(
      textFieldPaths({ trace: { type: "wildcard" } })
    ).toEqual([]);
  });
});
