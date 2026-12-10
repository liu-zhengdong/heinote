import { BLOCK_ORDER_STEP, createBlock } from "./block-tree";
import { appendStrokeToInkBlock, CANVAS_DEFAULT_FRAME, strokeToNormalizedInk } from "./canvas";
import { isImageType } from "./files";
import { isKeptLink, MENTION_CHAR, normalizeInlineContent } from "./inline-content";
import { tableFromCells, type CellColor } from "./simple-table";
import type {
  Block,
  BlockKind,
  CanvasConfig,
  CanvasFrame,
  ContentColor,
  InlineContent,
  InlineMarks,
  InlineRun,
  StoredFile,
} from "./types";

/* Pure OneNote IR -> HeiNote conversion (Document & Canvas smart classification,
   coordinate/ink packing, block mapping, and two-pass internal link rewriting). */

export type OneNoteImportMode = "auto" | "canvas" | "document";

export const ONE_NOTE_HALF_INCH_PX = 48;
export const ONE_NOTE_INK_TO_PX = 96 / 2540;
export const INTERNAL_ONENOTE_LINK_PREFIX = "#__onenote__:";

/* ── WASM JSON IR Types ─────────────────────────────────────────────────── */

export interface OneNoteTextRunIr {
  text: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strikethrough?: boolean;
  superscript?: boolean;
  subscript?: boolean;
  code?: boolean;
  math?: boolean;
  font_size?: number;
  color?: string;
  highlight?: string;
  link?: string;
}

export interface OneNoteNoteTagIr {
  label?: string;
  shape?: string;
  completed: boolean;
  disabled: boolean;
  task_tag: boolean;
  highlight_color?: string;
  text_color?: string;
}

export interface OneNoteMathObjectIr {
  object_type: string;
  arg_count: number;
  ch?: string;
  ch1?: string;
  ch2?: string;
}

export interface OneNoteInkStrokeIr {
  points: [number, number][];
  width: number;
  height: number;
  color?: number;
  transparency?: number;
  pen_tip?: number;
  recognized_word?: string;
}

export interface OneNoteInkIr {
  offset_horizontal?: number;
  offset_vertical?: number;
  bounding_box?: { x: number; y: number; width: number; height: number };
  strokes: OneNoteInkStrokeIr[];
}

export interface OneNoteRichTextIr {
  text: string;
  runs: OneNoteTextRunIr[];
  style_id?: string;
  font_size?: number;
  alignment: "left" | "center" | "right";
  note_tags: OneNoteNoteTagIr[];
  math_objects: OneNoteMathObjectIr[];
  embedded_inks: OneNoteInkIr[];
}

export interface OneNoteListIr {
  list_format: string;
  list_restart?: number;
  list_font?: string;
  bold: boolean;
  italic: boolean;
}

export interface OneNoteImageIr {
  blob_id?: number;
  preview_blob_id?: number;
  extension?: string;
  preview_extension?: string;
  filename?: string;
  alt_text?: string;
  ocr_text?: string;
  hyperlink_url?: string;
  offset_horizontal?: number;
  offset_vertical?: number;
  width?: number;
  height?: number;
  is_background: boolean;
  note_tags: OneNoteNoteTagIr[];
}

export interface OneNoteEmbeddedFileIr {
  filename: string;
  file_type: "audio" | "video" | "unknown";
  size: number;
  blob_id?: number;
  icon_blob_id?: number;
  offset_horizontal?: number;
  offset_vertical?: number;
  width?: number;
  height?: number;
  note_tags: OneNoteNoteTagIr[];
}

export interface OneNoteTableCellIr {
  background_color?: string;
  elements: OneNoteOutlineElementIr[];
}

export interface OneNoteTableIr {
  rows: number;
  cols: number;
  borders_visible: boolean;
  col_widths: number[];
  note_tags: OneNoteNoteTagIr[];
  contents: OneNoteTableCellIr[][];
}

export type OneNoteContentIr =
  | ({ kind: "rich_text" } & OneNoteRichTextIr)
  | ({ kind: "table" } & OneNoteTableIr)
  | ({ kind: "image" } & OneNoteImageIr)
  | ({ kind: "embedded_file" } & OneNoteEmbeddedFileIr)
  | ({ kind: "ink" } & OneNoteInkIr)
  | { kind: "unknown" };

export interface OneNoteOutlineElementIr {
  child_level: number;
  lists: OneNoteListIr[];
  contents: OneNoteContentIr[];
  children: OneNoteOutlineItemIr[];
}

export type OneNoteOutlineItemIr =
  | ({ kind: "element" } & OneNoteOutlineElementIr)
  | { kind: "group"; child_level: number; items: OneNoteOutlineItemIr[] };

export interface OneNoteOutlineIr {
  child_level: number;
  offset_horizontal?: number;
  offset_vertical?: number;
  layout_max_width?: number;
  layout_reserved_width?: number;
  layout_minimum_width?: number;
  layout_max_height?: number;
  is_layout_size_set_by_user: boolean;
  indents: number[];
  items: OneNoteOutlineItemIr[];
}

export type OneNotePageContentIr =
  | ({ kind: "outline" } & OneNoteOutlineIr)
  | ({ kind: "image" } & OneNoteImageIr)
  | ({ kind: "embedded_file" } & OneNoteEmbeddedFileIr)
  | ({ kind: "ink" } & OneNoteInkIr)
  | { kind: "unknown" };

export interface OneNotePageIr {
  id: string;
  title: string;
  level: number;
  created_at: string;
  updated_at: string;
  author?: string;
  height?: number;
  recognized_lines?: string[];
  contents: OneNotePageContentIr[];
}

export interface OneNoteSectionIr {
  display_name: string;
  file_identity: string;
  color?: string;
  warnings: string[];
  pages: OneNotePageIr[];
}

