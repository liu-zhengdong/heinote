import { COLOR_NAMES } from "../../schema";
import { inlinePlainText, normalizeInlineContent } from "./inline-content";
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

export function normalizeWidth(value: unknown): number | undefined {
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

/* ── Merged cell geometry ─────────────────────────────────────────────── */

/** The rectangle a span covers, in cell indexes — or null when the span's
 *  anchor row or column is gone (its ids are the truth, not its position). */
export function spanRect(grid: TableGrid, span: TableSpan): CellRect | null {
  const row = grid.rows.findIndex((item) => item.id === span.row);
  const column = grid.columns.findIndex((item) => item.id === span.column);
  if (row < 0 || column < 0) return null;
  return { row, column, rows: span.rows, columns: span.columns };
}

export function rectsOverlap(a: CellRect, b: CellRect): boolean {
  return a.row < b.row + b.rows && b.row < a.row + a.rows
    && a.column < b.column + b.columns && b.column < a.column + a.columns;
}

export function pointInRect(rect: CellRect, row: number, column: number): boolean {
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
