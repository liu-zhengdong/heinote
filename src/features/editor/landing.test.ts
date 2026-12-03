import { describe, expect, it } from "vitest";
import { clearLanding, findFoldedMatchSpans, foldSearchText, requestLanding, stepMatchIndex, takeLanding } from "./landing";

describe("landing state", () => {
  it("stores and consumes a landing target with query once", () => {
    clearLanding();
    requestLanding("page-1", "block-42", "  needle  ");

    expect(takeLanding("other-page")).toBeNull();
    expect(takeLanding("page-1", () => false)).toBeNull();

    expect(takeLanding("page-1", (id) => id === "block-42")).toEqual({
      pageId: "page-1",
      blockId: "block-42",
      query: "needle",
    });
    expect(takeLanding("page-1")).toBeNull();
  });

  it("omits blank queries and clears pending targets", () => {
    requestLanding("page-1", "block-1", "   ");
    expect(takeLanding("page-1")).toEqual({ pageId: "page-1", blockId: "block-1" });

    requestLanding("page-1", "block-2", "hello");
    clearLanding();
    expect(takeLanding("page-1")).toBeNull();
  });
});

describe("findFoldedMatchSpans", () => {
  it("matches case-insensitively and returns empty for empty or missing queries", () => {
    expect(findFoldedMatchSpans(["Hello World"], "")).toEqual([]);
    expect(findFoldedMatchSpans(["Hello World"], "   ")).toEqual([]);
    expect(findFoldedMatchSpans(["Hello World"], "missing")).toEqual([]);
    expect(findFoldedMatchSpans(["Hello World"], "world")).toEqual([
      { startSegment: 0, startOffset: 6, endSegment: 0, endOffset: 11 },
    ]);
  });

  it("matches across multiple inline segments (e.g. bold + plain text)", () => {
    expect(findFoldedMatchSpans(["Hello ", "quick", " find world"], "quick find")).toEqual([
      { startSegment: 1, startOffset: 0, endSegment: 2, endOffset: 5 },
    ]);
  });

  it("finds multiple non-overlapping matches", () => {
    expect(findFoldedMatchSpans(["alpha beta ALPHA ", "alpha"], "alpha")).toEqual([
      { startSegment: 0, startOffset: 0, endSegment: 0, endOffset: 5 },
      { startSegment: 0, startOffset: 11, endSegment: 0, endOffset: 16 },
      { startSegment: 1, startOffset: 0, endSegment: 1, endOffset: 5 },
    ]);
  });

  it("maps NFKC-folded full-width, combining kana, and ligatures back to original UTF-16 offsets", () => {
    expect(foldSearchText("ＡＢＣ")).toBe("abc");
    expect(findFoldedMatchSpans(["pre ＡＢＣ post"], "abc")).toEqual([
      { startSegment: 0, startOffset: 4, endSegment: 0, endOffset: 7 },
    ]);

    expect(findFoldedMatchSpans(["xか\u3099y"], "が")).toEqual([
      { startSegment: 0, startOffset: 1, endSegment: 0, endOffset: 3 },
    ]);

    expect(findFoldedMatchSpans(["aﬁb"], "fi")).toEqual([
      { startSegment: 0, startOffset: 1, endSegment: 0, endOffset: 2 },
    ]);
  });

  it("does not bridge across separate per-block segment searches", () => {
    expect(findFoldedMatchSpans(["prefix foo"], "foobar")).toEqual([]);
    expect(findFoldedMatchSpans(["bar suffix"], "foobar")).toEqual([]);
    expect(findFoldedMatchSpans(["foo", "bar"], "foobar")).toEqual([
      { startSegment: 0, startOffset: 0, endSegment: 1, endOffset: 3 },
    ]);
  });
});

describe("stepMatchIndex", () => {
  it("handles empty lists, out-of-range indices, and circular forward/backward wrapping", () => {
    expect(stepMatchIndex(0, 0, 1)).toBe(-1);
    expect(stepMatchIndex(-1, 0, -1)).toBe(-1);

    expect(stepMatchIndex(-1, 4, 1)).toBe(0);
    expect(stepMatchIndex(-1, 4, -1)).toBe(3);
    expect(stepMatchIndex(9, 4, 1)).toBe(0);
    expect(stepMatchIndex(9, 4, -1)).toBe(3);

    expect(stepMatchIndex(0, 4, 1)).toBe(1);
    expect(stepMatchIndex(3, 4, 1)).toBe(0);
    expect(stepMatchIndex(0, 4, -1)).toBe(3);
    expect(stepMatchIndex(2, 4, -1)).toBe(1);
  });
});