export interface OneNotePageBuild {
  id: string;
  title: string;
  parentId?: string;
  kind: "document" | "canvas";
  canvas?: CanvasConfig;
  blocks: Block[];
}

export interface OneNoteLinkIndex {
  byGuid: Map<string, string>;
  byTitle: Map<string, string>;
  bySectionTitle: Map<string, string>;
}

export function createOneNoteLinkIndex(): OneNoteLinkIndex {
  return {
    byGuid: new Map(),
    byTitle: new Map(),
    bySectionTitle: new Map(),
  };
}

export type OneNoteBlobResolver = (
  blobId: number,
  hint?: { filename?: string; extension?: string },
) => StoredFile | undefined;

export interface ConvertSectionOptions {
  mode: OneNoteImportMode;
  sectionPageId: string;
  resolveBlob: OneNoteBlobResolver;
  idFactory: () => string;
  linkIndex?: OneNoteLinkIndex;
}

export interface ConvertSectionResult {
  pages: OneNotePageBuild[];
  canvasPages: number;
  documentPages: number;
  attachments: number;
  warnings: string[];
}

/* ── Colors, Units, Text Cleanup ────────────────────────────────────────── */

const SCHEMA_PALETTE: ReadonlyArray<{ name: Exclude<ContentColor, `${string}_background`>; rgb: [number, number, number] }> = [
  { name: "gray", rgb: [120, 119, 116] },
  { name: "brown", rgb: [159, 107, 83] },
  { name: "orange", rgb: [217, 115, 13] },
  { name: "yellow", rgb: [203, 145, 47] },
  { name: "green", rgb: [68, 131, 97] },
  { name: "blue", rgb: [51, 126, 169] },
  { name: "purple", rgb: [144, 101, 176] },
  { name: "pink", rgb: [193, 76, 138] },
  { name: "red", rgb: [212, 76, 71] },
];

const SCHEMA_BG_PALETTE: ReadonlyArray<{ name: CellColor; rgb: [number, number, number] }> = [
  { name: "gray", rgb: [241, 241, 239] },
  { name: "brown", rgb: [244, 238, 238] },
  { name: "orange", rgb: [251, 236, 221] },
  { name: "yellow", rgb: [251, 243, 219] },
  { name: "green", rgb: [237, 243, 236] },
  { name: "blue", rgb: [231, 243, 248] },
  { name: "purple", rgb: [244, 240, 247] },
  { name: "pink", rgb: [249, 238, 243] },
  { name: "red", rgb: [253, 235, 236] },
];

function parseHexRgb(hex: string): [number, number, number] | null {
  const m = /^#([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
}

export function nearestContentColor(hex: string | undefined, background: boolean): ContentColor | undefined {
  if (!hex) return undefined;
  const rgb = parseHexRgb(hex);
  if (!rgb) return undefined;
  const [r, g, b] = rgb;
  const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  const sat = Math.max(r, g, b) - Math.min(r, g, b);
  if (!background && sat < 24 && (lum < 65 || lum > 225)) return undefined;
  if (background && lum > 248 && sat < 12) return undefined;

  const palette = background ? SCHEMA_BG_PALETTE : SCHEMA_PALETTE;
  let best = palette[0].name;
  let bestDist = Infinity;
  for (const item of palette) {
    const dr = r - item.rgb[0];
    const dg = g - item.rgb[1];
    const db = b - item.rgb[2];
    const dist = dr * dr + dg * dg + db * db;
    if (dist < bestDist) {
      bestDist = dist;
      best = item.name;
    }
  }
  return background ? `${best}_background` : best;
}

export function nearestCellColor(hex: string | undefined): CellColor | undefined {
  const mapped = nearestContentColor(hex, true);
  if (!mapped) return undefined;
  return mapped.replace(/_background$/, "") as CellColor;
}

/** Converts MS-ONE COLORREF (0x00BBGGRR) to CSS #rrggbb. */
export function onenoteInkColorHex(raw?: number): string {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return "#111110";
  const c = raw >>> 0;
  const r = c & 0xff;
  const g = (c >> 8) & 0xff;
  const b = (c >> 16) & 0xff;
  return `#${r.toString(16).padStart(2, "0")}${g.toString(16).padStart(2, "0")}${b.toString(16).padStart(2, "0")}`;
}

export function onenoteStrokeWidthPx(raw?: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return 2;
  return Math.min(24, Math.max(1, Math.round(raw * ONE_NOTE_INK_TO_PX * 100) / 100));
}

export function onenoteStrokeOpacity(transparency?: number): number | undefined {
  if (typeof transparency !== "number" || !Number.isFinite(transparency)) return undefined;
  if (transparency >= 250) return undefined;
  if (transparency === 0) return 0.45;
  return Math.min(0.95, Math.max(0.15, Math.round((transparency / 255) * 1000) / 1000));
}

/** Strips OneNote math PUA noncharacters (U+FDD0..U+FDEF), U+FFFC/U+FFFD noise,
 *  control codes, and turns U+000B vertical tabs into newlines. */
export function cleanOneNoteText(raw: string, isMath = false): string {
  let out = raw.replace(/\u000b/g, "\n");
  if (isMath) {
    out = out.replace(/\ufdee+/g, " ");
  }
  out = out.replace(/[\u0000-\u0008\u000c-\u001f\u007f\ufdd0-\ufdef\ufffc\ufffd]/g, "");
  if (isMath) {
    out = out.replace(/ {2,}/g, " ");
  }
  return out;
}

export function normalizeOneNoteGuid(raw: string): string {
  return raw.replace(/[{}]/g, "").trim().toLowerCase();
}

