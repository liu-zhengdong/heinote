/* A simple table — Notion's: a grid of cells holding words, standing in a
   page like any paragraph (a `table` block, its grid in `Block.table`), not
   a database.

   Rows are kept by id (`rows[rowId] = { order, cells }`), so a row is written
   on its own — `pages/<page>/block_tree/by_id/<table>/table/rows/<row>`, a path
   the log takes — and two people typing in two rows both keep their words,
   as with two paragraphs. The columns are one list (ids and widths, in
   order); a cell is kept under its column's id, so moving or deleting a
   column writes the list alone and touches no row.

   Every way reading one can go wrong — a table was written by whichever
   member's client wrote it last, so none of it is trusted:
   1. Not an object, or no usable column: one empty column and one empty row
      — a table is never drawn with nothing to click into.
   2. A column id that is not a plain key (letters, digits, _ and -, at most
      64, and not an object's own machinery: __proto__, prototype,
      constructor) or is repeated: dropped. Two columns sharing an id would
      share every cell; a cell kept under __proto__ would rewrite the row.
   3. A width that is not a finite number is unset; one outside 48–1200 px is
      held inside it.
   4. A row id that is not a plain key (as 2): dropped. A row whose order is
      not a finite number goes after the rest.
   5. Rows at the same order — two people adding one at the same place —
      stand in id order, the same for everyone.
   6. A cell reads as words: marks and http(s) or #page links, never a
      mention; a cell that is not a list of runs is empty. A cell kept for a
      column the table no longer has is not drawn (a row written while
      someone else deleted that column).
   7. More than MAX_TABLE_COLUMNS columns or MAX_TABLE_ROWS rows: the first
      that many are read.
   8. header_row and header_column are on only when stored as true.
   9. A span — a cell merged over others — names its anchor cell by row and
      column id and counts the rows and columns it covers. One spanning
      nothing (1×1), one reaching past the grid, one overlapping another,
      or one whose anchor another covers is not read. The cells a span
      covers but does not name — its phantom cells — are not drawn.
   And writing:
   9. A change that would take the table past TABLE_BYTE_BUDGET is refused,
      the reader told: a record too large to save would fail at saving.
   10. Deleting a column writes the column list alone, so ⌘Z brings it back
       with its cells; a row written later keeps only the columns it has.
   11. The span list is one field (`table/spans`), as the columns' list is:
       two people merging different cells at once keep the later list — as
       two reordering columns would. Inserting a row or column inside a
       span grows it; deleting one inside shrinks it; deleting the row or
       column its anchor stands on lets it go entirely.
   12. Alignments and cell fills are maps keyed `rowId:columnId`: a key
       naming a row or column the table does not have, or a value outside
       the known ones, is dropped. */

import { COLOR_NAMES } from "../../schema";
import { inlinePlainText, inlineToHtml, normalizeInlineContent } from "./inline-content";
import type { InlineContent, SimpleTable, TableColumn, TableRow } from "./types";

export const MAX_TABLE_COLUMNS = 20;
export const MAX_TABLE_ROWS = 200;
/** Well inside the platform's 128 KiB per record, with room for its stamps. */
export const TABLE_BYTE_BUDGET = 96 * 1024;
export const TABLE_COLUMN_WIDTH = { min: 48, max: 1200, fallback: 120 } as const;
/** The page's text column (`--column`): a table made from words — imported,
 *  pasted — spreads its columns across it rather than every column taking
 *  the fallback, as Notion's do. */
export const TABLE_PAGE_WIDTH = 708;
export const ROW_ORDER_STEP = 1024;

const KEY_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const MACHINERY = new Set(["__proto__", "prototype", "constructor"]);

/** A key a column or a row may be kept under (2, 4). */
function plainKey(value: unknown): value is string {
  return typeof value === "string" && KEY_PATTERN.test(value) && !MACHINERY.has(value);
}

/** A table's rows in order, each with its id. */
export interface GridRow {
  id: string;
  order: number;
  cells: Record<string, InlineContent>;
}

/** A cell merged over others: the anchor cell (named by row and column id)
 *  covers `rows` x `columns` cells; the covered ones draw nothing. */
export interface TableSpan {
  row: string;
  column: string;
  rows: number;
  columns: number;
}

/** A table as it is drawn: its columns in order, its rows in order, its
 *  headers, its merged cells and its cell alignment map. */
export interface TableGrid {
  columns: TableColumn[];
  rows: GridRow[];
  header_row: boolean;
  header_column: boolean;
  spans: TableSpan[];
  /** Alignment per cell: key `rowId:columnId` → horizontal + vertical.
   *  Not present = the table's default (left/top). */
  aligns: Record<string, CellAlign>;
  /** Background fill per cell: key `rowId:columnId` → a colour name.
   *  Not present = no fill. A phantom cell paints its anchor's, as it
   *  paints its words. */
  colors: Record<string, CellColor>;
}

/** A fill a whole cell may wear: one of the colour names the text colours
 *  draw from. */
export type CellColor = (typeof COLOR_NAMES)[number];

