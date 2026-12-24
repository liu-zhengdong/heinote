import { inlinePlainText, type DescribeMention } from "./inline-content";
import { tableGrid } from "./simple-table";
import {
  effectiveSlideTheme,
  effectiveSlideTransition,
  orderedSlides,
  resolveSlideEdgeGeometry,
  SLIDE_HEIGHT,
  SLIDE_SAFE_MARGIN,
  SLIDE_WIDTH,
  slideEdges,
  slideTitleText,
  slideVisualElements,
} from "./slides";
import type { Block, BlockTree, CanvasFrame, InlineContent, LoadedNotePage, StoredFile } from "./types";

export interface RenderSlideSvgOptions {
  /** Optional hook to embed image/SVG attachments as data URIs inside the rendered SVG preview. */
  resolveFileDataUri?: (file: StoredFile) => string | null;
}

export interface SlideLintWarning {
  code: "out_of_bounds" | "overlap" | "text_overflow";
  elementId: string;
  otherElementId?: string;
  overlapRatio?: number;
  message: string;
}

export interface SerializedSlideElement {
  id: string;
  kind: Block["kind"];
  frame: CanvasFrame;
  color?: string;
  shape?: string;
  summary: string;
  file?: Pick<StoredFile, "name" | "path" | "type" | "width" | "height">;
  table?: { columns: string[]; rows: string[][] };
  childrenCount?: number;
}

export interface SerializedSlideEdge {
  id: string;
  from: string;
  to: string;
  from_side?: string;
  to_side?: string;
  from_point?: number[];
  to_point?: number[];
  arrow?: string;
  style?: string;
  label?: string;
}

export interface SerializedSlide {
  index: number;
  slideId: string;
  title: string;
  layout: string;
  theme: string;
  background: string;
  transition: string;
  notes: string;
  warnings: SlideLintWarning[];
  elements: SerializedSlideElement[];
  edges: SerializedSlideEdge[];
}

export interface SerializedDeck {
  pageId: string;
  title: string;
  theme: string;
  ratio: "16:9";
  transition: string;
  showPublicNotes: boolean;
  slideCount: number;
  slides: SerializedSlide[];
}

function cardChildBlocks(tree: BlockTree, cardId: string): Block[] {
  return Object.values(tree.by_id)
    .filter((b) => b.parent_id === cardId)
    .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
}

function elementTextLines(tree: BlockTree, block: Block): string[] {
  const lines: string[] = [];
  const head = inlinePlainText(block.content).trim();
  if (head) lines.push(head);
  if (block.kind === "canvas_card") {
    for (const child of cardChildBlocks(tree, block.id)) {
      const txt = inlinePlainText(child.content).trim();
      if (txt) lines.push(txt);
    }
  }
  return lines;
}

function extractTableMatrix(block: Block): { columns: string[]; rows: string[][] } | null {
  if (block.kind !== "table" || !block.table) return null;
  const grid = tableGrid(block.table);
  const matrix = grid.rows.map((row) => grid.columns.map((col) => inlinePlainText(row.cells[col.id] ?? []).trim()));
  if (grid.header_row && matrix.length > 0) {
    return { columns: matrix[0], rows: matrix.slice(1) };
  }
  return { columns: grid.columns.map((_, idx) => `列 ${idx + 1}`), rows: matrix };
}

function isFramelessImage(block: Block): boolean {
  return block.kind === "file" && !block.color && !inlinePlainText(block.content).trim();
}

function isIntentionalLayerPair(a: Block, b: Block): boolean {
  const za = a.frame?.z ?? 2;
  const zb = b.frame?.z ?? 2;
  // Background / backdrop layer (z <= 1) intentionally sits beneath foreground elements (z >= 2).
  if ((za <= 1 && zb >= 2) || (zb <= 1 && za >= 2)) return true;
  // Frameless vector/image backdrop under foreground text/card.
  if (isFramelessImage(a) && b.kind === "canvas_card" && za < zb) return true;
  if (isFramelessImage(b) && a.kind === "canvas_card" && zb < za) return true;
  return false;
}