function encodeLinkHref(rawHref: string | undefined): string | undefined {
  if (!rawHref) return undefined;
  const trimmed = rawHref.trim();
  if (!trimmed) return undefined;
  if (/^onenote:/i.test(trimmed)) {
    return `${INTERNAL_ONENOTE_LINK_PREFIX}${encodeURIComponent(trimmed)}`;
  }
  if (/^www\./i.test(trimmed)) return `https://${trimmed}`;
  return isKeptLink(trimmed) ? trimmed : undefined;
}

/* ── Smart Page Classification (auto | canvas | document) ───────────────── */

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function hasAnyOutlineContent(outline: OneNoteOutlineIr): boolean {
  const visitItems = (items: OneNoteOutlineItemIr[]): boolean => {
    for (const item of items) {
      if (item.kind === "group") {
        if (visitItems(item.items)) return true;
        continue;
      }
      for (const content of item.contents) {
        if (content.kind === "rich_text") {
          if (cleanOneNoteText(content.text).trim()) return true;
          if (content.embedded_inks.some((ink) => ink.strokes.length > 0)) return true;
        } else if (content.kind !== "unknown") {
          return true;
        }
      }
      if (visitItems(item.children)) return true;
    }
    return false;
  };
  return visitItems(outline.items);
}

function estimateOutlineHeight(outline: OneNoteOutlineIr, cardWidthPx: number): number {
  const charsPerLine = Math.max(22, Math.floor((cardWidthPx - 44) / 8.5));
  let totalPx = 40;
  const visitItems = (items: OneNoteOutlineItemIr[]) => {
    for (const item of items) {
      if (item.kind === "group") {
        visitItems(item.items);
        continue;
      }
      for (const content of item.contents) {
        if (content.kind === "rich_text") {
          const cleaned = cleanOneNoteText(content.text).trim();
          if (!cleaned) continue;
          const explicitLines = cleaned.split("\n");
          let wrapped = 0;
          for (const seg of explicitLines) {
            wrapped += Math.max(1, Math.ceil(seg.length / charsPerLine));
          }
          totalPx += wrapped * 24 + 8;
        } else if (content.kind === "table") {
          totalPx += Math.max(72, content.contents.length * 36 + 18);
        } else if (content.kind === "image") {
          const imgH = content.height && Number.isFinite(content.height)
            ? clamp(content.height * ONE_NOTE_HALF_INCH_PX, 120, 480)
            : 220;
          totalPx += imgH + 14;
        } else if (content.kind === "embedded_file") {
          totalPx += 64;
        } else if (content.kind === "ink") {
          totalPx += 100;
        }
      }
      visitItems(item.children);
    }
  };
  visitItems(outline.items);
  return clamp(Math.round(totalPx), 120, 3200);
}

function outlineWorldRect(outline: OneNoteOutlineIr, fallbackY: number): Rect {
  const x = typeof outline.offset_horizontal === "number" && Number.isFinite(outline.offset_horizontal)
    ? outline.offset_horizontal * ONE_NOTE_HALF_INCH_PX
    : 48;
  const y = typeof outline.offset_vertical === "number" && Number.isFinite(outline.offset_vertical)
    ? outline.offset_vertical * ONE_NOTE_HALF_INCH_PX
    : fallbackY;
  const rawWidth = outline.layout_max_width ?? outline.layout_reserved_width ?? 7;
  const w = clamp(rawWidth * ONE_NOTE_HALF_INCH_PX, 260, 760);
  const h = estimateOutlineHeight(outline, w);
  return { x, y, w, h };
}

function mediaWorldRect(item: OneNoteImageIr | OneNoteEmbeddedFileIr, fallbackY: number): Rect {
  const x = typeof item.offset_horizontal === "number" && Number.isFinite(item.offset_horizontal)
    ? item.offset_horizontal * ONE_NOTE_HALF_INCH_PX
    : 48;
  const y = typeof item.offset_vertical === "number" && Number.isFinite(item.offset_vertical)
    ? item.offset_vertical * ONE_NOTE_HALF_INCH_PX
    : fallbackY;
  const defaultSize = "extension" in item ? CANVAS_DEFAULT_FRAME.media : { w: 280, h: 72 };
  const w = item.width && Number.isFinite(item.width)
    ? clamp(item.width * ONE_NOTE_HALF_INCH_PX, 120, 960)
    : defaultSize.w;
  const h = item.height && Number.isFinite(item.height)
    ? clamp(item.height * ONE_NOTE_HALF_INCH_PX, 64, 720)
    : defaultSize.h;
  return { x, y, w, h };
}

function pageHasAnyInk(page: OneNotePageIr): boolean {
  const visitItems = (items: OneNoteOutlineItemIr[]): boolean => {
    for (const item of items) {
      if (item.kind === "group") {
        if (visitItems(item.items)) return true;
        continue;
      }
      for (const content of item.contents) {
        if (content.kind === "ink" && content.strokes.length > 0) return true;
        if (content.kind === "rich_text" && content.embedded_inks.some((ink) => ink.strokes.length > 0)) {
          return true;
        }
      }
      if (visitItems(item.children)) return true;
    }
    return false;
  };

  for (const content of page.contents) {
    if (content.kind === "ink" && content.strokes.length > 0) return true;
    if (content.kind === "outline" && visitItems(content.items)) return true;
  }
  return false;
}

