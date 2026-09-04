import { describe, expect, it, vi, afterEach } from "vitest";
import {
  budgeted,
  chunkedJson,
  chunkedLines,
  fitRecords,
  MAX_FRAGMENT_BYTES,
} from "../src/outputBudget.js";
import { textFragment, toolError } from "../src/toolResult.js";

/**
 * The byte ceiling, tested as a ceiling.
 *
 * `test/outputBudget.test.ts` covers what `budgeted` does; this file covers the
 * one property the module exists for — that a result does not exceed
 * `maxBytes` — and it counts the structured payload, which is where the
 * overruns were. Every case here failed before the fix, three of them by more
 * than the budget itself.
 */
const CAP = 4_000;

/** What actually reaches the caller's context: the text and the payload. */
function resultBytes(result: {
  content: { text: string }[];
  structuredContent?: unknown;
}): number {
  const text = result.content.reduce(
    (total, fragment) => total + Buffer.byteLength(fragment.text, "utf8"),
    0
  );
  const structured = result.structuredContent
    ? Buffer.byteLength(JSON.stringify(result.structuredContent), "utf8")
    : 0;
  return text + structured;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the budget is a ceiling, including the structured payload", () => {
  // The trim notice used to be pushed without being charged to `used`, so a
  // result that had just filled the budget went over by the length of the
  // notice — and the structured callback was then handed room already spent.
  it("charges the trim notice against the budget", () => {
    const detail = Array.from({ length: 40 }, (_, index) =>
      textFragment("x".repeat(200) + `#${index}`)
    );

    const result = budgeted({
      summary: [textFragment("summary")],
      detail,
      hint: "Narrow `pattern` to see fewer indices.",
      structured: (room) => {
        const records = Array.from({ length: 500 }, (_, index) => ({
          index: `logs-${index}`,
          health: "green",
        }));
        const { included, omitted } = fitRecords(records, room);
        return { total: records.length, returned: included.length, omitted, indices: included };
      },
      maxBytes: CAP,
    });

    expect(resultBytes(result)).toBeLessThanOrEqual(CAP);
  });

  /**
   * The case that was worst in practice. `esql_query` fitted its `rows` against
   * the room and emitted `columns` beside them unmeasured — measured on a live
   * 9.1.0 index of 800 fields, `FROM idx | KEEP *` returned 68 691 bytes of
   * `columns` alone against a 32 768-byte budget.
   *
   * `budgeted` cannot simply drop the payload: the SDK rejects a *successful*
   * result that omits it once a tool declares an `outputSchema`, so dropping it
   * would turn a large answer into a protocol error. What it can do is refuse
   * to be silent about it.
   */
  it("says so when a structured payload ignores the room it was given", () => {
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});

    const result = budgeted({
      summary: [textFragment("5 rows, 1000 columns.")],
      detail: [],
      structured: () => ({ columns: "c".repeat(CAP * 3) }),
      maxBytes: CAP,
    });

    // Kept, because the protocol requires it — but announced, in both
    // directions: the model is told, and the operator gets the diagnostic.
    expect(result.structuredContent).toBeDefined();
    const text = result.content.map((fragment) => fragment.text).join("\n");
    expect(text).toContain("structured");
    expect(stderr).toHaveBeenCalled();
  });

  it("stays under the ceiling when the payload does honour the room", () => {
    const records = Array.from({ length: 5_000 }, (_, index) => ({
      index: `logs-2026.09.${index}`,
      health: "green",
      docs: index * 1000,
    }));

    const result = budgeted({
      summary: [textFragment(`${records.length} indices`)],
      detail: chunkedJson(records),
      hint: "Narrow `pattern`.",
      structured: (room) => {
        const { included, omitted } = fitRecords(records, room);
        return { total: records.length, returned: included.length, omitted, indices: included };
      },
      maxBytes: CAP,
    });

    expect(resultBytes(result)).toBeLessThanOrEqual(CAP);
  });
});