function estimateCardRequiredArea(tree: BlockTree, card: Block): number {
  let req = 0;
  const head = inlinePlainText(card.content).trim();
  if (head) req += head.length * 760;
  for (const child of cardChildBlocks(tree, card.id)) {
    const len = inlinePlainText(child.content).trim().length;
    if (!len) continue;
    const perChar = child.kind === "heading1"
      ? 1100
      : child.kind === "heading2"
        ? 860
        : child.kind === "heading3"
          ? 640
          : child.kind === "heading5"
            ? 240
            : 460;
    req += len * perChar;
  }
  return req;
}

/** Deterministic millisecond geometry linter for Agent self-verification. */
export function lintSlideGeometry(tree: BlockTree, slideId: string): SlideLintWarning[] {
  const elements = slideVisualElements(tree, slideId);
  const warnings: SlideLintWarning[] = [];

  for (const el of elements) {
    const f = el.frame;
    if (!f) continue;
    if (
      f.x < SLIDE_SAFE_MARGIN ||
      f.y < SLIDE_SAFE_MARGIN ||
      f.x + f.w > SLIDE_WIDTH - SLIDE_SAFE_MARGIN ||
      f.y + f.h > SLIDE_HEIGHT - SLIDE_SAFE_MARGIN
    ) {
      warnings.push({
        code: "out_of_bounds",
        elementId: el.id,
        message: `元素 ${el.id} 超出 1600×900 安全边距 (${Math.round(f.x)}, ${Math.round(f.y)}, ${Math.round(f.w)}×${Math.round(f.h)})`,
      });
    }
    if (el.kind === "canvas_card") {
      const charCount = elementTextLines(tree, el).join(" ").length;
      const area = f.w * f.h;
      const required = estimateCardRequiredArea(tree, el);
      if (charCount > 45 && area < required) {
        warnings.push({
          code: "text_overflow",
          elementId: el.id,
          message: `卡片 ${el.id} 文字约 ${charCount} 字，相对框面积偏紧，可能溢出`,
        });
      }
    }
  }

  for (let i = 0; i < elements.length; i++) {
    const a = elements[i].frame;
    if (!a) continue;
    for (let j = i + 1; j < elements.length; j++) {
      const b = elements[j].frame;
      if (!b) continue;
      if (elements[i].kind === "canvas_ink" || elements[j].kind === "canvas_ink") continue;
      if (isIntentionalLayerPair(elements[i], elements[j])) continue;
      const ix = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
      const iy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
      const inter = ix * iy;
      if (inter > 400) {
        const minArea = Math.max(1, Math.min(a.w * a.h, b.w * b.h));
        const ratio = Math.round((inter / minArea) * 100);
        if (ratio >= 5) {
          warnings.push({
            code: "overlap",
            elementId: elements[j].id,
            otherElementId: elements[i].id,
            overlapRatio: ratio,
            message: `${elements[i].id} 与 ${elements[j].id} 存在 ${ratio}% 重叠`,
          });
        }
      }
    }
  }
  return warnings;
}