export function classifyOneNotePage(page: OneNotePageIr, mode: OneNoteImportMode): "canvas" | "document" {
  if (mode === "canvas" || mode === "document") return mode;
  if (pageHasAnyInk(page)) return "canvas";

  const outlineRects: Rect[] = [];
  const mediaRects: Rect[] = [];
  let cursorY = 48;

  for (const content of page.contents) {
    if (content.kind === "outline") {
      if (!hasAnyOutlineContent(content)) continue;
      const rect = outlineWorldRect(content, cursorY);
      outlineRects.push(rect);
      cursorY = Math.max(cursorY, rect.y + rect.h + 24);
    } else if (content.kind === "image" || content.kind === "embedded_file") {
      const hasPos = typeof content.offset_horizontal === "number" || typeof content.offset_vertical === "number";
      const rect = mediaWorldRect(content, cursorY);
      if (hasPos) mediaRects.push(rect);
      cursorY = Math.max(cursorY, rect.y + rect.h + 24);
    }
  }

  for (let i = 0; i < outlineRects.length; i += 1) {
    for (let j = i + 1; j < outlineRects.length; j += 1) {
      const a = outlineRects[i];
      const b = outlineRects[j];
      if (Math.abs(a.x - b.x) >= 96) return "canvas";
      const verticalOverlap = a.y < b.y + b.h && b.y < a.y + a.h;
      if (verticalOverlap && Math.abs(a.x - b.x) >= 24) return "canvas";
    }
  }

  if (mediaRects.length >= 1 && outlineRects.length >= 1) {
    for (const m of mediaRects) {
      for (const o of outlineRects) {
        if (Math.abs(m.x - o.x) >= 96 || (m.y < o.y + o.h && o.y < m.y + m.h)) {
          return "canvas";
        }
      }
    }
  }

  return "document";
}

/* ── Block & Inline Builders ────────────────────────────────────────────── */

function isNumberedList(list: OneNoteListIr): boolean {
  if (list.list_restart !== undefined) return true;
  const fmt = list.list_format;
  if (!fmt) return false;
  if (/^[•\-◦▪○■–—*]+$/u.test(fmt.trim())) return false;
  return /[\u0000-\u001f\uf000-\uf0ff\ufffd]/.test(fmt) || /[0-9a-zA-Z]+[.)]/.test(fmt);
}

function richTextRunsToInline(rt: OneNoteRichTextIr): InlineContent {
  const runs: InlineRun[] = [];
  for (const raw of rt.runs) {
    const cleaned = cleanOneNoteText(raw.text, Boolean(raw.math));
    if (!cleaned) continue;
    const link = encodeLinkHref(raw.link);
    const color = nearestContentColor(raw.highlight, true) ?? nearestContentColor(raw.color, false);
    const marks: InlineMarks = {
      ...(raw.bold ? { bold: true } : {}),
      ...(raw.italic ? { italic: true } : {}),
      ...(raw.underline ? { underline: true } : {}),
      ...(raw.strikethrough ? { strike: true } : {}),
      ...(raw.code ? { code: true } : {}),
      ...(link ? { link } : {}),
      ...(color ? { color } : {}),
    };
    runs.push({
      text: cleaned,
      ...(Object.keys(marks).length ? { marks } : {}),
    });
  }
  return normalizeInlineContent(runs);
}

function inferRichTextKind(rt: OneNoteRichTextIr, lists: OneNoteListIr[]): { kind: BlockKind; checked?: boolean; language?: string } {
  const todoTag = rt.note_tags.find((t) => t.task_tag || (t.shape && /checkbox/i.test(t.shape)));
  if (todoTag) {
    return { kind: "todo", checked: Boolean(todoTag.completed) };
  }
  if (lists.length > 0) {
    return { kind: isNumberedList(lists[0]) ? "numbered" : "bullet" };
  }
  const styleId = rt.style_id?.trim().toLowerCase();
  if (styleId === "h1" || styleId === "heading1" || styleId === "pagetitle") return { kind: "heading1" };
  if (styleId === "h2" || styleId === "heading2") return { kind: "heading2" };
  if (styleId === "h3" || styleId === "heading3") return { kind: "heading3" };
  if (styleId === "h4" || styleId === "heading4") return { kind: "heading4" };
  if (styleId === "h5" || styleId === "heading5" || styleId === "h6") return { kind: "heading5" };
  if (styleId === "cite" || styleId === "blockquote" || styleId === "quote") return { kind: "quote" };
  if (styleId === "code") return { kind: "code", language: "text" };

  if (rt.runs.length > 0 && rt.runs.every((r) => r.code)) {
    return { kind: "code", language: "text" };
  }
  const sizes = rt.runs
    .filter((r) => cleanOneNoteText(r.text, Boolean(r.math)).trim().length > 0)
    .map((r) => r.font_size ?? rt.font_size ?? 22);
  if (sizes.length > 0) {
    const minSize = Math.min(...sizes);
    if (minSize >= 40) return { kind: "heading1" };
    if (minSize >= 32) return { kind: "heading2" };
    if (minSize >= 28) return { kind: "heading3" };
  }
  return { kind: "text" };
}

function resolveImageBlob(img: OneNoteImageIr, resolveBlob: OneNoteBlobResolver): { stored: StoredFile; renderAsImage: boolean } | null {
  const primary = img.blob_id !== undefined
    ? resolveBlob(img.blob_id, { filename: img.filename, extension: img.extension })
    : undefined;
  const preview = img.preview_blob_id !== undefined
    ? resolveBlob(img.preview_blob_id, { filename: img.filename, extension: img.preview_extension })
    : undefined;

  if (primary && isImageType(primary.type) && !/\.e?wmf$|\.emf$/i.test(primary.name)) {
    return { stored: primary, renderAsImage: true };
  }
  if (preview && isImageType(preview.type)) {
    return { stored: preview, renderAsImage: true };
  }
  if (primary) {
    return { stored: primary, renderAsImage: isImageType(primary.type) };
  }
  return null;
}

class BlockAccumulator {
  readonly blocks: Block[] = [];
  private readonly orders = new Map<string, number>();
  attachments = 0;

