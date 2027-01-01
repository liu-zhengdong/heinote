import {
  BLOCK_ORDER_STEP,
  blockOrderBetween,
  createBlock,
  descendantsOf,
  orderedBlocks,
} from "../../core/block-tree";
import { concatInlineContent, inlinePlainText, sliceInlineContent } from "../../core/inline-content";
import type { Block, BlockMutation, BlockTree, InlineContent } from "../../core/types";
import {
  applyEditorTransaction,
  documentOrder,
  lastWritable,
  ordersBetween,
  topLevelBlocks,
  UNWRITABLE,
  type EditorTransaction,
} from "./editor-block-ops";

/* ── Fragments: blocks lifted out of a page ─────────────────────────────── */

/** The blocks, with everything inside them, as a body of their own: the
 *  top-level ones become its roots, in order. Ids are kept — a fragment
 *  that is moved is the same blocks somewhere else. */
export function extractFragment(tree: BlockTree, blockIds: readonly string[]): BlockTree {
  const byId: Record<string, Block> = {};
  topLevelBlocks(tree, blockIds).forEach((top, index) => {
    byId[top.id] = { ...structuredClone(top), parent_id: null, order: (index + 1) * BLOCK_ORDER_STEP };
    for (const child of descendantsOf(tree, top.id)) byId[child.id] = structuredClone(child);
  });
  return { by_id: byId };
}

/** The part of the page a text selection covers, as blocks: the first and
 *  last cut to the selection, everything between them whole — dividers and
 *  embeds included, since a selection deletes those too. */
export function selectionFragment(
  tree: BlockTree,
  ranges: Array<{ blockId: string; start: number; end: number }>,
): BlockTree {
  const order = documentOrder(tree);
  const first = ranges[0];
  const last = ranges[ranges.length - 1];
  const from = order.findIndex((block) => block.id === first?.blockId);
  const to = order.findIndex((block) => block.id === last?.blockId);
  if (from < 0 || to < from) return { by_id: {} };
  const covered = order.slice(from, to + 1).filter((block) => block.kind !== "page");
  const inside = new Set(covered.map((block) => block.id));
  const byId: Record<string, Block> = {};
  let rootIndex = 0;
  for (const block of covered) {
    const range = ranges.find((item) => item.blockId === block.id);
    const content = range && (block.id === first.blockId || block.id === last.blockId)
      ? sliceInlineContent(block.content, range.start, range.end)
      : structuredClone(block.content);
    const nested = block.parent_id !== null && inside.has(block.parent_id);
    if (!nested) rootIndex += 1;
    byId[block.id] = {
      ...structuredClone(block),
      content,
      parent_id: nested ? block.parent_id : null,
      order: nested ? block.order : rootIndex * BLOCK_ORDER_STEP,
    };
  }
  return { by_id: byId };
}

/** The same fragment under fresh ids, so it can be pasted any number of times
 *  — but for the blocks `keep` holds on to: a cut block, pasted, is that same
 *  block (a page) moving. */
export function reidentify(fragment: BlockTree, idFactory: () => string, keep: (block: Block) => boolean = () => false): BlockTree {
  const ids = new Map(Object.values(fragment.by_id).map((block) => [block.id, keep(block) ? block.id : idFactory()]));
  const byId: Record<string, Block> = {};
  for (const block of Object.values(fragment.by_id)) {
    const id = ids.get(block.id) as string;
    const copy = structuredClone(block);
    if (copy.edge) {
      copy.edge = {
        ...copy.edge,
        from: ids.get(copy.edge.from) ?? copy.edge.from,
        to: ids.get(copy.edge.to) ?? copy.edge.to,
      };
    }
    byId[id] = { ...copy, id, parent_id: block.parent_id ? ids.get(block.parent_id) ?? null : null };
  }
  return { by_id: byId };
}

/** A fragment's blocks, its roots re-ordered to sit between two neighbours
 *  under `parentId`. */
