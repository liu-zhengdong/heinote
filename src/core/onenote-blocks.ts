import { BLOCK_ORDER_STEP, createBlock } from "./block-tree";
import { appendStrokeToInkBlock, CANVAS_DEFAULT_FRAME, strokeToNormalizedInk } from "./canvas";
import { isImageType } from "./files";
import { MENTION_CHAR, normalizeInlineContent } from "./inline-content";
import { tableFromCells, type CellColor } from "./simple-table";
import {
  cleanOneNoteText,
  encodeLinkHref,
  nearestCellColor,
  nearestContentColor,
  ONE_NOTE_HALF_INCH_PX,
  ONE_NOTE_INK_TO_PX,
  onenoteInkColorHex,
  onenoteStrokeOpacity,
  onenoteStrokeWidthPx,
  type OneNoteBlobResolver,
  type OneNoteEmbeddedFileIr,
  type OneNoteImageIr,
  type OneNoteImportMode,
  type OneNoteInkIr,
  type OneNoteListIr,
  type OneNoteOutlineElementIr,
  type OneNoteOutlineIr,
  type OneNoteOutlineItemIr,
  type OneNotePageIr,
  type OneNoteRichTextIr,
  type OneNoteTableIr,
} from "./onenote-ir";
import type { Block, BlockKind, CanvasFrame, InlineContent, InlineMarks, InlineRun, StoredFile } from "./types";

/* ── Smart Page Classification (auto | canvas | document) ───────────────── */

export interface OneNoteRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function hasAnyOutlineContent(outline: OneNoteOutlineIr): boolean {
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
          let wrapped = 0;
          for (const seg of cleaned.split("\n")) {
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

export function outlineWorldRect(outline: OneNoteOutlineIr, fallbackY: number): OneNoteRect {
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

export function mediaWorldRect(item: OneNoteImageIr | OneNoteEmbeddedFileIr, fallbackY: number): OneNoteRect {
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

  const outlineRects: OneNoteRect[] = [];
  const mediaRects: OneNoteRect[] = [];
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

export function resolveImageBlob(img: OneNoteImageIr, resolveBlob: OneNoteBlobResolver): { stored: StoredFile; renderAsImage: boolean } | null {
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

export class BlockAccumulator {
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

export function appendMediaBlock(
  acc: BlockAccumulator,
  parentId: string | null,
  content: ({ kind: "image" } & OneNoteImageIr) | ({ kind: "embedded_file" } & OneNoteEmbeddedFileIr),
  resolveBlob: OneNoteBlobResolver,
  frame?: CanvasFrame,
): Block | null {
  if (content.kind === "image") {
    const res = resolveImageBlob(content, resolveBlob);
    if (!res) return null;
    acc.attachments += 1;
    const widthPx = frame
      ? Math.round(frame.w)
      : (content.width ? Math.round(content.width * ONE_NOTE_HALF_INCH_PX) : undefined);
    if (res.renderAsImage) {
      return acc.pushBlock("text", {
        parent_id: parentId,
        content: [{ text: MENTION_CHAR, mention: { kind: "image", file: res.stored, ...(widthPx !== undefined ? { width: widthPx } : {}) } }],
        ...(frame ? { frame } : {}),
      });
    }
    return acc.pushBlock("file", {
      parent_id: parentId,
      file: res.stored,
      content: [{ text: res.stored.name }],
      ...(frame ? { frame } : {}),
    });
  }
  if (content.blob_id === undefined) return null;
  const stored = resolveBlob(content.blob_id, { filename: content.filename });
  if (!stored) return null;
  acc.attachments += 1;
  return acc.pushBlock("file", {
    parent_id: parentId,
    file: stored,
    content: [{ text: stored.name }],
    ...(frame ? { frame } : {}),
  });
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
    } else if (content.kind === "image" || content.kind === "embedded_file") {
      const block = appendMediaBlock(acc, parentId, content, resolveBlob);
      if (block) ownBlockId ??= block.id;
    } else if (content.kind === "ink" && content.strokes.length && extraInkOut) {
      extraInkOut.push({ ink: content });
    }
  }

  const childParent = lastListOrContainerId ?? parentId;
  appendOutlineItems(acc, childParent, el.children, resolveBlob, idFactory, extraInkOut);
  return ownBlockId;
}

export function appendOutlineItems(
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

/* ── World Ink Packing ──────────────────────────────────────────────────── */

export interface WorldStroke {
  points: [number, number][];
  width: number;
  color: string;
  opacity?: number;
}

export function extractWorldStrokes(ink: OneNoteInkIr, fallbackOffset?: { xPx: number; yPx: number }): WorldStroke[] {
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

export function packWorldStrokesToCanvasBlocks(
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
