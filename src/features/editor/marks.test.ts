import { describe, expect, it } from "vitest";
import { delimiterMark, isRepeatColorKey, markForKey, mentionOpener, selectionDelimiterMark, selectionMentionOpener, wordsCanQueryMention } from "./marks";

describe("markForKey", () => {
  it("maps the usual keys, shift only where the mark asks for it, and falls back to physical Key code under IME", () => {
    expect(markForKey({ key: "b", shiftKey: false })).toBe("bold");
    expect(markForKey({ key: "e", shiftKey: false })).toBe("code");
    expect(markForKey({ key: "s", shiftKey: true })).toBe("strike");
    expect(markForKey({ key: "s", shiftKey: false })).toBeNull();
    expect(markForKey({ key: "x", shiftKey: false })).toBeNull();
    expect(markForKey({ key: "Process", code: "KeyB", shiftKey: false })).toBe("bold");
    expect(markForKey({ key: "Process", code: "KeyS", shiftKey: true })).toBe("strike");
  });
});

describe("isRepeatColorKey", () => {
  it("matches Cmd/Ctrl+Shift+H including uppercase and IME physical KeyH, rejecting plain H or Alt+Shift+H", () => {
    expect(isRepeatColorKey({ key: "h", shiftKey: true })).toBe(true);
    expect(isRepeatColorKey({ key: "H", shiftKey: true })).toBe(true);
    expect(isRepeatColorKey({ key: "Process", code: "KeyH", shiftKey: true })).toBe(true);
    expect(isRepeatColorKey({ key: "h", shiftKey: false })).toBe(false);
    expect(isRepeatColorKey({ key: "h", shiftKey: true, altKey: true })).toBe(false);
    expect(isRepeatColorKey({ key: "b", code: "KeyH", shiftKey: true })).toBe(false);
  });
});

describe("delimiterMark & selectionDelimiterMark", () => {
  it("maps backticks, stars, underscores and tildes — half- and full-width", () => {
    expect(delimiterMark("`")).toBe("code");
    expect(delimiterMark("·")).toBe("code");
    expect(delimiterMark("｀")).toBe("code");
    expect(delimiterMark("*")).toBe("italic");
    expect(delimiterMark("＊")).toBe("italic");
    expect(delimiterMark("_")).toBe("italic");
    expect(delimiterMark("＿")).toBe("italic");
    expect(delimiterMark("~")).toBe("strike");
    expect(delimiterMark("～")).toBe("strike");
    expect(delimiterMark("[")).toBeNull();
    expect(delimiterMark("a")).toBeNull();
    expect(delimiterMark(" ")).toBeNull();
  });

  it("recognizes single delimiters, auto-paired double delimiters, and IME-wrapped selections", () => {
    expect(selectionDelimiterMark("·")).toBe("code");
    expect(selectionDelimiterMark("··")).toBe("code");
    expect(selectionDelimiterMark("``")).toBe("code");
    expect(selectionDelimiterMark("｀｀")).toBe("code");
    expect(selectionDelimiterMark("～～")).toBe("strike");
    expect(selectionDelimiterMark("＊＊")).toBe("italic");
    expect(selectionDelimiterMark("·code·", "code")).toBe("code");
    expect(selectionDelimiterMark("`code`", "code")).toBe("code");
    expect(selectionDelimiterMark("～删除～", "删除")).toBe("strike");
    expect(selectionDelimiterMark("·other·", "code")).toBeNull();
    expect(selectionDelimiterMark("·*", "code")).toBeNull();
  });
});

describe("mentionOpener", () => {
  it("takes the half- and full-width opening bracket only", () => {
    expect(mentionOpener("[")).toBe(true);
    expect(mentionOpener("【")).toBe(true);
    expect(mentionOpener("［")).toBe(true);
    expect(mentionOpener("]")).toBe(false);
    expect(mentionOpener("`")).toBe(false);
  });
});

describe("selectionMentionOpener", () => {
  it("recognizes single brackets, auto-paired pairs, and IME-wrapped selections", () => {
    expect(selectionMentionOpener("[")).toBe(true);
    expect(selectionMentionOpener("【")).toBe(true);
    expect(selectionMentionOpener("［")).toBe(true);
    expect(selectionMentionOpener("[]")).toBe(true);
    expect(selectionMentionOpener("【】")).toBe(true);
    expect(selectionMentionOpener("［］")).toBe(true);
    expect(selectionMentionOpener("【Softmax】", "Softmax")).toBe(true);
    expect(selectionMentionOpener("[Softmax]", "Softmax")).toBe(true);
    expect(selectionMentionOpener("［Softmax］", "Softmax")).toBe(true);
    expect(selectionMentionOpener("【Other】", "Softmax")).toBe(false);
    expect(selectionMentionOpener("【Softmax]", "Softmax")).toBe(false);
    expect(selectionMentionOpener("Softmax", "Softmax")).toBe(false);
    expect(selectionMentionOpener("[]", "")).toBe(true);
    expect(selectionMentionOpener("【】", "")).toBe(true);
  });
});

describe("wordsCanQueryMention", () => {
  it("keeps to what a [[ query may hold", () => {
    expect(wordsCanQueryMention("会议纪要")).toBe(true);
    expect(wordsCanQueryMention("release notes")).toBe(true);
    expect(wordsCanQueryMention("")).toBe(false);
    expect(wordsCanQueryMention(" ")).toBe(false);
    expect(wordsCanQueryMention(" leading")).toBe(false);
    expect(wordsCanQueryMention("double  space")).toBe(false);
    expect(wordsCanQueryMention("line\nbreak")).toBe(false);
    expect(wordsCanQueryMention("has]bracket")).toBe(false);
    expect(wordsCanQueryMention("x".repeat(61))).toBe(false);
    expect(wordsCanQueryMention("trailing ")).toBe(true);
  });
});
