import {
  allocateOrders,
  applyRebalancedOrders,
  findInsertionIndex,
  isObj,
  mergeFramePatch,
  mergeTablePatch,
  NON_MERGEABLE_KINDS,
  ORDER_STEP,
  orderOf,
  parentOf,
  readField,
  sortedSiblings,
  wouldCreateCycle,
  writeField,
} from "./page-state";
import {
  applyTextOps,
  clampTextBoundary,
  compactTextOps,
  concatRichText,
  extractInsertedRuns,
  normalizeRichText,
  richTextLength,
  splitRichText,
  validateTextOps,
} from "./text";
import type { JsonRecord, OrphanedText, PageOp, PageState, RichText } from "./types";

/**
 * Semantic PageOp execution (materialize & replay) decomposed by operation variant.
 */

type ApplyMode = "materialize" | "replay";
type ApplyResult = { applied: PageOp | null; orphaned: OrphanedText[] };

function applyTextPageOp(state: PageState, op: Extract<PageOp, { type: "text" }>): ApplyResult {
  const orphaned: OrphanedText[] = [];
  const compact = compactTextOps(op.ops);
  if (!compact.length) return { applied: null, orphaned };
  const current = readField(state, op.field);
  if (current === null) {
    const inserted = extractInsertedRuns(compact);
    if (inserted.length) orphaned.push({ field: op.field, content: inserted });
    return { applied: null, orphaned };
  }
  const invalid = validateTextOps(current, compact);
  if (invalid) {
    // Defensive: if a stale or clamped step overruns after race, preserve inserted runs as orphan instead of throwing.
    const inserted = extractInsertedRuns(compact);
    if (inserted.length) orphaned.push({ field: op.field, content: inserted });
    return { applied: null, orphaned };
  }
  const next = applyTextOps(current, compact);
  writeField(state, op.field, next);
  return { applied: { type: "text", field: op.field, ops: compact }, orphaned };
}

function applySplitBlockOp(
  state: PageState,
  op: Extract<PageOp, { type: "split_block" }>,
  mode: ApplyMode,
): ApplyResult {
  const block = state.blocks.get(op.blockId);
  if (!block || state.blocks.has(op.newBlockId)) return { applied: null, orphaned: [] };
  const kind = String(block.kind ?? "text");
  if (NON_MERGEABLE_KINDS.has(kind)) return { applied: null, orphaned: [] };

  const content = Array.isArray(block.content) ? normalizeRichText(block.content as RichText) : [];
  const offset = clampTextBoundary(content, op.offset);
  const [left, right] = splitRichText(content, offset);

  const parentId = mode === "replay" && op.parentId !== undefined
    ? (op.parentId && state.blocks.has(op.parentId) ? op.parentId : null)
    : parentOf(block);

  let order: number;
  let rebalancedOrders: Record<string, number> | undefined;
  if (mode === "replay" && typeof op.order === "number") {
    order = op.order;
    rebalancedOrders = op.rebalancedOrders;
    applyRebalancedOrders(state, rebalancedOrders);
  } else {
    const siblings = sortedSiblings(state, parentId);
    const idx = siblings.findIndex((b) => String(b.id) === op.blockId);
    const insertAt = idx >= 0 ? idx + 1 : siblings.length;
    const allocated = allocateOrders(siblings, insertAt, [op.newBlockId]);
    order = allocated.assignedOrders[op.newBlockId];
    rebalancedOrders = allocated.rebalancedOrders;
    applyRebalancedOrders(state, rebalancedOrders);
  }

  const latestBlock = state.blocks.get(op.blockId) ?? block;
  state.blocks.set(op.blockId, { ...latestBlock, content: left });
  const newBlock: JsonRecord = {
    ...(op.newProps ? structuredClone(op.newProps) : {}),
    id: op.newBlockId,
    page: state.pageId,
    kind: op.newKind || "text",
    order,
    content: right,
  };
  if (parentId !== null) newBlock.parent_id = parentId;
  else delete newBlock.parent_id;
  state.blocks.set(op.newBlockId, newBlock);

  return {
    applied: {
      type: "split_block",
      blockId: op.blockId,
      offset,
      newBlockId: op.newBlockId,
      newKind: String(newBlock.kind),
      ...(op.newProps ? { newProps: structuredClone(op.newProps) } : {}),
      parentId,
      order,
      ...(rebalancedOrders ? { rebalancedOrders } : {}),
    },
    orphaned: [],
  };
}