  constructor(private readonly idFactory: () => string) {}

  nextOrder(parentId: string | null): number {
    const key = parentId ?? "__root__";
    const next = (this.orders.get(key) ?? 0) + BLOCK_ORDER_STEP;
    this.orders.set(key, next);
    return next;
  }

  pushBlock(kind: BlockKind, options: Partial<Omit<Block, "id" | "kind">> = {}): Block {
    const parentId = options.parent_id ?? null;
    const block = createBlock(this.idFactory(), kind, {
      ...options,
      parent_id: parentId,
      order: options.order ?? this.nextOrder(parentId),
    });
    this.blocks.push(block);
    return block;
  }
}

function convertTableToBlock(
  acc: BlockAccumulator,
  parentId: string | null,
  table: OneNoteTableIr,
  idFactory: () => string,
  extraBlocks: Block[],
  resolveBlob: OneNoteBlobResolver,
): Block {
  const colors: Record<string, CellColor> = {};
  const cells: InlineContent[][] = table.contents.map((row, rIdx) =>
    row.map((cell, cIdx) => {
      const cellColor = nearestCellColor(cell.background_color);
      if (cellColor) colors[`${rIdx}:${cIdx}`] = cellColor;

      const cellRuns: InlineRun[] = [];
      let needNewline = false;
      const walkCellEl = (el: OneNoteOutlineElementIr) => {
        for (const c of el.contents) {
          if (c.kind === "rich_text") {
            const runs = richTextRunsToInline(c);
            if (runs.length) {
              if (needNewline) cellRuns.push({ text: "\n" });
              cellRuns.push(...runs);
              needNewline = true;
            }
          } else if (c.kind === "image") {
            const res = resolveImageBlob(c, resolveBlob);
            if (res) {
              acc.attachments += 1;
              if (res.renderAsImage) {
                if (needNewline) cellRuns.push({ text: "\n" });
                cellRuns.push({ text: MENTION_CHAR, mention: { kind: "image", file: res.stored } });
                needNewline = true;
              } else {
                extraBlocks.push(createBlock(idFactory(), "file", {
                  parent_id: parentId,
                  order: 0,
                  file: res.stored,
                  content: [{ text: res.stored.name }],
                }));
              }
            }
          } else if (c.kind === "embedded_file" && c.blob_id !== undefined) {
            const stored = resolveBlob(c.blob_id, { filename: c.filename });
            if (stored) {
              acc.attachments += 1;
              if (needNewline) cellRuns.push({ text: "\n" });
              cellRuns.push({ text: MENTION_CHAR, mention: { kind: "file", file: stored, display: "inline" } });
              needNewline = true;
            }
          }
        }
        for (const child of el.children) {
          if (child.kind === "element") walkCellEl(child);
        }
      };
      for (const el of cell.elements) walkCellEl(el);
      return normalizeInlineContent(cellRuns);
    }),
  );

  const widths = table.col_widths.map((w) =>
    typeof w === "number" && Number.isFinite(w) && w > 0 ? Math.round(w * ONE_NOTE_HALF_INCH_PX) : undefined,
  );
  const simple = tableFromCells(cells.length ? cells : [[[]]], () => idFactory(), {
    headerRow: table.contents.length > 1,
    widths,
    colors,
  });
  return acc.pushBlock("table", {
    parent_id: parentId,
    content: [],
    table: simple,
  });
}

function appendOutlineElement(
  acc: BlockAccumulator,
  parentId: string | null,
  el: OneNoteOutlineElementIr,
  resolveBlob: OneNoteBlobResolver,
  idFactory: () => string,
  extraInkOut?: Array<{ ink: OneNoteInkIr }>,
): string | null {
  let ownBlockId: string | null = null;
  let lastListOrContainerId: string | null = null;

  for (const content of el.contents) {
    if (content.kind === "rich_text") {
      if (content.embedded_inks.length && extraInkOut) {
        for (const ink of content.embedded_inks) extraInkOut.push({ ink });
      }
      const inline = richTextRunsToInline(content);
      if (!inline.length) continue;
      const inferred = inferRichTextKind(content, el.lists);
      const align = content.alignment !== "left" ? content.alignment : undefined;
      const block = acc.pushBlock(inferred.kind, {
        parent_id: parentId,
        content: inline,
        ...(inferred.checked === undefined ? {} : { checked: inferred.checked }),
        ...(inferred.language ? { language: inferred.language } : {}),
        ...(align ? { align } : {}),
      });
      ownBlockId ??= block.id;
      if (inferred.kind === "bullet" || inferred.kind === "numbered" || inferred.kind === "todo" || inferred.kind === "quote") {
        lastListOrContainerId = block.id;
      }
    } else if (content.kind === "table") {
      const extra: Block[] = [];
      const tableBlock = convertTableToBlock(acc, parentId, content, idFactory, extra, resolveBlob);
      for (const b of extra) {
        acc.pushBlock(b.kind, { ...b, parent_id: parentId, order: acc.nextOrder(parentId) });
      }
      ownBlockId ??= tableBlock.id;
    } else if (content.kind === "image") {
      const res = resolveImageBlob(content, resolveBlob);
      if (!res) continue;
      acc.attachments += 1;
      const block = res.renderAsImage
        ? acc.pushBlock("text", {
            parent_id: parentId,
            content: [{ text: MENTION_CHAR, mention: { kind: "image", file: res.stored, ...(content.width ? { width: Math.round(content.width * ONE_NOTE_HALF_INCH_PX) } : {}) } }],
          })
        : acc.pushBlock("file", {
            parent_id: parentId,
            file: res.stored,
            content: [{ text: res.stored.name }],
          });
      ownBlockId ??= block.id;
    } else if (content.kind === "embedded_file" && content.blob_id !== undefined) {
      const stored = resolveBlob(content.blob_id, { filename: content.filename });
      if (!stored) continue;
      acc.attachments += 1;
      const block = acc.pushBlock("file", {
        parent_id: parentId,
        file: stored,
        content: [{ text: stored.name }],
      });
      ownBlockId ??= block.id;
    } else if (content.kind === "ink" && content.strokes.length && extraInkOut) {
      extraInkOut.push({ ink: content });
    }
  }

  const childParent = lastListOrContainerId ?? parentId;
  appendOutlineItems(acc, childParent, el.children, resolveBlob, idFactory, extraInkOut);
  return ownBlockId;
}

