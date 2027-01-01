import { inlinePlainText, inlineToHtml } from "./inline-content";
import {
  CELL_FILLS,
  pointInRect,
  tableCells,
  type CellAlign,
  type CellColor,
  type CellRect,
  type TableGrid,
} from "./simple-table-model";
import type { InlineContent } from "./types";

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
