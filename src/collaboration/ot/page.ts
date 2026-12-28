import { applyPageOp } from "./page-apply";
import { clonePageState, orderOf, parentOf, readField, sortedSiblings } from "./page-state";
import { advanceCommittedAcrossIncoming, transformPageOps } from "./page-transform";
import { invertTextOps, isNoopTextOps, richTextLength } from "./text";
import type { JsonRecord, PageOp, PageState, RichText } from "./types";

export { applyPageOp } from "./page-apply";
export {
  assertValidBlockTree,
  blockFieldKey,
  cellFieldKey,
  clonePageState,
  ORDER_MIN_GAP,
  ORDER_STEP,
  orderOf,
  pageStateFromRecords,
  parentOf,
  parseFieldKey,
  readField,
  recordsFromPageState,
  sortedSiblings,
  titleFieldKey,
  wouldCreateCycle,
  writeField,
} from "./page-state";
export type { ParsedField } from "./page-state";
export {
  advanceCommittedAcrossIncoming,
  transformPageOpAgainstCommitted,
  transformPageOps,
  transformSelection,
  transformSelectionPoint,
} from "./page-transform";

/**
 * Selective undo inversion, client-state rebasing, and unified public facade
 * for the page-level semantic OT engine.
 */

function invertMergeBlockOp(before: PageState, applied: Extract<PageOp, { type: "merge_block" }>): PageOp[] {
  const from = before.blocks.get(applied.fromBlockId);
  if (!from) return [];
  const joinOffset = applied.joinOffset ?? richTextLength((before.blocks.get(applied.intoBlockId)?.content as RichText) ?? []);
  const newProps: JsonRecord = {};
  for (const [k, v] of Object.entries(from)) {
    if (["id", "page", "kind", "order", "parent_id", "content", "edited_at", "edited_by"].includes(k)) continue;
    newProps[k] = structuredClone(v);
  }
  const split: PageOp = {
    type: "split_block",
    blockId: applied.intoBlockId,
    offset: joinOffset,
    newBlockId: applied.fromBlockId,
    newKind: String(from.kind ?? "text"),
    ...(Object.keys(newProps).length ? { newProps } : {}),
  };
  const out: PageOp[] = [split];
  const fromParent = parentOf(from);
  if (fromParent !== applied.intoParentId) {
    const siblings = sortedSiblings(before, fromParent);
    const idx = siblings.findIndex((b) => String(b.id) === applied.fromBlockId);
    out.push({
      type: "move_blocks",
      blockIds: [applied.fromBlockId],
      parentId: fromParent,
      afterId: idx > 0 ? String(siblings[idx - 1].id) : undefined,
      beforeId: idx === 0 && siblings[1] ? String(siblings[1].id) : undefined,
    });
  }
  if (applied.movedChildOrders && Object.keys(applied.movedChildOrders).length) {
    const childIds = sortedSiblings(before, applied.fromBlockId).map((b) => String(b.id));
    if (childIds.length) out.push({ type: "move_blocks", blockIds: childIds, parentId: applied.fromBlockId });
  }
  return out;
}

function invertDeleteBlocksOp(before: PageState, applied: Extract<PageOp, { type: "delete_blocks" }>): PageOp[] {
  const out: PageOp[] = [];
  // Restore in top-down parent-before-child order so parent references resolve cleanly.
  const removedSet = new Set(applied.blockIds);
  const depth = (id: string, seen = new Set<string>()): number => {
    if (seen.has(id)) return 0;
    seen.add(id);
    const p = parentOf(before.blocks.get(id));
    return p && removedSet.has(p) ? depth(p, seen) + 1 : 0;
  };
  const sorted = [...applied.blockIds].sort(
    (a, b) => depth(a) - depth(b) || orderOf(before.blocks.get(a)) - orderOf(before.blocks.get(b)),
  );
  for (const id of sorted) {
    const prev = before.blocks.get(id);
    if (!prev) continue;
    const p = parentOf(prev);
    const siblings = sortedSiblings(before, p);
    const idx = siblings.findIndex((b) => String(b.id) === id);
    const after = idx > 0 ? String(siblings[idx - 1].id) : undefined;
    const afterSurvived = after && !removedSet.has(after) ? after : undefined;
    out.push({
      type: "create_block",
      block: structuredClone(prev),
      parentId: p,
      ...(afterSurvived ? { afterId: afterSurvived } : {}),
    });
  }
  if (applied.fallbackBlock && typeof applied.fallbackBlock.id === "string") {
    out.push({ type: "delete_blocks", blockIds: [applied.fallbackBlock.id] });
  }
  return out;
}

