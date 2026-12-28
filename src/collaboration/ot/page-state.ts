import { blockRecordId, parseBlockRecordId } from "../../platform/record-ids";
import { normalizeRichText } from "./rich-text";
import type { JsonRecord, PageState, RichText } from "./types";

/**
 * Page state model, field addressing, block tree invariants, fractional order allocation,
 * and structural patch mergers shared across page OT execution and rebasing.
 */

export const ORDER_STEP = 1024;
export const ORDER_MIN_GAP = 1e-6;

export const NON_MERGEABLE_KINDS = new Set([
  "divider",
  "equation",
  "table",
  "embed",
  "file",
  "page",
  "canvas_card",
  "canvas_group",
  "canvas_shape",
  "canvas_edge",
  "canvas_ink",
  "slide",
]);

export const isObj = (value: unknown): value is JsonRecord =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export interface ParsedField {
  kind: "title" | "block" | "cell";
  pageId: string;
  blockId?: string;
  recordId?: string;
  rowId?: string;
  columnId?: string;
}

export function titleFieldKey(pageId: string): string {
  return `pages/${encodeURIComponent(pageId)}/title_content`;
}

export function blockFieldKey(pageId: string, blockId: string): string {
  return `blocks/${encodeURIComponent(blockRecordId(pageId, blockId))}/content`;
}

export function cellFieldKey(pageId: string, blockId: string, rowId: string, columnId: string): string {
  return `blocks/${encodeURIComponent(blockRecordId(pageId, blockId))}/table/rows/${encodeURIComponent(rowId)}/cells/${encodeURIComponent(columnId)}`;
}

export function parseFieldKey(key: string): ParsedField | null {
  const parts = key.split("/");
  if (parts.length < 3) return null;
  const [collection, rawId, ...rawPath] = parts;
  let id: string;
  let path: string[];
  try {
    id = decodeURIComponent(rawId);
    path = rawPath.map(decodeURIComponent);
  } catch {
    return null;
  }
  if (!id || path.some((segment) => !segment || ["__proto__", "prototype", "constructor"].includes(segment))) {
    return null;
  }
  if (collection === "pages" && path.length === 1 && path[0] === "title_content") {
    return { kind: "title", pageId: id };
  }
  if (collection === "blocks") {
    const parsed = parseBlockRecordId(id);
    if (!parsed) return null;
    if (path.length === 1 && path[0] === "content") {
      return { kind: "block", pageId: parsed.pageId, blockId: parsed.blockId, recordId: id };
    }
    if (path.length === 5 && path[0] === "table" && path[1] === "rows" && path[3] === "cells") {
      return {
        kind: "cell",
        pageId: parsed.pageId,
        blockId: parsed.blockId,
        recordId: id,
        rowId: path[2],
        columnId: path[4],
      };
    }
  }
  return null;
}

export function clonePageState(state: PageState): PageState {
  const blocks = new Map<string, JsonRecord>();
  for (const [id, block] of state.blocks) blocks.set(id, structuredClone(block));
  return { pageId: state.pageId, page: structuredClone(state.page), blocks };
}

export function pageStateFromRecords(
  pageId: string,
  page: JsonRecord,
  blocks: ReadonlyArray<{ id: string; value: JsonRecord }>,
): PageState {
  const map = new Map<string, JsonRecord>();
  for (const row of blocks) {
    const bareId = typeof row.value.id === "string" && row.value.id ? row.value.id : parseBlockRecordId(row.id)?.blockId;
    if (!bareId) continue;
    map.set(bareId, structuredClone(row.value));
  }
  return { pageId, page: structuredClone(page), blocks: map };
}

export function recordsFromPageState(state: PageState): { page: JsonRecord; blocks: Array<{ id: string; value: JsonRecord }> } {
  const blocks: Array<{ id: string; value: JsonRecord }> = [];
  for (const [blockId, value] of state.blocks) {
    blocks.push({ id: blockRecordId(state.pageId, blockId), value: structuredClone(value) });
  }
  blocks.sort((a, b) => a.id.localeCompare(b.id));
  return { page: structuredClone(state.page), blocks };
}

export function parentOf(block: JsonRecord | undefined): string | null {
  return typeof block?.parent_id === "string" && block.parent_id ? block.parent_id : null;
}

export function orderOf(block: JsonRecord | undefined): number {
  return typeof block?.order === "number" && Number.isFinite(block.order) ? block.order : ORDER_STEP;
}

export function sortedSiblings(state: PageState, parentId: string | null, exclude?: ReadonlySet<string>): JsonRecord[] {
  const list: JsonRecord[] = [];
  for (const [id, block] of state.blocks) {
    if (exclude?.has(id)) continue;
    if (parentOf(block) === parentId) list.push(block);
  }
  list.sort((a, b) => orderOf(a) - orderOf(b) || String(a.id).localeCompare(String(b.id)));
  return list;
}

