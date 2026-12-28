import { blockFieldKey, parseFieldKey } from "./page-state";
import {
  isNoopTextOps,
  shiftTextOps,
  splitTextOpsAt,
  transformTextOffset,
  transformTextPair,
} from "./text";
import type { PageOp, SelectionPoint, SelectionRange } from "./types";

/**
 * Semantic PageOp transformation (rebasing incoming ops against committed history,
 * TP1 dual advancement for multi-op batches, and caret/selection transformation).
 */

function transformTextOp(incoming: Extract<PageOp, { type: "text" }>, committed: PageOp): PageOp[] {
  const parsed = parseFieldKey(incoming.field);
  if (!parsed) return [];

  if (committed.type === "text") {
    if (committed.field !== incoming.field) return [incoming];
    const [, rightPrime] = transformTextPair(committed.ops, incoming.ops);
    return isNoopTextOps(rightPrime) ? [] : [{ type: "text", field: incoming.field, ops: rightPrime }];
  }

  if (committed.type === "split_block") {
    if (parsed.kind !== "block" || parsed.blockId !== committed.blockId) return [incoming];
    const { leftOps, rightOps } = splitTextOpsAt(incoming.ops, committed.offset);
    const out: PageOp[] = [];
    if (!isNoopTextOps(leftOps)) {
      out.push({ type: "text", field: blockFieldKey(parsed.pageId, committed.blockId), ops: leftOps });
    }
    if (!isNoopTextOps(rightOps)) {
      out.push({ type: "text", field: blockFieldKey(parsed.pageId, committed.newBlockId), ops: rightOps });
    }
    return out;
  }

  if (committed.type === "merge_block") {
    if (parsed.kind !== "block" || parsed.blockId !== committed.fromBlockId) return [incoming];
    const join = committed.joinOffset ?? 0;
    const shifted = shiftTextOps(incoming.ops, join);
    return isNoopTextOps(shifted)
      ? []
      : [{ type: "text", field: blockFieldKey(parsed.pageId, committed.intoBlockId), ops: shifted }];
  }

  // For delete_blocks / set_block_fields (table row/col deletion): keep the op so applyPageOp
  // detects missing target and preserves inserted runs in `orphaned` without silent data loss.
  return [incoming];
}

function transformSplitBlockOp(incoming: Extract<PageOp, { type: "split_block" }>, committed: PageOp): PageOp[] {
  if (committed.type === "text") {
    const parsed = parseFieldKey(committed.field);
    if (parsed?.kind !== "block" || parsed.blockId !== incoming.blockId) return [incoming];
    // TP1 dual of `splitTextOpsAt`: insertions at `offset` stay left, so split shifts right.
    const nextOffset = transformTextOffset(incoming.offset, committed.ops, "right");
    return [{ ...incoming, offset: nextOffset, order: undefined, rebalancedOrders: undefined }];
  }

  if (committed.type === "split_block") {
    if (committed.blockId !== incoming.blockId) return [incoming];
    if (incoming.newBlockId === committed.newBlockId) return [];
    if (incoming.offset <= committed.offset) {
      // Stays on original block, placed immediately between `blockId` and `committed.newBlockId`.
      return [{ ...incoming, order: undefined, rebalancedOrders: undefined }];
    }
    // Redirect split into the newly created right block.
    return [{
      ...incoming,
      blockId: committed.newBlockId,
      offset: incoming.offset - committed.offset,
      order: undefined,
      rebalancedOrders: undefined,
    }];
  }

  if (committed.type === "merge_block") {
    if (incoming.blockId !== committed.fromBlockId) return [incoming];
    const join = committed.joinOffset ?? 0;
    return [{
      ...incoming,
      blockId: committed.intoBlockId,
      offset: join + incoming.offset,
      parentId: committed.intoParentId,
      order: undefined,
      rebalancedOrders: undefined,
    }];
  }

  if (committed.type === "delete_blocks") {
    return committed.blockIds.includes(incoming.blockId) ? [] : [incoming];
  }

  return [{ ...incoming, order: undefined, rebalancedOrders: undefined }];
}