export function serializeOneSlide(page: LoadedNotePage, slide: Block, index: number): SerializedSlide {
  const tree = page.block_tree;
  const visuals = slideVisualElements(tree, slide.id);
  const edges = slideEdges(tree, slide.id);
  const elements: SerializedSlideElement[] = visuals.map((el) => {
    const lines = elementTextLines(tree, el);
    const table = extractTableMatrix(el);
    const summary = table
      ? `Table(${table.rows.length}×${table.columns.length}): ${table.columns.join(" | ")}`
      : el.kind === "file"
        ? (lines[0] || el.file?.name || "图片附件")
        : lines.join(" / ").slice(0, 220);
    return {
      id: el.id,
      kind: el.kind,
      frame: el.frame!,
      ...(el.color ? { color: el.color } : {}),
      ...(el.shape?.kind ? { shape: el.shape.kind } : {}),
      summary,
      ...(el.file ? { file: { name: el.file.name, path: el.file.path, type: el.file.type, width: el.file.width, height: el.file.height } } : {}),
      ...(table ? { table } : {}),
      ...(el.kind === "canvas_card" ? { childrenCount: cardChildBlocks(tree, el.id).length } : {}),
    };
  });

  const serializedEdges: SerializedSlideEdge[] = edges.map((edgeBlk) => ({
    id: edgeBlk.id,
    from: edgeBlk.edge!.from,
    to: edgeBlk.edge!.to,
    ...(edgeBlk.edge!.from_side ? { from_side: edgeBlk.edge!.from_side } : {}),
    ...(edgeBlk.edge!.to_side ? { to_side: edgeBlk.edge!.to_side } : {}),
    ...(edgeBlk.edge!.from_point ? { from_point: edgeBlk.edge!.from_point } : {}),
    ...(edgeBlk.edge!.to_point ? { to_point: edgeBlk.edge!.to_point } : {}),
    ...(edgeBlk.edge!.arrow ? { arrow: edgeBlk.edge!.arrow } : {}),
    ...(edgeBlk.edge!.style ? { style: edgeBlk.edge!.style } : {}),
    ...(inlinePlainText(edgeBlk.content).trim() ? { label: inlinePlainText(edgeBlk.content).trim() } : {}),
  }));

  return {
    index: index + 1,
    slideId: slide.id,
    title: slideTitleText(slide, index),
    layout: slide.slide?.layout ?? "blank",
    theme: effectiveSlideTheme(page.slides, slide.slide),
    background: slide.slide?.background ?? "inherit",
    transition: effectiveSlideTransition(page.slides, slide.slide),
    notes: slide.slide?.notes ?? "",
    warnings: lintSlideGeometry(tree, slide.id),
    elements,
    edges: serializedEdges,
  };
}

export function serializeSlidesForAgent(page: LoadedNotePage, slideRef?: string): SerializedDeck {
  const slides = orderedSlides(page.block_tree);
  let filtered = slides.map((s, idx) => serializeOneSlide(page, s, idx));
  if (slideRef) {
    const asNum = Number(slideRef);
    filtered = filtered.filter((item) => item.slideId === slideRef || (Number.isInteger(asNum) && item.index === asNum));
  }
  return {
    pageId: page.id,
    title: page.title || "",
    theme: page.slides?.theme ?? "paper",
    ratio: "16:9",
    transition: page.slides?.transition ?? "fade",
    showPublicNotes: Boolean(page.slides?.show_public_notes),
    slideCount: slides.length,
    slides: filtered,
  };
}

export function slidesPageToMarkdown(
  page: LoadedNotePage,
  _titleOf?: (pageId: string) => string,
  href?: (file: StoredFile) => string,
  _describe?: DescribeMention,
): string {
  const slides = orderedSlides(page.block_tree);
  if (!slides.length) return "";
  const sections: string[] = [];
  slides.forEach((slide, idx) => {
    const lines: string[] = [];
    const title = slideTitleText(slide, idx);
    const layout = slide.slide?.layout ?? "blank";
    lines.push(`## 第 ${idx + 1} 页 · ${title} (${layout})`);
    for (const el of slideVisualElements(page.block_tree, slide.id)) {
      if (el.kind === "file" && el.file) {
        const cap = inlinePlainText(el.content).trim() || el.file.name;
        const url = href ? href(el.file) : el.file.path;
        lines.push(`![${cap}](${url})`);
      } else if (el.kind === "table") {
        const tbl = extractTableMatrix(el);
        if (tbl && tbl.columns.length) {
          lines.push(`| ${tbl.columns.join(" | ")} |`);
          lines.push(`| ${tbl.columns.map(() => "---").join(" | ")} |`);
          for (const row of tbl.rows) lines.push(`| ${row.join(" | ")} |`);
        }
      } else {
        const textLines = elementTextLines(page.block_tree, el);
        for (const t of textLines) lines.push(t);
      }
    }
    const edges = slideEdges(page.block_tree, slide.id);
    if (edges.length) {
      lines.push("连线标注：");
      for (const ed of edges) {
        const pt = ed.edge?.to_point ? ` @ [${ed.edge.to_point[0]}, ${ed.edge.to_point[1]}]` : "";
        const label = inlinePlainText(ed.content).trim();
        lines.push(`- ${ed.edge!.from} -> ${ed.edge!.to}${pt}${label ? ` (${label})` : ""}`);
      }
    }
    const notes = slide.slide?.notes?.trim();
    if (notes) {
      lines.push("", `> 演讲者备注：${notes.replace(/\n+/g, " / ")}`);
    }
    sections.push(lines.join("\n"));
  });
  return sections.join("\n\n---\n\n");
}