function appendOutlineItems(
  acc: BlockAccumulator,
  parentId: string | null,
  items: OneNoteOutlineItemIr[],
  resolveBlob: OneNoteBlobResolver,
  idFactory: () => string,
  extraInkOut?: Array<{ ink: OneNoteInkIr }>,
): void {
  for (const item of items) {
    if (item.kind === "group") {
      appendOutlineItems(acc, parentId, item.items, resolveBlob, idFactory, extraInkOut);
    } else {
      appendOutlineElement(acc, parentId, item, resolveBlob, idFactory, extraInkOut);
    }
  }
}

/* ── Canvas Page Converter ──────────────────────────────────────────────── */

interface WorldStroke {
  points: [number, number][];
  width: number;
  color: string;
  opacity?: number;
}

function extractWorldStrokes(ink: OneNoteInkIr, fallbackOffset?: { xPx: number; yPx: number }): WorldStroke[] {
  const ox = typeof ink.offset_horizontal === "number" && Number.isFinite(ink.offset_horizontal)
    ? ink.offset_horizontal * ONE_NOTE_HALF_INCH_PX
    : (fallbackOffset?.xPx ?? 0);
  const oy = typeof ink.offset_vertical === "number" && Number.isFinite(ink.offset_vertical)
    ? ink.offset_vertical * ONE_NOTE_HALF_INCH_PX
    : (fallbackOffset?.yPx ?? 0);

  const out: WorldStroke[] = [];
  for (const stroke of ink.strokes) {
    if (!stroke.points.length) continue;
    const pts: [number, number][] = stroke.points.map(([ix, iy]) => [
      ix * ONE_NOTE_INK_TO_PX + ox,
      iy * ONE_NOTE_INK_TO_PX + oy,
    ]);
    out.push({
      points: pts,
      width: onenoteStrokeWidthPx(stroke.width),
      color: onenoteInkColorHex(stroke.color),
      opacity: onenoteStrokeOpacity(stroke.transparency),
    });
  }
  return out;
}

function packWorldStrokesToCanvasBlocks(
  acc: BlockAccumulator,
  strokes: WorldStroke[],
  idFactory: () => string,
): void {
  if (!strokes.length) return;
  let activeFrame: CanvasFrame | null = null;
  let activeInk: NonNullable<Block["ink"]> | null = null;

  const flush = () => {
    if (activeFrame && activeInk && activeInk.strokes.length) {
      acc.pushBlock("canvas_ink", {
        parent_id: null,
        content: [],
        frame: { ...activeFrame, z: 20 },
        ink: activeInk,
      });
    }
    activeFrame = null;
    activeInk = null;
  };

  for (const st of strokes) {
    const strokeId = idFactory();
    if (!activeFrame || !activeInk) {
      const created = strokeToNormalizedInk(st.points, st.width, st.color, strokeId, st.opacity);
      activeFrame = created.frame;
      activeInk = created.ink;
      continue;
    }
    const appended = appendStrokeToInkBlock(
      activeFrame,
      activeInk,
      st.points,
      st.width,
      st.color,
      strokeId,
      st.opacity,
    );
    if (appended.ok) {
      activeFrame = appended.frame;
      activeInk = appended.ink;
    } else {
      flush();
      const created = strokeToNormalizedInk(st.points, st.width, st.color, strokeId, st.opacity);
      activeFrame = created.frame;
      activeInk = created.ink;
    }
  }
  flush();
}

