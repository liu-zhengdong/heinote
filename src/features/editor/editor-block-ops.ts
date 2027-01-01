import {
  BLOCK_ORDER_STEP,
  blockOrderBetween,
  blocksInOrder,
  createBlock,
  descendantsOf,
  orderedBlocks,
  pageLine,
} from "../../core/block-tree";
import { concatInlineContent, inlinePlainText, mountedLink, sliceInlineContent, splitInlineContent } from "../../core/inline-content";
import type { Block, BlockKind, BlockMutation, BlockTree, Embed, InlineContent } from "../../core/types";

export type EditorSemanticOp =
  | { type: "text"; blockId: string; content: InlineContent }
  | { type: "split_block"; blockId: string; offset: number; newBlockId: string; newKind: BlockKind; newProps?: Record<string, unknown> }
  | { type: "merge_block"; intoBlockId: string; fromBlockId: string }
  | { type: "create_block"; block: Block; parentId: string | null; afterId: string | null; beforeId: string | null }
  | { type: "delete_blocks"; blockIds: string[]; fallbackBlock?: Block }
  | { type: "move_blocks"; blockIds: string[]; parentId: string | null; afterId: string | null; beforeId: string | null }
  | { type: "set_block_fields"; blockId: string; patch: Record<string, unknown>; removedTableRows?: string[]; removedTableColumns?: string[] };

export interface EditorTransaction {
  mutations: BlockMutation[];
  focus?: { id: string; offset: number };
  /** Semantic intent for single-page collaborative OT (bypassed when crossing inline sub-page boundaries). */
  semantic?: EditorSemanticOp[];
}

export const UNWRITABLE: ReadonlySet<BlockKind> = new Set(["divider", "equation", "file", "table", "embed", "page"]);

export function applyEditorTransaction(tree: BlockTree, transaction: EditorTransaction): BlockTree {
  const byId = { ...tree.by_id };
  for (const mutation of transaction.mutations) {
    if (mutation.action === "delete") delete byId[mutation.blockId];
    else byId[mutation.block.id] = structuredClone(mutation.block);
  }
  return { by_id: byId };
}

/** Every block in the order it is read: each block, then its children, then
 *  its next sibling. */
export function documentOrder(tree: BlockTree): Block[] {
  return [...blocksInOrder(tree)];
}

/** The selected blocks a group command acts on, in reading order. */
export function topLevelBlocks(tree: BlockTree, blockIds: readonly string[]): Block[] {
  const selected = new Set(blockIds);
  return documentOrder(tree).filter((block) => {
    if (!selected.has(block.id)) return false;
    const seen = new Set<string>();
    let parentId = block.parent_id;
    while (parentId && !seen.has(parentId)) {
      if (selected.has(parentId)) return false;
      seen.add(parentId);
      parentId = tree.by_id[parentId]?.parent_id ?? null;
    }
    return true;
  });
}

/** `count` orders, in order, strictly between two siblings' (either may be
 *  missing: the start or the end of the run). */
export function ordersBetween(left: number | undefined, right: number | undefined, count: number): number[] {
  const slots = Array.from({ length: count }, (_, index) => index + 1);
  if (left === undefined && right === undefined) return slots.map((slot) => slot * BLOCK_ORDER_STEP);
  if (right === undefined) return slots.map((slot) => (left as number) + slot * BLOCK_ORDER_STEP);
  const start = left ?? right - (count + 1) * BLOCK_ORDER_STEP;
  const step = (right - start) / (count + 1);
  return slots.map((slot) => start + step * slot);
}

export function lastWritable(blocks: readonly Block[], tree: BlockTree): { id: string; offset: number } | undefined {
  const inOrder = documentOrder(tree).filter((block) => blocks.some((item) => item.id === block.id));
  const last = [...inOrder].reverse().find((block) => !UNWRITABLE.has(block.kind));
  return last ? { id: last.id, offset: inlinePlainText(last.content).length } : undefined;
}

export function updateBlockContent(tree: BlockTree, blockId: string, content: InlineContent): EditorTransaction | null {
  const block = tree.by_id[blockId];
  if (!block) return null;
  return {
    mutations: [{ action: "put", block: { ...block, content } }],
    semantic: [{ type: "text", blockId, content }],
  };
}

