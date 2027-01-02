import {
  useEffect,
  useRef,
  type ClipboardEvent,
  type Dispatch,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  type SetStateAction,
} from "react";
import { inlinePlainText, type ToggleableMark } from "../../core/inline-content";
import { imeComposing } from "../../core/keyboard";
import { lastRememberedColor } from "../../core/local-prefs";
import {
  MAX_TABLE_COLUMNS,
  MAX_TABLE_ROWS,
  tableCells,
  tableToTabs,
  type TableGrid,
  type TableWrite,
} from "../../core/simple-table";
import type { Block, ContentColor, InlineContent } from "../../core/types";
import { isRepeatColorKey, markForKey } from "./marks";
import { caretOffset, caretOnFirstLine, caretOnLastLine, focusRange, placeCaretNear, selectionOffsets } from "./selection";
import {
  buildCopyHtml,
  buildPasteWrites,
  caretHit,
  LIFT_DISTANCE,
  posInside,
  type CellAt,
  type CellRange,
} from "./simple-table-selection";
import { readGrid, type ReadGrid } from "./table-clipboard";

interface SimpleTableInputOptions {
  block: Block;
  grid: TableGrid;
  readOnly: boolean;
  range: CellRange | null;
  frameRef: RefObject<HTMLDivElement | null>;
  cellElement(at: CellAt): HTMLElement | null;
  focusCell(at: CellAt, where?: "start" | "end" | "all"): void;
  selectCells(next: CellRange | null): void;
  setRange: Dispatch<SetStateAction<CellRange | null>>;
  write(writes: ReadonlyArray<TableWrite | null>): boolean;
  addRow(at: number, column?: number, cellsOf?: Record<string, InlineContent>): boolean;
  selectedCells(): { rows: number[]; columns: number[] };
  clearSelected(): void;
  toggleSelectedMark(mark: ToggleableMark): void;
  applyQuickColor(color: ContentColor): void;
  leaveTable(block: Block, direction: -1 | 1, x: number): void;
  selectTable(block: Block): void;
}