function applyMergeBlockOp(
  state: PageState,
  op: Extract<PageOp, { type: "merge_block" }>,
  mode: ApplyMode,
): ApplyResult {
  if (op.intoBlockId === op.fromBlockId) return { applied: null, orphaned: [] };
  const into = state.blocks.get(op.intoBlockId);
  const from = state.blocks.get(op.fromBlockId);
  if (!into || !from) return { applied: null, orphaned: [] };
  if (NON_MERGEABLE_KINDS.has(String(into.kind ?? "text")) || NON_MERGEABLE_KINDS.has(String(from.kind ?? "text"))) {
    return { applied: null, orphaned: [] };
  }
  // Cycle guard: never merge `from` into one of its own descendants.
  if (wouldCreateCycle(state, op.fromBlockId, op.intoBlockId)) return { applied: null, orphaned: [] };

  const intoContent = Array.isArray(into.content) ? normalizeRichText(into.content as RichText) : [];
  const fromContent = Array.isArray(from.content) ? normalizeRichText(from.content as RichText) : [];
  const joinOffset = richTextLength(intoContent);
  const intoParentId = parentOf(into);

  state.blocks.set(op.intoBlockId, { ...into, content: concatRichText(intoContent, fromContent) });

  // Reparent surviving direct children of `from` to the end of `into`'s children.
  const existingChildren = sortedSiblings(state, op.intoBlockId);
  const fromChildren = sortedSiblings(state, op.fromBlockId);
  const movedChildOrders: Record<string, number> = {};
  let tailOrder = existingChildren.length ? orderOf(existingChildren[existingChildren.length - 1]) : 0;
  for (const child of fromChildren) {
    const childId = String(child.id);
    const nextOrder = mode === "replay" && typeof op.movedChildOrders?.[childId] === "number"
      ? op.movedChildOrders[childId]
      : (tailOrder += ORDER_STEP);
    state.blocks.set(childId, { ...child, parent_id: op.intoBlockId, order: nextOrder });
    movedChildOrders[childId] = nextOrder;
  }

  state.blocks.delete(op.fromBlockId);

  return {
    applied: {
      type: "merge_block",
      intoBlockId: op.intoBlockId,
      fromBlockId: op.fromBlockId,
      joinOffset,
      intoParentId,
      ...(Object.keys(movedChildOrders).length ? { movedChildOrders } : {}),
    },
    orphaned: [],
  };
}

function applyCreateBlockOp(
  state: PageState,
  op: Extract<PageOp, { type: "create_block" }>,
  mode: ApplyMode,
): ApplyResult {
  const rawId = typeof op.block.id === "string" ? op.block.id : "";
  if (!rawId || state.blocks.has(rawId)) return { applied: null, orphaned: [] };

  const desiredParent = op.parentId !== undefined ? op.parentId : parentOf(op.block);
  const parentId = desiredParent !== null && state.blocks.has(desiredParent) ? desiredParent : null;

  let order: number;
  let rebalancedOrders: Record<string, number> | undefined;
  if (mode === "replay" && typeof op.assignedOrder === "number") {
    order = op.assignedOrder;
    rebalancedOrders = op.rebalancedOrders;
    applyRebalancedOrders(state, rebalancedOrders);
  } else {
    const siblings = sortedSiblings(state, parentId);
    const insertAt = findInsertionIndex(siblings, op.afterId, op.beforeId);
    const allocated = allocateOrders(siblings, insertAt, [rawId]);
    order = allocated.assignedOrders[rawId];
    rebalancedOrders = allocated.rebalancedOrders;
    applyRebalancedOrders(state, rebalancedOrders);
  }

  const block: JsonRecord = {
    ...structuredClone(op.block),
    id: rawId,
    page: state.pageId,
    order,
    content: Array.isArray(op.block.content) ? normalizeRichText(op.block.content as RichText) : [],
  };
  if (parentId !== null) block.parent_id = parentId;
  else delete block.parent_id;
  state.blocks.set(rawId, block);

  return {
    applied: {
      type: "create_block",
      block: structuredClone(block),
      parentId,
      ...(op.afterId !== undefined ? { afterId: op.afterId } : {}),
      ...(op.beforeId !== undefined ? { beforeId: op.beforeId } : {}),
      assignedOrder: order,
      ...(rebalancedOrders ? { rebalancedOrders } : {}),
    },
    orphaned: [],
  };
}

