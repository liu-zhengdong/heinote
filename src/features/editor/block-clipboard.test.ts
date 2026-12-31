import { describe, expect, it } from "vitest";
import { createBlock } from "../../core/block-tree";
import { MENTION_CHAR } from "../../core/inline-content";
import type { BlockTree, StoredFile } from "../../core/types";
import { isWholeStructuredBlockRange, selectionToMarkdown, singleCopiedImage } from "./block-clipboard";

const SAMPLE_FILE: StoredFile = {
  path: "files/page_1/file_1/photo.png",
  owner: "user_1",
  name: "photo.png",
  size: 1024,
  type: "image/png",
  width: 200,
  height: 120,
};

describe("singleCopiedImage", () => {
  it("identifies a copied fragment containing a single standalone image block", () => {
    const imageMention = { kind: "image" as const, file: SAMPLE_FILE };
    const imageBlock = createBlock("b1", "text", { content: [{ text: MENTION_CHAR, mention: imageMention }] });
    expect(singleCopiedImage({ by_id: { b1: imageBlock } })).toEqual(imageMention);

    const textBlock = createBlock("b2", "text", { content: [{ text: "hello" }] });
    expect(singleCopiedImage({ by_id: { b1: imageBlock, b2: textBlock } })).toBeNull();
    expect(singleCopiedImage({ by_id: { b2: textBlock } })).toBeNull();
  });
});

describe("selectionToMarkdown", () => {
  const tree: BlockTree = {
    by_id: {
      h1: createBlock("h1", "heading1", { order: 1024, content: [{ text: "架构 " }, { text: "总览", marks: { bold: true } }] }),
      p1: createBlock("p1", "text", {
        order: 2048,
        content: [
          { text: "查看 " },
          { text: "核心文档", marks: { link: "https://example.com/doc" } },
          { text: " 与 " },
          { text: "code()", marks: { code: true } },
          { text: " " },
          { text: MENTION_CHAR, mention: { kind: "page", page_id: "target_1" } },
        ],
      }),
      todo: createBlock("todo", "todo", { order: 3072, checked: true, content: [{ text: "完成验证" }] }),
      bullet: createBlock("bullet", "bullet", { order: 4096, content: [{ text: "要点一" }] }),
      nested: createBlock("nested", "bullet", { parent_id: "bullet", order: 1024, content: [{ text: "子要点" }] }),
      quote: createBlock("quote", "quote", { order: 5120, content: [{ text: "引用段落" }] }),
      code: createBlock("code", "code", { order: 6144, language: "ts", content: [{ text: "const x = 1;" }] }),
    },
  };
  const titleOf = (id: string) => (id === "target_1" ? "关联页" : "");

  it("keeps inline Markdown marks for partial single-block selections without adding block prefixes", () => {
    expect(selectionToMarkdown(tree, [{ blockId: "h1", start: 0, end: 2 }], titleOf)).toBe("架构");
    expect(isWholeStructuredBlockRange(tree, { blockId: "h1", start: 0, end: 2 })).toBe(false);
    expect(selectionToMarkdown(tree, [{ blockId: "p1", start: 3, end: 17 }], titleOf)).toBe(
      "[核心文档](https://example.com/doc) 与 `code()` ",
    );
    expect(selectionToMarkdown(tree, [{ blockId: "p1", start: 10, end: 18 }], titleOf)).toBe("`code()` 关联页");
  });

  it("keeps block-level Markdown syntax when an entire structured block is selected", () => {
    const cases: Array<[string, number, string]> = [
      ["h1", 5, "# 架构 **总览**"],
      ["todo", 4, "- [x] 完成验证"],
      ["bullet", 3, "- 要点一"],
      ["quote", 4, "> 引用段落"],
    ];
    for (const [blockId, end, expected] of cases) {
      expect(isWholeStructuredBlockRange(tree, { blockId, start: 0, end }), blockId).toBe(true);
      expect(selectionToMarkdown(tree, [{ blockId, start: 0, end }], titleOf), blockId).toBe(expected);
    }
  });

  it("keeps raw code without fences when selecting inside a single code block", () => {
    expect(isWholeStructuredBlockRange(tree, { blockId: "code", start: 0, end: 12 })).toBe(false);
    expect(selectionToMarkdown(tree, [{ blockId: "code", start: 0, end: 12 }], titleOf)).toBe("const x = 1;");
    expect(selectionToMarkdown(tree, [{ blockId: "code", start: 6, end: 11 }], titleOf)).toBe("x = 1");
  });

  it("formats multi-block selections (including nested lists and code blocks) as Markdown", () => {
    expect(selectionToMarkdown(tree, [
      { blockId: "h1", start: 0, end: 5 },
      { blockId: "bullet", start: 0, end: 3 },
      { blockId: "nested", start: 0, end: 3 },
    ], titleOf)).toBe([
      "# 架构 **总览**",
      "查看 [核心文档](https://example.com/doc) 与 `code()` 关联页",
      "- [x] 完成验证",
      "- 要点一",
      "  - 子要点",
    ].join("\n"));

    expect(selectionToMarkdown(tree, [], titleOf)).toBe("");
    expect(selectionToMarkdown(tree, [{ blockId: "missing", start: 0, end: 3 }], titleOf)).toBe("");
  });
});
