import { useCallback, useEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from "react";
import { applyMarkToRange, inlinePlainText, rangeHasMark, rangeLink, replaceRange, type ToggleableMark } from "../../core/inline-content";
import { writeCell, type CellAlign, type CellRect, type TableGrid, type TableWrite } from "../../core/simple-table";
import type { Block, ContentColor, InlineContent } from "../../core/types";
import { clearEditSurface, registerEditSurface } from "../../workspace/edit-surface";
import { useWorkspace } from "../../workspace/workspace-context";
import { MARKS } from "./marks";
import { CELL_GRAMMAR } from "./RichField";
import { focusRange, selectionOffsets } from "./selection";
import {
  EMPTY_INLINE,
  markSharedIn,
  selectedColorIn,
  selectedFillIn,
  selectionAlignIn,
  selectionOpsIn,
  type CellAt,
  type CellRange,
} from "./simple-table-selection";

interface MobileSurfaceDeps {
  surfaceId: string;
  block: Block;
  owningPageId?: string;
  surfaceContainer: "main" | "peek";
  mobile: boolean;
  readOnly: boolean;
  grid: TableGrid;
  range: CellRange | null;
  focusedCell: CellAt | null;
  activeRect: CellRect | null;
  frameRef: RefObject<HTMLDivElement | null>;
  cellElement(at: CellAt): HTMLElement | null;
  write(writes: ReadonlyArray<TableWrite | null>): boolean;
  setFocusedCell: Dispatch<SetStateAction<CellAt | null>>;
  setRange: Dispatch<SetStateAction<CellRange | null>>;
  applyAlign(align: CellAlign): void;
  mergeSelected(): void;
  splitSelected(): void;
  applyColorToSelected(color: ContentColor | undefined, where?: "text" | "background"): void;
  toggleSelectedMark(mark: ToggleableMark): void;
}

interface ActiveCellSel {
  row: number;
  column: number;
  start: number;
  end: number;
  content: InlineContent;
}

interface CellSurfaceOps {
  alignCell(h?: "left" | "center" | "right", v?: "top" | "middle" | "bottom"): void;
  mergeCell(): void;
  splitCell(): void;
  setColor(color: ContentColor | undefined, where?: "text" | "background"): void;
  toggleMark(mark: ToggleableMark): void;
  setLink(href: string | undefined): void;
}

function readActiveCellSelection(
  grid: TableGrid,
  focusedCell: CellAt | null,
  cellElement: (at: CellAt) => HTMLElement | null,
  saved: { row: number; column: number; start: number; end: number } | null,
): ActiveCellSel | null {
  if (!focusedCell) return null;
  const rowObj = grid.rows[focusedCell.row];
  const colObj = grid.columns[focusedCell.column];
  if (!rowObj || !colObj) return null;
  const content = rowObj.cells[colObj.id] ?? EMPTY_INLINE;
  const el = cellElement(focusedCell);
  const live = el && document.activeElement === el ? selectionOffsets(el) : null;
  if (live) {
    return { row: focusedCell.row, column: focusedCell.column, start: Math.min(live.start, live.end), end: Math.max(live.start, live.end), content };
  }
  if (saved && saved.row === focusedCell.row && saved.column === focusedCell.column) {
    return { row: focusedCell.row, column: focusedCell.column, start: saved.start, end: saved.end, content };
  }
  return { row: focusedCell.row, column: focusedCell.column, start: 0, end: 0, content };
}

function buildCellSurfaceOps(
  deps: MobileSurfaceDeps,
  getSel: () => ActiveCellSel | null,
): CellSurfaceOps {
  const { grid, write, cellElement, applyAlign, mergeSelected, splitSelected, applyColorToSelected, toggleSelectedMark } = deps;
  return {
    alignCell: (h, v) => applyAlign({ h, v }),
    mergeCell: mergeSelected,
    splitCell: splitSelected,
    setColor: (color, where) => applyColorToSelected(color, where),
    toggleMark: (mark) => {
      const sel = getSel();
      if (sel && sel.start !== sel.end) {
        const rowObj = grid.rows[sel.row];
        const colObj = grid.columns[sel.column];
        if (!rowObj || !colObj) return;
        const on = !rangeHasMark(sel.content, sel.start, sel.end, mark);
        const next = CELL_GRAMMAR.normalize(applyMarkToRange(sel.content, sel.start, sel.end, mark, on || undefined));
        write([writeCell(grid, rowObj.id, colObj.id, next)]);
        requestAnimationFrame(() => {
          const el = cellElement({ row: sel.row, column: sel.column });
          if (el) focusRange(el, sel.start, sel.end);
        });
        return;
      }
      toggleSelectedMark(mark);
    },
    setLink: (href) => {
      const sel = getSel();
      if (!sel) return;
      const rowObj = grid.rows[sel.row];
      const colObj = grid.columns[sel.column];
      if (!rowObj || !colObj) return;
      if (sel.start !== sel.end) {
        const next = CELL_GRAMMAR.normalize(applyMarkToRange(sel.content, sel.start, sel.end, "link", href));
        write([writeCell(grid, rowObj.id, colObj.id, next)]);
        requestAnimationFrame(() => {
          const el = cellElement({ row: sel.row, column: sel.column });
          if (el) focusRange(el, sel.start, sel.end);
        });
        return;
      }
      if (!href) return;
      const len = inlinePlainText(sel.content).length;
      const at = Math.min(sel.start, len);
      const inserted = replaceRange(sel.content, at, at, href);
      const next = CELL_GRAMMAR.normalize(applyMarkToRange(inserted, at, at + href.length, "link", href));
      write([writeCell(grid, rowObj.id, colObj.id, next)]);
      requestAnimationFrame(() => {
        const el = cellElement({ row: sel.row, column: sel.column });
        if (el) focusRange(el, at + href.length, at + href.length);
      });
    },
  };
}

export function useSimpleTableMobileSurface(deps: MobileSurfaceDeps) {
  const {
    surfaceId, block, owningPageId, surfaceContainer, mobile, readOnly, grid, range,
    focusedCell, activeRect, frameRef, cellElement, setFocusedCell, setRange,
  } = deps;
  const { undo, redo, canUndo, canRedo } = useWorkspace();
  const subOverlayOpenRef = useRef(false);
  const [cellSelectionTick, setCellSelectionTick] = useState(0);
  const savedCellRangeRef = useRef<{ row: number; column: number; start: number; end: number } | null>(null);

  const endCellEdit = useCallback(() => {
    subOverlayOpenRef.current = false;
    setFocusedCell(null);
    setRange(null);
    const active = document.activeElement;
    if (active instanceof HTMLElement && frameRef.current?.contains(active)) active.blur();
    window.getSelection()?.removeAllRanges();
    clearEditSurface(surfaceId);
  }, [frameRef, setFocusedCell, setRange, surfaceId]);

  useEffect(() => () => clearEditSurface(surfaceId), [surfaceId]);

  useEffect(() => {
    if (!mobile || readOnly || !focusedCell) return;
    let frame = 0;
    const onSelectionChange = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => setCellSelectionTick((tick) => tick + 1));
    };
    document.addEventListener("selectionchange", onSelectionChange);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("selectionchange", onSelectionChange);
    };
  }, [focusedCell, mobile, readOnly]);

  const getActiveSel = () => readActiveCellSelection(grid, focusedCell, cellElement, savedCellRangeRef.current);
  const cellOps = useRef<CellSurfaceOps>({
    alignCell: () => {}, mergeCell: () => {}, splitCell: () => {}, setColor: () => {}, toggleMark: () => {}, setLink: () => {},
  });
  cellOps.current = buildCellSurfaceOps(deps, getActiveSel);

  useEffect(() => {
    if (!mobile || readOnly || (!focusedCell && !range)) {
      clearEditSurface(surfaceId);
      return;
    }
    const ops = selectionOpsIn(grid, activeRect);
    const sel = getActiveSel();
    const hasTextSel = Boolean(sel && sel.start !== sel.end);
    const cellMarks = Object.fromEntries(MARKS.map(({ mark }) => [
      mark,
      hasTextSel && sel ? rangeHasMark(sel.content, sel.start, sel.end, mark) : markSharedIn(grid, activeRect, mark),
    ])) as Partial<Record<ToggleableMark, boolean>>;
    registerEditSurface({
      surfaceId,
      mode: "cell",
      container: surfaceContainer,
      pageId: owningPageId ?? block.id,
      blockId: block.id,
      marks: cellMarks,
      hasSelection: hasTextSel,
      link: hasTextSel && sel ? rangeLink(sel.content, sel.start, sel.end) : undefined,
      cellAlign: selectionAlignIn(grid, activeRect),
      color: selectedColorIn(grid, activeRect),
      backgroundColor: selectedFillIn(grid, activeRect),
      canMergeCell: ops.mergeable,
      canSplitCell: ops.splittable,
      canUndo: canUndo(),
      canRedo: canRedo(),
      subOverlayOpen: subOverlayOpenRef.current,
      undo,
      redo,
      done: endCellEdit,
      toggleMark: (mark) => cellOps.current.toggleMark(mark),
      setLink: (href) => cellOps.current.setLink(href),
      alignCell: (h, v) => cellOps.current.alignCell(h, v),
      mergeCell: () => cellOps.current.mergeCell(),
      splitCell: () => cellOps.current.splitCell(),
      setColor: (color, where) => cellOps.current.setColor(color, where),
      setSubOverlayOpen: (open) => {
        if (open && focusedCell) {
          const el = cellElement(focusedCell);
          const offsets = el ? selectionOffsets(el) : null;
          savedCellRangeRef.current = offsets
            ? { row: focusedCell.row, column: focusedCell.column, start: Math.min(offsets.start, offsets.end), end: Math.max(offsets.start, offsets.end) }
            : { row: focusedCell.row, column: focusedCell.column, start: el?.textContent?.length ?? 0, end: el?.textContent?.length ?? 0 };
        }
        subOverlayOpenRef.current = open;
        if (!open && focusedCell) {
          const saved = savedCellRangeRef.current;
          requestAnimationFrame(() => {
            if (!frameRef.current?.contains(document.activeElement)) {
              const el = cellElement(focusedCell);
              if (el) {
                if (saved && saved.row === focusedCell.row && saved.column === focusedCell.column) focusRange(el, saved.start, saved.end);
                else focusRange(el, el.textContent?.length ?? 0);
              }
            }
          });
        }
      },
    });
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- cell helper functions read latest grid/selection on invocation; effect re-registers on block/selection changes
  }, [block, canRedo, canUndo, cellSelectionTick, endCellEdit, focusedCell, mobile, owningPageId, range, readOnly, redo, surfaceContainer, surfaceId, undo]);

  return { subOverlayOpenRef };
}
