import { describe, expect, it } from "vitest";
import { createBlock, orderedBlocks } from "../../core/block-tree";
import { inlinePlainText } from "../../core/inline-content";
import type { BlockTree } from "../../core/types";
import { applyEditorTransaction, insertBlockAfter, mergeBlockForward } from "./editor-commands";
import { slashCommands } from "./SlashMenu";
import { mediaLanding } from "./useMedia";

describe("slashCommands media entries", () => {
  it("lists Image and File in the Media section with English and Chinese aliases", () => {
    const all = slashCommands("");
    const image = all.find((cmd) => cmd.id === "image");
    const file = all.find((cmd) => cmd.id === "file");
    expect(image?.group).toBe("Media");
    expect(image?.action).toBe("image");
    expect(file?.group).toBe("Media");
    expect(file?.action).toBe("file");

    expect(slashCommands("/image")[0]?.id).toBe("image");
    expect(slashCommands("/img")[0]?.id).toBe("image");
    expect(slashCommands("/图片")[0]?.id).toBe("image");
    expect(slashCommands("/file")[0]?.id).toBe("file");
    expect(slashCommands("/attachment")[0]?.id).toBe("file");
    expect(slashCommands("/文件")[0]?.id).toBe("file");
  });
});

describe("mediaLanding", () => {
  it("fills empty editable blocks in place for both images and files", () => {
    const emptyText = createBlock("b1", "text");
    const emptyTodo = createBlock("b2", "todo", { checked: false });
    const emptyFile = createBlock("b3", "file");

    expect(mediaLanding(emptyText, "image")).toEqual({ kind: "line", blockId: "b1", edge: "fill" });
    expect(mediaLanding(emptyText, "file")).toEqual({ kind: "line", blockId: "b1", edge: "fill" });
    expect(mediaLanding(emptyTodo, "image")).toEqual({ kind: "line", blockId: "b2", edge: "fill" });
    expect(mediaLanding(emptyFile, "file")).toEqual({ kind: "line", blockId: "b3", edge: "fill" });
  });

  it("places both images and files inline inside non-empty text blocks", () => {
    const line = createBlock("b1", "text", { content: [{ text: "hello world" }] });

    expect(mediaLanding(line, "image", line.content, { start: 6, end: 6 })).toEqual({
      kind: "words", blockId: "b1", start: 6, end: 6,
    });
    expect(mediaLanding(line, "image", line.content)).toEqual({
      kind: "words", blockId: "b1", start: 11, end: 11,
    });
    expect(mediaLanding(line, "file", line.content, { start: 6, end: 6 })).toEqual({
      kind: "words", blockId: "b1", start: 6, end: 6,
    });
    expect(mediaLanding(line, "file", line.content)).toEqual({
      kind: "words", blockId: "b1", start: 11, end: 11,
    });
  });

  it("places media on a new line after code, populated file, and non-editable blocks", () => {
    const emptyCode = createBlock("c1", "code");
    const filledFile = createBlock("f1", "file", {
      file: { path: "files/p/1/a.txt", owner: "u1", name: "a.txt", size: 4, type: "text/plain" },
    });
    const divider = createBlock("d1", "divider");

    expect(mediaLanding(emptyCode, "image")).toEqual({ kind: "line", blockId: "c1", edge: "after" });
    expect(mediaLanding(emptyCode, "file")).toEqual({ kind: "line", blockId: "c1", edge: "after" });
    expect(mediaLanding(filledFile, "image")).toEqual({ kind: "line", blockId: "f1", edge: "after" });
    expect(mediaLanding(filledFile, "file")).toEqual({ kind: "line", blockId: "f1", edge: "after" });
    expect(mediaLanding(divider, "image")).toEqual({ kind: "line", blockId: "d1", edge: "after" });
  });
});

describe("mergeBlockForward and insertBlockAfter initial content", () => {
  it("merges the next block in reading order and emits a semantic merge_block op", () => {
    const tree: BlockTree = {
      by_id: {
        b1: createBlock("b1", "text", { order: 1, content: [{ text: "first" }] }),
        b2: createBlock("b2", "text", { order: 2, content: [{ text: "second" }] }),
        b2c: createBlock("b2c", "text", { parent_id: "b2", order: 1, content: [{ text: "child" }] }),
      },
    };
    const tx = mergeBlockForward(tree, "b1");
    expect(tx).not.toBeNull();
    expect(tx?.focus).toEqual({ id: "b1", offset: 5 });
    expect(tx?.semantic).toEqual([{ type: "merge_block", intoBlockId: "b1", fromBlockId: "b2" }]);
    const next = applyEditorTransaction(tree, tx!);
    expect(inlinePlainText(next.by_id.b1.content)).toBe("firstsecond");
    expect(next.by_id.b2).toBeUndefined();
    expect(orderedBlocks(next, "b1").map((item) => item.id)).toEqual(["b2c"]);
    expect(mergeBlockForward(next, "b2c")).toBeNull();
  });

  it("includes initial content in both mutations and semantic create_block", () => {
    const tree: BlockTree = {
      by_id: { b1: createBlock("b1", "text", { order: 1, content: [{ text: "line" }] }) },
    };
    const tx = insertBlockAfter(tree, "b1", "b2", "text", [{ text: "/" }]);
    expect(tx?.focus).toEqual({ id: "b2", offset: 1 });
    expect(tx?.semantic?.[0]).toMatchObject({
      type: "create_block",
      block: { id: "b2", content: [{ text: "/" }] },
    });
  });
});