/** True if making `candidateParentId` the parent of `blockId` would create a cycle. */
export function wouldCreateCycle(state: PageState, blockId: string, candidateParentId: string | null): boolean {
  if (candidateParentId === null) return false;
  let current: string | null = candidateParentId;
  const seen = new Set<string>();
  while (current !== null) {
    if (current === blockId) return true;
    if (seen.has(current)) return true;
    seen.add(current);
    current = parentOf(state.blocks.get(current));
  }
  return false;
}

/** Helper to check tree invariants (no cycles, no dangling parent_id). */
export function assertValidBlockTree(state: PageState): void {
  for (const [id, block] of state.blocks) {
    const seen = new Set<string>([id]);
    let p = parentOf(block);
    while (p !== null) {
      if (seen.has(p)) throw new Error(`Block tree cycle detected at ${id} -> ${p}`);
      if (!state.blocks.has(p)) throw new Error(`Dangling parent_id ${p} on block ${id}`);
      seen.add(p);
      p = parentOf(state.blocks.get(p));
    }
  }
}

/** Read the RichText value addressed by `fieldKey`, or null if its container (block / table row / column) does not exist. */
export function readField(state: PageState, fieldKey: string): RichText | null {
  const parsed = parseFieldKey(fieldKey);
  if (!parsed || parsed.pageId !== state.pageId) return null;
  if (parsed.kind === "title") {
    return Array.isArray(state.page.title_content) ? normalizeRichText(state.page.title_content as RichText) : [];
  }
  const block = parsed.blockId ? state.blocks.get(parsed.blockId) : undefined;
  if (!block) return null;
  if (parsed.kind === "block") {
    return Array.isArray(block.content) ? normalizeRichText(block.content as RichText) : [];
  }
  if (!isObj(block.table) || !Array.isArray(block.table.columns) || !isObj(block.table.rows)) return null;
  const hasColumn = block.table.columns.some((col) => isObj(col) && col.id === parsed.columnId);
  if (!hasColumn) return null;
  const row = parsed.rowId ? block.table.rows[parsed.rowId] : undefined;
  if (!isObj(row)) return null;
  const cells = isObj(row.cells) ? row.cells : {};
  const cell = parsed.columnId ? cells[parsed.columnId] : undefined;
  return Array.isArray(cell) ? normalizeRichText(cell as RichText) : [];
}

/** Write a RichText value at `fieldKey`. Returns false if its container does not exist. */
export function writeField(state: PageState, fieldKey: string, next: RichText): boolean {
  const parsed = parseFieldKey(fieldKey);
  if (!parsed || parsed.pageId !== state.pageId) return false;
  const normalized = normalizeRichText(next);
  if (parsed.kind === "title") {
    state.page = { ...state.page, title_content: normalized };
    return true;
  }
  const block = parsed.blockId ? state.blocks.get(parsed.blockId) : undefined;
  if (!block || !parsed.blockId) return false;
  if (parsed.kind === "block") {
    state.blocks.set(parsed.blockId, { ...block, content: normalized });
    return true;
  }
  if (!isObj(block.table) || !Array.isArray(block.table.columns) || !isObj(block.table.rows)) return false;
  const hasColumn = block.table.columns.some((col) => isObj(col) && col.id === parsed.columnId);
  if (!hasColumn || !parsed.rowId || !parsed.columnId) return false;
  const row = block.table.rows[parsed.rowId];
  if (!isObj(row)) return false;
  const cells: JsonRecord = isObj(row.cells) ? { ...row.cells } : {};
  if (normalized.length) cells[parsed.columnId] = normalized;
  else delete cells[parsed.columnId];
  state.blocks.set(parsed.blockId, {
    ...block,
    table: { ...block.table, rows: { ...block.table.rows, [parsed.rowId]: { ...row, cells } } },
  });
  return true;
}

