import {
  createBlock,
  descendantsOf,
  lineLink,
  orderedBlocks,
} from "../../core/block-tree";
import { soleImage } from "../../core/inline-content";
import type { Block, BlockKind, BlockMutation, BlockTree } from "../../core/types";
import {
  convertBlock,
  ordersBetween,
  topLevelBlocks,
  type EditorSemanticOp,
  type EditorTransaction,
} from "./editor-block-ops";

export {
  applyEditorTransaction,
  checkLines,
  convertBlock,
  deleteAcrossBlocks,
  deleteBlock,
  documentOrder,
  embedLink,
  embedPage,
  embedToLink,
  insertBlockAfter,
  insertBlockBefore,
  insertFirstChild,
  isMergeableBlock,
  lineIsOnlyLink,
  mergeBlockBackward,
  mergeBlockForward,
  nearestParagraph,
  ordersBetween,
  previousVisualBlock,
  splitBlock,
  topLevelBlocks,
  updateBlockContent,
  updateBlockFields,
  type EditorSemanticOp,
  type EditorTransaction,
} from "./editor-block-ops";

export {
  appendFragment,
  extractFragment,
  insertFragmentAfter,
  isLastInPage,
  leavePage,
  pageFromBlocks,
  pageSpan,
  pasteFragment,
  reidentify,
  selectionFragment,
  unwrapPage,
  withoutEmptyPages,
} from "./editor-fragments";

/* ── Blocks as a group ──────────────────────────────────────────────────
   Notion's blocks are things you pick up several at a time: select them, and
   delete, duplicate, turn into, indent, move, copy or send them elsewhere
   together. Every group command acts on the TOP-LEVEL selection — a selected
   block whose parent is also selected travels inside its parent. */

function subtreeIds(tree: BlockTree, blocks: readonly Block[]): Set<string> {
  return new Set(blocks.flatMap((block) => [block.id, ...descendantsOf(tree, block.id).map((child) => child.id)]));
}

/** Siblings that share a parent and sit next to each other — the shape
 *  indenting and nudging a group need. */
function contiguousSiblings(tree: BlockTree, blocks: readonly Block[]): Block[] | null {
  const parentId = blocks[0]?.parent_id;
  if (parentId === undefined || blocks.some((block) => block.parent_id !== parentId)) return null;
  const siblings = orderedBlocks(tree, parentId);
  const indexes = blocks.map((block) => siblings.findIndex((item) => item.id === block.id));
  return indexes.every((value, index) => index === 0 || value === indexes[index - 1] + 1) ? siblings : null;
}

/** Deletes the blocks and everything inside them. A page is never left with
 *  no block at all: it keeps one empty paragraph to write in. */
export function deleteBlocks(tree: BlockTree, blockIds: readonly string[], newId: string): EditorTransaction | null {
  const tops = topLevelBlocks(tree, blockIds);
  if (!tops.length) return null;
  const doomed = subtreeIds(tree, tops);
  const mutations: BlockMutation[] = [...doomed].map((blockId) => ({ action: "delete", blockId }));
  let fallbackBlock: Block | undefined;
  if (!Object.values(tree.by_id).some((block) => block.parent_id === null && !doomed.has(block.id))) {
    fallbackBlock = createBlock(newId);
    mutations.push({ action: "put", block: fallbackBlock });
  }
  return {
    mutations,
    semantic: [{ type: "delete_blocks", blockIds: [...doomed], ...(fallbackBlock ? { fallbackBlock } : {}) }],
  };
}

/** Copies of the blocks and their subtrees, together, after the last of them. */
export function duplicateBlocks(
  tree: BlockTree,
  blockIds: readonly string[],
  idFactory: () => string,
): { transaction: EditorTransaction; copies: string[] } | null {
  const tops = topLevelBlocks(tree, blockIds);
  const last = tops.at(-1);
  if (!last) return null;
  const siblings = orderedBlocks(tree, last.parent_id);
  const next = siblings[siblings.findIndex((block) => block.id === last.id) + 1];
  const orders = ordersBetween(last.order, next?.order, tops.length);
  const copies: Block[] = [];
  const roots: string[] = [];
  const walk = (sourceId: string, copyId: string) => {
    for (const child of orderedBlocks(tree, sourceId)) {
      const childId = idFactory();
      copies.push({ ...structuredClone(child), id: childId, parent_id: copyId });
      walk(child.id, childId);
    }
  };
  tops.forEach((top, index) => {
    const copyId = idFactory();
    roots.push(copyId);
    copies.push({ ...structuredClone(top), id: copyId, parent_id: last.parent_id, order: orders[index] });
    walk(top.id, copyId);
  });
  return {
    transaction: {
      mutations: copies.map((block) => ({ action: "put" as const, block })),
    },
    copies: roots,
  };
}

