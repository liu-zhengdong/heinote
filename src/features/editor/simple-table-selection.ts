import { createId } from "../../core/ids";
import { applyMarkToRange, inlinePlainText, rangeColor, rangeHasMark, type ToggleableMark } from "../../core/inline-content";
import {
  alignOf,
  colorOf,
  expandRectForSpans,
  isPhantom,
  pasteCells,
  setColors,
  spanCovering,
  spansInRect,
  TABLE_COLUMN_WIDTH,
  tableCells,
  tableToHtml,
  type CellAlign,
  type CellColor,
  type CellRect,
  type TableGrid,
  type TableWrite,
} from "../../core/simple-table";
import type { ContentColor, InlineContent } from "../../core/types";
import type { AnchorRect } from "../../hooks/useAnchoredPosition";
import { inlineToRichHtml } from "./block-clipboard";
import type { ReadGrid } from "./table-clipboard";

export interface CellAt {
  row: number;
  column: number;
}

/** Cells selected as cells: the one the selection began at, and the one it reaches. */
export interface CellRange {
  anchor: CellAt;
  focus: CellAt;
}

export type TableMenu =
  | { kind: "row"; rowId: string; anchor: AnchorRect }
  | { kind: "column"; columnId: string; anchor: AnchorRect }
  | { kind: "cells"; anchor: AnchorRect };

export interface Moving {
  kind: "row" | "column";
  id: string;
  from: number;
  origin: number;
  offset: number;
  to: number | null;
  middles: number[];
  lifted: boolean;
}

export interface CellHit {
  node: Node;
  offset: number;
  zone: "text" | "pad";
}

export interface VisibleCell {
  row: number;
  column: number;
  content: InlineContent;
}

/** How far the pointer goes before a press on a grip is a drag. */
export const LIFT_DISTANCE = 4;

export const EMPTY_INLINE: InlineContent = [];

export const widthOf = (width: number | undefined) => width ?? TABLE_COLUMN_WIDTH.fallback;

export const newTableId = (kind: "column" | "row") => createId(kind === "column" ? "col" : "row");

export const rectOfRange = (range: CellRange): CellRect => ({
  row: Math.min(range.anchor.row, range.focus.row),
  column: Math.min(range.anchor.column, range.focus.column),
  rows: Math.abs(range.focus.row - range.anchor.row) + 1,
  columns: Math.abs(range.focus.column - range.anchor.column) + 1,
});

/** A list with one item taken from `from` and put in before `to`. */
export function reordered<T>(items: readonly T[], from: number, to: number | null): readonly T[] {
  if (to === null || to === from || to === from + 1) return items;
  const rest = items.filter((_, index) => index !== from);
  rest.splice(to > from ? to - 1 : to, 0, items[from]);
  return rest;
}

export function posInside(element: HTMLElement, node: Node): boolean {
  return element === node || element.contains(node);
}

export function caretHit(text: HTMLElement, x: number, y: number): CellHit | null {
  const caret = document.caretPositionFromPoint?.(x, y)
    ?? (document as Document & { caretRangeFromPoint?(x: number, y: number): Range | null }).caretRangeFromPoint?.(x, y);
  if (!caret) return null;
  const isRange = !("offsetNode" in caret);
  const node = isRange ? caret.startContainer : caret.offsetNode;
  const offset = isRange ? caret.startOffset : caret.offset;
  const rect = isRange ? caret.getClientRects()[0] ?? caret.getBoundingClientRect() : caret.getClientRect();
  const box = text.getBoundingClientRect();
  let zone: CellHit["zone"] = "text";
  if (!posInside(text, node)) zone = "pad";
  else if (rect && (rect.width || rect.height)) {
    if (y < rect.top - 4 || y > rect.bottom + 4 || x < rect.left - 1
      || y < box.top + 5 || y > box.bottom - 5 || x < box.left + 5 || x > box.right - 5) zone = "pad";
  }
  return node ? { node, offset, zone } : null;
}

export function selectedVisibleCellsOf(grid: TableGrid, rect: CellRect | null): VisibleCell[] {
  if (!rect) return [];
  const all = tableCells(grid);
  const out: VisibleCell[] = [];
  for (let r = rect.row; r < rect.row + rect.rows; r++)
    for (let c = rect.column; c < rect.column + rect.columns; c++) {
      if (isPhantom(grid, r, c)) continue;
      out.push({ row: r, column: c, content: all[r]?.[c] ?? [] });
    }
  return out;
}

export function markSharedIn(grid: TableGrid, rect: CellRect | null, mark: ToggleableMark): boolean {
  const touched = selectedVisibleCellsOf(grid, rect).filter((cell) => inlinePlainText(cell.content));
  return touched.length > 0 && touched.every((cell) => rangeHasMark(cell.content, 0, inlinePlainText(cell.content).length, mark));
}

export function selectedColorIn(grid: TableGrid, rect: CellRect | null): ContentColor | undefined {
  const touched = selectedVisibleCellsOf(grid, rect).filter((cell) => inlinePlainText(cell.content));
  if (!touched.length) return undefined;
  const shared = rangeColor(touched[0].content, 0, inlinePlainText(touched[0].content).length);
  return touched.every((cell) => rangeColor(cell.content, 0, inlinePlainText(cell.content).length) === shared) ? shared : undefined;
}

export function selectedFillIn(grid: TableGrid, rect: CellRect | null): ContentColor | undefined {
  const touched = selectedVisibleCellsOf(grid, rect);
  if (!touched.length) return undefined;
  const shared = colorOf(grid, touched[0].row, touched[0].column);
  return shared && touched.every((cell) => colorOf(grid, cell.row, cell.column) === shared) ? `${shared}_background` : undefined;
}