export function updateBlockFields(tree: BlockTree, blockId: string, patch: Partial<Block>): EditorTransaction | null {
  const block = tree.by_id[blockId];
  if (!block) return null;
  const semantic: EditorSemanticOp[] = [];
  const fieldPatch: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (key === "id") continue;
    if (key === "content" && Array.isArray(value)) {
      semantic.push({ type: "text", blockId, content: value as InlineContent });
      continue;
    }
    if (key === "parent_id" || key === "order") {
      // Tree placement changes via updateBlockFields fall back to raw writes unless expressed via moveBlocks.
      return { mutations: [{ action: "put", block: { ...block, ...patch, id: block.id } }] };
    }
    fieldPatch[key] = value === undefined ? null : value;
  }
  if (Object.keys(fieldPatch).length) semantic.push({ type: "set_block_fields", blockId, patch: fieldPatch });
  return {
    mutations: [{ action: "put", block: { ...block, ...patch, id: block.id } }],
    ...(semantic.length ? { semantic } : {}),
  };
}

export function convertBlock(tree: BlockTree, blockId: string, kind: BlockKind): EditorTransaction | null {
  const block = tree.by_id[blockId];
  if (!block) return null;
  const converted: Block = {
    ...block,
    kind,
    ...(kind === "todo" ? { checked: block.checked ?? false } : { checked: undefined }),
  };
  return {
    mutations: [{ action: "put", block: converted }],
    semantic: [{
      type: "set_block_fields",
      blockId,
      patch: { kind, checked: kind === "todo" ? (block.checked ?? false) : null },
    }],
  };
}

/** ⌘Enter on lines: bulleted lines become to-dos, left unticked; lines that are
 *  all to-dos already are ticked — or, when every one is ticked, unticked. */
export function checkLines(tree: BlockTree, blockIds: readonly string[]): EditorTransaction | null {
  const lines = blockIds.map((blockId) => tree.by_id[blockId]).filter((block): block is Block => Boolean(block));
  const bullets = lines.filter((block) => block.kind === "bullet");
  if (bullets.length) {
    return {
      mutations: bullets.map((block) => ({ action: "put" as const, block: { ...block, kind: "todo" as const, checked: false } })),
      semantic: bullets.map((block) => ({ type: "set_block_fields" as const, blockId: block.id, patch: { kind: "todo", checked: false } })),
    };
  }
  const todos = lines.filter((block) => block.kind === "todo");
  if (!todos.length) return null;
  const tick = todos.some((block) => !block.checked);
  return {
    mutations: todos.map((block) => ({ action: "put" as const, block: { ...block, checked: tick } })),
    semantic: todos.map((block) => ({ type: "set_block_fields" as const, blockId: block.id, patch: { checked: tick } })),
  };
}

/** Whether a line holds nothing but the web link `href` — the words around
 *  it, if any, only spaces. */
export function lineIsOnlyLink(block: Block, href: string): boolean {
  const linked = block.content.filter((run) => run.marks?.link === href);
  return linked.some((run) => run.text.trim())
    && block.content.every((run) => run.marks?.link === href || !run.text.trim());
}

/** A link turned into its card (Notion's embed): a line that holds nothing
 *  but the link, and nothing under it, becomes the card; any other line
 *  keeps its words and gets the card on a line of its own after it. */
export function embedLink(tree: BlockTree, blockId: string, href: string, embed: Embed, newId: string): EditorTransaction | null {
  const block = tree.by_id[blockId];
  if (!block) return null;
  const leaf = !orderedBlocks(tree, block.id).length;
  if (leaf && lineIsOnlyLink(block, href)) {
    const { checked: _checked, language: _language, icon: _icon, color: _color, ...rest } = block;
    return { mutations: [{ action: "put", block: { ...rest, kind: "embed", content: [], embed } }] };
  }
  const siblings = orderedBlocks(tree, block.parent_id);
  const next = siblings[siblings.findIndex((item) => item.id === blockId) + 1];
  const card = createBlock(newId, "embed", {
    parent_id: block.parent_id,
    order: blockOrderBetween(tree, block.parent_id, block.id, next?.id),
    embed,
  });
  return { mutations: [{ action: "put", block: card }] };
}