/** Moves the blocks, in order, above or below a target or into its children
 *  (last). Refuses a target inside what is being moved. */
export function moveBlocks(
  tree: BlockTree,
  blockIds: readonly string[],
  target: { id: string; edge: "above" | "below" | "inside" },
): EditorTransaction | null {
  const tops = topLevelBlocks(tree, blockIds);
  const anchor = tree.by_id[target.id];
  if (!tops.length || !anchor) return null;
  const moving = subtreeIds(tree, tops);
  if (moving.has(anchor.id)) return null;
  let parentId: string | null;
  let left: number | undefined;
  let right: number | undefined;
  let afterId: string | null = null;
  let beforeId: string | null = null;
  if (target.edge === "inside") {
    parentId = anchor.id;
    const lastChild = orderedBlocks(tree, anchor.id).filter((block) => !moving.has(block.id)).at(-1);
    left = lastChild?.order;
    afterId = lastChild?.id ?? null;
  } else {
    parentId = anchor.parent_id;
    const siblings = orderedBlocks(tree, parentId).filter((block) => !moving.has(block.id));
    const index = siblings.findIndex((block) => block.id === anchor.id);
    if (target.edge === "above") {
      left = siblings[index - 1]?.order;
      right = anchor.order;
      afterId = siblings[index - 1]?.id ?? null;
      beforeId = anchor.id;
    } else {
      left = anchor.order;
      right = siblings[index + 1]?.order;
      afterId = anchor.id;
      beforeId = siblings[index + 1]?.id ?? null;
    }
  }
  const orders = ordersBetween(left, right, tops.length);
  return {
    mutations: tops.map((block, index) => ({ action: "put" as const, block: { ...block, parent_id: parentId, order: orders[index] } })),
    semantic: [{
      type: "move_blocks",
      blockIds: tops.map((block) => block.id),
      parentId,
      afterId,
      beforeId,
    }],
  };
}

/** ⌘⇧↑ / ⌘⇧↓ on a group: past the sibling above or below, all together. */
export function shiftBlocks(tree: BlockTree, blockIds: readonly string[], direction: -1 | 1): EditorTransaction | null {
  const tops = topLevelBlocks(tree, blockIds);
  const siblings = contiguousSiblings(tree, tops);
  if (!siblings) return null;
  const first = siblings.findIndex((block) => block.id === tops[0].id);
  const neighbour = siblings[direction === -1 ? first - 1 : first + tops.length];
  if (!neighbour) return null;
  const moved = moveBlocks(tree, tops.map((block) => block.id), { id: neighbour.id, edge: direction === -1 ? "above" : "below" });
  return moved ? { ...moved } : null;
}

/** Tab on a group: the sibling above takes them all in, after its own children. */
export function indentBlocks(tree: BlockTree, blockIds: readonly string[]): EditorTransaction | null {
  const tops = topLevelBlocks(tree, blockIds);
  const siblings = contiguousSiblings(tree, tops);
  if (!siblings) return null;
  const previous = siblings[siblings.findIndex((block) => block.id === tops[0].id) - 1];
  if (!previous || previous.kind === "page") return null;
  const lastPrevChild = orderedBlocks(tree, previous.id).at(-1);
  const orders = ordersBetween(lastPrevChild?.order, undefined, tops.length);
  return {
    mutations: tops.map((block, index) => ({ action: "put" as const, block: { ...block, parent_id: previous.id, order: orders[index] } })),
    semantic: [{
      type: "move_blocks",
      blockIds: tops.map((block) => block.id),
      parentId: previous.id,
      afterId: lastPrevChild?.id ?? null,
      beforeId: null,
    }],
  };
}

/** Shift+Tab on a group: out beside their parent, and — as for one block —
 *  the siblings that followed them become the last one's children, so the
 *  page reads in the same order. */
