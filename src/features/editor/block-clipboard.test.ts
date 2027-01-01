import { describe, expect, it } from "vitest";
import { createBlock } from "../../core/block-tree";
import { MENTION_CHAR } from "../../core/inline-content";
import { tableFromCells } from "../../core/simple-table";
import type { BlockTree, StoredFile } from "../../core/types";
import {
  blocksRichHtml,
  blockTreeToPlainText,
  buildSelectionClipboard,
  inlineToRichHtml,
  isWholeStructuredBlockRange,
  singleCopiedImage,
} from "./block-clipboard";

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

describe("editor clipboard plain text and rich HTML", () => {
  const sampleTable = tableFromCells(
    [
      [[{ text: "模块" }], [{ text: "状态" }]],
      [[{ text: "剪贴板" }], [{ text: "已修复", marks: { bold: true, color: "green" } }]],
    ],
    (() => {
      let i = 0;
      return (prefix: "column" | "row") => `${prefix}_${++i}`;
    })(),
    { headerRow: true },
  );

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
      p1Child: createBlock("p1Child", "text", {
        parent_id: "p1",
        order: 1024,
        color: "blue_background",
        content: [{ text: "缩进说明一级" }],
      }),
      p1Grand: createBlock("p1Grand", "text", {
        parent_id: "p1Child",
        order: 1024,
        content: [{ text: "缩进说明二级" }],
      }),
      todo: createBlock("todo", "todo", { order: 3072, checked: true, content: [{ text: "完成验证" }] }),
      todoChild: createBlock("todoChild", "todo", { parent_id: "todo", order: 1024, checked: false, content: [{ text: "补齐测试" }] }),
      bullet: createBlock("bullet", "bullet", { order: 4096, content: [{ text: "要点一" }] }),
      nestedBullet: createBlock("nestedBullet", "bullet", { parent_id: "bullet", order: 1024, content: [{ text: "子要点" }] }),
      deepBullet: createBlock("deepBullet", "bullet", { parent_id: "nestedBullet", order: 1024, content: [{ text: "孙要点" }] }),
      num1: createBlock("num1", "numbered", { order: 4608, content: [{ text: "步骤一" }] }),
      numChild: createBlock("numChild", "numbered", { parent_id: "num1", order: 1024, content: [{ text: "子步骤" }] }),
      quote: createBlock("quote", "quote", { order: 5120, content: [{ text: "引用段落" }] }),
      callout: createBlock("callout", "callout", { order: 5632, icon: "📌", content: [{ text: "重要提醒" }] }),
      code: createBlock("code", "code", { order: 6144, language: "ts", content: [{ text: "const x = 1;" }] }),
      tbl: createBlock("tbl", "table", { order: 7168, table: sampleTable }),
    },
  };
  const titleOf = (id: string) => (id === "target_1" ? "关联页" : "");

  it("formats readable plain text without Markdown syntax markers while preserving hierarchy", () => {
    const plain = blockTreeToPlainText(tree, titleOf);
    expect(plain).toBe([
      "架构 总览",
      "查看 核心文档 与 code() 关联页",
      "    缩进说明一级",
      "        缩进说明二级",
      "☑ 完成验证",
      "    ☐ 补齐测试",
      "• 要点一",
      "    ◦ 子要点",
      "        ▪ 孙要点",
      "1. 步骤一",
      "    a. 子步骤",
      "│ 引用段落",
      "📌 重要提醒",
      "const x = 1;",
      "模块\t状态",
      "剪贴板\t已修复",
    ].join("\n"));
    expect(plain).not.toContain("# ");
    expect(plain).not.toContain("**");
    expect(plain).not.toContain("```");
    expect(plain).not.toContain("](https://");
  });

  it("emits self-contained inline styles and explicit indentation margins in rich HTML for email clients", () => {
    const html = blocksRichHtml(tree, null);

    // Indented non-list children carry explicit margin-left directly on their own tags.
    expect(html).toContain('margin:4px 0 4px 24px');
    expect(html).toContain('margin:4px 0 4px 48px');
    expect(html).toContain("background-color:#e7f3f8");

    // Todos render without extra bullet list markers and preserve nested indent.
    expect(html).toContain('☑ <span style="text-decoration:line-through;color:#787774">完成验证</span>');
    expect(html).toMatch(/<p style="margin:4px 0 4px 24px;[^"]*">☐ 补齐测试<\/p>/);

    // Nested bullet and numbered lists carry explicit padding-left and depth list-style-type.
    expect(html).toContain("padding-left:24px;list-style-type:disc");
    expect(html).toContain("padding-left:24px;list-style-type:circle");
    expect(html).toContain("padding-left:24px;list-style-type:square");
    expect(html).toContain("padding-left:24px;list-style-type:decimal");
    expect(html).toContain("padding-left:24px;list-style-type:lower-alpha");

    // Quote, callout, code block, inline code, links, and table carry inline styles.
    expect(html).toContain("border-left:1px solid #b5b2aa");
    expect(html).toContain("📌 重要提醒");
    expect(html).toContain("background-color:#f7f6f3");
    expect(html).toContain('border-collapse:collapse');
    expect(html).toContain('border:1px solid #d3d1cb');
    expect(html).toContain('color:#448361');
    expect(html).toContain('style="color:#2383e2;text-decoration:underline"');
  });

  it("keeps data-color alongside inline color styles in inlineToRichHtml for internal round-trip and external paste", () => {
    const html = inlineToRichHtml([
      { text: "red", marks: { bold: true, color: "red" } },
      { text: " " },
      { text: "hi", marks: { color: "yellow_background" } },
    ]);
    expect(html).toContain('data-color="red" style="color:#d44c47"');
    expect(html).toContain('data-color="yellow_background" style="background-color:#fbf3db;padding:0 2px;border-radius:2px"');
  });

  it("builds readable plain text and rich HTML for partial, whole structured, code, and multi-block selections", () => {
    // Partial plain selection: clean text only, no HTML wrapper.
    expect(buildSelectionClipboard(tree, [{ blockId: "h1", start: 0, end: 2 }], titleOf)).toEqual({
      plain: "架构",
      html: undefined,
    });
    expect(isWholeStructuredBlockRange(tree, { blockId: "h1", start: 0, end: 2 })).toBe(false);

    // Partial styled selection: clean readable plain text + inline rich HTML.
    const partialStyled = buildSelectionClipboard(tree, [{ blockId: "p1", start: 3, end: 17 }], titleOf);
    expect(partialStyled?.plain).toBe("核心文档 与 code() ");
    expect(partialStyled?.html).toContain("<a href=\"https://example.com/doc\"");
    expect(partialStyled?.html).toContain("<code style=");
    expect(partialStyled?.copied).toBeUndefined();

    // Whole structured block selection: carries block payload, formatted plain text, and rich HTML.
    expect(isWholeStructuredBlockRange(tree, { blockId: "h1", start: 0, end: 5 })).toBe(true);
    const wholeH1 = buildSelectionClipboard(tree, [{ blockId: "h1", start: 0, end: 5 }], titleOf, "page_1");
    expect(wholeH1?.plain).toBe("架构 总览");
    expect(wholeH1?.html).toContain("<h1 style=");
    expect(wholeH1?.copied).toBeDefined();

    const wholeBullet = buildSelectionClipboard(tree, [{ blockId: "bullet", start: 0, end: 3 }], titleOf, "page_1");
    expect(wholeBullet?.plain).toBe("• 要点一");
    expect(wholeBullet?.html).toContain("<ul style=");

    // Single code block selection: raw code, no HTML wrapper.
    expect(isWholeStructuredBlockRange(tree, { blockId: "code", start: 0, end: 12 })).toBe(false);
    expect(buildSelectionClipboard(tree, [{ blockId: "code", start: 0, end: 12 }], titleOf)).toEqual({
      plain: "const x = 1;",
      html: undefined,
    });

    // Empty / missing selection.
    expect(buildSelectionClipboard(tree, [], titleOf)).toBeNull();
    expect(buildSelectionClipboard(tree, [{ blockId: "missing", start: 0, end: 3 }], titleOf)).toBeNull();
  });
});
