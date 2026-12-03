import { describe, expect, it } from "vitest";
import type { Block, BlockTree, InlineContent } from "../../core/types";
import {
  buildShareFlowItems,
  packItemsIntoPages,
  shareImageFilename,
} from "./share-image-layout";

let seq = 0;
const bid = () => `blk_${++seq}`;

function makeBlock(partial: Partial<Block> & { kind: Block["kind"] }): Block {
  return {
    id: bid(),
    parent_id: null,
    order: seq * 1024,
    content: [],
    ...partial,
  } as Block;
}

function makeTree(...blocks: Block[]): BlockTree {
  return { by_id: Object.fromEntries(blocks.map((block) => [block.id, block])) };
}

describe("share-image-layout", () => {
  it("flattens blocks in order, tracks continuous numbered lists, and guards cycles", () => {
    const h1 = makeBlock({ kind: "heading1", content: [{ text: "第一章" }] });
    const n1 = makeBlock({ kind: "numbered", content: [{ text: "第一点" }] });
    const n2 = makeBlock({ kind: "numbered", content: [{ text: "第二点" }] });
    const child = makeBlock({ kind: "bullet", parent_id: n2.id, content: [{ text: "子项" }] });
    const p = makeBlock({ kind: "text", content: [{ text: "分隔段落" }] });
    const n3 = makeBlock({ kind: "numbered", content: [{ text: "新编号" }] });

    const items = buildShareFlowItems(makeTree(h1, n1, n2, child, p, n3), { splitLongBlocks: false });
    expect(items.map((item) => [item.block.kind, item.depth, item.listIndex, item.isHeading])).toEqual([
      ["heading1", 0, undefined, true],
      ["numbered", 0, 1, false],
      ["numbered", 0, 2, false],
      ["bullet", 1, undefined, false],
      ["text", 0, undefined, false],
      ["numbered", 0, 1, false],
    ]);
  });

  it("splits long code blocks in 3:4 mode while leaving long mode and mermaid intact", () => {
    const lines = Array.from({ length: 40 }, (_, i) => `const line${i + 1} = ${i + 1};`).join("\n");
    const code = makeBlock({ kind: "code", language: "typescript", content: [{ text: lines }] });
    const mermaid = makeBlock({
      kind: "code",
      language: "mermaid",
      content: [{ text: Array.from({ length: 25 }, (_, i) => `A${i} --> A${i + 1}`).join("\n") }],
    });

    const tree = makeTree(code, mermaid);
    const longItems = buildShareFlowItems(tree, { splitLongBlocks: false });
    expect(longItems).toHaveLength(2);
    expect(longItems[0].codeSlice).toBeUndefined();

    const cardItems = buildShareFlowItems(tree, { splitLongBlocks: true });
    expect(cardItems).toHaveLength(4); // 18 + 18 + 4 + 1 mermaid
    expect(cardItems[0].codeSlice).toMatchObject({ startLine: 1, continued: false });
    expect(cardItems[1].codeSlice).toMatchObject({ startLine: 19, continued: true });
    expect(cardItems[2].codeSlice).toMatchObject({ startLine: 37, continued: true });
    expect(cardItems[3].block.id).toBe(mermaid.id);
    expect(cardItems[3].codeSlice).toBeUndefined();
  });

  it("splits long plain-text paragraphs at sentence boundaries preserving marks, skipping mentions", () => {
    const sentenceA = "第一句讲述背景信息，".repeat(18) + "到此结束。";
    const sentenceB = "第二句补充关键结论，".repeat(18) + "完结！";
    const marked: InlineContent = [
      { text: sentenceA, marks: { bold: true } },
      { text: sentenceB, marks: { italic: true } },
    ];
    const longPara = makeBlock({ kind: "text", content: marked });
    const withMention = makeBlock({
      kind: "text",
      content: [
        { text: "A".repeat(280) },
        { text: "\u2063", mention: { kind: "date", date: "2026-12-03" } },
      ],
    });

    const items = buildShareFlowItems(makeTree(longPara, withMention), { splitLongBlocks: true });
    expect(items.length).toBeGreaterThanOrEqual(3);
    const paraSlices = items.filter((item) => item.block.id === longPara.id);
    expect(paraSlices.length).toBeGreaterThanOrEqual(2);
    expect(paraSlices[0].textSlice?.[0].marks?.bold).toBe(true);
    expect(paraSlices.at(-1)?.textSlice?.at(-1)?.marks?.italic).toBe(true);

    const mentionSlices = items.filter((item) => item.block.id === withMention.id);
    expect(mentionSlices).toHaveLength(1);
  });

  it("packs pages with budgets and pulls trailing orphan headings onto the next page", () => {
    expect(packItemsIntoPages([], 400, 500)).toEqual([[]]);

    const items = [
      { height: 220, isHeading: false },
      { height: 60, isHeading: true },
      { height: 180, isHeading: false },
      { height: 200, isHeading: false },
    ];
    // Budget 300: 220 + 10 + 60 = 290 fits, + 10 + 180 = 480 overflows -> heading (index 1) moves to page 2!
    const pages = packItemsIntoPages(items, 300, 450, 10);
    expect(pages).toEqual([[0], [1, 2], [3]]);

    // Oversized single item stays intact without infinite loop.
    expect(packItemsIntoPages([{ height: 900, isHeading: false }, { height: 50, isHeading: false }], 400, 400, 10))
      .toEqual([[0], [1]]);
  });

  it("generates sanitized filenames for single PNG, multi-page PNGs, and ZIP archives", () => {
    expect(shareImageFilename("周报:复盘/2026", "mobile-long")).toBe("周报-复盘-2026.png");
    expect(shareImageFilename("笔记", "xhs-cards", { pageIndex: 0, totalPages: 3 })).toBe("01-笔记.png");
    expect(shareImageFilename("笔记", "xhs-cards", { pageIndex: 2, totalPages: 3 })).toBe("03-笔记.png");
    expect(shareImageFilename("笔记", "xhs-cards", { archive: true })).toBe("笔记-小红书组图.zip");
    expect(shareImageFilename("笔记", "desktop-long", { archive: true })).toBe("笔记-长图.zip");
  });
});