function placeFragment(fragment: BlockTree, parentId: string | null, left: number | undefined, right: number | undefined): Block[] {
  const roots = orderedBlocks(fragment);
  const orders = ordersBetween(left, right, roots.length);
  const placed = new Map(roots.map((root, index) => [root.id, { ...root, parent_id: parentId, order: orders[index] }]));
  return Object.values(fragment.by_id).map((block) => placed.get(block.id) ?? block);
}

/** Puts a fragment's blocks after a block, as its next siblings. */
export function insertFragmentAfter(tree: BlockTree, blockId: string, fragment: BlockTree): EditorTransaction | null {
  const anchor = tree.by_id[blockId];
  if (!anchor || !Object.keys(fragment.by_id).length) return null;
  const siblings = orderedBlocks(tree, anchor.parent_id);
  const next = siblings[siblings.findIndex((block) => block.id === anchor.id) + 1];
  const placed = placeFragment(fragment, anchor.parent_id, anchor.order, next?.order);
  const after = applyEditorTransaction(tree, { mutations: placed.map((block) => ({ action: "put" as const, block })) });
  return {
    mutations: placed.map((block) => ({ action: "put" as const, block })),
    focus: lastWritable(placed, after),
  };
}

/** Puts a fragment at the end of a body — where "Move to" sends blocks. A
 *  body nobody has written in yet gives up its empty paragraph to them. */
export function appendFragment(tree: BlockTree, fragment: BlockTree): BlockMutation[] {
  const roots = orderedBlocks(tree);
  const blank = roots.length === 1 && roots[0].kind === "text" && !inlinePlainText(roots[0].content)
    && !orderedBlocks(tree, roots[0].id).length;
  const placed = placeFragment(fragment, null, blank ? undefined : roots.at(-1)?.order, undefined);
  return [
    ...(blank ? [{ action: "delete" as const, blockId: roots[0].id }] : []),
    ...placed.map((block) => ({ action: "put" as const, block })),
  ];
}

export function pasteFragment(
  tree: BlockTree,
  blockId: string,
  range: { start: number; end: number },
  fragment: BlockTree,
  idFactory: () => string,
): EditorTransaction | null {
  const block = tree.by_id[blockId];
  const roots = orderedBlocks(fragment);
  if (!block || !roots.length) return null;
  const length = inlinePlainText(block.content).length;
  const head = sliceInlineContent(block.content, 0, range.start);
  const tail = sliceInlineContent(block.content, range.end, length);
  const hasText = (content: InlineContent) => inlinePlainText(content).length > 0;
  const plain = (item: Block) => item.kind === "text" && !orderedBlocks(fragment, item.id).length;
  const put = (item: Block) => ({ action: "put" as const, block: item });
  const finish = (mutations: BlockMutation[], focus: EditorTransaction["focus"]): EditorTransaction => (
    { mutations, focus }
  );

  if (roots.length === 1 && plain(roots[0])) {
    const words = roots[0].content;
    return finish(
      [put({ ...block, content: concatInlineContent(concatInlineContent(head, words), tail) })],
      { id: block.id, offset: range.start + inlinePlainText(words).length },
    );
  }

  const siblings = orderedBlocks(tree, block.parent_id);
  const index = siblings.findIndex((item) => item.id === block.id);
  const previous = siblings[index - 1];
  const next = siblings[index + 1];
  const childless = !orderedBlocks(tree, block.id).length;

  if (!hasText(head) && !hasText(tail) && childless && !UNWRITABLE.has(block.kind)) {
    const placed = placeFragment(fragment, block.parent_id, previous?.order, next?.order);
    const after = applyEditorTransaction(tree, { mutations: [{ action: "delete", blockId: block.id }, ...placed.map(put)] });
    return finish([{ action: "delete", blockId: block.id }, ...placed.map(put)], lastWritable(placed, after));
  }

  if (!hasText(head)) {
    const placed = placeFragment(fragment, block.parent_id, previous?.order, block.order);
    const mutations = [put({ ...block, content: tail }), ...placed.map(put)];
    return finish(mutations, lastWritable(placed, applyEditorTransaction(tree, { mutations })));
  }

  if (plain(roots[0])) {
    const [first, ...rest] = roots;
    const restFragment: BlockTree = { by_id: { ...fragment.by_id } };
    delete restFragment.by_id[first.id];
    const placed = placeFragment(restFragment, block.parent_id, block.order, next?.order);
    const lastRoot = placed.find((item) => item.id === rest.at(-1)?.id);
    const mutations: BlockMutation[] = [put({ ...block, content: concatInlineContent(head, first.content) })];
    let focus: EditorTransaction["focus"];
    if (lastRoot && hasText(tail) && lastRoot.kind === "text" && !orderedBlocks(restFragment, lastRoot.id).length) {
      const joined = placed.map((item) => item.id === lastRoot.id ? { ...item, content: concatInlineContent(item.content, tail) } : item);
      mutations.push(...joined.map(put));
      focus = { id: lastRoot.id, offset: inlinePlainText(lastRoot.content).length };
    } else {
      mutations.push(...placed.map(put));
      if (hasText(tail)) {
        const orders = ordersBetween(lastRoot?.order ?? block.order, next?.order, 1);
        mutations.push(put(createBlock(idFactory(), block.kind, {
          parent_id: block.parent_id,
          order: orders[0],
          content: tail,
          ...(block.checked === undefined ? {} : { checked: block.checked }),
        })));
      }
      focus = lastWritable(placed, applyEditorTransaction(tree, { mutations }));
    }
    return finish(mutations, focus);
  }

  const slots = ordersBetween(block.order, next?.order, roots.length + (hasText(tail) ? 1 : 0));
  const reordered = Object.values(fragment.by_id).map((item) => {
    const rootIndex = roots.findIndex((root) => root.id === item.id);
    return rootIndex >= 0 ? { ...item, parent_id: block.parent_id, order: slots[rootIndex] } : item;
  });
  const mutations: BlockMutation[] = [put({ ...block, content: head }), ...reordered.map(put)];
  if (hasText(tail)) {
    mutations.push(put(createBlock(idFactory(), block.kind, {
      parent_id: block.parent_id,
      order: slots[roots.length],
      content: tail,
      ...(block.checked === undefined ? {} : { checked: block.checked }),
    })));
  }
  return finish(mutations, lastWritable(reordered, applyEditorTransaction(tree, { mutations })));
}