function transformMergeBlockOp(incoming: Extract<PageOp, { type: "merge_block" }>, committed: PageOp): PageOp[] {
  if (committed.type === "split_block") {
    if (committed.blockId === incoming.intoBlockId) {
      // `into` split into `[into, newBlock]` right above `from`: merge into the new bottom half.
      return [{
        ...incoming,
        intoBlockId: committed.newBlockId,
        joinOffset: undefined,
        intoParentId: undefined,
        movedChildOrders: undefined,
      }];
    }
    return [incoming];
  }

  if (committed.type === "merge_block") {
    if (committed.fromBlockId === incoming.fromBlockId && committed.intoBlockId === incoming.intoBlockId) return [];
    if (committed.fromBlockId === incoming.intoBlockId) {
      // Chain merge: `into` was merged into `X`, so now merge `from` into `X`.
      if (committed.intoBlockId === incoming.fromBlockId) return [];
      return [{
        ...incoming,
        intoBlockId: committed.intoBlockId,
        joinOffset: undefined,
        intoParentId: undefined,
        movedChildOrders: undefined,
      }];
    }
    if (committed.fromBlockId === incoming.fromBlockId) {
      // `from` was already merged elsewhere; no-op.
      return [];
    }
    return [incoming];
  }

  if (committed.type === "delete_blocks") {
    if (committed.blockIds.includes(incoming.intoBlockId) || committed.blockIds.includes(incoming.fromBlockId)) {
      return [];
    }
    return [incoming];
  }

  return [{ ...incoming, joinOffset: undefined, movedChildOrders: undefined }];
}

function transformCreateBlockOp(incoming: Extract<PageOp, { type: "create_block" }>, committed: PageOp): PageOp[] {
  if (committed.type === "merge_block") {
    let next = incoming;
    if (next.parentId === committed.fromBlockId) next = { ...next, parentId: committed.intoBlockId };
    if (next.afterId === committed.fromBlockId) next = { ...next, afterId: committed.intoBlockId };
    if (next.beforeId === committed.fromBlockId) next = { ...next, beforeId: committed.intoBlockId };
    return [{ ...next, assignedOrder: undefined, rebalancedOrders: undefined }];
  }
  if (committed.type === "delete_blocks") {
    const doomed = new Set(committed.blockIds);
    const next = { ...incoming, assignedOrder: undefined, rebalancedOrders: undefined };
    if (next.parentId && doomed.has(next.parentId)) next.parentId = null;
    if (next.afterId && doomed.has(next.afterId)) next.afterId = undefined;
    if (next.beforeId && doomed.has(next.beforeId)) next.beforeId = undefined;
    return [next];
  }
  return [{ ...incoming, assignedOrder: undefined, rebalancedOrders: undefined }];
}

function transformMoveBlocksOp(incoming: Extract<PageOp, { type: "move_blocks" }>, committed: PageOp): PageOp[] {
  if (committed.type === "merge_block") {
    const blockIds = incoming.blockIds.filter((id) => id !== committed.fromBlockId);
    if (!blockIds.length) return [];
    const parentId = incoming.parentId === committed.fromBlockId ? committed.intoBlockId : incoming.parentId;
    const afterId = incoming.afterId === committed.fromBlockId ? committed.intoBlockId : incoming.afterId;
    const beforeId = incoming.beforeId === committed.fromBlockId ? committed.intoBlockId : incoming.beforeId;
    return [{
      ...incoming,
      blockIds,
      parentId,
      afterId,
      beforeId,
      assignedOrders: undefined,
      rebalancedOrders: undefined,
      skippedIds: undefined,
    }];
  }
  if (committed.type === "delete_blocks") {
    const doomed = new Set(committed.blockIds);
    if (incoming.parentId && doomed.has(incoming.parentId)) return [];
    const blockIds = incoming.blockIds.filter((id) => !doomed.has(id));
    if (!blockIds.length) return [];
    const afterId = incoming.afterId && doomed.has(incoming.afterId) ? undefined : incoming.afterId;
    const beforeId = incoming.beforeId && doomed.has(incoming.beforeId) ? undefined : incoming.beforeId;
    return [{
      ...incoming,
      blockIds,
      afterId,
      beforeId,
      assignedOrders: undefined,
      rebalancedOrders: undefined,
      skippedIds: undefined,
    }];
  }
  return [{ ...incoming, assignedOrders: undefined, rebalancedOrders: undefined, skippedIds: undefined }];
}