function escXml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

interface SvgPalette {
  bg: string;
  card: string;
  cardStroke: string;
  line: string;
  ink: string;
  muted: string;
  acc: string;
  accSoft: string;
  rx: number;
  isBrief: boolean;
  isDark: boolean;
}

function svgPalette(theme: string): SvgPalette {
  if (theme === "ink") {
    return { bg: "#171716", card: "#222220", cardStroke: "#353431", line: "#353431", ink: "#f3f2ee", muted: "#a6a39b", acc: "#5aa9fa", accSoft: "rgba(90,169,250,0.16)", rx: 14, isBrief: false, isDark: true };
  }
  if (theme === "sand") {
    return { bg: "#fbf8f1", card: "#f4eee2", cardStroke: "#dfd4bf", line: "#dfd4bf", ink: "#26221c", muted: "#766e62", acc: "#b86c22", accSoft: "rgba(184,108,34,0.14)", rx: 14, isBrief: false, isDark: false };
  }
  if (theme === "brief") {
    return { bg: "#ffffff", card: "#f1f2f4", cardStroke: "none", line: "rgba(24,26,31,0.10)", ink: "#1b1e23", muted: "#4d535e", acc: "#b81d24", accSoft: "rgba(184,29,36,0.08)", rx: 4, isBrief: true, isDark: false };
  }
  return { bg: "#ffffff", card: "#fafaf8", cardStroke: "#e6e5e1", line: "#e6e5e1", ink: "#1f1e1b", muted: "#6f6d66", acc: "#2383e2", accSoft: "rgba(35,131,226,0.11)", rx: 14, isBrief: false, isDark: false };
}

function resolveToneTextHex(color: string | undefined, pal: SvgPalette): string | null {
  if (!color || color.endsWith("_background")) return null;
  if (color === "red") return pal.isBrief ? "#b81d24" : pal.isDark ? "#ff7369" : "#d44c47";
  if (color === "blue") return pal.isDark ? "#5aa9fa" : "#2383e2";
  if (color === "gray") return pal.muted;
  if (color === "orange") return pal.isDark ? "#ffa344" : "#d9730d";
  if (color === "yellow") return pal.isDark ? "#ffdc49" : "#cb912f";
  if (color === "green") return pal.isDark ? "#4dab9a" : "#2f855a";
  if (color === "purple") return pal.isDark ? "#9a6dd7" : "#805ad5";
  if (color === "pink") return pal.isDark ? "#e255a1" : "#c53075";
  if (color === "brown") return pal.isDark ? "#ba856f" : "#8b5a2b";
  return null;
}

function cardSvgFill(color: string | undefined, pal: SvgPalette): { fill: string; stroke: string } {
  if (!color || !color.endsWith("_background")) return { fill: "none", stroke: "none" };
  if (color === "blue_background") return { fill: pal.accSoft, stroke: "none" };
  if (color === "red_background") return { fill: "rgba(184,29,36,0.08)", stroke: "none" };
  if (color === "yellow_background" || color === "orange_background") return { fill: "rgba(203,145,47,0.13)", stroke: "rgba(203,145,47,0.35)" };
  if (color === "green_background") return { fill: "rgba(47,133,90,0.10)", stroke: "none" };
  if (color === "purple_background") return { fill: "rgba(128,90,213,0.10)", stroke: "none" };
  return { fill: pal.card, stroke: pal.cardStroke };
}