function invertMoveBlocksOp(before: PageState, applied: Extract<PageOp, { type: "move_blocks" }>): PageOp[] {
  const out: PageOp[] = [];
  for (const id of applied.blockIds) {
    const prev = before.blocks.get(id);
    if (!prev) continue;
    const p = parentOf(prev);
    const siblings = sortedSiblings(before, p);
    const idx = siblings.findIndex((b) => String(b.id) === id);
    const afterId = idx > 0 ? String(siblings[idx - 1].id) : undefined;
    const beforeId = idx === 0 && siblings[1] ? String(siblings[1].id) : undefined;
    out.push({ type: "move_blocks", blockIds: [id], parentId: p, afterId, beforeId });
  }
  return out;
}

function revertFieldsPatch(prev: JsonRecord, patch: JsonRecord): JsonRecord {
  const revert: JsonRecord = {};
  for (const key of Object.keys(patch)) {
    revert[key] = prev[key] === undefined ? null : structuredClone(prev[key]);
  }
  return revert;
}

/**
 * Invert one applied `PageOp` given the `before` state immediately preceding it.
 * Used for selective personal undo/redo inside a collaborative page.
 */
export function invertPageOp(before: PageState, applied: PageOp): PageOp[] {
  switch (applied.type) {
    case "text": {
      const prev = readField(before, applied.field);
      if (prev === null) return [];
      const inv = invertTextOps(prev, applied.ops);
      return isNoopTextOps(inv) ? [] : [{ type: "text", field: applied.field, ops: inv }];
    }
    case "split_block":
      return [{ type: "merge_block", intoBlockId: applied.blockId, fromBlockId: applied.newBlockId }];
    case "merge_block":
      return invertMergeBlockOp(before, applied);
    case "create_block": {
      const id = typeof applied.block.id === "string" ? applied.block.id : "";
      return id ? [{ type: "delete_blocks", blockIds: [id] }] : [];
    }
    case "delete_blocks":
      return invertDeleteBlocksOp(before, applied);
    case "move_blocks":
      return invertMoveBlocksOp(before, applied);
    case "set_block_fields": {
      const prev = before.blocks.get(applied.blockId);
      if (!prev) return [];
      const revert = revertFieldsPatch(prev, applied.patch);
      return Object.keys(revert).length ? [{ type: "set_block_fields", blockId: applied.blockId, patch: revert }] : [];
    }
    case "set_page_fields": {
      const revert = revertFieldsPatch(before.page, applied.patch);
      return Object.keys(revert).length ? [{ type: "set_page_fields", patch: revert }] : [];
    }
  }
}

/**
 * Rebase a sequence of ops (e.g. a local pending batch) onto a newly received server-committed batch
 * and return both the rebased local ops and the dual-transformed remote ops (for caret shifting).
 */
export function rebaseClientState(
  confirmedBefore: PageState,
  remoteCommittedOps: readonly PageOp[],
  inflightOps: readonly PageOp[],
  bufferOps: readonly PageOp[],
): {
  confirmedAfter: PageState;
  inflightAfter: PageOp[];
  bufferAfter: PageOp[];
  remoteForSelection: PageOp[];
  optimisticState: PageState;
} {
  const confirmedAfter = clonePageState(confirmedBefore);
  for (const op of remoteCommittedOps) applyPageOp(confirmedAfter, op, "replay");

  // Transform inflight across remoteCommittedOps, and advance remoteCommittedOps across inflight.
  let remoteAfterInflight = remoteCommittedOps.map((op) => structuredClone(op));
  const inflightAfter = transformPageOps(inflightOps, remoteCommittedOps);
  for (const local of inflightOps) {
    remoteAfterInflight = remoteAfterInflight.flatMap((r) => advanceCommittedAcrossIncoming(r, local));
  }

  let remoteAfterBuffer = remoteAfterInflight;
  const bufferAfter = transformPageOps(bufferOps, remoteAfterInflight);
  for (const local of bufferOps) {
    remoteAfterBuffer = remoteAfterBuffer.flatMap((r) => advanceCommittedAcrossIncoming(r, local));
  }

  const optimisticState = clonePageState(confirmedAfter);
  for (const op of inflightAfter) applyPageOp(optimisticState, op, "materialize");
  for (const op of bufferAfter) applyPageOp(optimisticState, op, "materialize");

  return {
    confirmedAfter,
    inflightAfter,
    bufferAfter,
    remoteForSelection: remoteAfterBuffer,
    optimisticState,
  };
}