/** Compute `count` strictly increasing orders between `left` and `right`, rebalancing all siblings when gap < ORDER_MIN_GAP. */
export function allocateOrders(
  siblings: readonly JsonRecord[],
  insertIndex: number,
  movingIds: readonly string[],
): { assignedOrders: Record<string, number>; rebalancedOrders?: Record<string, number> } {
  const count = movingIds.length;
  const left = insertIndex > 0 ? orderOf(siblings[insertIndex - 1]) : undefined;
  const right = insertIndex < siblings.length ? orderOf(siblings[insertIndex]) : undefined;

  let canFit = true;
  let values: number[] = [];
  if (left === undefined && right === undefined) {
    values = movingIds.map((_, i) => (i + 1) * ORDER_STEP);
  } else if (right === undefined) {
    values = movingIds.map((_, i) => (left as number) + (i + 1) * ORDER_STEP);
  } else if (left === undefined) {
    values = movingIds.map((_, i) => (right as number) - (count - i) * ORDER_STEP);
  } else {
    const gap = (right - left) / (count + 1);
    if (!Number.isFinite(gap) || gap < ORDER_MIN_GAP) {
      canFit = false;
    } else {
      values = movingIds.map((_, i) => left + gap * (i + 1));
      for (let i = 0; i < values.length; i += 1) {
        const prev = i === 0 ? left : values[i - 1];
        if (!(values[i] > prev) || !(values[i] < right)) {
          canFit = false;
          break;
        }
      }
    }
  }

  if (canFit) {
    const assignedOrders: Record<string, number> = {};
    movingIds.forEach((id, idx) => { assignedOrders[id] = values[idx]; });
    return { assignedOrders };
  }

  // Rebalance all siblings under this parent evenly.
  const combined: string[] = [
    ...siblings.slice(0, insertIndex).map((b) => String(b.id)),
    ...movingIds,
    ...siblings.slice(insertIndex).map((b) => String(b.id)),
  ];
  const rebalancedOrders: Record<string, number> = {};
  const assignedOrders: Record<string, number> = {};
  const movingSet = new Set(movingIds);
  combined.forEach((id, idx) => {
    const order = (idx + 1) * ORDER_STEP;
    rebalancedOrders[id] = order;
    if (movingSet.has(id)) assignedOrders[id] = order;
  });
  return { assignedOrders, rebalancedOrders };
}

export function findInsertionIndex(
  siblings: readonly JsonRecord[],
  afterId?: string | null,
  beforeId?: string | null,
): number {
  if (afterId) {
    const idx = siblings.findIndex((b) => String(b.id) === afterId);
    if (idx >= 0) return idx + 1;
  }
  if (beforeId) {
    const idx = siblings.findIndex((b) => String(b.id) === beforeId);
    if (idx >= 0) return idx;
  }
  return siblings.length;
}

export function applyRebalancedOrders(state: PageState, rebalanced?: Record<string, number>): void {
  if (!rebalanced) return;
  for (const [id, order] of Object.entries(rebalanced)) {
    const block = state.blocks.get(id);
    if (block) state.blocks.set(id, { ...block, order });
  }
}

/** Merge partial `frame` patches (`{ x, y }`, `{ z }`, etc.) onto existing frame without clobbering concurrent geometry edits; replace whole when all four bounds are provided (preserving exact undo). */
export function mergeFramePatch(existing: unknown, patch: unknown): JsonRecord {
  if (!isObj(existing) || !isObj(patch)) return structuredClone(patch) as JsonRecord;
  const fullReplacement =
    typeof patch.x === "number" &&
    typeof patch.y === "number" &&
    typeof patch.w === "number" &&
    typeof patch.h === "number";
  if (fullReplacement) return structuredClone(patch);
  const result: JsonRecord = { ...structuredClone(existing) };
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete result[key];
    else result[key] = value;
  }
  return result;
}

/** Merge table patch structurally without clobbering untouched sibling cell text. */
export function mergeTablePatch(existing: unknown, patch: unknown): JsonRecord {
  if (!isObj(existing) || !isObj(patch)) return structuredClone(patch) as JsonRecord;
  const result: JsonRecord = { ...structuredClone(existing) };
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) {
      delete result[key];
      continue;
    }
    if (key === "rows" && isObj(value) && isObj(existing.rows)) {
      const nextRows: JsonRecord = {};
      for (const [rowId, rowVal] of Object.entries(value)) {
        if (rowVal === null) continue;
        if (isObj(rowVal) && isObj(existing.rows[rowId])) {
          const oldRow = existing.rows[rowId] as JsonRecord;
          const nextRow: JsonRecord = { ...structuredClone(oldRow), ...structuredClone(rowVal) };
          if (isObj(rowVal.cells) && isObj(oldRow.cells)) {
            nextRow.cells = { ...structuredClone(oldRow.cells), ...structuredClone(rowVal.cells) };
            for (const [colId, cellVal] of Object.entries(nextRow.cells as JsonRecord)) {
              if (cellVal === null) delete (nextRow.cells as JsonRecord)[colId];
            }
          }
          nextRows[rowId] = nextRow;
        } else {
          nextRows[rowId] = structuredClone(rowVal);
        }
      }
      result.rows = nextRows;
    } else {
      result[key] = structuredClone(value);
    }
  }
  return result;
}