function convertPageToCanvas(
  page: OneNotePageIr,
  resolveBlob: OneNoteBlobResolver,
  idFactory: () => string,
): { blocks: Block[]; attachments: number } {
  const acc = new BlockAccumulator(idFactory);
  const placedNodes: Array<{
    kind: "outline" | "image" | "file";
    rect: Rect;
    z: number;
    content: OneNotePageContentIr;
  }> = [];
  const rawStrokes: WorldStroke[] = [];
  let fallbackY = 48;

  for (const content of page.contents) {
    if (content.kind === "outline") {
      if (!hasAnyOutlineContent(content)) continue;
      const rect = outlineWorldRect(content, fallbackY);
      fallbackY = Math.max(fallbackY, rect.y + rect.h + 24);
      placedNodes.push({ kind: "outline", rect, z: 10, content });
    } else if (content.kind === "image") {
      const rect = mediaWorldRect(content, fallbackY);
      fallbackY = Math.max(fallbackY, rect.y + rect.h + 24);
      placedNodes.push({ kind: "image", rect, z: content.is_background ? 0 : 10, content });
    } else if (content.kind === "embedded_file") {
      const rect = mediaWorldRect(content, fallbackY);
      fallbackY = Math.max(fallbackY, rect.y + rect.h + 24);
      placedNodes.push({ kind: "file", rect, z: 10, content });
    } else if (content.kind === "ink") {
      rawStrokes.push(...extractWorldStrokes(content));
    }
  }

  // First collect any strokes nested inside outlines so bounding origin covers them too.
  let minX = Infinity;
  let minY = Infinity;
  for (const node of placedNodes) {
    minX = Math.min(minX, node.rect.x);
    minY = Math.min(minY, node.rect.y);
  }
  for (const st of rawStrokes) {
    for (const [x, y] of st.points) {
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
    }
  }
  const shiftX = Number.isFinite(minX) ? 48 - minX : 0;
  const shiftY = Number.isFinite(minY) ? 48 - minY : 0;

  const extraEmbeddedInks: Array<{ ink: OneNoteInkIr; cardRect: Rect }> = [];
  for (const node of placedNodes) {
    const frame: CanvasFrame = {
      x: Math.round((node.rect.x + shiftX) * 100) / 100,
      y: Math.round((node.rect.y + shiftY) * 100) / 100,
      w: Math.round(node.rect.w * 100) / 100,
      h: Math.round(node.rect.h * 100) / 100,
      z: node.z,
    };
    if (node.content.kind === "outline") {
      const card = acc.pushBlock("canvas_card", { parent_id: null, content: [], frame });
      const cardInks: Array<{ ink: OneNoteInkIr }> = [];
      appendOutlineItems(acc, card.id, node.content.items, resolveBlob, idFactory, cardInks);
      for (const ci of cardInks) extraEmbeddedInks.push({ ink: ci.ink, cardRect: frame });
    } else if (node.content.kind === "image") {
      const res = resolveImageBlob(node.content, resolveBlob);
      if (!res) continue;
      acc.attachments += 1;
      if (res.renderAsImage) {
        acc.pushBlock("text", {
          parent_id: null,
          content: [{ text: MENTION_CHAR, mention: { kind: "image", file: res.stored, width: Math.round(frame.w) } }],
          frame,
        });
      } else {
        acc.pushBlock("file", {
          parent_id: null,
          file: res.stored,
          content: [{ text: res.stored.name }],
          frame,
        });
      }
    } else if (node.content.kind === "embedded_file" && node.content.blob_id !== undefined) {
      const stored = resolveBlob(node.content.blob_id, { filename: node.content.filename });
      if (!stored) continue;
      acc.attachments += 1;
      acc.pushBlock("file", {
        parent_id: null,
        file: stored,
        content: [{ text: stored.name }],
        frame,
      });
    }
  }

  const shiftedStrokes: WorldStroke[] = [
    ...rawStrokes.map((st) => ({
      ...st,
      points: st.points.map(([x, y]): [number, number] => [x + shiftX, y + shiftY]),
    })),
    ...extraEmbeddedInks.flatMap(({ ink, cardRect }) =>
      extractWorldStrokes(ink, { xPx: cardRect.x, yPx: cardRect.y }),
    ),
  ];

  packWorldStrokesToCanvasBlocks(acc, shiftedStrokes, idFactory);
  return { blocks: acc.blocks, attachments: acc.attachments };
}

/* ── Document Page Converter ────────────────────────────────────────────── */

function convertPageToDocument(
  page: OneNotePageIr,
  resolveBlob: OneNoteBlobResolver,
  idFactory: () => string,
  warningsOut: string[],
): { blocks: Block[]; attachments: number } {
  const acc = new BlockAccumulator(idFactory);
  const sortable = page.contents.map((content, idx) => {
    const rect = content.kind === "outline"
      ? outlineWorldRect(content, idx * 48)
      : (content.kind === "image" || content.kind === "embedded_file")
        ? mediaWorldRect(content, idx * 48)
        : { x: 0, y: (content.kind === "ink" && content.offset_vertical ? content.offset_vertical * ONE_NOTE_HALF_INCH_PX : idx * 48), w: 0, h: 0 };
    return { content, rect, idx };
  });

  sortable.sort((a, b) => {
    const bandA = Math.floor(a.rect.y / 48);
    const bandB = Math.floor(b.rect.y / 48);
    return bandA - bandB || a.rect.x - b.rect.x || a.rect.y - b.rect.y || a.idx - b.idx;
  });

  let skippedStrokes = 0;
  for (const item of sortable) {
    const c = item.content;
    if (c.kind === "outline") {
      if (!hasAnyOutlineContent(c)) continue;
      const embInks: Array<{ ink: OneNoteInkIr }> = [];
      appendOutlineItems(acc, null, c.items, resolveBlob, idFactory, embInks);
      for (const ei of embInks) skippedStrokes += ei.ink.strokes.length;
    } else if (c.kind === "image") {
      const res = resolveImageBlob(c, resolveBlob);
      if (!res) continue;
      acc.attachments += 1;
      if (res.renderAsImage) {
        acc.pushBlock("text", {
          parent_id: null,
          content: [{ text: MENTION_CHAR, mention: { kind: "image", file: res.stored, ...(c.width ? { width: Math.round(c.width * ONE_NOTE_HALF_INCH_PX) } : {}) } }],
        });
      } else {
        acc.pushBlock("file", {
          parent_id: null,
          file: res.stored,
          content: [{ text: res.stored.name }],
        });
      }
    } else if (c.kind === "embedded_file" && c.blob_id !== undefined) {
      const stored = resolveBlob(c.blob_id, { filename: c.filename });
      if (!stored) continue;
      acc.attachments += 1;
      acc.pushBlock("file", {
        parent_id: null,
        file: stored,
        content: [{ text: stored.name }],
      });
    } else if (c.kind === "ink") {
      skippedStrokes += c.strokes.length;
    }
  }

  if (skippedStrokes > 0) {
    if (page.recognized_lines?.length) {
      for (const line of page.recognized_lines) {
        acc.pushBlock("quote", {
          parent_id: null,
          content: [{ text: `手写识别：${line}` }],
        });
      }
    }
    warningsOut.push(`页面「${page.title}」包含 ${skippedStrokes} 笔手写墨迹，按文档模式导入已跳过矢量笔画（可使用自动或画布模式保留）。`);
  }

  return { blocks: acc.blocks, attachments: acc.attachments };
}