describe("fragments are bounded in bytes, not characters", () => {
  /**
   * `chunkedLines` pre-split an over-long line with `line.slice()`, which
   * counts characters, against a constant that counts bytes. On accented text
   * — which is to say on a French service's logs — that produced fragments at
   * twice the stated bound, and a fragment larger than the budget is dropped
   * whole, which is the all-or-nothing failure the helper exists to prevent.
   */
  it("splits an over-long line of multi-byte text by bytes", () => {
    const fragments = chunkedLines("é".repeat(9_000)); // 18 000 bytes, one line

    const largest = Math.max(
      ...fragments.map((fragment) => Buffer.byteLength(fragment.text, "utf8"))
    );
    // The header the helper prefixes counts too; allow for it rather than
    // pretending the payload is the whole fragment.
    expect(largest).toBeLessThanOrEqual(MAX_FRAGMENT_BYTES + 100);
  });

  it("never splits a character in half", () => {
    const fragments = chunkedLines("é".repeat(9_000));
    for (const fragment of fragments) {
      expect(fragment.text).not.toContain("�");
    }
  });

  it("keeps multi-byte content intact across the join", () => {
    const source = "é".repeat(9_000);
    const rejoined = chunkedLines(source)
      .map((fragment) => fragment.text.split("\n").slice(1).join("\n"))
      .join("");
    expect(rejoined).toBe(source);
  });

  // The sibling helper argues at length that a record count is not a byte
  // bound, and then bounded itself by a record count.
  it("bounds a json chunk by bytes as well as by record count", () => {
    const records = Array.from({ length: 200 }, () => ({
      blob: "z".repeat(500),
    }));

    for (const fragment of chunkedJson(records)) {
      expect(Buffer.byteLength(fragment.text, "utf8")).toBeLessThanOrEqual(
        MAX_FRAGMENT_BYTES + 100
      );
    }
  });
});

describe("summary truncation", () => {
  // `Buffer.subarray().toString()` cut mid-sequence, so the marker landed after
  // a U+FFFD and the byte count of the replacement could exceed the bytes it
  // replaced.
  it("truncates a multi-byte summary on a character boundary", () => {
    const result = budgeted({
      summary: [textFragment("é".repeat(5_000))],
      maxBytes: 1_000,
    });

    const text = result.content.map((fragment) => fragment.text).join("\n");
    expect(text).not.toContain("�");
    expect(resultBytes(result)).toBeLessThanOrEqual(1_000);
  });
});

describe("toolError is bounded too", () => {
  /**
   * The one result path that never went through the budget. The 9.x transport
   * sets `message = JSON.stringify(meta.body)` for any error body that is not
   * shaped like an Elasticsearch error — so a gateway, a WAF or a corporate
   * proxy answering with a large JSON document put the whole thing into the
   * model's context verbatim.
   */
  it("truncates an enormous error message", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});

    const result = toolError("Search failed", new Error("x".repeat(500_000)));

    const bytes = Buffer.byteLength(result.content[0]?.text ?? "", "utf8");
    expect(bytes).toBeLessThan(10_000);
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("truncated");
  });

  it("leaves an ordinary error message alone", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});

    const result = toolError(
      "Search failed",
      new Error("index_not_found_exception: no such index [logs]")
    );

    expect(result.content[0]?.text).toBe(
      "Error: index_not_found_exception: no such index [logs]"
    );
  });

  // The full message still reaches the operator, who is the one who can act on
  // a misbehaving gateway.
  it("logs the untruncated message to stderr", () => {
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});

    toolError("Search failed", new Error("y".repeat(50_000)));

    const logged = stderr.mock.calls[0]?.[0] as string;
    expect(logged.length).toBeGreaterThan(49_000);
  });
});

describe("the authentication challenge hint is bounded", () => {
  /**
   * `error="([^"]*)"` captures whatever is between the quotes, and what is
   * between the quotes is written by whatever terminates TLS in front of the
   * cluster. Two named fields is the rule; unbounded text from an upstream
   * proxy landing verbatim in the model's context is not what it meant.
   */
  it("clips a long scope out of an upstream challenge", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});

    const error = Object.assign(new Error("Forbidden"), {
      statusCode: 403,
      headers: {
        "www-authenticate": `Bearer error="insufficient_scope", scope="${"s".repeat(5_000)}"`,
      },
    });

    const text = toolError("Search failed", error).content[0]?.text ?? "";
    expect(Buffer.byteLength(text, "utf8")).toBeLessThan(1_000);
    expect(text).toContain("insufficient_scope");
  });
});