function reparentSurvivingChildren(
  state: PageState,
  orphans: readonly JsonRecord[],
  doomedSet: ReadonlySet<string>,
  removedMeta: ReadonlyMap<string, { parentId: string | null; order: number }>,
  op: Extract<PageOp, { type: "delete_blocks" }>,
  mode: ApplyMode,
): Record<string, { parentId: string | null; order: number }> {
  const nearestSurvivingAncestor = (startParent: string | null): string | null => {
    let current = startParent;
    const visited = new Set<string>();
    while (current !== null && doomedSet.has(current)) {
      if (visited.has(current)) return null;
      visited.add(current);
      current = removedMeta.get(current)?.parentId ?? null;
    }
    return current !== null && state.blocks.has(current) ? current : null;
  };

  const reparentTo: Record<string, { parentId: string | null; order: number }> = {};
  for (const child of orphans) {
    const childId = String(child.id);
    if (mode === "replay" && op.reparentTo?.[childId]) {
      const spec = op.reparentTo[childId];
      const targetParent = spec.parentId !== null && state.blocks.has(spec.parentId) ? spec.parentId : null;
      const nextChild: JsonRecord = { ...(state.blocks.get(childId) ?? child), order: spec.order };
      if (targetParent !== null) nextChild.parent_id = targetParent;
      else delete nextChild.parent_id;
      state.blocks.set(childId, nextChild);
      reparentTo[childId] = { parentId: targetParent, order: spec.order };
    } else {
      const targetParent = nearestSurvivingAncestor(parentOf(child));
      const siblings = sortedSiblings(state, targetParent, new Set([childId]));
      const allocated = allocateOrders(siblings, siblings.length, [childId]);
      applyRebalancedOrders(state, allocated.rebalancedOrders);
      const nextOrder = allocated.assignedOrders[childId];
      const nextChild: JsonRecord = { ...(state.blocks.get(childId) ?? child), order: nextOrder };
      if (targetParent !== null) nextChild.parent_id = targetParent;
      else delete nextChild.parent_id;
      state.blocks.set(childId, nextChild);
      reparentTo[childId] = { parentId: targetParent, order: nextOrder };
    }
  }
  return reparentTo;
}