/** Whether the string names a cell fill. */
export function isCellColor(value: unknown): value is CellColor {
  return typeof value === "string" && (COLOR_NAMES as readonly string[]).includes(value);
}

/** The fills as hex for the outside world — a copied table keeps its
 *  colours in a spreadsheet's paste, which reads `bgcolor` and inline
 *  styles, never `data-color`. The light theme's values: the palette the
 *  names were picked from, legible under any reader's default ink. */
export const CELL_FILLS: Record<CellColor, string> = {
  gray: "#f1f1ef",
  brown: "#f4eeee",
  orange: "#fbecdd",
  yellow: "#fbf3db",
  green: "#edf3ec",
  blue: "#e7f3f8",
  purple: "#f4f0f7",
  pink: "#f9eef3",
  red: "#fdebec",
};

/** The fill a pasted hex or rgb() colour is ours, if it is — anything else
 *  is a colour we do not carry. */
export function fillNameOfHex(value: unknown): CellColor | undefined {
  if (typeof value !== "string") return undefined;
  let hex: string | null = null;
  const asHex = /^#([0-9a-f]{6})$/i.exec(value.trim());
  if (asHex) hex = `#${asHex[1].toLowerCase()}`;
  else {
    const asRgb = /^rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/i.exec(value.trim());
    if (asRgb) hex = `#${asRgb.slice(1, 4).map((n) => Math.max(0, Math.min(255, Number(n))).toString(16).padStart(2, "0")).join("")}`;
  }
  if (!hex) return undefined;
  return (Object.entries(CELL_FILLS) as [CellColor, string][]).find(([, painted]) => painted === hex)?.[0];
}

/** Where a cell's words stand: h across the cell, v down the cell. */
export interface CellAlign {
  h?: "left" | "center" | "right";
  v?: "top" | "middle" | "bottom";
}

const ALIGN_H = new Set(["left", "center", "right"]);
const ALIGN_V = new Set(["top", "middle", "bottom"]);

/** Alignments as stored, kept to the sane ones: real row/column ids and
 *  known values (10). */
function normalizeAligns(value: unknown, grid: TableGrid): Record<string, CellAlign> {
  const out: Record<string, CellAlign> = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return out;
  const rowIds = new Set(grid.rows.map((row) => row.id));
  const columnIds = new Set(grid.columns.map((column) => column.id));
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    const [rowId, columnId] = key.split(":");
    if (!rowIds.has(rowId) || !columnIds.has(columnId) || !raw || typeof raw !== "object") continue;
    const { h, v } = raw as Record<string, unknown>;
    const align: CellAlign = {};
    if (typeof h === "string" && ALIGN_H.has(h)) align.h = h as CellAlign["h"];
    if (typeof v === "string" && ALIGN_V.has(v)) align.v = v as CellAlign["v"];
    if (align.h || align.v) out[key] = align;
  }
  return out;
}

/** A cell's alignment — the table default when it sets nothing. */
export function alignOf(grid: TableGrid, rowIndex: number, columnIndex: number): CellAlign {
  const row = grid.rows[rowIndex];
  const column = grid.columns[columnIndex];
  if (!row || !column) return {};
  return grid.aligns[`${row.id}:${column.id}`] ?? {};
}

/** Cell fills as stored, kept to the sane ones: real row/column ids and a
 *  colour the table draws. */
function normalizeColors(value: unknown, grid: TableGrid): Record<string, CellColor> {
  const out: Record<string, CellColor> = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return out;
  const rowIds = new Set(grid.rows.map((row) => row.id));
  const columnIds = new Set(grid.columns.map((column) => column.id));
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    const [rowId, columnId] = key.split(":");
    if (!rowIds.has(rowId) || !columnIds.has(columnId)) continue;
    if (isCellColor(raw)) out[key] = raw;
  }
  return out;
}