/* ── Blocks: paragraphs grouped by hand ───────────────────────────────── */

function ancestry(tree: BlockTree, blockId: string): string[] {
  const chain: string[] = [];
  const seen = new Set<string>();
  for (let id: string | null = blockId; id && tree.by_id[id] && !seen.has(id); id = tree.by_id[id]?.parent_id ?? null) {
    seen.add(id);
    chain.unshift(id);
  }
  return chain;
}

/** The run of siblings a new block takes: the smallest one under a single
 *  parent that holds every one of `blockIds` whole. */
export function pageSpan(tree: BlockTree, blockIds: readonly string[]): { parentId: string | null; blocks: Block[] } | null {
  const chains = blockIds.map((blockId) => ancestry(tree, blockId)).filter((chain) => chain.length);
  if (!chains.length) return null;
  const shortest = Math.min(...chains.map((chain) => chain.length));
  let shared = 0;
  while (shared < shortest && chains.every((chain) => chain[shared] === chains[0][shared])) shared += 1;
  if (shared === shortest) {
    const block = tree.by_id[chains[0][shared - 1]];
    return block ? { parentId: block.parent_id, blocks: [block] } : null;
  }
  const parentId = shared ? chains[0][shared - 1] : null;
  const heads = new Set(chains.map((chain) => chain[shared]));
  const siblings = orderedBlocks(tree, parentId);
  const indexes = siblings.flatMap((block, index) => (heads.has(block.id) ? [index] : []));
  if (!indexes.length) return null;
  return { parentId, blocks: siblings.slice(Math.min(...indexes), Math.max(...indexes) + 1) };
}

/** Makes the paragraphs `blockIds` touch a block — a new page, drawn in
 *  place — widened to whole paragraphs at the level they share. */