function applyDeleteBlocksOp(
  state: PageState,
  op: Extract<PageOp, { type: "delete_blocks" }>,
  mode: ApplyMode,
): ApplyResult {
  const doomed: string[] = [];
  const seen = new Set<string>();
  for (const id of op.blockIds) {
    if (!seen.has(id) && state.blocks.has(id)) {
      seen.add(id);
      doomed.push(id);
    }
  }
  if (!doomed.length) return { applied: null, orphaned: [] };
  const doomedSet = new Set(doomed);

  // Snapshot original parent & order before deletion so surviving children can be deterministically promoted.
  const removedMeta = new Map<string, { parentId: string | null; order: number }>();
  for (const id of doomed) {
    const block = state.blocks.get(id)!;
    removedMeta.set(id, { parentId: parentOf(block), order: orderOf(block) });
  }

  // Collect surviving children whose parent is in doomedSet (e.g. concurrently moved or created under a deleted block).
  const orphans: JsonRecord[] = [];
  for (const [id, block] of state.blocks) {
    if (doomedSet.has(id)) continue;
    const p = parentOf(block);
    if (p !== null && doomedSet.has(p)) orphans.push(block);
  }
  orphans.sort((a, b) => orderOf(a) - orderOf(b) || String(a.id).localeCompare(String(b.id)));

  for (const id of doomed) state.blocks.delete(id);
  const reparentTo = reparentSurvivingChildren(state, orphans, doomedSet, removedMeta, op, mode);

  let installedFallback: JsonRecord | undefined;
  const hasRoot = [...state.blocks.values()].some((block) => parentOf(block) === null);
  if (!hasRoot && op.fallbackBlock && typeof op.fallbackBlock.id === "string" && !state.blocks.has(op.fallbackBlock.id)) {
    installedFallback = {
      ...structuredClone(op.fallbackBlock),
      page: state.pageId,
      order: orderOf(op.fallbackBlock),
      content: Array.isArray(op.fallbackBlock.content) ? normalizeRichText(op.fallbackBlock.content as RichText) : [],
    };
    delete installedFallback.parent_id;
    state.blocks.set(String(installedFallback.id), installedFallback);
  }

  return {
    applied: {
      type: "delete_blocks",
      blockIds: doomed,
      ...(Object.keys(reparentTo).length ? { reparentTo } : {}),
      ...(installedFallback ? { fallbackBlock: structuredClone(installedFallback) } : {}),
    },
    orphaned: [],
  };
}

function applyMoveBlocksOp(
  state: PageState,
  op: Extract<PageOp, { type: "move_blocks" }>,
  mode: ApplyMode,
): ApplyResult {
  const targetParent = op.parentId;
  if (targetParent !== null && !state.blocks.has(targetParent)) return { applied: null, orphaned: [] };

  const moving: string[] = [];
  const skipped: string[] = [];
  const seen = new Set<string>();
  for (const id of op.blockIds) {
    if (seen.has(id)) continue;
    seen.add(id);
    if (!state.blocks.has(id) || wouldCreateCycle(state, id, targetParent)) skipped.push(id);
    else moving.push(id);
  }
  if (!moving.length) return { applied: null, orphaned: [] };

  let assignedOrders: Record<string, number>;
  let rebalancedOrders: Record<string, number> | undefined;
  if (mode === "replay" && op.assignedOrders && moving.every((id) => typeof op.assignedOrders?.[id] === "number")) {
    assignedOrders = { ...op.assignedOrders };
    rebalancedOrders = op.rebalancedOrders;
    applyRebalancedOrders(state, rebalancedOrders);
  } else {
    const movingSet = new Set(moving);
    const siblings = sortedSiblings(state, targetParent, movingSet);
    const insertAt = findInsertionIndex(siblings, op.afterId, op.beforeId);
    const allocated = allocateOrders(siblings, insertAt, moving);
    assignedOrders = allocated.assignedOrders;
    rebalancedOrders = allocated.rebalancedOrders;
    applyRebalancedOrders(state, rebalancedOrders);
  }

  for (const id of moving) {
    const nextBlock: JsonRecord = { ...state.blocks.get(id)!, order: assignedOrders[id] };
    if (targetParent !== null) nextBlock.parent_id = targetParent;
    else delete nextBlock.parent_id;
    state.blocks.set(id, nextBlock);
  }

  return {
    applied: {
      type: "move_blocks",
      blockIds: moving,
      parentId: targetParent,
      ...(op.afterId !== undefined ? { afterId: op.afterId } : {}),
      ...(op.beforeId !== undefined ? { beforeId: op.beforeId } : {}),
      assignedOrders,
      ...(rebalancedOrders ? { rebalancedOrders } : {}),
      ...(skipped.length ? { skippedIds: skipped } : {}),
    },
    orphaned: [],
  };
}

