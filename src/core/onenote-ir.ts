import { isKeptLink } from "./inline-content";
import type { CellColor } from "./simple-table";
import type { Block, CanvasConfig, ContentColor, StoredFile } from "./types";

/* OneNote WASM JSON IR types, unit/color conversion, and text cleanup helpers. */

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

export function encodeLinkHref(rawHref: string | undefined): string | undefined {
  if (!rawHref) return undefined;
  const trimmed = rawHref.trim();
  if (!trimmed) return undefined;
  if (/^onenote:/i.test(trimmed)) {
    return `${INTERNAL_ONENOTE_LINK_PREFIX}${encodeURIComponent(trimmed)}`;
  }
  if (/^www\./i.test(trimmed)) return `https://${trimmed}`;
  return isKeptLink(trimmed) ? trimmed : undefined;
}