function useSimpleTableKeyboard(opts: SimpleTableInputOptions) {
  const {
    block, grid, readOnly, range, frameRef, cellElement, focusCell, selectCells,
    setRange, write, addRow, selectedCells, clearSelected, toggleSelectedMark,
    applyQuickColor, leaveTable, selectTable,
  } = opts;
  const lastRow = grid.rows.length - 1;
  const lastColumn = grid.columns.length - 1;

  const onCellKey = (event: KeyboardEvent<HTMLElement>, at: CellAt) => {
    if (imeComposing(event)) return;
    const element = event.currentTarget;
    const x = element.getBoundingClientRect().left + 4;
    const caretX = () => {
      const selection = window.getSelection();
      return (selection?.rangeCount ? selection.getRangeAt(0).getBoundingClientRect().left : 0) || x;
    };
    const offsets = selectionOffsets(element);
    const collapsed = !offsets || offsets.start === offsets.end;
    const length = element.textContent?.length ?? 0;
    switch (event.key) {
      case "Tab": {
        event.preventDefault();
        const index = at.row * grid.columns.length + at.column + (event.shiftKey ? -1 : 1);
        if (index < 0) return;
        if (index > lastRow * grid.columns.length + lastColumn) { if (!readOnly) addRow(grid.rows.length, 0); return; }
        focusCell({ row: Math.floor(index / grid.columns.length), column: index % grid.columns.length }, event.shiftKey ? "end" : "all");
        return;
      }
      case "Enter": {
        if (event.shiftKey || event.metaKey || event.ctrlKey || event.altKey) return;
        event.preventDefault();
        if (at.row < lastRow) focusCell({ row: at.row + 1, column: at.column });
        else if (!readOnly) addRow(grid.rows.length, at.column);
        return;
      }
      case "ArrowUp": {
        if (event.shiftKey || !caretOnFirstLine(element)) return;
        event.preventDefault();
        if (at.row > 0) { const above = cellElement({ row: at.row - 1, column: at.column }); if (above) placeCaretNear(above, caretX(), "bottom"); }
        else leaveTable(block, -1, caretX());
        return;
      }
      case "ArrowDown": {
        if (event.shiftKey || !caretOnLastLine(element)) return;
        event.preventDefault();
        if (at.row < lastRow) { const below = cellElement({ row: at.row + 1, column: at.column }); if (below) placeCaretNear(below, caretX(), "top"); }
        else leaveTable(block, 1, caretX());
        return;
      }
      case "ArrowLeft": {
        if (event.shiftKey || !collapsed || caretOffset(element) !== 0) return;
        event.preventDefault();
        if (at.column > 0) focusCell({ row: at.row, column: at.column - 1 }, "end");
        else if (at.row > 0) focusCell({ row: at.row - 1, column: lastColumn }, "end");
        else leaveTable(block, -1, x);
        return;
      }
      case "ArrowRight": {
        if (event.shiftKey || !collapsed || caretOffset(element) !== length) return;
        event.preventDefault();
        if (at.column < lastColumn) focusCell({ row: at.row, column: at.column + 1 }, "start");
        else if (at.row < lastRow) focusCell({ row: at.row + 1, column: 0 }, "start");
        else leaveTable(block, 1, x);
        return;
      }
      case "Escape": event.preventDefault(); selectCells({ anchor: at, focus: at }); return;
      case "Backspace": if (collapsed && caretOffset(element) === 0) event.preventDefault(); return;
      default:
    }
  };

  const onFrameKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!range || event.target !== frameRef.current) return;
    const meta = event.metaKey || event.ctrlKey;
    if (imeComposing(event)) {
      if (!readOnly && !meta && !event.altKey && event.key === "Process") focusCell(range.focus, "all");
      return;
    }
    const move = (row: number, column: number) => {
      const focus = { row: Math.max(0, Math.min(lastRow, row)), column: Math.max(0, Math.min(lastColumn, column)) };
      setRange(event.shiftKey ? { anchor: range.anchor, focus } : { anchor: focus, focus });
    };
    switch (event.key) {
      case "ArrowUp": event.preventDefault(); move(range.focus.row - 1, range.focus.column); return;
      case "ArrowDown": event.preventDefault(); move(range.focus.row + 1, range.focus.column); return;
      case "ArrowLeft": event.preventDefault(); move(range.focus.row, range.focus.column - 1); return;
      case "ArrowRight": event.preventDefault(); move(range.focus.row, range.focus.column + 1); return;
      case "Tab": event.preventDefault(); move(range.focus.row, range.focus.column + (event.shiftKey ? -1 : 1)); return;
      case "Enter": event.preventDefault(); focusCell(range.focus); return;
      case "Escape": event.preventDefault(); event.stopPropagation(); setRange(null); selectTable(block); return;
      case "Backspace":
      case "Delete": event.preventDefault(); if (!readOnly) clearSelected(); return;
      default:
    }
    if (meta && event.key.toLowerCase() === "a") {
      event.preventDefault();
      setRange({ anchor: { row: 0, column: 0 }, focus: { row: lastRow, column: lastColumn } });
      return;
    }
    if (meta && !readOnly) {
      if (isRepeatColorKey(event)) {
        const last = lastRememberedColor();
        if (last) { event.preventDefault(); applyQuickColor(last); }
        return;
      }
      const mark = markForKey(event);
      if (mark) { event.preventDefault(); toggleSelectedMark(mark); }
      return;
    }
    if (!readOnly && event.key.length === 1 && !event.altKey) focusCell(range.focus, "all");
  };

  const onFrameCopy = (event: ClipboardEvent<HTMLDivElement>, cut: boolean) => {
    if (!range || event.target !== frameRef.current) return;
    event.preventDefault();
    const { rows, columns } = selectedCells();
    const all = tableCells(grid);
    const copied = rows.map((row) => columns.map((column) => all[row]?.[column] ?? []));
    event.clipboardData.setData("text/plain", tableToTabs(copied));
    event.clipboardData.setData("text/html", buildCopyHtml(grid, range, copied));
    if (cut && !readOnly) clearSelected();
  };

  const pasteAt = (at: CellAt, pasted: ReadGrid) => {
    write(buildPasteWrites(grid, at, pasted));
    setRange({
      anchor: at,
      focus: {
        row: Math.min(at.row + pasted.rows.length - 1, MAX_TABLE_ROWS - 1),
        column: Math.min(at.column + Math.max(...pasted.rows.map((row) => row.length)) - 1, MAX_TABLE_COLUMNS - 1),
      },
    });
    frameRef.current?.focus({ preventScroll: true });
  };

  const onFramePaste = (event: ClipboardEvent<HTMLDivElement>) => {
    if (!range || event.target !== frameRef.current || readOnly) return;
    event.preventDefault();
    const pasted = readGrid(event.clipboardData, { anyText: true, singleRow: true });
    if (pasted) pasteAt({ row: Math.min(range.anchor.row, range.focus.row), column: Math.min(range.anchor.column, range.focus.column) }, pasted);
  };

  return { onCellKey, onFrameKey, onFrameCopy, onFramePaste, pasteAt };
}