/** A card back to the line it came from: its address, linked. */
export function embedToLink(tree: BlockTree, blockId: string): EditorTransaction | null {
  const block = tree.by_id[blockId];
  const address = block?.embed?.url;
  if (!block || block.kind !== "embed" || !address) return null;
  const { embed: _embed, width: _width, ...rest } = block;
  return {
    mutations: [{ action: "put", block: { ...rest, kind: "text", content: [{ text: address, marks: { link: address } }] } }],
    focus: { id: block.id, offset: address.length },
  };
}

function insertBlockBeside(
  tree: BlockTree,
  blockId: string,
  newId: string,
  kind: BlockKind,
  before: boolean,
  content?: InlineContent,
): EditorTransaction | null {
  const block = tree.by_id[blockId];
  if (!block) return null;
  const siblings = orderedBlocks(tree, block.parent_id);
  const index = siblings.findIndex((item) => item.id === blockId);
  const [previous, next] = before ? [siblings[index - 1], block] : [block, siblings[index + 1]];
  const inserted = createBlock(newId, kind, {
    parent_id: block.parent_id,
    order: blockOrderBetween(tree, block.parent_id, previous?.id, next?.id),
    ...(content ? { content } : {}),
  });
  return {
    mutations: [{ action: "put", block: inserted }],
    focus: { id: inserted.id, offset: content ? inlinePlainText(content).length : 0 },
    semantic: [{
      type: "create_block",
      block: inserted,
      parentId: block.parent_id,
      afterId: previous?.id ?? null,
      beforeId: next?.id ?? null,
    }],
  };
}

/** A new line under `blockId`, first among what it holds: what is dropped
 *  just under a list item belongs to it. */
export function insertFirstChild(tree: BlockTree, blockId: string, newId: string, kind: BlockKind = "text"): EditorTransaction | null {
  if (!tree.by_id[blockId]) return null;
  const first = orderedBlocks(tree, blockId)[0];
  const inserted = createBlock(newId, kind, { parent_id: blockId, order: blockOrderBetween(tree, blockId, undefined, first?.id) });
  return {
    mutations: [{ action: "put", block: inserted }],
    focus: { id: inserted.id, offset: 0 },
    semantic: [{
      type: "create_block",
      block: inserted,
      parentId: blockId,
      afterId: null,
      beforeId: first?.id ?? null,
    }],
  };
}

export const insertBlockAfter = (tree: BlockTree, blockId: string, newId: string, kind: BlockKind = "text", content?: InlineContent) =>
  insertBlockBeside(tree, blockId, newId, kind, false, content);

export const insertBlockBefore = (tree: BlockTree, blockId: string, newId: string, kind: BlockKind = "text", content?: InlineContent) =>
  insertBlockBeside(tree, blockId, newId, kind, true, content);

export function splitBlock(
  tree: BlockTree,
  blockId: string,
  offset: number,
  newId: string,
  nextKind: BlockKind = "text",
): EditorTransaction | null {
  const block = tree.by_id[blockId];
  if (!block) return null;
  const [left, right] = splitInlineContent(block.content, offset);
  const inserted = insertBlockAfter(tree, blockId, newId, nextKind);
  if (!inserted) return null;
  const nextBlock = (inserted.mutations[0] as Extract<BlockMutation, { action: "put" }>).block;
  return {
    mutations: [
      { action: "put", block: { ...block, content: left } },
      { action: "put", block: { ...nextBlock, content: right } },
    ],
    focus: { id: newId, offset: 0 },
    semantic: [{
      type: "split_block",
      blockId,
      offset,
      newBlockId: newId,
      newKind: nextKind,
      ...(nextKind === "todo" ? { newProps: { checked: false } } : {}),
    }],
  };
}