export function outdentBlocks(tree: BlockTree, blockIds: readonly string[]): EditorTransaction | null {
  const tops = topLevelBlocks(tree, blockIds);
  const siblings = contiguousSiblings(tree, tops);
  const parent = tops[0]?.parent_id ? tree.by_id[tops[0].parent_id] : undefined;
  if (!siblings || !parent || parent.kind === "page") return null;
  const outer = orderedBlocks(tree, parent.parent_id);
  const after = outer[outer.findIndex((block) => block.id === parent.id) + 1];
  const orders = ordersBetween(parent.order, after?.order, tops.length);
  const last = tops[tops.length - 1];
  const trailing = siblings.slice(siblings.findIndex((block) => block.id === last.id) + 1);
  const lastChild = orderedBlocks(tree, last.id).at(-1);
  const adopted = ordersBetween(lastChild?.order, undefined, trailing.length);
  const semantic: EditorSemanticOp[] = [{
    type: "move_blocks",
    blockIds: tops.map((block) => block.id),
    parentId: parent.parent_id,
    afterId: parent.id,
    beforeId: after?.id ?? null,
  }];
  if (trailing.length) {
    semantic.push({
      type: "move_blocks",
      blockIds: trailing.map((block) => block.id),
      parentId: last.id,
      afterId: lastChild?.id ?? null,
      beforeId: null,
    });
  }
  return {
    mutations: [
      ...tops.map((block, index) => ({ action: "put" as const, block: { ...block, parent_id: parent.parent_id, order: orders[index] } })),
      ...trailing.map((block, index) => ({ action: "put" as const, block: { ...block, parent_id: last.id, order: adopted[index] } })),
    ],
    semantic,
  };
}

/** Whether a block is a convertible text-bearing paragraph (never a sub-page,
 *  table, card, file, equation, divider, page link row, or standalone image). */
export function isConvertibleParagraph(block: Block | undefined): block is Block {
  if (!block) return false;
  if (
    block.kind === "page"
    || block.kind === "table"
    || block.kind === "embed"
    || block.kind === "file"
    || block.kind === "equation"
    || block.kind === "divider"
  ) {
    return false;
  }
  if (lineLink(block)) return false;
  if (block.kind !== "code" && soleImage(block.content)) return false;
  return true;
}

/** Converts `blockIds` to `kind`, or toggles back to `"text"` when every
 *  convertible target is already `kind`. Returns `null` if nothing changes. */
export function toggleBlockKind(tree: BlockTree, blockIds: readonly string[], kind: BlockKind): EditorTransaction | null {
  const seen = new Set<string>();
  const targets: Block[] = [];
  for (const id of blockIds) {
    if (seen.has(id)) continue;
    seen.add(id);
    const block = tree.by_id[id];
    if (isConvertibleParagraph(block)) targets.push(block);
  }
  if (!targets.length) return null;
  const nextKind: BlockKind = kind !== "text" && targets.every((block) => block.kind === kind) ? "text" : kind;
  const changed = targets.filter((block) => block.kind !== nextKind);
  if (!changed.length) return null;
  const converted = changed
    .map((block) => convertBlock(tree, block.id, nextKind))
    .filter((tx): tx is EditorTransaction => Boolean(tx));
  const mutations = converted.flatMap((tx) => tx.mutations);
  const semantic = converted.flatMap((tx) => tx.semantic ?? []);
  return mutations.length ? { mutations, ...(semantic.length ? { semantic } : {}) } : null;
}

/** Turn into, for every selected block that is text in some form — never a
 *  page's row, nor a folded block, which is a whole block and not a line. */
export function convertBlocks(tree: BlockTree, blockIds: readonly string[], kind: BlockKind): EditorTransaction | null {
  const converted = blockIds
    .map((blockId) => tree.by_id[blockId])
    .filter((block): block is Block => Boolean(block) && block.kind !== "page" && block.kind !== "table" && block.kind !== "embed")
    .map((block) => convertBlock(tree, block.id, kind))
    .filter((tx): tx is EditorTransaction => Boolean(tx));
  const mutations = converted.flatMap((tx) => tx.mutations);
  const semantic = converted.flatMap((tx) => tx.semantic ?? []);
  return mutations.length ? { mutations, ...(semantic.length ? { semantic } : {}) } : null;
}

/** Colour, for every selected block but a divider or a folded block: a text
 *  colour, a background, or none. */
export function colorBlocks(tree: BlockTree, blockIds: readonly string[], color: Block["color"]): EditorTransaction | null {
  const targets = blockIds
    .map((blockId) => tree.by_id[blockId])
    .filter((block): block is Block => Boolean(block) && block.kind !== "divider" && block.kind !== "page");
  const mutations = targets.map((block) => ({ action: "put" as const, block: { ...block, color } }));
  return mutations.length
    ? {
      mutations,
      semantic: targets.map((block) => ({ type: "set_block_fields" as const, blockId: block.id, patch: { color: color ?? null } })),
    }
    : null;
}