function transformDeleteBlocksOp(incoming: Extract<PageOp, { type: "delete_blocks" }>, committed: PageOp): PageOp[] {
  if (committed.type === "delete_blocks") {
    const gone = new Set(committed.blockIds);
    const remaining = incoming.blockIds.filter((id) => !gone.has(id));
    return remaining.length ? [{ ...incoming, blockIds: remaining, reparentTo: undefined }] : [];
  }
  if (committed.type === "merge_block") {
    const remaining = incoming.blockIds.filter((id) => id !== committed.fromBlockId);
    return remaining.length ? [{ ...incoming, blockIds: remaining, reparentTo: undefined }] : [];
  }
  return [{ ...incoming, reparentTo: undefined }];
}

function transformSetBlockFieldsOp(
  incoming: Extract<PageOp, { type: "set_block_fields" }>,
  committed: PageOp,
): PageOp[] {
  if (committed.type === "delete_blocks" && committed.blockIds.includes(incoming.blockId)) return [];
  if (committed.type === "merge_block" && committed.fromBlockId === incoming.blockId) return [];
  return [incoming];
}

/**
 * Transform one incoming (later) operation `R` against one already-committed (earlier) operation `L`.
 * Returns 0..N transformed operations representing `R` rebased onto `L`.
 *
 * Notice that `L` is already server-materialized (so `split_block` carries `offset`/`newBlockId`,
 * `merge_block` carries `joinOffset`, `delete_blocks` carries exact `blockIds`/`reparentTo`).
 */
export function transformPageOpAgainstCommitted(incoming: PageOp, committed: PageOp): PageOp[] {
  switch (incoming.type) {
    case "text": return transformTextOp(incoming, committed);
    case "split_block": return transformSplitBlockOp(incoming, committed);
    case "merge_block": return transformMergeBlockOp(incoming, committed);
    case "create_block": return transformCreateBlockOp(incoming, committed);
    case "move_blocks": return transformMoveBlocksOp(incoming, committed);
    case "delete_blocks": return transformDeleteBlocksOp(incoming, committed);
    case "set_block_fields": return transformSetBlockFieldsOp(incoming, committed);
    case "set_page_fields": return [incoming];
  }
}

/**
 * Transform a list of incoming operations across a sequence of committed history operations.
 * Note: For `text` / `split` / `merge`, we also track the dual transform of each committed op
 * across earlier incoming ops in the same incoming list so multi-op batches stay coherent!
 */
export function transformPageOps(incomingOps: readonly PageOp[], committedHistory: readonly PageOp[]): PageOp[] {
  let current = incomingOps.map((op) => structuredClone(op));
  for (const committed of committedHistory) {
    let committedCursor: PageOp[] = [committed];
    const nextIncoming: PageOp[] = [];
    for (const op of current) {
      let transformedOp: PageOp[] = [op];
      const nextCommittedCursor: PageOp[] = [];
      for (const c of committedCursor) {
        const stepped: PageOp[] = [];
        for (const item of transformedOp) {
          stepped.push(...transformPageOpAgainstCommitted(item, c));
        }
        transformedOp = stepped;
        // Advance `c` across `op` when both touch text/split/merge on the same block (TP1 dual).
        nextCommittedCursor.push(...advanceCommittedAcrossIncoming(c, op));
      }
      committedCursor = nextCommittedCursor;
      nextIncoming.push(...transformedOp);
    }
    current = nextIncoming;
  }
  return current;
}

/**
 * Dual step used inside multi-op batch transformation AND client-side selection rebasing:
 * given a committed op `L` (left/winner) and a concurrent local op `R` (right),
 * return `L'` so that `L'` can be applied AFTER `R` (or used to transform subsequent ops after `R`).
 */
