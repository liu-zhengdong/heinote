/* A simple table — Notion's: a grid of cells holding words, standing in a
   page like any paragraph (a `table` block, its grid in `Block.table`), not
   a database.

   Rows are kept by id (`rows[rowId] = { order, cells }`), so a row is written
   on its own — `pages/<page>/block_tree/by_id/<table>/table/rows/<row>`, a path
   the log takes — and two people typing in two rows both keep their words,
   as with two paragraphs. The columns are one list (ids and widths, in
   order); a cell is kept under its column's id, so moving or deleting a
   column writes the list alone and touches no row. */

import { inlinePlainText, normalizeInlineContent } from "./inline-content";
import {
  expandRectForSpans,
  fitColumnWidths,
  isCellColor,
  isPhantom,
  MAX_TABLE_COLUMNS,
  MAX_TABLE_ROWS,
  normalizeCell,
  normalizeWidth,
  rectsOverlap,
  ROW_ORDER_STEP,
  spanRect,
  tableCells,
  type CellAlign,
  type CellColor,
  type CellRect,
  type GridRow,
  type TableGrid,
  type TableSpan,
} from "./simple-table-model";
import type { InlineContent, SimpleTable, TableColumn, TableRow } from "./types";

export {
  alignOf,
  CELL_FILLS,
  colorOf,
  expandRectForSpans,
  fillNameOfHex,
  fitColumnWidths,
  hasSqueezedColumns,
  isCellColor,
  isPhantom,
  MAX_TABLE_COLUMNS,
  MAX_TABLE_ROWS,
  measureTableColumns,
  newSimpleTable,
  normalizeCell,
  normalizeRow,
  normalizeSimpleTable,
  resolvedTableWidths,
  ROW_ORDER_STEP,
  spanAnchorAt,
  spanCovering,
  spanRect,
  spansInRect,
  storedTable,
  TABLE_BYTE_BUDGET,
  TABLE_COLUMN_WIDTH,
  TABLE_PAGE_WIDTH,
  tableBytes,
  tableCells,
  tableFromCells,
  tableGrid,
  type CellAlign,
  type CellColor,
  type CellRect,
  type GridRow,
  type TableColumnMetrics,
  type TableGrid,
  type TableSpan,
} from "./simple-table-model";

export {
  isMarkdownTableStart,
  markdownCell,
  markdownTableLines,
  tabbedRows,
  tableToHtml,
  tableToMarkdown,
  tableToTabs,
  type TableHtmlOptions,
} from "./simple-table-io";

/* ── Changes, as the writes that make them ────────────────────────────── */

/** One write to a table: a row set or taken out, the column list, the span
 *  list, or a header switched. Each has a path of its own, so each merges
 *  on its own. */
export type TableWrite =
  | { kind: "row"; rowId: string; row: TableRow | null }
  | { kind: "columns"; columns: TableColumn[] }
  | { kind: "spans"; spans: TableSpan[] }
  | { kind: "aligns"; aligns: Record<string, CellAlign> }
  | { kind: "colors"; colors: Record<string, CellColor> }
  | { kind: "header"; which: "header_row" | "header_column"; on: boolean };

/** The table after `writes` — to measure it, or to draw it at once. */
export function applyTableWrites(table: SimpleTable, writes: readonly TableWrite[]): SimpleTable {
  const next: SimpleTable = { ...table, columns: [...table.columns], rows: { ...table.rows } };
  for (const write of writes) {
    if (write.kind === "columns") next.columns = write.columns;
    else if (write.kind === "spans") {
      if (write.spans.length) next.spans = write.spans;
      else delete next.spans;
    } else if (write.kind === "aligns") {
      if (Object.keys(write.aligns).length) next.aligns = { ...write.aligns } as SimpleTable["aligns"];
      else delete next.aligns;
    } else if (write.kind === "colors") {
      if (Object.keys(write.colors).length) next.colors = { ...write.colors } as SimpleTable["colors"];
      else delete next.colors;
    } else if (write.kind === "header") {
      if (write.on) next[write.which] = true;
      else delete next[write.which];
    } else if (write.row) next.rows[write.rowId] = write.row;
    else delete next.rows[write.rowId];
  }
  return next;
}