export function selectionAlignIn(grid: TableGrid, rect: CellRect | null): CellAlign {
  const touched = selectedVisibleCellsOf(grid, rect);
  if (!touched.length) return {};
  const first = alignOf(grid, touched[0].row, touched[0].column);
  return touched.every((cell) => {
    const a = alignOf(grid, cell.row, cell.column);
    return a.h === first.h && a.v === first.v;
  }) ? first : {};
}

export function selectionOpsIn(grid: TableGrid, rect: CellRect | null): { mergeable: boolean; splittable: boolean } {
  if (!rect) return { mergeable: false, splittable: false };
  const touched = grid.spans.some((span) => {
    const anchor = grid.rows.findIndex((row) => row.id === span.row);
    const column = grid.columns.findIndex((item) => item.id === span.column);
    if (anchor < 0 || column < 0) return false;
    return anchor < rect.row + rect.rows && rect.row < anchor + span.rows
      && column < rect.column + rect.columns && rect.column < column + span.columns;
  });
  return { mergeable: rect.rows * rect.columns > 1, splittable: touched };
}

export function toggleMarkWrites(grid: TableGrid, rect: CellRect | null, mark: ToggleableMark): TableWrite[] {
  const touched = selectedVisibleCellsOf(grid, rect).filter((cell) => inlinePlainText(cell.content).length);
  if (!touched.length) return [];
  const on = !touched.every((cell) => rangeHasMark(cell.content, 0, inlinePlainText(cell.content).length, mark));
  const byRow = new Map<number, Record<string, InlineContent>>();
  for (const cell of touched) {
    const columnId = grid.columns[cell.column].id;
    const rowCells = byRow.get(cell.row) ?? { ...grid.rows[cell.row].cells };
    rowCells[columnId] = applyMarkToRange(cell.content, 0, inlinePlainText(cell.content).length, mark, on || undefined);
    byRow.set(cell.row, rowCells);
  }
  return [...byRow.entries()].map(([r, cells]) => ({
    kind: "row" as const, rowId: grid.rows[r].id, row: { order: grid.rows[r].order, cells },
  }));
}

export function colorWrites(
  grid: TableGrid,
  rect: CellRect | null,
  color: ContentColor | undefined,
  where: "text" | "background" = "text",
): Array<TableWrite | null> {
  if (where === "background") {
    if (!rect) return [];
    return setColors(grid, rect, color?.endsWith("_background") ? color.slice(0, -"_background".length) as CellColor : undefined);
  }
  const touched = selectedVisibleCellsOf(grid, rect);
  const byRow = new Map<number, Record<string, InlineContent>>();
  for (const cell of touched) {
    if (!inlinePlainText(cell.content)) continue;
    const columnId = grid.columns[cell.column].id;
    const rowCells = byRow.get(cell.row) ?? { ...grid.rows[cell.row].cells };
    rowCells[columnId] = applyMarkToRange(cell.content, 0, inlinePlainText(cell.content).length, "color", color);
    byRow.set(cell.row, rowCells);
  }
  return [...byRow.entries()].map(([r, cells]) => ({
    kind: "row" as const, rowId: grid.rows[r].id, row: { order: grid.rows[r].order, cells },
  }));
}

export function buildCopyHtml(grid: TableGrid, range: CellRange, copied: InlineContent[][]): string {
  const rect = expandRectForSpans(grid, rectOfRange(range));
  const alignMatrix = copied.map((row, r) => row.map((_, c) => {
    const covered = spanCovering(grid, rect.row + r, rect.column + c);
    return alignOf(grid, covered?.rect.row ?? rect.row + r, covered?.rect.column ?? rect.column + c);
  }));
  const fillMatrix = copied.map((row, r) => row.map((_, c) => {
    const covered = spanCovering(grid, rect.row + r, rect.column + c);
    return colorOf(grid, covered?.rect.row ?? rect.row + r, covered?.rect.column ?? rect.column + c);
  }));
  return `<meta charset="utf-8">${tableToHtml(copied, false, spansInRect(grid, rect), alignMatrix, fillMatrix, { styled: true, formatInline: inlineToRichHtml })}`;
}

export function buildPasteWrites(grid: TableGrid, at: CellAt, pasted: ReadGrid): TableWrite[] {
  const laid = pasteCells(grid, at.row, at.column, pasted.rows, newTableId, pasted.spans);
  if (Object.keys(pasted.aligns).length) {
    const aligns = { ...laid.grid.aligns };
    for (const [key, align] of Object.entries(pasted.aligns)) {
      const [r, c] = key.split(":").map(Number);
      const covered = spanCovering(laid.grid, at.row + r, at.column + c);
      const trow = laid.grid.rows[covered?.rect.row ?? at.row + r];
      const tcol = laid.grid.columns[covered?.rect.column ?? at.column + c];
      if (trow && tcol) aligns[`${trow.id}:${tcol.id}`] = align;
    }
    laid.writes.push({ kind: "aligns", aligns });
  }
  if (Object.keys(pasted.colors).length) {
    const colors = { ...laid.grid.colors };
    for (const [key, color] of Object.entries(pasted.colors)) {
      const [r, c] = key.split(":").map(Number);
      const covered = spanCovering(laid.grid, at.row + r, at.column + c);
      const trow = laid.grid.rows[covered?.rect.row ?? at.row + r];
      const tcol = laid.grid.columns[covered?.rect.column ?? at.column + c];
      if (trow && tcol) colors[`${trow.id}:${tcol.id}`] = color;
    }
    laid.writes.push({ kind: "colors", colors });
  }
  return laid.writes;
}
