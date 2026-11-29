import { descendantPageIds, inTrash, isPurging, normalizeMovedPageIds } from "../../core/page-tree";
import type { NotePage } from "../../core/types";

export interface SelectionUpdate {
  selection: Set<string>;
  anchor: string;
}

export interface StepSelectionUpdate extends SelectionUpdate {
  focusId: string;
}

export interface SelectedSubtreesSummary {
  /** Normalized outermost roots in visible tree order. */
  roots: string[];
  /** Number of non-purging/active descendants under `roots` (excluding `roots`). */
  descendantCount: number;
  /** `roots.length + descendantCount`. */
  totalAffected: number;
}

export interface PartitionedBatchRoots {
  eligible: string[];
  skipped: string[];
  eligibleAffected: number;
}

/** Computes a contiguous range selection in `visibleOrder` between `anchorId`
 *  and `targetId`, optionally unioned onto `currentSelection`. */
export function selectRange(
  visibleOrder: readonly string[],
  anchorId: string | null | undefined,
  targetId: string,
  currentSelection: ReadonlySet<string>,
  additive: boolean,
): SelectionUpdate {
  const toIndex = visibleOrder.indexOf(targetId);
  if (toIndex < 0) {
    return { selection: new Set(currentSelection), anchor: targetId };
  }
  const effectiveAnchor = anchorId && visibleOrder.includes(anchorId) ? anchorId : targetId;
  const fromIndex = visibleOrder.indexOf(effectiveAnchor);
  const [lo, hi] = fromIndex <= toIndex ? [fromIndex, toIndex] : [toIndex, fromIndex];
  const range = visibleOrder.slice(lo, hi + 1);
  const selection = additive ? new Set([...currentSelection, ...range]) : new Set(range);
  return { selection, anchor: effectiveAnchor };
}

/** Toggles `targetId` in `currentSelection` and updates the anchor to `targetId`. */
export function toggleItemSelection(
  currentSelection: ReadonlySet<string>,
  targetId: string,
): SelectionUpdate {
  const selection = new Set(currentSelection);
  if (selection.has(targetId)) selection.delete(targetId);
  else selection.add(targetId);
  return { selection, anchor: targetId };
}

/** Moves focus up or down in `visibleOrder`; when `extend` is true (`Shift`),
 *  extends or contracts the range from `anchorId` to the new focused row. */
export function stepTreeSelection(
  visibleOrder: readonly string[],
  focusId: string | null | undefined,
  anchorId: string | null | undefined,
  delta: -1 | 1,
  extend: boolean,
  currentSelection: ReadonlySet<string>,
): StepSelectionUpdate | null {
  if (!visibleOrder.length) return null;
  const currentIndex = focusId ? visibleOrder.indexOf(focusId) : -1;
  const nextIndex = currentIndex < 0
    ? (delta > 0 ? 0 : visibleOrder.length - 1)
    : Math.max(0, Math.min(visibleOrder.length - 1, currentIndex + delta));
  const nextFocus = visibleOrder[nextIndex];
  if (!extend) {
    return {
      focusId: nextFocus,
      selection: new Set(currentSelection),
      anchor: anchorId && visibleOrder.includes(anchorId) ? anchorId : nextFocus,
    };
  }
  const baseAnchor = anchorId && visibleOrder.includes(anchorId)
    ? anchorId
    : (focusId && visibleOrder.includes(focusId) ? focusId : nextFocus);
  const fromIndex = visibleOrder.indexOf(baseAnchor);
  const [lo, hi] = fromIndex <= nextIndex ? [fromIndex, nextIndex] : [nextIndex, fromIndex];
  return {
    focusId: nextFocus,
    selection: new Set(visibleOrder.slice(lo, hi + 1)),
    anchor: baseAnchor,
  };
}

/** Orders `selectedIds` by `visibleOrder`, deduplicates parent+descendant
 *  selections to outermost roots, and counts affected descendants. */
export function resolveSelectedSubtrees(
  pages: Record<string, NotePage>,
  visibleOrder: readonly string[],
  selectedIds: ReadonlySet<string>,
  options: { includeTrashed?: boolean } = {},
): SelectedSubtreesSummary {
  if (!selectedIds.size) return { roots: [], descendantCount: 0, totalAffected: 0 };
  const ordered: string[] = [];
  const seen = new Set<string>();
  for (const id of visibleOrder) {
    if (selectedIds.has(id) && !seen.has(id)) {
      ordered.push(id);
      seen.add(id);
    }
  }
  for (const id of selectedIds) {
    if (!seen.has(id)) {
      ordered.push(id);
      seen.add(id);
    }
  }
  const roots = normalizeMovedPageIds(pages, ordered);
  const affected = new Set<string>();
  for (const rootId of roots) {
    if (!pages[rootId]) continue;
    affected.add(rootId);
    for (const descId of descendantPageIds(pages, rootId)) {
      if (options.includeTrashed ? !isPurging(pages, descId) : !inTrash(pages, descId)) {
        affected.add(descId);
      }
    }
  }
  const totalAffected = affected.size;
  return {
    roots,
    descendantCount: Math.max(0, totalAffected - roots.length),
    totalAffected,
  };
}

/** Filters `orderedIds` by `canAct` BEFORE normalizing parent+descendant
 *  ancestry so a non-eligible parent (such as a knowledge base home page)
 *  does not swallow its eligible selected descendants. */
export function partitionBatchRoots(
  pages: Record<string, NotePage>,
  orderedIds: readonly string[],
  canAct: (pageId: string) => boolean,
  options: { includeTrashed?: boolean } = {},
): PartitionedBatchRoots {
  const eligibleRaw: string[] = [];
  const skippedRaw: string[] = [];
  for (const id of orderedIds) {
    if (!pages[id]) continue;
    if (canAct(id)) eligibleRaw.push(id);
    else skippedRaw.push(id);
  }
  const eligible = normalizeMovedPageIds(pages, eligibleRaw);
  const skipped = normalizeMovedPageIds(pages, skippedRaw);
  const affected = new Set<string>();
  for (const rootId of eligible) {
    affected.add(rootId);
    for (const descId of descendantPageIds(pages, rootId)) {
      if (options.includeTrashed ? !isPurging(pages, descId) : !inTrash(pages, descId)) {
        affected.add(descId);
      }
    }
  }
  return { eligible, skipped, eligibleAffected: affected.size };
}

/** Returns true when `target` is a text/form editing control so sidebar
 *  keyboard shortcuts (Delete, Cmd/Ctrl+A, arrows) yield to it. */
export function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (target.closest("input, textarea, select, [contenteditable='true'], [contenteditable=''], .block__editable")) {
    return true;
  }
  return target instanceof HTMLElement && target.isContentEditable;
}