/** A row as written: only the cells of columns the table has (10), and no
 *  empty ones. */
function rowValue(grid: TableGrid, row: GridRow, cells: Record<string, InlineContent> = row.cells): TableRow {
  const kept: Record<string, InlineContent> = {};
  for (const column of grid.columns) {
    const content = cells[column.id];
    if (content?.length) kept[column.id] = content;
  }
  return { order: row.order, cells: kept };
}

/** Fill (or clear) the background of every cell a rectangle covers —
 *  phantoms keep their anchor's fill. One `colors` write carries the whole
 *  map, last-write-wins like `aligns`. */
export function setColors(grid: TableGrid, rect: CellRect, color: CellColor | undefined): TableWrite[] {
  const next = { ...grid.colors };
  for (let r = rect.row; r < rect.row + rect.rows; r++)
    for (let c = rect.column; c < rect.column + rect.columns; c++) {
      const row = grid.rows[r], column = grid.columns[c];
      if (!row || !column || isPhantom(grid, r, c)) continue;
      const key = `${row.id}:${column.id}`;
      if (isCellColor(color)) next[key] = color;
      else delete next[key];
    }
  if (JSON.stringify(next) === JSON.stringify(grid.colors)) return [];
  return [{ kind: "colors", colors: next }];
}

/** Set (or clear) the alignment of every cell a rectangle covers —
 *  phantoms keep their anchor's alignment. One `aligns` write carries the
 *  whole map, last-write-wins like `spans`/`columns`. */
export function setAligns(grid: TableGrid, rect: CellRect, align: CellAlign): TableWrite[] {
  const next = { ...grid.aligns };
  for (let r = rect.row; r < rect.row + rect.rows; r++)
    for (let c = rect.column; c < rect.column + rect.columns; c++) {
      const row = grid.rows[r], column = grid.columns[c];
      if (!row || !column || isPhantom(grid, r, c)) continue;
      const key = `${row.id}:${column.id}`;
      if (align.h || align.v) next[key] = { ...(align.h ? { h: align.h } : {}), ...(align.v ? { v: align.v } : {}) };
      else delete next[key];
    }
  if (JSON.stringify(next) === JSON.stringify(grid.aligns)) return [];
  return [{ kind: "aligns", aligns: next }];
}

/** Words of several cells poured into one — each cell's words stay their
 *  own line so a merged cell reads like the cells it swallowed. */
function mergeCellContent(cells: readonly InlineContent[]): InlineContent {
  const parts = cells.filter((cell) => inlinePlainText(cell).trim().length);
  if (!parts.length) return [];
  return normalizeInlineContent(parts.flatMap((cell, index) => {
    const runs = structuredClone(cell);
    if (index > 0 && runs.length) runs[0] = { ...runs[0], text: "\n" + runs[0].text };
    return runs;
  }));
}

/** Merge a rectangle of cells into one: the top-left cell becomes the
 *  anchor and inherits every cell's words (row by row, joined as lines);
 *  spans inside let go, the covered cells clear. The span itself is a
 *  single `spans` write. */
export function mergeCells(grid: TableGrid, rect: CellRect): TableWrite[] {
  const target = expandRectForSpans(grid, rect);
  if (target.rows * target.columns < 2) return [];
  const cells = tableCells(grid);
  const kept: TableSpan[] = grid.spans.filter((span) => {
    const sr = spanRect(grid, span);
    return !sr || !rectsOverlap(sr, target);
  });
  const parts: InlineContent[] = [];
  for (let r = target.row; r < target.row + target.rows; r++)
    for (let c = target.column; c < target.column + target.columns; c++) {
      const content = cells[r]?.[c] ?? [];
      if (content.length) parts.push(content);
    }
  const anchorColumnId = grid.columns[target.column].id;
  const writes: TableWrite[] = [];
  for (let r = target.row; r < target.row + target.rows; r++) {
    const row = grid.rows[r];
    const next = { ...row.cells };
    for (let c = target.column; c < target.column + target.columns; c++)
      delete next[grid.columns[c].id];
    if (r === target.row) next[anchorColumnId] = mergeCellContent(parts);
    const written = rowValue(grid, row, next);
    if (JSON.stringify(written.cells) !== JSON.stringify(rowValue(grid, row).cells))
      writes.push({ kind: "row", rowId: row.id, row: written });
  }
  kept.push({ row: grid.rows[target.row].id, column: anchorColumnId, rows: target.rows, columns: target.columns });
  writes.push({ kind: "spans", spans: kept });
  return writes;
}