function pruneTableRowsAndColumns(
  table: JsonRecord,
  removedRows?: readonly string[],
  removedColumns?: readonly string[],
): JsonRecord {
  let tableObj = table;
  if (removedRows?.length && isObj(tableObj.rows)) {
    const nextRows = { ...tableObj.rows };
    for (const rowId of removedRows) delete nextRows[rowId];
    tableObj = { ...tableObj, rows: nextRows };
  }
  if (removedColumns?.length) {
    const doomedCols = new Set(removedColumns);
    if (Array.isArray(tableObj.columns)) {
      tableObj = {
        ...tableObj,
        columns: tableObj.columns.filter((col: unknown) => !(isObj(col) && typeof col.id === "string" && doomedCols.has(col.id))),
      };
    }
    if (isObj(tableObj.rows)) {
      const nextRows: JsonRecord = {};
      for (const [rowId, rowVal] of Object.entries(tableObj.rows)) {
        if (!isObj(rowVal)) { nextRows[rowId] = rowVal; continue; }
        if (isObj(rowVal.cells)) {
          const nextCells = { ...rowVal.cells };
          for (const colId of doomedCols) delete nextCells[colId];
          nextRows[rowId] = { ...rowVal, cells: nextCells };
        } else {
          nextRows[rowId] = rowVal;
        }
      }
      tableObj = { ...tableObj, rows: nextRows };
    }
  }
  return tableObj;
}

function applySetBlockFieldsOp(state: PageState, op: Extract<PageOp, { type: "set_block_fields" }>): ApplyResult {
  const existing = state.blocks.get(op.blockId);
  if (!existing) return { applied: null, orphaned: [] };
  const block: JsonRecord = { ...existing };
  const patch = structuredClone(op.patch);
  // Rich text content must travel via `text` ops; strip structural keys that belong to move/text ops if absent.
  delete patch.id;
  delete patch.page;
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete block[key];
    else if (key === "table") block.table = mergeTablePatch(block.table, value);
    else if (key === "frame") block.frame = mergeFramePatch(block.frame, value);
    else block[key] = value;
  }
  if (isObj(block.table)) {
    block.table = pruneTableRowsAndColumns(block.table, op.removedTableRows, op.removedTableColumns);
  }
  state.blocks.set(op.blockId, block);
  return { applied: structuredClone(op), orphaned: [] };
}

function applySetPageFieldsOp(state: PageState, op: Extract<PageOp, { type: "set_page_fields" }>): ApplyResult {
  const nextPage: JsonRecord = { ...state.page };
  const patch = structuredClone(op.patch);
  delete patch.id;
  delete patch.title_content;
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete nextPage[key];
    else nextPage[key] = value;
  }
  state.page = nextPage;
  return { applied: { type: "set_page_fields", patch }, orphaned: [] };
}

/**
 * Apply one semantic PageOp onto `state` (mutates `state` in place).
 *
 * - `mode === "materialize"` (server authoritative execution or optimistic local prediction):
 *   computes dynamic anchors, cycle checks, joinOffset, reparentTo, and rebalancedOrders,
 *   returning the materialized op to persist and broadcast.
 * - `mode === "replay"` (client replaying a server-committed op onto confirmedState):
 *   honors the server-materialized coordinates verbatim so confirmedState stays bit-identical.
 */
export function applyPageOp(
  state: PageState,
  op: PageOp,
  mode: ApplyMode = "materialize",
): ApplyResult {
  switch (op.type) {
    case "text": return applyTextPageOp(state, op);
    case "split_block": return applySplitBlockOp(state, op, mode);
    case "merge_block": return applyMergeBlockOp(state, op, mode);
    case "create_block": return applyCreateBlockOp(state, op, mode);
    case "delete_blocks": return applyDeleteBlocksOp(state, op, mode);
    case "move_blocks": return applyMoveBlocksOp(state, op, mode);
    case "set_block_fields": return applySetBlockFieldsOp(state, op);
    case "set_page_fields": return applySetPageFieldsOp(state, op);
  }
}