function renderInlineTspans(runs: InlineContent, maxChars: number, defaultFill: string, defaultWeight: number, pal: SvgPalette): string {
  let remaining = maxChars;
  const out: string[] = [];
  for (const run of runs) {
    if (remaining <= 0) break;
    const raw = run.text.replace(/\n+/g, " ");
    if (!raw) continue;
    const clipped = raw.length > remaining ? `${raw.slice(0, Math.max(1, remaining - 1))}…` : raw;
    remaining -= clipped.length;
    const fill = resolveToneTextHex(run.marks?.color, pal) ?? defaultFill;
    const weight = run.marks?.bold ? 700 : defaultWeight;
    const attrs: string[] = [];
    if (fill !== defaultFill) attrs.push(`fill="${fill}"`);
    if (weight !== defaultWeight) attrs.push(`font-weight="${weight}"`);
    if (run.marks?.italic) attrs.push(`font-style="italic"`);
    out.push(attrs.length ? `<tspan ${attrs.join(" ")}>${escXml(clipped)}</tspan>` : escXml(clipped));
  }
  return out.join("");
}

function blockFontMetric(kind: Block["kind"], isBrief: boolean): { size: number; weight: number; lineGap: number; muted: boolean } {
  if (kind === "heading1") return { size: isBrief ? 42 : 54, weight: 700, lineGap: isBrief ? 52 : 64, muted: false };
  if (kind === "heading2") return { size: isBrief ? 32 : 38, weight: 700, lineGap: isBrief ? 42 : 48, muted: false };
  if (kind === "heading3") return { size: isBrief ? 23 : 27, weight: 700, lineGap: isBrief ? 32 : 36, muted: false };
  if (kind === "heading4") return { size: isBrief ? 19 : 22, weight: 700, lineGap: isBrief ? 27 : 30, muted: false };
  if (kind === "heading5") return { size: 13.5, weight: 400, lineGap: 20, muted: true };
  return { size: isBrief ? 17 : 22, weight: 400, lineGap: isBrief ? 26 : 34, muted: !isBrief };
}

function renderCardSvg(page: LoadedNotePage, el: Block, pal: SvgPalette, parts: string[]): void {
  const f = el.frame!;
  const style = cardSvgFill(el.color, pal);
  const isFramed = style.fill !== "none";
  if (isFramed) {
    const strokeAttr = style.stroke !== "none" ? ` stroke="${style.stroke}" stroke-width="2"` : "";
    parts.push(`<rect x="${f.x}" y="${f.y}" width="${f.w}" height="${f.h}" rx="${pal.rx}" fill="${style.fill}"${strokeAttr}/>`);
  }
  const padX = isFramed ? 22 : 6;
  const padY = isFramed ? 16 : 4;
  const cardTone = resolveToneTextHex(el.color, pal);
  let cursorY = f.y + padY;

  const headText = inlinePlainText(el.content).trim();
  if (headText) {
    const fs = pal.isBrief ? 22 : 26;
    cursorY += fs * 0.9;
    if (cursorY <= f.y + f.h - 4) {
      const fill = cardTone ?? pal.ink;
      const maxChars = Math.max(8, Math.floor((f.w - padX * 2) / (fs * 0.9)));
      const tspans = renderInlineTspans(el.content, maxChars, fill, 700, pal);
      parts.push(`<text x="${f.x + padX}" y="${Math.round(cursorY)}" font-size="${fs}" font-weight="700" fill="${fill}" font-family="Noto Sans SC, PingFang SC, sans-serif">${tspans}</text>`);
      cursorY += 10;
    }
  }

  for (const child of cardChildBlocks(page.block_tree, el.id).slice(0, 14)) {
    if (child.kind === "divider") {
      cursorY += 10;
      if (cursorY < f.y + f.h - 4) {
        parts.push(`<line x1="${f.x + padX}" y1="${Math.round(cursorY)}" x2="${f.x + f.w - padX}" y2="${Math.round(cursorY)}" stroke="${pal.line}" stroke-width="1.5"/>`);
      }
      cursorY += 10;
      continue;
    }
    const metric = blockFontMetric(child.kind, pal.isBrief);
    cursorY += metric.size * 0.92;
    if (cursorY > f.y + f.h - 2) break;
    const fill = resolveToneTextHex(child.color, pal) ?? cardTone ?? (metric.muted ? pal.muted : pal.ink);
    const maxChars = Math.max(8, Math.floor((f.w - padX * 2) / (metric.size * 0.92)));
    const prefix = child.kind === "bullet" ? "• " : child.kind === "numbered" ? "· " : "";
    const runs: InlineContent = prefix ? [{ text: prefix }, ...child.content] : child.content;
    const anchor = child.align === "center" ? "middle" : child.align === "right" ? "end" : "start";
    const x = child.align === "center" ? f.x + f.w / 2 : child.align === "right" ? f.x + f.w - padX : f.x + padX;
    const tspans = renderInlineTspans(runs, maxChars, fill, metric.weight, pal);
    parts.push(`<text x="${Math.round(x)}" y="${Math.round(cursorY)}" text-anchor="${anchor}" font-size="${metric.size}" font-weight="${metric.weight}" fill="${fill}" font-family="Noto Sans SC, PingFang SC, sans-serif">${tspans}</text>`);
    cursorY += Math.max(4, metric.lineGap - metric.size * 0.92);
  }
}