/** Split: every span covering the rectangle lets go — the anchor keeps its
 *  words, the freed cells come back empty. No content is dealt back out. */
export function splitCells(grid: TableGrid, rect: CellRect): TableWrite[] {
  const kept = grid.spans.filter((span) => {
    const sr = spanRect(grid, span);
    return !sr || !rectsOverlap(sr, rect);
  });
  return kept.length === grid.spans.length ? [] : [{ kind: "spans", spans: kept }];
}

function spansAfterInsert(grid: TableGrid, axis: "row" | "column", at: number): TableSpan[] {
  let changed = false;
  const next = grid.spans.map((span) => {
    const rect = spanRect(grid, span);
    if (!rect) return span;
    const start = axis === "row" ? rect.row : rect.column;
    const size = axis === "row" ? rect.rows : rect.columns;
    if (at > start && at < start + size) {
      changed = true;
      return axis === "row" ? { ...span, rows: span.rows + 1 } : { ...span, columns: span.columns + 1 };
    }
    return span;
  });
  return changed ? next : grid.spans;
}

function spansAfterDelete(grid: TableGrid, axis: "row" | "column", at: number): TableSpan[] {
  let changed = false;
  const next: TableSpan[] = [];
  for (const span of grid.spans) {
    const rect = spanRect(grid, span);
    if (!rect) continue;
    const start = axis === "row" ? rect.row : rect.column;
    const size = axis === "row" ? rect.rows : rect.columns;
    if (at === start) { changed = true; continue; }
    if (at > start && at < start + size) {
      changed = true;
      next.push(axis === "row" ? { ...span, rows: span.rows - 1 } : { ...span, columns: span.columns - 1 });
    } else next.push(span);
  }
  return changed ? next : grid.spans;
}

function spansWrite(grid: TableGrid, spans: TableSpan[]): TableWrite | null {
  return spans === grid.spans ? null : { kind: "spans", spans };
}

export function writeCell(grid: TableGrid, rowId: string, columnId: string, content: InlineContent): TableWrite | null {
  const row = grid.rows.find((item) => item.id === rowId);
  if (!row) return null;
  return { kind: "row", rowId, row: rowValue(grid, row, { ...row.cells, [columnId]: normalizeCell(content) }) };
}

/** Where a row goes to stand before the row at `index` (or last). */
function orderAt(grid: TableGrid, index: number): number {
  const before = grid.rows[index - 1];
  const after = grid.rows[index];
  if (before && after) return before.order + (after.order - before.order) / 2;
  if (after) return after.order - ROW_ORDER_STEP;
  return (before?.order ?? 0) + ROW_ORDER_STEP;
}

export function insertRow(grid: TableGrid, index: number, rowId: string, cells: Record<string, InlineContent> = {}): TableWrite[] {
  if (grid.rows.length >= MAX_TABLE_ROWS) return [];
  const at = Math.max(0, Math.min(grid.rows.length, index));
  const writes: TableWrite[] = [{ kind: "row", rowId, row: rowValue(grid, { id: rowId, order: orderAt(grid, at), cells }) }];
  const spans = spansWrite(grid, spansAfterInsert(grid, "row", at));
  if (spans) writes.push(spans);
  return writes;
}

export function deleteRow(grid: TableGrid, rowId: string): TableWrite[] {
  const at = grid.rows.findIndex((row) => row.id === rowId);
  if (grid.rows.length <= 1 || at < 0) return [];
  const writes: TableWrite[] = [{ kind: "row", rowId, row: null }];
  const spans = spansWrite(grid, spansAfterDelete(grid, "row", at));
  if (spans) writes.push(spans);
  return writes;
}

/** The row with `rowId` moved to stand before the row at `index` of the rows
 *  as they are (the moved one counted), or last. */