function useSimpleTablePointer(opts: SimpleTableInputOptions) {
  const { grid, readOnly, range, frameRef, selectCells, setRange } = opts;
  const pointer = useRef<{
    start: CellAt;
    x: number;
    y: number;
    zone: "text" | "pad";
    anchor: { node: Node; offset: number } | null;
    moved: boolean;
  } | null>(null);
  const lastPress = useRef<{ x: number; y: number; when: number; moved: boolean } | null>(null);

  const currentCell = (): CellAt | null => {
    const active = document.activeElement as HTMLElement | null;
    const cell = active?.closest<HTMLElement>("td[data-row-index]");
    return cell && frameRef.current?.contains(cell) ? { row: Number(cell.dataset.rowIndex), column: Number(cell.dataset.columnIndex) } : null;
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLTableElement>) => {
    if (event.pointerType === "touch") return;
    if (event.button !== 0) { event.preventDefault(); return; }
    const cell = (event.target as Element).closest<HTMLElement>("td[data-row-index]");
    if (!cell || cell.closest(".stbl__table") !== event.currentTarget) return;
    const at = { row: Number(cell.dataset.rowIndex), column: Number(cell.dataset.columnIndex) };
    if (event.shiftKey) {
      const from = range?.anchor ?? currentCell();
      if (from) { event.preventDefault(); selectCells({ anchor: from, focus: at }); return; }
    }
    const previous = lastPress.current;
    lastPress.current = { x: event.clientX, y: event.clientY, when: event.timeStamp, moved: false };
    if (previous && !previous.moved && event.timeStamp - previous.when < 500 && Math.abs(event.clientX - previous.x) <= 6 && Math.abs(event.clientY - previous.y) <= 6) {
      pointer.current = null;
      return;
    }
    const text = cell.querySelector<HTMLElement>(".stbl__text");
    const hit = text ? caretHit(text, event.clientX, event.clientY) : null;
    pointer.current = { start: at, x: event.clientX, y: event.clientY, zone: hit?.zone ?? "pad", anchor: hit?.zone === "text" ? { node: hit.node, offset: hit.offset } : null, moved: false };
    if (range) setRange(null);
    event.preventDefault();
    if (text && !readOnly) {
      text.focus({ preventScroll: true });
      const selection = window.getSelection();
      if (hit?.node && hit.offset !== undefined && posInside(text, hit.node) && selection) {
        const caretRange = document.createRange();
        caretRange.setStart(hit.node, hit.offset);
        caretRange.collapse(true);
        selection.removeAllRanges();
        selection.addRange(caretRange);
      } else {
        const words = tableCells(grid)[at.row]?.[at.column] ?? [];
        focusRange(text, inlinePlainText(words).length);
      }
    }
  };

  useEffect(() => {
    const onMove = (event: PointerEvent) => {
      const drag = pointer.current;
      if (!drag || !(event.buttons & 1)) return;
      const cell = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>("td[data-row-index]");
      if (!cell || !frameRef.current?.contains(cell)) return;
      const at = { row: Number(cell.dataset.rowIndex), column: Number(cell.dataset.columnIndex) };
      if (at.row === drag.start.row && at.column === drag.start.column && !drag.moved) {
        if (drag.zone === "text") {
          const text = cell.querySelector<HTMLElement>(".stbl__text");
          const hit = text ? caretHit(text, event.clientX, event.clientY) : null;
          if (hit?.node && hit.offset !== undefined && drag.anchor && posInside(text!, hit.node) && drag.anchor.node.isConnected) {
            try { window.getSelection()?.setBaseAndExtent(drag.anchor.node, drag.anchor.offset, hit.node, hit.offset); }
            catch { /* words changed mid-drag */ }
          }
        } else if (Math.hypot(event.clientX - drag.x, event.clientY - drag.y) >= LIFT_DISTANCE) {
          drag.moved = true;
          if (lastPress.current) lastPress.current.moved = true;
          event.preventDefault();
          selectCells({ anchor: drag.start, focus: drag.start });
        }
        return;
      }
      drag.moved = true;
      if (lastPress.current) lastPress.current.moved = true;
      event.preventDefault();
      selectCells({ anchor: drag.start, focus: at });
    };
    const onUp = () => { pointer.current = null; };
    document.addEventListener("pointermove", onMove, { passive: false });
    document.addEventListener("pointerup", onUp);
    document.addEventListener("pointercancel", onUp);
    return () => {
      document.removeEventListener("pointermove", onMove);
      document.removeEventListener("pointerup", onUp);
      document.removeEventListener("pointercancel", onUp);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [grid]);

  useEffect(() => {
    if (!range) return;
    const onDown = (event: PointerEvent) => {
      const target = event.target as Element | null;
      if (target && (frameRef.current?.contains(target) || target.closest(".pop"))) return;
      setRange(null);
    };
    window.addEventListener("pointerdown", onDown, true);
    return () => window.removeEventListener("pointerdown", onDown, true);
  }, [frameRef, range, setRange]);

  return { pointer, onPointerDown };
}

export function useSimpleTableInput(opts: SimpleTableInputOptions) {
  const kb = useSimpleTableKeyboard(opts);
  const ptr = useSimpleTablePointer(opts);
  return { ...kb, ...ptr };
}