/* ── Section Conversion & Internal Link Rewrite ─────────────────────────── */

export function convertOneNoteSection(
  section: OneNoteSectionIr,
  options: ConvertSectionOptions,
): ConvertSectionResult {
  const pages: OneNotePageBuild[] = [];
  const levelStack: Array<{ level: number; pageId: string }> = [];
  let canvasPages = 0;
  let documentPages = 0;
  let attachments = 0;
  const warnings = [...section.warnings];

  for (const pageIr of section.pages) {
    const pageId = options.idFactory();
    const level = Number.isFinite(pageIr.level) ? pageIr.level : 1;
    while (levelStack.length && levelStack[levelStack.length - 1].level >= level) {
      levelStack.pop();
    }
    const parentId = levelStack.length ? levelStack[levelStack.length - 1].pageId : options.sectionPageId;
    levelStack.push({ level, pageId });

    if (options.linkIndex) {
      const normGuid = normalizeOneNoteGuid(pageIr.id);
      if (normGuid && !options.linkIndex.byGuid.has(normGuid)) {
        options.linkIndex.byGuid.set(normGuid, pageId);
      }
      const normTitle = pageIr.title.trim().toLowerCase();
      if (normTitle) {
        if (!options.linkIndex.byTitle.has(normTitle)) options.linkIndex.byTitle.set(normTitle, pageId);
        const secKey = `${section.display_name.trim().toLowerCase()}::${normTitle}`;
        if (!options.linkIndex.bySectionTitle.has(secKey)) options.linkIndex.bySectionTitle.set(secKey, pageId);
      }
    }

    const kind = classifyOneNotePage(pageIr, options.mode);
    if (kind === "canvas") {
      canvasPages += 1;
      const converted = convertPageToCanvas(pageIr, options.resolveBlob, options.idFactory);
      attachments += converted.attachments;
      pages.push({
        id: pageId,
        title: pageIr.title || "无标题页面",
        parentId,
        kind: "canvas",
        canvas: { background: "dot" },
        blocks: converted.blocks,
      });
    } else {
      documentPages += 1;
      const converted = convertPageToDocument(pageIr, options.resolveBlob, options.idFactory, warnings);
      attachments += converted.attachments;
      pages.push({
        id: pageId,
        title: pageIr.title || "无标题页面",
        parentId,
        kind: "document",
        blocks: converted.blocks,
      });
    }
  }

  return { pages, canvasPages, documentPages, attachments, warnings };
}

function matchOneNoteTarget(rawHref: string, index: OneNoteLinkIndex): string | undefined {
  const guidMatch = /page-id=\{?([0-9a-f-]{16,40})\}?/i.exec(rawHref);
  if (guidMatch) {
    const byId = index.byGuid.get(normalizeOneNoteGuid(guidMatch[1]));
    if (byId) return byId;
  }

  let body = rawHref.replace(/^onenote:/i, "");
  const secMatch = /(?:^|\/)([^/#?]+)\.one#/i.exec(body);
  const hashPos = body.indexOf("#");
  if (hashPos >= 0) body = body.slice(hashPos + 1);
  const fragment = body.split("&")[0]?.trim() ?? "";
  let decoded = fragment;
  try {
    decoded = decodeURIComponent(fragment);
  } catch { /* keep literal */ }
  const normTitle = decoded.trim().toLowerCase();
  if (!normTitle) return undefined;

  if (secMatch) {
    let secName = secMatch[1];
    try { secName = decodeURIComponent(secName); } catch { /* keep */ }
    const scoped = index.bySectionTitle.get(`${secName.trim().toLowerCase()}::${normTitle}`);
    if (scoped) return scoped;
  }
  return index.byTitle.get(normTitle);
}

/** Rewrites deferred `#__onenote__:` link placeholders inside converted blocks into
 *  native `page` mentions when the target imported page exists, or strips back to text. */
export function resolveOneNoteInternalLinks(
  pages: readonly OneNotePageBuild[],
  index: OneNoteLinkIndex,
  unresolvedOut: string[],
): number {
  let resolvedCount = 0;

  const rewriteRuns = (runs: InlineContent): InlineContent => {
    let touched = false;
    const next: InlineRun[] = [];
    for (const run of runs) {
      const link = run.marks?.link;
      if (!link || !link.startsWith(INTERNAL_ONENOTE_LINK_PREFIX)) {
        next.push(run);
        continue;
      }
      touched = true;
      let rawHref = link.slice(INTERNAL_ONENOTE_LINK_PREFIX.length);
      try { rawHref = decodeURIComponent(rawHref); } catch { /* literal */ }
      const targetId = matchOneNoteTarget(rawHref, index);
      if (targetId) {
        resolvedCount += 1;
        next.push({ text: MENTION_CHAR, mention: { kind: "page", page_id: targetId } });
      } else {
        if (unresolvedOut.length < 50) unresolvedOut.push(run.text || rawHref);
        const { link: _dropped, ...restMarks } = run.marks ?? {};
        next.push({
          text: run.text,
          ...(Object.keys(restMarks).length ? { marks: restMarks } : {}),
        });
      }
    }
    return touched ? normalizeInlineContent(next) : runs;
  };

  for (const page of pages) {
    for (const block of page.blocks) {
      block.content = rewriteRuns(block.content);
      if (block.kind === "table" && block.table) {
        for (const row of Object.values(block.table.rows)) {
          for (const [colId, cellRuns] of Object.entries(row.cells)) {
            row.cells[colId] = rewriteRuns(cellRuns);
          }
        }
      }
    }
  }

  return resolvedCount;
}
