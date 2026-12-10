import { describe, expect, it } from "vitest";
import { createBlock, pageLine } from "../../core/block-tree";
import { MENTION_CHAR } from "../../core/inline-content";
import type { NotePage } from "../../core/types";
import { applyLocalExpanded, composeTree, extractSinglePageOps, localExpandKey, routeTransaction } from "./composite";

function docPage(id: string, title: string, parentId: string | null, blocks: ReturnType<typeof createBlock>[]): NotePage {
  return {
    id,
    title,
    icon: "",
    kind: "document",
    parent_id: parentId,
    block_tree: { by_id: Object.fromEntries(blocks.map((block) => [block.id, block])) },
    created_at: "2026-11-29T00:00:00.000Z",
    updated_at: "2026-11-29T00:00:00.000Z",
    created_by: "test",
    updated_by: "test",
  };
}

describe("applyLocalExpanded", () => {
  it("returns original pages map when overrides are empty", () => {
    const pages = { p1: docPage("p1", "Root", null, [createBlock("b1")]) };
    expect(applyLocalExpanded(pages, new Map())).toBe(pages);
  });

  it("toggles expanded state locally without mutating stored pages or unrelated pages", () => {
    const child = docPage("child", "Child", "root", [createBlock("c1", "text", { content: [{ text: "inside" }] })]);
    const sibling = docPage("sib", "Sibling", null, [createBlock("s1")]);
    const inlineRow = createBlock("b_inline", "text", {
      content: [
        { text: "See " },
        { text: MENTION_CHAR, mention: { kind: "page", page_id: "child" } },
        { text: " for details" },
      ],
    });
    const wholeRow = pageLine("b_whole", "child", { expanded: true });
    const root = docPage("root", "Root", null, [wholeRow, inlineRow]);
    const pages = { root, child, sib: sibling };

    const folded = applyLocalExpanded(
      pages,
      new Map([
        [localExpandKey("root", "b_whole", 0), false],
        [localExpandKey("root", "b_inline", 4), true],
      ]),
    );

    expect(folded).not.toBe(pages);
    expect(folded.sib).toBe(sibling);
    expect(folded.child).toBe(child);
    // Original object remains untouched.
    expect(pages.root.block_tree?.by_id.b_whole.content[0].mention).toEqual({ kind: "page", page_id: "child", expanded: true });
    expect(folded.root.block_tree?.by_id.b_whole.content[0].mention).toEqual({ kind: "page", page_id: "child" });
    expect(folded.root.block_tree?.by_id.b_inline.content[1].mention).toEqual({ kind: "page", page_id: "child", expanded: true });

    // Re-expanding restores the composed subpage in composeTree.
    expect(composeTree(pages, pages.root, () => true).rows.has("child")).toBe(true);
    expect(composeTree(folded, folded.root, () => true).rows.has("child")).toBe(false);

    const reExpanded = applyLocalExpanded(
      pages,
      new Map([[localExpandKey("root", "b_whole", 0), true]]),
    );
    expect(reExpanded).toBe(pages);
  });

  it("ignores invalid keys, missing blocks, and non-page mentions safely", () => {
    const pages = {
      p1: docPage("p1", "Root", null, [
        createBlock("b1", "text", {
          content: [{ text: MENTION_CHAR, mention: { kind: "date", date: "2026-11-29" } }],
        }),
      ]),
    };
    const next = applyLocalExpanded(
      pages,
      new Map([
        ["bad-key", true],
        [localExpandKey("missing", "b1", 0), true],
        [localExpandKey("p1", "missing", 0), true],
        [localExpandKey("p1", "b1", 0), true],
      ]),
    );
    expect(next).toBe(pages);
  });

  it("composes, extracts semantic ops, and routes writes for subtreeRootId (canvas card editing)", () => {
    const card = createBlock("card1", "canvas_card", { frame: { x: 0, y: 0, w: 320, h: 200 } });
    const c1 = createBlock("c1", "text", { parent_id: "card1", order: 1024, content: [{ text: "First" }] });
    const c1Nested = createBlock("c1n", "bullet", { parent_id: "c1", order: 1024, content: [{ text: "Nested" }] });
    const unrelated = createBlock("other", "canvas_card", { frame: { x: 400, y: 0, w: 300, h: 180 } });
    const canvasPage: NotePage = {
      ...docPage("cv1", "Canvas", null, [card, c1, c1Nested, unrelated]),
      kind: "canvas",
    };
    const pages = { cv1: canvasPage };
    const composite = composeTree(pages, canvasPage, () => false, "card1");

    expect(composite.subtreeRootId).toBe("card1");
    expect(Object.keys(composite.tree.by_id).sort()).toEqual(["c1", "c1n"]);
    expect(composite.tree.by_id.c1.parent_id).toBeNull();
    expect(composite.tree.by_id.c1n.parent_id).toBe("c1");

    const extracted = extractSinglePageOps(composite, {
      mutations: [],
      semantic: [{
        type: "create_block",
        block: createBlock("c2", "todo", { parent_id: null, order: 2048, content: [{ text: "Task" }] }),
        parentId: null,
        afterId: "c1",
        beforeId: null,
      }],
    });
    expect(extracted).not.toBeNull();
    expect(extracted!.pageId).toBe("cv1");
    expect(extracted!.ops[0]).toMatchObject({
      op: {
        type: "create_block",
        parentId: "card1",
        afterId: "c1",
        block: { id: "c2", parent_id: "card1", kind: "todo" },
      },
    });

    const routed = routeTransaction(
      composite,
      pages,
      { mutations: [{ action: "put", block: createBlock("c2", "todo", { parent_id: null, order: 2048 }) }] },
      { author: "u1", now: "2026-12-10T00:00:00.000Z", newId: () => "n1" },
    );
    expect(routed).toContainEqual(expect.objectContaining({
      type: "set",
      path: ["pages", "cv1", "block_tree", "by_id", "c2"],
      value: expect.objectContaining({ id: "c2", parent_id: "card1" }),
    }));
  });
});