export function advanceCommittedAcrossIncoming(left: PageOp, right: PageOp): PageOp[] {
  if (left.type === "text" && right.type === "text" && left.field === right.field) {
    const [leftPrime] = transformTextPair(left.ops, right.ops);
    return isNoopTextOps(leftPrime) ? [] : [{ type: "text", field: left.field, ops: leftPrime }];
  }
  if (left.type === "text" && right.type === "split_block") {
    const parsed = parseFieldKey(left.field);
    if (parsed?.kind === "block" && parsed.blockId === right.blockId) {
      const { leftOps, rightOps } = splitTextOpsAt(left.ops, right.offset);
      const out: PageOp[] = [];
      if (!isNoopTextOps(leftOps)) out.push({ type: "text", field: blockFieldKey(parsed.pageId, right.blockId), ops: leftOps });
      if (!isNoopTextOps(rightOps)) out.push({ type: "text", field: blockFieldKey(parsed.pageId, right.newBlockId), ops: rightOps });
      return out;
    }
  }
  if (left.type === "split_block" && right.type === "text") {
    const parsed = parseFieldKey(right.field);
    if (parsed?.kind === "block" && parsed.blockId === left.blockId) {
      const { nextSplitOffset } = splitTextOpsAt(right.ops, left.offset);
      return [{ ...left, offset: nextSplitOffset }];
    }
  }
  if (left.type === "split_block" && right.type === "split_block" && left.blockId === right.blockId) {
    if (left.newBlockId === right.newBlockId) return [];
    if (right.offset <= left.offset) {
      return [{ ...left, blockId: right.newBlockId, offset: left.offset - right.offset }];
    }
    return [left];
  }
  if (left.type === "text" && right.type === "merge_block") {
    const parsed = parseFieldKey(left.field);
    if (parsed?.kind === "block" && parsed.blockId === right.fromBlockId && typeof right.joinOffset === "number") {
      return [{ type: "text", field: blockFieldKey(parsed.pageId, right.intoBlockId), ops: shiftTextOps(left.ops, right.joinOffset) }];
    }
  }
  if (left.type === "merge_block" && right.type === "text") {
    const parsed = parseFieldKey(right.field);
    if (parsed?.kind === "block" && parsed.blockId === left.intoBlockId && typeof left.joinOffset === "number") {
      return [{ ...left, joinOffset: transformTextOffset(left.joinOffset, right.ops, "right") }];
    }
  }
  if (left.type === "merge_block" && right.type === "split_block" && right.blockId === left.intoBlockId) {
    return [{ ...left, intoBlockId: right.newBlockId, joinOffset: Math.max(0, (left.joinOffset ?? 0) - right.offset) }];
  }
  return [left];
}

/** Transform a single caret point across one committed PageOp. */
export function transformSelectionPoint(point: SelectionPoint, op: PageOp): SelectionPoint {
  if (op.type === "text") {
    const parsed = parseFieldKey(op.field);
    if (!parsed) return point;
    const targetId = parsed.kind === "title" ? parsed.pageId : parsed.kind === "block" ? parsed.blockId : undefined;
    if (targetId !== point.blockId) return point;
    return { blockId: point.blockId, offset: transformTextOffset(point.offset, op.ops, "right") };
  }
  if (op.type === "split_block") {
    if (point.blockId !== op.blockId) return point;
    if (point.offset > op.offset) {
      return { blockId: op.newBlockId, offset: point.offset - op.offset };
    }
    return point;
  }
  if (op.type === "merge_block") {
    if (point.blockId !== op.fromBlockId) return point;
    return { blockId: op.intoBlockId, offset: (op.joinOffset ?? 0) + point.offset };
  }
  return point;
}

export function transformSelection(selection: SelectionRange, ops: readonly PageOp[]): SelectionRange {
  let anchor = selection.anchor;
  let focus = selection.focus;
  for (const op of ops) {
    anchor = transformSelectionPoint(anchor, op);
    focus = transformSelectionPoint(focus, op);
  }
  return { anchor, focus };
}