export function moveRow(grid: TableGrid, rowId: string, index: number): TableWrite | null {
  const from = grid.rows.findIndex((row) => row.id === rowId);
  if (from < 0 || index === from || index === from + 1) return null;
  const rest = { ...grid, rows: grid.rows.filter((row) => row.id !== rowId) };
  const at = index > from ? index - 1 : index;
  return { kind: "row", rowId, row: rowValue(grid, { ...grid.rows[from], order: orderAt(rest, at) }) };
}

export function duplicateRow(grid: TableGrid, rowId: string, copyId: string): TableWrite[] {
  const from = grid.rows.findIndex((row) => row.id === rowId);
  if (from < 0) return [];
  return insertRow(grid, from + 1, copyId, structuredClone(grid.rows[from].cells));
}

export function clearRows(grid: TableGrid, rowIds: readonly string[], columnIds?: readonly string[]): TableWrite[] {
  const clearing = new Set(columnIds ?? grid.columns.map((column) => column.id));
  return grid.rows
    .filter((row) => rowIds.includes(row.id) && Object.keys(row.cells).some((id) => clearing.has(id)))
    .map((row) => ({
      kind: "row" as const,
      rowId: row.id,
      row: rowValue(grid, row, Object.fromEntries(Object.entries(row.cells).filter(([id]) => !clearing.has(id)))),
    }));
}

export function insertColumn(grid: TableGrid, index: number, columnId: string): TableWrite[] {
  if (grid.columns.length >= MAX_TABLE_COLUMNS) return [];
  const at = Math.max(0, Math.min(grid.columns.length, index));
  const columns = [...grid.columns];
  columns.splice(at, 0, { id: columnId });
  const writes: TableWrite[] = [{ kind: "columns", columns }];
  const spans = spansWrite(grid, spansAfterInsert(grid, "column", at));
  if (spans) writes.push(spans);
  return writes;
}

export function deleteColumn(grid: TableGrid, columnId: string): TableWrite[] {
  const at = grid.columns.findIndex((column) => column.id === columnId);
  if (grid.columns.length <= 1 || at < 0) return [];
  const writes: TableWrite[] = [{ kind: "columns", columns: grid.columns.filter((column) => column.id !== columnId) }];
  const spans = spansWrite(grid, spansAfterDelete(grid, "column", at));
  if (spans) writes.push(spans);
  return writes;
}

/** The column with `columnId` moved to stand before the column at `index`
 *  (the moved one counted), or last. */
export function moveColumn(grid: TableGrid, columnId: string, index: number): TableWrite | null {
  const from = grid.columns.findIndex((column) => column.id === columnId);
  if (from < 0 || index === from || index === from + 1) return null;
  const columns = [...grid.columns];
  const [moving] = columns.splice(from, 1);
  columns.splice(index > from ? index - 1 : index, 0, moving);
  return { kind: "columns", columns };
}

/** A copy of a column beside it: the list, and every row holding words in it. */
export function duplicateColumn(grid: TableGrid, columnId: string, copyId: string): TableWrite[] {
  const from = grid.columns.findIndex((column) => column.id === columnId);
  if (from < 0 || grid.columns.length >= MAX_TABLE_COLUMNS) return [];
  const columns = [...grid.columns];
  columns.splice(from + 1, 0, { ...grid.columns[from], id: copyId });
  const wider = { ...grid, columns };
  const writes: TableWrite[] = [
    { kind: "columns", columns },
    ...grid.rows
      .filter((row) => row.cells[columnId]?.length)
      .map((row) => ({ kind: "row" as const, rowId: row.id, row: rowValue(wider, row, { ...row.cells, [copyId]: structuredClone(row.cells[columnId]) }) })),
  ];
  const spans = spansWrite(grid, spansAfterInsert(grid, "column", from + 1));
  if (spans) writes.push(spans);
  return writes;
}

export function setColumnWidth(grid: TableGrid, columnId: string, width: number | undefined): TableWrite | null {
  const kept = width === undefined ? undefined : normalizeWidth(width);
  if (!grid.columns.some((column) => column.id === columnId)) return null;
  return {
    kind: "columns",
    columns: grid.columns.map((column) => {
      if (column.id !== columnId) return column;
      const { width: _old, ...rest } = column;
      return kept === undefined ? rest : { ...rest, width: kept };
    }),
  };
}

/** Recompute content-aware readable widths for every column in an existing
 *  table. Returns `null` when every column already matches its fitted width. */
