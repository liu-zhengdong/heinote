import { describe, expect, it } from "vitest";
import { MENTION_CHAR } from "../../core/inline-content";
import { keptOffset, singleLinePasteContent } from "./rich-text";

describe("singleLinePasteContent", () => {
  it("returns plain text runs and drops foreign HTML styling when DOMParser is unavailable", () => {
    expect(singleLinePasteContent("Web body text", '<span style="font-size:14px;color:red">Web body text</span>')).toEqual([
      { text: "Web body text" },
    ]);
  });

  it("strips leading and trailing newlines on single-line paste", () => {
    expect(singleLinePasteContent("\nTrimmed line\r\n", "")).toEqual([{ text: "Trimmed line" }]);
    expect(singleLinePasteContent("\n\r\n", "")).toEqual([]);
  });

  it("parses inline Markdown, math, links, and HTML entities cleanly", () => {
    expect(singleLinePasteContent("**bold** and `code`", "")).toEqual([
      { text: "bold", marks: { bold: true } },
      { text: " and " },
      { text: "code", marks: { code: true } },
    ]);

    expect(singleLinePasteContent("Compute $E = mc^2$ now", "")).toEqual([
      { text: "Compute " },
      { text: MENTION_CHAR, mention: { kind: "equation", expression: "E = mc^2" } },
      { text: " now" },
    ]);

    expect(singleLinePasteContent("https://example.com/docs", "")).toEqual([
      { text: "https://example.com/docs", marks: { link: "https://example.com/docs" } },
    ]);

    expect(singleLinePasteContent("A&emsp;B", "")).toEqual([{ text: "A\u2003B" }]);
  });

  it("keeps multi-line plain fallback intact when no HTML is given", () => {
    expect(singleLinePasteContent("line one\nline two", "")).toEqual([{ text: "line one\nline two" }]);
  });

  it("preserves color/underline HTML marks alongside Markdown plain text while still parsing raw Markdown from external editors", () => {
    // Only DOMParser environments can inspect HTML; guard matches the unit test runtime.
    if (typeof DOMParser === "undefined") return;
    expect(singleLinePasteContent("**accent**", '<meta charset="utf-8"><strong style="font-weight:700"><span data-color="red">accent</span></strong>')).toEqual([
      { text: "accent", marks: { bold: true, color: "red" } },
    ]);
    expect(singleLinePasteContent("**raw**", '<div style="color:#333">**raw**</div>')).toEqual([
      { text: "raw", marks: { bold: true } },
    ]);
  });
});

describe("keptOffset", () => {
  it("preserves offsets outside an edit and shifts offsets after it", () => {
    expect(keptOffset("hello world", "hello brave world", 2)).toBe(2);
    expect(keptOffset("hello world", "hello brave world", 8)).toBe(14);
    expect(keptOffset("hello world", "hi world", 4)).toBe(2);
  });
});