/** Pure-vector single-slide SVG renderer: zero headless-browser dependency for Agent visual verification & thumbnails. */
export function renderSlideSvg(page: LoadedNotePage, slideRef: string | number, options?: RenderSlideSvgOptions): string | null {
  const slides = orderedSlides(page.block_tree);
  const index = typeof slideRef === "number"
    ? slideRef - 1
    : (/^\d+$/.test(slideRef) ? Number(slideRef) - 1 : slides.findIndex((s) => s.id === slideRef));
  const slide = slides[index];
  if (!slide) return null;

  const theme = effectiveSlideTheme(page.slides, slide.slide);
  const pal = svgPalette(theme);
  const parts: string[] = [
    `<rect width="${SLIDE_WIDTH}" height="${SLIDE_HEIGHT}" fill="${pal.bg}"/>`,
  ];

  const visuals = slideVisualElements(page.block_tree, slide.id);
  for (const el of visuals) {
    const f = el.frame;
    if (!f) continue;
    if (el.kind === "canvas_card") {
      renderCardSvg(page, el, pal, parts);
    } else if (el.kind === "file") {
      const cap = inlinePlainText(el.content).trim();
      const framed = Boolean(cap || el.color);
      const dataUri = el.file && options?.resolveFileDataUri ? options.resolveFileDataUri(el.file) : null;
      if (framed) {
        const strokeAttr = pal.cardStroke !== "none" ? ` stroke="${pal.cardStroke}" stroke-width="2"` : "";
        parts.push(`<rect x="${f.x}" y="${f.y}" width="${f.w}" height="${f.h}" rx="${pal.rx}" fill="${pal.card}"${strokeAttr}/>`);
      }
      if (dataUri) {
        const imgPad = framed ? 12 : 0;
        const capH = cap ? 44 : 0;
        parts.push(`<image href="${escXml(dataUri)}" x="${f.x + imgPad}" y="${f.y + imgPad}" width="${Math.max(10, f.w - imgPad * 2)}" height="${Math.max(10, f.h - imgPad * 2 - capH)}" preserveAspectRatio="xMidYMid meet"/>`);
      } else {
        const pad = framed ? 24 : 4;
        const placeholderFill = framed ? pal.accSoft : "rgba(128,128,128,0.07)";
        parts.push(`<rect x="${f.x + pad}" y="${f.y + pad}" width="${Math.max(20, f.w - pad * 2)}" height="${Math.max(20, f.h - pad * 2 - (cap ? 44 : 0))}" rx="${Math.min(10, pal.rx)}" fill="${placeholderFill}"/>`);
      }
      if (cap) {
        parts.push(`<text x="${f.x + 24}" y="${f.y + f.h - 18}" font-size="18" fill="${pal.muted}" font-family="Noto Sans SC, sans-serif">${escXml(cap.slice(0, 42))}</text>`);
      }
    } else if (el.kind === "table") {
      const tbl = extractTableMatrix(el);
      const strokeAttr = pal.cardStroke !== "none" ? ` stroke="${pal.cardStroke}" stroke-width="2"` : "";
      parts.push(`<rect x="${f.x}" y="${f.y}" width="${f.w}" height="${f.h}" rx="${pal.rx}" fill="${pal.card}"${strokeAttr}/>`);
      if (tbl && tbl.columns.length) {
        const totalRows = Math.max(1, tbl.rows.length + 1);
        const rh = f.h / totalRows;
        const cw = f.w / tbl.columns.length;
        tbl.columns.forEach((col, ci) => {
          parts.push(`<text x="${Math.round(f.x + ci * cw + 20)}" y="${Math.round(f.y + rh * 0.62)}" font-size="20" font-weight="600" fill="${pal.muted}" font-family="Noto Sans SC, sans-serif">${escXml(col.slice(0, 16))}</text>`);
        });
        tbl.rows.forEach((row, ri) => {
          const y = f.y + (ri + 1) * rh;
          parts.push(`<line x1="${f.x}" y1="${Math.round(y)}" x2="${f.x + f.w}" y2="${Math.round(y)}" stroke="${pal.line}" stroke-width="1.5"/>`);
          row.forEach((cell, ci) => {
            parts.push(`<text x="${Math.round(f.x + ci * cw + 20)}" y="${Math.round(y + rh * 0.62)}" font-size="19" fill="${pal.ink}" font-family="Noto Sans SC, sans-serif">${escXml(cell.slice(0, 16))}</text>`);
          });
        });
      }
    } else if (el.kind === "canvas_shape") {
      const text = inlinePlainText(el.content).trim();
      const fill = el.color === "gray_background"
        ? pal.card
        : el.color === "yellow_background"
          ? "rgba(203,145,47,0.16)"
          : pal.accSoft;
      const stroke = el.color === "gray_background"
        ? "none"
        : el.color === "yellow_background"
          ? "#cb912f"
          : pal.acc;
      const strokeAttr = stroke === "none" ? "" : ` stroke="${stroke}" stroke-width="2.5" stroke-dasharray="10 6"`;
      if (el.shape?.kind === "ellipse") {
        parts.push(`<ellipse cx="${f.x + f.w / 2}" cy="${f.y + f.h / 2}" rx="${f.w / 2}" ry="${f.h / 2}" fill="${fill}"${strokeAttr}/>`);
      } else {
        parts.push(`<rect x="${f.x}" y="${f.y}" width="${f.w}" height="${f.h}" rx="${pal.rx}" fill="${fill}"${strokeAttr}/>`);
      }
      if (text) {
        parts.push(`<text x="${Math.round(f.x + f.w / 2)}" y="${Math.round(f.y + f.h / 2 + 8)}" text-anchor="middle" font-size="22" font-weight="600" fill="${pal.ink}" font-family="Noto Sans SC, sans-serif">${escXml(text.slice(0, 36))}</text>`);
      }
    }
  }

  for (const edgeBlk of slideEdges(page.block_tree, slide.id)) {
    const geom = resolveSlideEdgeGeometry(page.block_tree.by_id, edgeBlk.edge!);
    if (!geom) continue;
    const stroke = edgeBlk.color === "yellow" ? "#cb912f" : pal.acc;
    const dash = edgeBlk.edge?.style === "dashed" ? ` stroke-dasharray="10 7"` : "";
    parts.push(`<path d="${geom.path}" fill="none" stroke="${stroke}" stroke-width="4" stroke-linecap="round"${dash}/>`);
    parts.push(`<circle cx="${Math.round(geom.toX)}" cy="${Math.round(geom.toY)}" r="9" fill="${stroke}"/>`);
  }

  if (!pal.isBrief) {
    parts.push(`<text x="${SLIDE_WIDTH - 40}" y="${SLIDE_HEIGHT - 26}" text-anchor="end" font-size="18" fill="${pal.muted}" opacity="0.7" font-family="SF Mono, monospace">${index + 1} / ${slides.length}</text>`);
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${SLIDE_WIDTH} ${SLIDE_HEIGHT}" width="${SLIDE_WIDTH}" height="${SLIDE_HEIGHT}">${parts.join("")}</svg>`;
}