export function deleteBlock(tree: BlockTree, blockId: string): EditorTransaction | null {
  const block = tree.by_id[blockId];
  if (!block) return null;
  const siblings = orderedBlocks(tree, block.parent_id);
  if (siblings.length === 1 && block.parent_id === null) {
    const replacement = { ...block, kind: "text" as const, content: [], checked: undefined, language: undefined };
    return {
      mutations: [{ action: "put", block: replacement }],
      focus: { id: block.id, offset: 0 },
      semantic: [
        { type: "text", blockId: block.id, content: [] },
        { type: "set_block_fields", blockId: block.id, patch: { kind: "text", checked: null, language: null } },
      ],
    };
  }
  const index = siblings.findIndex((item) => item.id === blockId);
  const removed = [block, ...descendantsOf(tree, blockId)];
  const gone = new Set(removed.map((item) => item.id));
  let focus: Block | undefined = previousVisualBlock(tree, blockId) ?? siblings[index + 1] ?? tree.by_id[block.parent_id ?? ""];
  if (!focus || UNWRITABLE.has(focus.kind)) focus = nearestParagraph(tree, blockId, -1, gone) ?? nearestParagraph(tree, blockId, 1, gone);
  return {
    mutations: removed.map((item) => ({ action: "delete" as const, blockId: item.id })),
    focus: focus ? { id: focus.id, offset: inlinePlainText(focus.content).length } : undefined,
    semantic: [{ type: "delete_blocks", blockIds: removed.map((item) => item.id) }],
  };
}

/** The nearest paragraph that takes words, reading back (-1) or on (1) from a
 *  block, skipping `skip`. */
export function nearestParagraph(tree: BlockTree, blockId: string, direction: -1 | 1, skip: ReadonlySet<string> = new Set()): Block | undefined {
  const order = documentOrder(tree);
  const from = order.findIndex((item) => item.id === blockId);
  if (from < 0) return undefined;
  for (let index = from + direction; index >= 0 && index < order.length; index += direction) {
    const candidate = order[index];
    if (!skip.has(candidate.id) && !UNWRITABLE.has(candidate.kind)) return candidate;
  }
  return undefined;
}

export function isMergeableBlock(block: Block | undefined): boolean {
  return Boolean(block && !UNWRITABLE.has(block.kind) && !mountedLink(block.content)
    && !(block.kind === "code" && inlinePlainText(block.content).length > 0));
}

export function previousVisualBlock(tree: BlockTree, blockId: string): Block | undefined {
  const block = tree.by_id[blockId];
  if (!block) return undefined;
  const siblings = orderedBlocks(tree, block.parent_id);
  let previous: Block | undefined = siblings[siblings.findIndex((item) => item.id === blockId) - 1];
  const seen = new Set<string>();
  while (previous && !seen.has(previous.id)) {
    seen.add(previous.id);
    const lastChild = orderedBlocks(tree, previous.id).at(-1);
    if (!lastChild) break;
    previous = lastChild;
  }
  return previous?.kind === "page" ? undefined : previous;
}

function mergeIntoBlock(tree: BlockTree, into: Block, from: Block): EditorTransaction {
  const offset = inlinePlainText(into.content).length;
  const existingChildren = orderedBlocks(tree, into.id);
  const movedChildren = orderedBlocks(tree, from.id).map((child, childIndex) => ({
    ...child,
    parent_id: into.id,
    order: (existingChildren.at(-1)?.order ?? 0) + (childIndex + 1) * BLOCK_ORDER_STEP,
  }));
  return {
    mutations: [
      { action: "put", block: { ...into, content: concatInlineContent(into.content, from.content) } },
      ...movedChildren.map((child) => ({ action: "put" as const, block: child })),
      { action: "delete", blockId: from.id },
    ],
    focus: { id: into.id, offset },
    semantic: [{ type: "merge_block", intoBlockId: into.id, fromBlockId: from.id }],
  };
}

export function mergeBlockBackward(tree: BlockTree, blockId: string): EditorTransaction | null {
  const block = tree.by_id[blockId];
  if (!block || !isMergeableBlock(block)) return null;
  const previous = previousVisualBlock(tree, blockId);
  if (!previous || !isMergeableBlock(previous)) return null;
  return mergeIntoBlock(tree, previous, block);
}

export function mergeBlockForward(tree: BlockTree, blockId: string): EditorTransaction | null {
  const block = tree.by_id[blockId];
  if (!block || !isMergeableBlock(block)) return null;
  const order = documentOrder(tree);
  const index = order.findIndex((item) => item.id === blockId);
  const next = index >= 0 ? order[index + 1] : undefined;
  if (!next || !isMergeableBlock(next)) return null;
  return mergeIntoBlock(tree, block, next);
}