/** A cell's fill — none when it sets nothing. */
export function colorOf(grid: TableGrid, rowIndex: number, columnIndex: number): CellColor | undefined {
  const row = grid.rows[rowIndex];
  const column = grid.columns[columnIndex];
  if (!row || !column) return undefined;
  return grid.colors[`${row.id}:${column.id}`];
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

/** A rectangle of cells: top-left index + how many rows/columns it covers. */
export interface CellRect {
  row: number;
  column: number;
  rows: number;
  columns: number;
}

/** A cell's words: marks and safe links, never a mention (6). */
export function normalizeCell(value: unknown): InlineContent {
  return normalizeInlineContent(value).filter((run) => !run.mention);
}

function normalizeWidth(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return Math.round(Math.min(TABLE_COLUMN_WIDTH.max, Math.max(TABLE_COLUMN_WIDTH.min, value)));
}

function normalizeColumns(value: unknown): TableColumn[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const columns: TableColumn[] = [];
  for (const candidate of value) {
    if (!candidate || typeof candidate !== "object") continue;
    const { id, width } = candidate as Record<string, unknown>;
    if (!plainKey(id) || seen.has(id)) continue;
    seen.add(id);
    const kept = normalizeWidth(width);
    columns.push({ id, ...(kept === undefined ? {} : { width: kept }) });
    if (columns.length === MAX_TABLE_COLUMNS) break;
  }
  return columns;
}

/* A row read once is the same object until it is written again — a write
   replaces only the row it touches — so the cells of every row but the one
   being typed in keep their identity from one keystroke to the next, and
   their fields are not drawn again. */
const rowsRead = new WeakMap<object, TableRow>();

/** One row as stored, or null when it is none (4, 6). */
export function normalizeRow(value: unknown): TableRow | null {
  if (!value || typeof value !== "object") return null;
  const cached = rowsRead.get(value);
  if (cached) return cached;
  const read = readRow(value);
  rowsRead.set(value, read);
  return read;
}

function readRow(value: object): TableRow {
  const { order, cells } = value as Record<string, unknown>;
  const kept: Record<string, InlineContent> = {};
  if (cells && typeof cells === "object" && !Array.isArray(cells)) {
    for (const [columnId, cell] of Object.entries(cells as Record<string, unknown>)) {
      if (!plainKey(columnId)) continue;
      const content = normalizeCell(cell);
      if (content.length) kept[columnId] = content;
    }
  }
  return { order: typeof order === "number" && Number.isFinite(order) ? order : Number.POSITIVE_INFINITY, cells: kept };
}

const byOrder = (left: GridRow, right: GridRow) => (
  left.order - right.order || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
);

/** A table as drawn, from whatever is stored (1–8). */
export function tableGrid(value: unknown): TableGrid {
  const candidate = value && typeof value === "object" ? value as Record<string, unknown> : {};
  let columns = normalizeColumns(candidate.columns);
  const rows: GridRow[] = [];
  const stored = candidate.rows && typeof candidate.rows === "object" && !Array.isArray(candidate.rows)
    ? candidate.rows as Record<string, unknown>
    : {};
  for (const [id, raw] of Object.entries(stored)) {
    if (!plainKey(id)) continue;
    const row = normalizeRow(raw);
    if (row) rows.push({ id, ...row });
  }
  rows.sort(byOrder);
  // Orders that are not numbers were put last; they read as the next ones.
  let last = 0;
  for (const row of rows) {
    if (row.order === Number.POSITIVE_INFINITY) row.order = last + ROW_ORDER_STEP;
    last = row.order;
  }
  if (!columns.length) columns = [{ id: "column" }];
  const kept = rows.slice(0, MAX_TABLE_ROWS);
  const grid: TableGrid = {
    columns,
    rows: kept.length ? kept : [{ id: "row", order: ROW_ORDER_STEP, cells: {} }],
    header_row: candidate.header_row === true,
    header_column: candidate.header_column === true,
    spans: [],
    aligns: {},
    colors: {},
  };
  grid.spans = normalizeSpans(candidate.spans, grid);
  grid.aligns = normalizeAligns(candidate.aligns, grid);
  grid.colors = normalizeColors(candidate.colors, grid);
  return grid;
}

/** Spans as stored, kept to the sane ones (9): real merges, inside the grid,
 *  never overlapping each other. */
function normalizeSpans(value: unknown, grid: TableGrid): TableSpan[] {
  if (!Array.isArray(value)) return [];
  const rowIndex = new Map(grid.rows.map((row, index) => [row.id, index]));
  const columnIndex = new Map(grid.columns.map((column, index) => [column.id, index]));
  const covered = new Set<string>();
  const spans: TableSpan[] = [];
  for (const candidate of value) {
    if (!candidate || typeof candidate !== "object") continue;
    const { row, column, rows, columns } = candidate as Record<string, unknown>;
    if (!plainKey(row) || !plainKey(column)) continue;
    const r = rowIndex.get(row);
    const c = columnIndex.get(column);
    const rh = typeof rows === "number" && Number.isInteger(rows) ? rows : 0;
    const ch = typeof columns === "number" && Number.isInteger(columns) ? columns : 0;
    if (r === undefined || c === undefined) continue;
    if (rh < 1 || ch < 1 || rh * ch < 2) continue;
    if (r + rh > grid.rows.length || c + ch > grid.columns.length) continue;
    let overlaps = false;
    const mine: string[] = [];
    for (let i = r; i < r + rh && !overlaps; i++)
      for (let j = c; j < c + ch && !overlaps; j++) {
        const key = `${i}:${j}`;
        if (covered.has(key)) overlaps = true;
        else mine.push(key);
      }
    if (overlaps) continue;
    for (const key of mine) covered.add(key);
    spans.push({ row, column, rows: rh, columns: ch });
  }
  return spans;
}

/** The grid as it is stored — a table normalised for a block's record. */
export function storedTable(grid: TableGrid): SimpleTable {
  return {
    columns: grid.columns.map((column) => ({ ...column })),
    rows: Object.fromEntries(grid.rows.map((row) => [row.id, { order: row.order, cells: structuredClone(row.cells) }])),
    ...(grid.header_row ? { header_row: true } : {}),
    ...(grid.header_column ? { header_column: true } : {}),
    ...(grid.spans.length ? { spans: grid.spans.map((span) => ({ ...span })) } : {}),
    ...(Object.keys(grid.aligns).length ? { aligns: { ...grid.aligns } } : {}),
    ...(Object.keys(grid.colors).length ? { colors: { ...grid.colors } } : {}),
  };
}

/** What a `table` block keeps: its grid, read through the same checks. */
export function normalizeSimpleTable(value: unknown): SimpleTable {
  return storedTable(tableGrid(value));
}

/** A new table: `columns` wide, `rows` long, every cell empty. Empty columns
 *  split the text column evenly, as Notion's new tables do. */
export function newSimpleTable(columns: number, rows: number, id: (kind: "column" | "row") => string): SimpleTable {
  const width = Math.max(1, Math.min(MAX_TABLE_COLUMNS, columns));
  const even = Math.max(TABLE_COLUMN_WIDTH.min, Math.round(TABLE_PAGE_WIDTH / width));
  return storedTable({
    columns: Array.from({ length: width }, () => ({ id: id("column"), width: even })),
    rows: Array.from({ length: Math.max(1, Math.min(MAX_TABLE_ROWS, rows)) }, (_, index) => ({
      id: id("row"),
      order: (index + 1) * ROW_ORDER_STEP,
      cells: {},
    })),
    header_row: false,
    header_column: false,
    spans: [],
    aligns: {},
    colors: {},
  });
}

/** How wide one plain line reads in layout units: Latin glyph = 1, CJK or wider
 *  glyph (code >= U+0300) = 2. */
function lineMeasure(line: string): number {
  let units = 0;
  for (const character of line) units += character.codePointAt(0)! >= 0x300 ? 2 : 1;
  return units;
}

/** How wide a cell's longest full line reads (joining consecutive inline runs). */
function cellMeasure(content: InlineContent): number {
  let widest = 0;
  for (const line of inlinePlainText(content).split("\n")) {
    widest = Math.max(widest, lineMeasure(line));
  }
  return widest;
}

/** Longest unbreakable token / CJK header chunk in units so a column never
 *  collapses into 1-character vertical strips on compact metrics or headers. */
function cellTokenMeasure(content: InlineContent, isHeader = false): number {
  const plain = inlinePlainText(content).trim();
  if (!plain) return 0;
  let widestToken = 0;
  for (const line of plain.split("\n")) {
    const lineUnits = lineMeasure(line);
    const shortFloor = isHeader ? Math.min(10, lineUnits) : Math.min(8, lineUnits);
    widestToken = Math.max(widestToken, shortFloor);
    // Keep contiguous ASCII/numeric/identifier runs unbroken inside realistic caps.
    for (const token of line.match(/[\x21-\x7e]+/g) ?? []) {
      widestToken = Math.max(widestToken, Math.min(20, token.length));
    }
  }
  return widestToken;
}

export interface TableColumnMetrics {
  /** Minimum width so numbers, code identifiers, and short headers stay legible. */
  minWidth: number;
  /** Natural comfortable reading width before long-prose wrapping kicks in. */
  naturalWidth: number;
  /** True when the column holds any non-whitespace cell text. */
  hasContent: boolean;
}

const NON_EMPTY_MIN_WIDTH = 76;
const OVERFLOW_COL_MAX_WIDTH = 260;

/** Content-aware width bounds for every column in a table. */
export function measureTableColumns(
  cells: readonly (readonly InlineContent[])[],
  width: number,
  options: { headerRow?: boolean } = {},
): TableColumnMetrics[] {
  const hasHeader = options.headerRow ?? false;
  return Array.from({ length: width }, (_, column) => {
    let maxLineUnits = 0;
    let maxTokenUnits = 0;
    let maxNaturalUnits = 0;
    let hasContent = false;
    for (let rowIndex = 0; rowIndex < cells.length; rowIndex++) {
      const content = cells[rowIndex]?.[column] ?? [];
      const lineUnits = cellMeasure(content);
      if (lineUnits > 0) hasContent = true;
      const isHeader = rowIndex === 0 && (hasHeader || cells.length >= 2);
      const tokenUnits = cellTokenMeasure(content, isHeader);
      maxLineUnits = Math.max(maxLineUnits, lineUnits);
      maxTokenUnits = Math.max(maxTokenUnits, tokenUnits);
      const cappedLine = isHeader ? Math.min(18, lineUnits) : Math.min(56, lineUnits);
      maxNaturalUnits = Math.max(maxNaturalUnits, cappedLine, tokenUnits);
    }
    if (!hasContent) {
      return {
        minWidth: TABLE_COLUMN_WIDTH.min,
        naturalWidth: TABLE_COLUMN_WIDTH.fallback,
        hasContent: false,
      };
    }
    const minWidth = Math.round(
      Math.min(TABLE_COLUMN_WIDTH.max, Math.max(NON_EMPTY_MIN_WIDTH, 28 + 8.5 * maxTokenUnits)),
    );
    const naturalWidth = Math.round(
      Math.min(TABLE_COLUMN_WIDTH.max, Math.max(minWidth, 28 + 7.5 * Math.max(maxNaturalUnits, maxLineUnits > 0 ? 4 : 0))),
    );
    return { minWidth, naturalWidth, hasContent: true };
  });
}

/** Widths for columns that were not given one: compact tables distribute cleanly
 *  to `TABLE_PAGE_WIDTH` while guaranteeing each column's readable floor; wide
 *  multi-column tables whose readable floors exceed `TABLE_PAGE_WIDTH` keep
 *  readable widths (`>= minWidth`) instead of crushing every cell into strips. */
export function fitColumnWidths(
  cells: readonly (readonly InlineContent[])[],
  width: number,
  options: { headerRow?: boolean } = {},
): number[] {
  const metrics = measureTableColumns(cells, width, options);
  const minSum = metrics.reduce((sum, item) => sum + item.minWidth, 0);
  if (minSum > TABLE_PAGE_WIDTH) {
    return metrics.map((item) => {
      if (!item.hasContent) return item.minWidth;
      return Math.min(OVERFLOW_COL_MAX_WIDTH, Math.max(item.minWidth, item.naturalWidth));
    });
  }
  const spare = TABLE_PAGE_WIDTH - minSum;
  const desires = metrics.map((item) => Math.max(1, item.naturalWidth - item.minWidth));
  const totalDesire = desires.reduce((sum, d) => sum + d, 0);
  // Cumulative rounding distributes the remaining budget cleanly so compact
  // tables still sum to `TABLE_PAGE_WIDTH` with every column >= `minWidth`.
  let used = 0;
  let granted = 0;
  return metrics.map((item, index) => {
    used += desires[index];
    const share = Math.round((used * spare) / totalDesire) - granted;
    granted += share;
    return Math.round(Math.min(TABLE_COLUMN_WIDTH.max, Math.max(item.minWidth, item.minWidth + share)));
  });
}

/** A table of these words — a paste, Markdown, a database turned into a
 *  table. Rows are made as wide as the widest. Columns are sized by their
 *  words so the table fills the text column; a `widths` entry is kept as
 *  given (a converted database keeps its drawn widths). `spans` are cell
 *  rects (index-based) for merged cells and `aligns` the source's cell
 *  alignments keyed `row:col`, both as an HTML paste carries them. */
export function tableFromCells(
  cells: readonly (readonly InlineContent[])[],
  id: (kind: "column" | "row") => string,
  options: {
    headerRow?: boolean;
    headerColumn?: boolean;
    widths?: readonly (number | undefined)[];
    spans?: readonly CellRect[];
    aligns?: Readonly<Record<string, CellAlign>>;
    /** Cell fills the source claims, keyed `row:col` as `aligns` is. */
    colors?: Readonly<Record<string, CellColor>>;
  } = {},
): SimpleTable {
  const width = Math.max(1, Math.min(MAX_TABLE_COLUMNS, ...cells.map((row) => row.length)));
  const fitted = fitColumnWidths(cells, width, { headerRow: options.headerRow });
  const columns: TableColumn[] = Array.from({ length: width }, (_, index) => {
    const kept = normalizeWidth(options.widths?.[index]) ?? fitted[index];
    return { id: id("column"), ...(kept === undefined ? {} : { width: kept }) };
  });
  const rowIds = cells.slice(0, MAX_TABLE_ROWS).map(() => id("row"));
  const rows = cells.slice(0, MAX_TABLE_ROWS).map((row, index) => ({
    id: rowIds[index],
    order: (index + 1) * ROW_ORDER_STEP,
    cells: Object.fromEntries(columns
      .map((column, at) => [column.id, normalizeCell(row[at] ?? [])] as const)
      .filter(([, content]) => content.length)),
  }));
  const spans: TableSpan[] = (options.spans ?? [])
    .filter((span) => span.rows * span.columns > 1
      && span.row >= 0 && span.column >= 0
      && span.row + span.rows <= rows.length
      && span.column + span.columns <= width)
    .map((span) => ({ row: rowIds[span.row], column: columns[span.column].id, rows: span.rows, columns: span.columns }));
  const aligns: Record<string, CellAlign> = {};
  for (const [key, align] of Object.entries(options.aligns ?? {})) {
    const [r, c] = key.split(":").map(Number);
    if (!rowIds[r] || !columns[c]) continue;
    aligns[`${rowIds[r]}:${columns[c].id}`] = { ...(align.h ? { h: align.h } : {}), ...(align.v ? { v: align.v } : {}) };
  }
  const colors: Record<string, CellColor> = {};
  for (const [key, color] of Object.entries(options.colors ?? {})) {
    const [r, c] = key.split(":").map(Number);
    if (!rowIds[r] || !columns[c] || !isCellColor(color)) continue;
    colors[`${rowIds[r]}:${columns[c].id}`] = color;
  }
  return storedTable({
    columns,
    rows: rows.length ? rows : [{ id: id("row"), order: ROW_ORDER_STEP, cells: {} }],
    header_row: options.headerRow === true,
    header_column: options.headerColumn === true,
    spans,
    aligns,
    colors,
  });
}

/** The words of every cell, row by row, column by column. */
export function tableCells(grid: TableGrid): InlineContent[][] {
  return grid.rows.map((row) => grid.columns.map((column) => row.cells[column.id] ?? []));
}

/* ── Merged cells ─────────────────────────────────────────────────────── */

/** The rectangle a span covers, in cell indexes — or null when the span's
 *  anchor row or column is gone (its ids are the truth, not its position). */
export function spanRect(grid: TableGrid, span: TableSpan): CellRect | null {
  const row = grid.rows.findIndex((item) => item.id === span.row);
  const column = grid.columns.findIndex((item) => item.id === span.column);
  if (row < 0 || column < 0) return null;
  return { row, column, rows: span.rows, columns: span.columns };
}

function rectsOverlap(a: CellRect, b: CellRect): boolean {
  return a.row < b.row + b.rows && b.row < a.row + a.rows
    && a.column < b.column + b.columns && b.column < a.column + a.columns;
}

function pointInRect(rect: CellRect, row: number, column: number): boolean {
  return row >= rect.row && row < rect.row + rect.rows && column >= rect.column && column < rect.column + rect.columns;
}

/** The span covering a cell, anchor or phantom, if one does. */
export function spanCovering(grid: TableGrid, rowIndex: number, columnIndex: number): { span: TableSpan; rect: CellRect } | null {
  for (const span of grid.spans) {
    const rect = spanRect(grid, span);
    if (rect && pointInRect(rect, rowIndex, columnIndex)) return { span, rect };
  }
  return null;
}

/** The span anchored exactly on a cell, if one is. */
export function spanAnchorAt(grid: TableGrid, rowIndex: number, columnIndex: number): { span: TableSpan; rect: CellRect } | null {
  for (const span of grid.spans) {
    const rect = spanRect(grid, span);
    if (rect && rect.row === rowIndex && rect.column === columnIndex) return { span, rect };
  }
  return null;
}

/** A cell the table does not draw on its own — inside a span, not its anchor. */
export function isPhantom(grid: TableGrid, rowIndex: number, columnIndex: number): boolean {
  const covered = spanCovering(grid, rowIndex, columnIndex);
  return !!covered && (covered.rect.row !== rowIndex || covered.rect.column !== columnIndex);
}

/** A rectangle grown until no span sticks halfway out of it — so a
 *  selection that touches a merged cell always takes it whole. */
export function expandRectForSpans(grid: TableGrid, rect: CellRect): CellRect {
  let grown = { ...rect };
  let again = true;
  while (again) {
    again = false;
    for (const span of grid.spans) {
      const sr = spanRect(grid, span);
      if (!sr || !rectsOverlap(grown, sr)) continue;
      const row = Math.min(grown.row, sr.row);
      const column = Math.min(grown.column, sr.column);
      const bottom = Math.max(grown.row + grown.rows, sr.row + sr.rows);
      const right = Math.max(grown.column + grown.columns, sr.column + sr.columns);
      if (row !== grown.row || column !== grown.column || bottom - row !== grown.rows || right - column !== grown.columns) {
        grown = { row, column, rows: bottom - row, columns: right - column };
        again = true;
      }
    }
  }
  return grown;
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
  // First pass: gather every covered cell's words in reading order — the
  // anchor's own first, then the rest row by row, so the merged cell reads
  // like the cells it swallowed.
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
    // A row whose cells did not change needs no write.
    if (JSON.stringify(written.cells) !== JSON.stringify(rowValue(grid, row).cells))
      writes.push({ kind: "row", rowId: row.id, row: written });
  }
  kept.push({ row: grid.rows[target.row].id, column: anchorColumnId, rows: target.rows, columns: target.columns });
  writes.push({ kind: "spans", spans: kept });
  return writes;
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

/** Split: every span covering the rectangle lets go — the anchor keeps its
 *  words, the freed cells come back empty. No content is dealt back out. */
export function splitCells(grid: TableGrid, rect: CellRect): TableWrite[] {
  const kept = grid.spans.filter((span) => {
    const sr = spanRect(grid, span);
    return !sr || !rectsOverlap(sr, rect);
  });
  return kept.length === grid.spans.length ? [] : [{ kind: "spans", spans: kept }];
}

/** How the spans react to a row or column arriving at index `at` —
 *  landing inside a span stretches it over the newcomer; landing at or
 *  before its edge leaves it (the anchor keeps its own id, so the span
 *  follows it to its new index for free). */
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

/** …and to one leaving at index `at`: inside a span it shrinks by one,
 *  and the span whose anchor row or column left lets go entirely — its
 *  freed cells come back plain. */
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

/** A spans write, only if the list actually changed. */
function spansWrite(grid: TableGrid, spans: TableSpan[]): TableWrite | null {
  return spans === grid.spans ? null : { kind: "spans", spans };
}

/** The spans inside a cell rectangle, rebased to its top-left — for
 *  carrying a copied selection's merges into its HTML. Spans sticking
 *  outside the rectangle are left behind. */
export function spansInRect(grid: TableGrid, rect: CellRect): CellRect[] {
  const out: CellRect[] = [];
  for (const span of grid.spans) {
    const sr = spanRect(grid, span);
    if (!sr) continue;
    if (sr.row >= rect.row && sr.column >= rect.column
      && sr.row + sr.rows <= rect.row + rect.rows
      && sr.column + sr.columns <= rect.column + rect.columns) {
      out.push({ row: sr.row - rect.row, column: sr.column - rect.column, rows: sr.rows, columns: sr.columns });
    }
  }
  return out;
}

/** How many bytes the table takes in its record, as JSON. */
export function tableBytes(table: SimpleTable): number {
  return new TextEncoder().encode(JSON.stringify(table)).byteLength;
}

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
    }
    else if (write.kind === "aligns") {
      if (Object.keys(write.aligns).length) next.aligns = { ...write.aligns } as SimpleTable["aligns"];
      else delete next.aligns;
    }
    else if (write.kind === "colors") {
      if (Object.keys(write.colors).length) next.colors = { ...write.colors } as SimpleTable["colors"];
      else delete next.colors;
    }
    else if (write.kind === "header") {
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
  // A table always has a row to click into.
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

/** A copy of a column beside it: the list, and every row holding words in
 *  it. */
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

/** True when a table's saved columns were crushed into the page column or shrunk
 *  noticeably below readable content widths (so "Auto-fit columns" helps). */
export function hasSqueezedColumns(grid: TableGrid): boolean {
  const cells = tableCells(grid);
  const metrics = measureTableColumns(cells, grid.columns.length, { headerRow: grid.header_row });
  const minSum = metrics.reduce((sum, item) => sum + item.minWidth, 0);
  const saved = grid.columns.map((column) => column.width);
  const savedSum = saved.reduce<number>((sum, w) => sum + (w ?? TABLE_COLUMN_WIDTH.fallback), 0);
  if (minSum > TABLE_PAGE_WIDTH && savedSum <= TABLE_PAGE_WIDTH + 8) return true;
  return saved.some((width, index) => width !== undefined && metrics[index]?.hasContent && width < metrics[index].minWidth - 8);
}

/** Readable widths for read-only views (reader, HTML export, share card):
 *  preserves intentional saved widths, fills unset columns, and rescues
 *  historically crushed wide tables (`minSum > TABLE_PAGE_WIDTH` packed into
 *  `<= TABLE_PAGE_WIDTH`) without mutating saved data. */
export function resolvedTableWidths(grid: TableGrid): number[] {
  const cells = tableCells(grid);
  const fitted = fitColumnWidths(cells, grid.columns.length, { headerRow: grid.header_row });
  const metrics = measureTableColumns(cells, grid.columns.length, { headerRow: grid.header_row });
  const minSum = metrics.reduce((sum, item) => sum + item.minWidth, 0);
  const saved = grid.columns.map((column) => column.width);
  const savedSum = saved.reduce<number>((sum, w) => sum + (w ?? TABLE_COLUMN_WIDTH.fallback), 0);
  if (minSum > TABLE_PAGE_WIDTH && savedSum <= TABLE_PAGE_WIDTH + 8) return fitted;
  return saved.map((width, index) => width ?? fitted[index]);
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
  /* Merges: the ones the paste overwrites let go; the ones the paste
     itself carries come along when they fit inside it. */
  const target: CellRect = {
    row: rowIndex,
    column: columnIndex,
    rows: Math.min(cells.length, grid.rows.length - rowIndex),
    columns: Math.min(Math.max(0, ...cells.map((row) => row.length)), grid.columns.length - columnIndex),
  };
  let nextSpans = grid.spans.filter((span) => {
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

/* ── Outside HeiNote: Markdown, tab-separated text, HTML ────────────────── */

/** A cell as Markdown's table cell holds it: one line, its pipes escaped. */
export function markdownCell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/\r?\n/g, "<br>").trim();
}

/** The table as a GitHub-flavoured Markdown table. Markdown has no table
 *  without a header, so a table without one gets an empty header row. */
export function tableToMarkdown(grid: TableGrid, cellText: (content: InlineContent) => string): string {
  const lines = tableCells(grid).map((row) => `| ${row.map((cell) => markdownCell(cellText(cell))).join(" | ")} |`);
  const rule = `| ${grid.columns.map(() => "---").join(" | ")} |`;
  if (grid.header_row) return [lines[0], rule, ...lines.slice(1)].join("\n");
  return [`| ${grid.columns.map(() => " ").join(" | ")} |`, rule, ...lines].join("\n");
}

/** The table as tab-separated text — what a spreadsheet pastes. */
export function tableToTabs(cells: readonly (readonly InlineContent[])[]): string {
  return cells.map((row) => row.map((cell) => inlinePlainText(cell).replace(/[\t\r\n]+/g, " ")).join("\t")).join("\n");
}

export interface TableHtmlOptions {
  /** Emit explicit inline borders, cell padding, and header shading so the
   *  table renders cleanly when pasted into external email clients and docs. */
  styled?: boolean;
  /** Optional left margin in px when nested under an indented block. */
  marginLeft?: number;
  /** Custom inline run serializer (defaults to `inlineToHtml`). */
  formatInline?: (content: InlineContent) => string;
}

/** The table as HTML, marks and links kept. `spans` are cell rects over
 *  the given matrix: an anchor cell gets colspan/rowspan, the cells it
 *  covers are skipped — so a copied merged selection stays merged when it
 *  is pasted back. */
export function tableToHtml(
  cells: readonly (readonly InlineContent[])[],
  headerRow = false,
  spans: readonly CellRect[] = [],
  aligns?: ReadonlyArray<ReadonlyArray<CellAlign | undefined>>,
  fills?: ReadonlyArray<ReadonlyArray<CellColor | undefined>>,
  options?: TableHtmlOptions,
): string {
  const styled = options?.styled === true;
  const formatInline = options?.formatInline ?? ((content: InlineContent) => inlineToHtml(content));
  const body = cells.map((row, index) => {
    const tag = headerRow && index === 0 ? "th" : "td";
    const out: string[] = [];
    for (let c = 0; c < row.length; c++) {
      const anchor = spans.find((span) => span.row === index && span.column === c);
      const covered = spans.some((span) => pointInRect(span, index, c));
      if (covered && !anchor) continue;
      const attrs = anchor
        ? `${anchor.columns > 1 ? ` colspan="${anchor.columns}"` : ""}${anchor.rows > 1 ? ` rowspan="${anchor.rows}"` : ""}`
        : "";
      const align = aligns?.[index]?.[c];
      const fill = fills?.[index]?.[c];
      /* `data-color` keeps the fill lossless on the way back in; `bgcolor`
         and the inline style carry it to spreadsheets and browsers, which
         read no data attribute. */
      const fillAttr = fill ? ` data-color="${fill}_background" bgcolor="${CELL_FILLS[fill]}"` : "";
      const styles: string[] = [];
      if (styled) {
        styles.push("border:1px solid #d3d1cb", "padding:6px 10px", "vertical-align:top");
        if (tag === "th") {
          styles.push("font-weight:600");
          if (!fill) styles.push("background-color:#f7f6f3");
        }
      }
      if (align && align.h && align.h !== "left") styles.push(`text-align:${align.h}`);
      else if (styled && tag === "th") styles.push("text-align:left");
      if (fill) styles.push(`background-color:${CELL_FILLS[fill]}`);
      const style = styles.length ? ` style="${styles.join(";")}"` : "";
      out.push(`<${tag}${attrs}${fillAttr}${style}>${formatInline(row[c])}</${tag}>`);
    }
    return `<tr>${out.join("")}</tr>`;
  }).join("");
  if (styled) {
    const ml = options?.marginLeft && options.marginLeft > 0 ? ` 8px ${options.marginLeft}px` : "";
    return `<table style="border-collapse:collapse;margin:8px 0${ml};font-size:14px;line-height:1.5">${body}</table>`;
  }
  return `<table>${body}</table>`;
}

/** A Markdown table's cells split out of a line: its outer pipes dropped,
 *  an escaped pipe kept as words. */
function markdownRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  const cells: string[] = [];
  let current = "";
  for (let index = 0; index < trimmed.length; index += 1) {
    const character = trimmed[index];
    if (character === "\\" && trimmed[index + 1] === "|") {
      current += "|";
      index += 1;
    } else if (character === "|") {
      cells.push(current.trim());
      current = "";
    } else {
      current += character;
    }
  }
  cells.push(current.trim());
  return cells;
}

const MARKDOWN_RULE = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|?\s*$/;

/** Whether a line starts a Markdown table: it and the rule under it. */
export function isMarkdownTableStart(line: string, next: string | undefined): boolean {
  return /\|/.test(line) && next !== undefined && MARKDOWN_RULE.test(next) && markdownRow(line).length === markdownRow(next).length;
}

/** A Markdown table's lines — header, rule, rows — as rows of words; the
 *  header first. Stops at the first line that is not a row of it. */
export function markdownTableLines(lines: readonly string[], start: number): { rows: string[][]; end: number } {
  const rows = [markdownRow(lines[start])];
  let index = start + 2;
  while (index < lines.length && /^\s*\|.*\|\s*$/.test(lines[index])) {
    rows.push(markdownRow(lines[index]));
    index += 1;
  }
  return { rows, end: index };
}

/** Text that is a grid — tab-separated lines, as a spreadsheet copies them —
 *  as its rows, or null for non-tabular text such as Tab-indented JSON/code.
 *  Requires at least two rows by default (for turning a page paste into a new
 *  table); pass `{ singleRow: true }` inside an existing table so pasting one
 *  tab-separated row (`a\tb\tc`) still fills across columns. */
export function tabbedRows(text: string, options: { singleRow?: boolean } = {}): string[][] | null {
  const lines = text.replace(/\r\n?/g, "\n").replace(/\n+$/, "").split("\n");
  if (lines.length < (options.singleRow ? 1 : 2)) return null;
  const rows = lines.map((line) => line.split("\t"));
  if (!rows.every((row) => row.length >= 2) || !rows.some((row) => row[0].trim().length > 0)) return null;
  let multiCellRows = 0;
  let indentedOnlyRows = 0;
  for (const row of rows) {
    let filled = 0;
    for (const cell of row) if (cell.trim().length > 0) filled += 1;
    if (filled >= 2) multiCellRows += 1;
    else if (filled === 1 && row[0].trim().length === 0) indentedOnlyRows += 1;
  }
  return multiCellRows > 0 && multiCellRows >= indentedOnlyRows ? rows : null;
}