export function fitTableColumns(grid: TableGrid): TableWrite | null {
  const fitted = fitColumnWidths(tableCells(grid), grid.columns.length, { headerRow: grid.header_row });
  let changed = false;
  const columns = grid.columns.map((column, index) => {
    const nextWidth = fitted[index];
    if (column.width !== nextWidth) changed = true;
    return { ...column, width: nextWidth };
  });
  return changed ? { kind: "columns", columns } : null;
}

/** Words pasted into the table from a cell: a grid of them laid over the
 *  cells from `rowIndex`, `columnIndex` on, the table growing rows and
 *  columns for what does not fit — as far as it may. A span sitting where
 *  the paste lands lets go (a spreadsheet does the same); `spans` are cell
 *  rects the pasted grid itself brings — merged cells copied from an HTML
 *  table — and they land only when their whole rectangle fits the paste. */
export function pasteCells(
  grid: TableGrid,
  rowIndex: number,
  columnIndex: number,
  cells: readonly (readonly InlineContent[])[],
  id: (kind: "column" | "row") => string,
  spans: readonly CellRect[] = [],
): { writes: TableWrite[]; clipped: boolean; grid: TableGrid } {
  const writes: TableWrite[] = [];
  let clipped = false;
  const wanted = columnIndex + Math.max(0, ...cells.map((row) => row.length));
  const columns = [...grid.columns];
  while (columns.length < wanted && columns.length < MAX_TABLE_COLUMNS) columns.push({ id: id("column") });
  if (columns.length < wanted) clipped = true;
  if (columns.length !== grid.columns.length) writes.push({ kind: "columns", columns });
  const wide: TableGrid = { ...grid, columns };
  const rows = [...grid.rows];
  cells.forEach((line, offset) => {
    const at = rowIndex + offset;
    let row = rows[at];
    if (!row) {
      if (rows.length >= MAX_TABLE_ROWS) {
        clipped = true;
        return;
      }
      row = { id: id("row"), order: (rows.at(-1)?.order ?? 0) + ROW_ORDER_STEP, cells: {} };
      rows.push(row);
    }
    const next = { ...row.cells };
    line.forEach((content, index) => {
      const column = columns[columnIndex + index];
      if (column) next[column.id] = normalizeCell(content);
    });
    writes.push({ kind: "row", rowId: row.id, row: rowValue(wide, row, next) });
  });
  const target: CellRect = {
    row: rowIndex,
    column: columnIndex,
    rows: Math.min(cells.length, grid.rows.length - rowIndex),
    columns: Math.min(Math.max(0, ...cells.map((row) => row.length)), grid.columns.length - columnIndex),
  };
  const nextSpans = grid.spans.filter((span) => {
    const sr = spanRect(grid, span);
    return !sr || !rectsOverlap(sr, target);
  });
  const newRowIds = rows.map((row) => row.id);
  const wideGrid: TableGrid = { ...wide, rows, spans: nextSpans };
  for (const span of spans) {
    const r = rowIndex + span.row;
    const c = columnIndex + span.column;
    if (span.rows * span.columns < 2) continue;
    if (r < 0 || c < 0 || r + span.rows > newRowIds.length || c + span.columns > columns.length) continue;
    const rect: CellRect = { row: r, column: c, rows: span.rows, columns: span.columns };
    if (nextSpans.some((existing) => { const sr = spanRect(wideGrid, existing); return sr && rectsOverlap(sr, rect); })) continue;
    nextSpans.push({ row: newRowIds[r], column: columns[c].id, rows: span.rows, columns: span.columns });
    wideGrid.spans = nextSpans;
  }
  const spansWriteOut = JSON.stringify(nextSpans) === JSON.stringify(grid.spans) ? null : { kind: "spans" as const, spans: nextSpans };
  if (spansWriteOut) writes.push(spansWriteOut);
  const nextGrid: TableGrid = {
    ...wide,
    rows: rows.map((row) => {
      const write = writes.find((w) => w.kind === "row" && w.rowId === row.id);
      return write && write.kind === "row" && write.row ? { ...row, ...write.row } : row;
    }),
    spans: nextSpans,
  };
  return { writes, clipped, grid: nextGrid };
}