/** Leaves a new page's row where a slash command was typed — folded (a
 *  sub-page, a full-page database) or `shown` in place (a database drawn here). */
export function embedPage(
  tree: BlockTree,
  blockId: string,
  pageId: string,
  remaining: InlineContent,
  ids: { embed: string; trailing: string },
  { shown = false, database = false, locked = false, view }: {
    shown?: boolean;
    database?: boolean;
    locked?: boolean;
    view?: string;
  } = {},
): EditorTransaction | null {
  const block = tree.by_id[blockId];
  if (!block) return null;
  const mutations: BlockMutation[] = [];
  const link = pageLine("", pageId, { expanded: shown, locked, view }).content;
  let embed: Block;
  if (!inlinePlainText(remaining)) {
    embed = { ...block, kind: "text", content: link, checked: undefined, language: undefined };
    mutations.push({ action: "put", block: embed });
  } else {
    const inserted = insertBlockAfter(tree, blockId, ids.embed);
    if (!inserted) return null;
    const put = inserted.mutations[0] as Extract<BlockMutation, { action: "put" }>;
    embed = { ...put.block, content: link };
    mutations.push({ action: "put", block: { ...block, content: remaining } }, { action: "put", block: embed });
  }
  if (shown && database) {
    const placed = applyEditorTransaction(tree, { mutations });
    if (orderedBlocks(placed, embed.parent_id).at(-1)?.id === embed.id) {
      const trailing = insertBlockAfter(placed, embed.id, ids.trailing);
      if (trailing) mutations.push(...trailing.mutations);
    }
  }
  return { mutations };
}

/** Replaces a selection that runs across blocks with `insert` (nothing, for
 *  Backspace and Delete). Surviving children of deleted blocks are re-homed. */
export function deleteAcrossBlocks(
  tree: BlockTree,
  ranges: Array<{ blockId: string; start: number; end: number }>,
  insert: InlineContent = [],
  canHaveChildren: (block: Block) => boolean = () => true,
): EditorTransaction | null {
  if (ranges.length < 2) return null;
  const order = documentOrder(tree);
  const firstRange = ranges[0];
  const lastRange = ranges[ranges.length - 1];
  const from = order.findIndex((block) => block.id === firstRange.blockId);
  const to = order.findIndex((block) => block.id === lastRange.blockId);
  if (from < 0 || to <= from) return null;
  const first = order[from];
  const last = order[to];

  const doomed = new Set(order.slice(from + 1, to + 1).filter((block) => block.kind !== "page").map((block) => block.id));
  const merged: Block = {
    ...first,
    content: concatInlineContent(
      concatInlineContent(sliceInlineContent(first.content, 0, firstRange.start), insert),
      sliceInlineContent(last.content, lastRange.end, inlinePlainText(last.content).length),
    ),
  };

  const orphans = order.filter((block) => !doomed.has(block.id) && block.parent_id !== null && doomed.has(block.parent_id));
  const home = canHaveChildren(first) ? first.id : first.parent_id;
  const siblingsAtHome = orderedBlocks(tree, home).filter((block) => !doomed.has(block.id) && block.id !== first.id);
  let cursor = home === first.id ? (siblingsAtHome.at(-1)?.order ?? 0) : first.order;
  const nextAtHome = home === first.id
    ? undefined
    : orderedBlocks(tree, home).find((block) => block.order > first.order && !doomed.has(block.id));
  const step = nextAtHome ? (nextAtHome.order - first.order) / (orphans.length + 1) : BLOCK_ORDER_STEP;
  const rehomed = orphans.map((block) => {
    cursor += step;
    return { ...block, parent_id: home, order: cursor };
  });

  return {
    mutations: [
      { action: "put", block: merged },
      ...rehomed.map((block) => ({ action: "put" as const, block })),
      ...[...doomed].map((blockId) => ({ action: "delete" as const, blockId })),
    ],
    focus: { id: first.id, offset: firstRange.start + inlinePlainText(insert).length },
  };
}