export function pageFromBlocks(
  tree: BlockTree,
  blockIds: readonly string[],
  newId: string,
): { pageId: string; transaction: EditorTransaction | null } | null {
  const span = pageSpan(tree, blockIds);
  if (!span?.blocks.length) return null;
  const parent = span.parentId ? tree.by_id[span.parentId] : undefined;
  if (parent?.kind === "page" && orderedBlocks(tree, parent.id).length === span.blocks.length) {
    return { pageId: parent.id, transaction: null };
  }
  if (span.blocks.length === 1 && span.blocks[0].kind === "page") return { pageId: span.blocks[0].id, transaction: null };
  const node = createBlock(newId, "page", { parent_id: span.parentId, order: span.blocks[0].order });
  return {
    pageId: newId,
    transaction: {
      mutations: [
        { action: "put", block: node },
        ...span.blocks.map((block) => ({ action: "put" as const, block: { ...block, parent_id: newId } })),
      ],
    },
  };
}

/** Undoes a block: its paragraphs stay exactly where they are, loose, and
 *  its page is gone. */
export function unwrapPage(tree: BlockTree, pageId: string): EditorTransaction | null {
  const node = tree.by_id[pageId];
  if (node?.kind !== "page") return null;
  const siblings = orderedBlocks(tree, node.parent_id);
  const index = siblings.findIndex((block) => block.id === pageId);
  const children = orderedBlocks(tree, pageId);
  const orders = ordersBetween(siblings[index - 1]?.order, siblings[index + 1]?.order, children.length);
  return {
    mutations: [
      ...children.map((child, childIndex) => ({
        action: "put" as const,
        block: { ...child, parent_id: node.parent_id, order: orders[childIndex] },
      })),
      { action: "delete", blockId: pageId },
    ],
  };
}

function nextSiblingOf(tree: BlockTree, block: Block): Block | undefined {
  const siblings = orderedBlocks(tree, block.parent_id);
  return siblings[siblings.findIndex((item) => item.id === block.id) + 1];
}

/** Enter on an empty last line of a block: the line steps out, to just after
 *  the block — the way Enter on an empty item leaves a list. */
export function leavePage(tree: BlockTree, blockId: string): EditorTransaction | null {
  const block = tree.by_id[blockId];
  const holder = block?.parent_id ? tree.by_id[block.parent_id] : undefined;
  if (!block || holder?.kind !== "page") return null;
  return {
    mutations: [{
      action: "put",
      block: { ...block, parent_id: holder.parent_id, order: blockOrderBetween(tree, holder.parent_id, holder.id, nextSiblingOf(tree, holder)?.id) },
    }],
    focus: { id: block.id, offset: 0 },
  };
}

/** Whether a paragraph is the last of the block that holds it. */
export function isLastInPage(tree: BlockTree, blockId: string): boolean {
  const block = tree.by_id[blockId];
  const holder = block?.parent_id ? tree.by_id[block.parent_id] : undefined;
  return holder?.kind === "page" && orderedBlocks(tree, holder.id).at(-1)?.id === blockId;
}

/** A transaction with the blocks it leaves holding nothing taken out too — a
 *  block is at least one paragraph — and, should that empty the page, an
 *  empty paragraph to write in. */
export function withoutEmptyPages(tree: BlockTree, transaction: EditorTransaction, newId: () => string): EditorTransaction {
  const moves = transaction.mutations.some((mutation) => (
    mutation.action === "delete" || tree.by_id[mutation.block.id]?.parent_id !== mutation.block.parent_id
  ));
  if (!moves) return transaction;
  let after = applyEditorTransaction(tree, transaction);
  const extra: BlockMutation[] = [];
  for (let pass = 0; pass < 64; pass += 1) {
    const empty = Object.values(after.by_id).filter((block) => block.kind === "page" && !orderedBlocks(after, block.id).length);
    if (!empty.length) break;
    const deletes = empty.map((block) => ({ action: "delete" as const, blockId: block.id }));
    extra.push(...deletes);
    after = applyEditorTransaction(after, { mutations: deletes });
  }
  if (!extra.length) return transaction;
  if (!orderedBlocks(after).length) extra.push({ action: "put", block: createBlock(newId()) });
  return { ...transaction, mutations: [...transaction.mutations, ...extra], semantic: undefined };
}
