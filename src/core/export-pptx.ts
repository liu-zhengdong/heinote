/* Zero-dependency native editable PowerPoint (.pptx) exporter for HeiNote Slides.
   Runs identically in browser and Node: maps 1600×900 slides 1:1 to 16:9 widescreen
   OOXML shapes, rich text runs, tables, connectors, speaker notes, and dual-track
   SVG + 2x PNG raster fallback graphics. */

import { orderedBlocks, pageName } from "./block-tree";
import { inlinePlainText } from "./inline-content";
import { tableGrid } from "./simple-table";
import {
  effectiveSlideTheme,
  orderedSlides,
  resolveSlideEdgeGeometry,
  SLIDE_HEIGHT,
  SLIDE_WIDTH,
  slideEdges,
  slideVisualElements,
} from "./slides";
import {
  buildAppPropsXml,
  buildContentTypesXml,
  buildCorePropsXml,
  buildNotesMasterXml,
  buildNotesSlideXml,
  buildPresentationXml,
  buildRelsXml,
  buildRootRelsXml,
  buildSlideLayoutXml,
  buildSlideMasterXml,
  buildThemeXml,
  cardPptxStyle,
  EMU_PER_PX,
  escXml,
  fitContain,
  pptxPalette,
  probeImageSize,
  resolvePptxHighlightColor,
  resolvePptxTextColor,
  solidFillXml,
  TRANSPARENT_PNG_1X1,
  type PptxColor,
  type PptxPalette,
  type RelEntry,
} from "./pptx-ooxml";
import type { Block, InlineContent, LoadedNotePage, StoredFile } from "./types";
import { buildStoredZip } from "./zip";

export { PPTX_MIME } from "./pptx-ooxml";

export interface PptxMediaAsset {
  bytes: Uint8Array;
  mime: string;
}

export interface BuildSlidesPptxOptions {
  /** Load raw bytes and MIME type for a stored file attachment. */
  loadFile?: (file: StoredFile) => Promise<PptxMediaAsset | null>;
  /** Optional browser/canvas rasterizer converting SVG bytes to a 2x transparent PNG fallback. */
  rasterizeSvg?: (svgBytes: Uint8Array, widthPx: number, heightPx: number) => Promise<Uint8Array | null>;
  /** Override timestamp for deterministic archives in tests. */
  now?: Date;
}

export interface BuiltPptx {
  bytes: Uint8Array;
  missing: string[];
  slideCount: number;
}

interface MediaPart {
  zipPath: string;
  relTarget: string;
  ext: string;
  mime: string;
  bytes: Uint8Array;
}

interface MediaPool {
  parts: MediaPart[];
  byKey: Map<string, MediaPart>;
  exts: Map<string, string>;
}

interface SlideBuildCtx {
  page: LoadedNotePage;
  pal: PptxPalette;
  nextShapeId: () => number;
  addRel: (type: string, target: string, external?: boolean) => string;
  addMedia: (key: string, ext: string, mime: string, bytes: Uint8Array) => MediaPart;
  options: BuildSlidesPptxOptions;
  missing: string[];
}

const REL_IMAGE = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/image";
const REL_HLINK = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink";
const REL_LAYOUT = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout";
const REL_NOTES = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide";
const XML_DECL = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';

const emu = (px: number) => Math.round(px * EMU_PER_PX);
const sz100 = (px: number) => Math.max(600, Math.round(px * 60)); // 1600px = 960pt => 0.6pt/px

function extFromMime(mime: string, fileName: string): { ext: string; mime: string } {
  const lower = mime.toLowerCase();
  if (lower === "image/svg+xml") return { ext: "svg", mime: "image/svg+xml" };
  if (lower === "image/png") return { ext: "png", mime: "image/png" };
  if (lower === "image/jpeg" || lower === "image/jpg") return { ext: "jpg", mime: "image/jpeg" };
  if (lower === "image/gif") return { ext: "gif", mime: "image/gif" };
  if (lower === "image/webp") return { ext: "webp", mime: "image/webp" };
  if (lower === "image/bmp") return { ext: "bmp", mime: "image/bmp" };
  const ext = fileName.split(".").pop()?.toLowerCase() ?? "png";
  if (ext === "jpg" || ext === "jpeg") return { ext: "jpg", mime: "image/jpeg" };
  if (ext === "svg") return { ext: "svg", mime: "image/svg+xml" };
  if (ext === "gif") return { ext: "gif", mime: "image/gif" };
  if (ext === "webp") return { ext: "webp", mime: "image/webp" };
  return { ext: "png", mime: "image/png" };
}

function blockTypography(kind: Block["kind"], isBrief: boolean): { sizePx: number; bold: boolean; muted: boolean; spaceAfterPt: number; linePct: number } {
  if (kind === "heading1") return { sizePx: isBrief ? 42 : 54, bold: true, muted: false, spaceAfterPt: isBrief ? 5 : 8, linePct: 118_000 };
  if (kind === "heading2") return { sizePx: isBrief ? 32 : 38, bold: true, muted: false, spaceAfterPt: isBrief ? 4 : 6, linePct: 120_000 };
  if (kind === "heading3") return { sizePx: isBrief ? 23 : 26, bold: true, muted: false, spaceAfterPt: 4, linePct: 128_000 };
  if (kind === "heading4") return { sizePx: isBrief ? 19 : 21, bold: true, muted: false, spaceAfterPt: 3, linePct: 132_000 };
  if (kind === "heading5") return { sizePx: isBrief ? 13 : 13.5, bold: false, muted: true, spaceAfterPt: 2, linePct: 138_000 };
  return { sizePx: isBrief ? 17 : 22, bold: false, muted: !isBrief, spaceAfterPt: isBrief ? 3 : 5, linePct: isBrief ? 144_000 : 148_000 };
}

function renderRunXml(
  text: string,
  sizePx: number,
  defaultHex: string,
  defaultBold: boolean,
  marks: InlineContent[number]["marks"] | undefined,
  ctx: SlideBuildCtx,
): string {
  const bold = marks?.bold ?? defaultBold;
  const italic = Boolean(marks?.italic);
  const underline = Boolean(marks?.underline);
  const strike = Boolean(marks?.strike);
  const isCode = Boolean(marks?.code);
  const colorHex = resolvePptxTextColor(marks?.color, ctx.pal) ?? (marks?.link ? ctx.pal.acc : defaultHex);
  const hiHex = resolvePptxHighlightColor(marks?.color, ctx.pal);
  const sz = sz100(isCode ? sizePx * 0.92 : sizePx);
  const attrs = [
    `lang="zh-CN"`,
    `sz="${sz}"`,
    bold ? `b="1"` : `b="0"`,
    ...(italic ? [`i="1"`] : []),
    ...(underline || marks?.link ? [`u="sng"`] : []),
    ...(strike ? [`strike="sngStrike"`] : []),
    `dirty="0"`,
  ].join(" ");
  const fontLatin = isCode ? "Consolas" : "Segoe UI";
  const fontEa = "Microsoft YaHei";
  const hlink = marks?.link && /^https?:\/\//i.test(marks.link)
    ? `<a:hlinkClick r:id="${ctx.addRel(REL_HLINK, marks.link, true)}"/>`
    : "";
  const hiXml = hiHex ? `<a:highlight><a:srgbClr val="${hiHex}"/></a:highlight>` : "";
  return `<a:r><a:rPr ${attrs}><a:solidFill><a:srgbClr val="${colorHex}"/></a:solidFill>${hiXml}<a:latin typeface="${fontLatin}"/><a:ea typeface="${fontEa}"/>${hlink}</a:rPr><a:t>${escXml(text)}</a:t></a:r>`;
}

function renderInlineParagraph(
  content: InlineContent,
  opts: { sizePx: number; bold: boolean; colorHex: string; align?: Block["align"]; bullet?: "dot" | "num"; spaceAfterPt?: number; linePct?: number },
  ctx: SlideBuildCtx,
): string {
  const algn = opts.align === "center" ? "ctr" : opts.align === "right" ? "r" : "l";
  const pAttrs = [`algn="${algn}"`];
  let bulletXml = `<a:buNone/>`;
  if (opts.bullet === "dot") {
    pAttrs.push(`marL="${emu(22)}"`, `indent="${emu(-16)}"`);
    bulletXml = `<a:buFont typeface="Arial"/><a:buChar char="•"/>`;
  } else if (opts.bullet === "num") {
    pAttrs.push(`marL="${emu(26)}"`, `indent="${emu(-20)}"`);
    bulletXml = `<a:buAutoNum type="arabicPeriod"/>`;
  }
  const lnSpc = opts.linePct ? `<a:lnSpc><a:spcPct val="${opts.linePct}"/></a:lnSpc>` : "";
  const spcAft = opts.spaceAfterPt ? `<a:spcAft><a:spcPts val="${Math.round(opts.spaceAfterPt * 100)}"/></a:spcAft>` : "";
  const pPr = `<a:pPr ${pAttrs.join(" ")}>${lnSpc}${spcAft}${bulletXml}</a:pPr>`;

  const runs: string[] = [];
  for (const run of content) {
    if (!run.text) continue;
    const lines = run.text.split("\n");
    lines.forEach((part, idx) => {
      if (idx > 0) runs.push(`<a:br><a:rPr lang="zh-CN" sz="${sz100(opts.sizePx)}"/></a:br>`);
      if (part) runs.push(renderRunXml(part, opts.sizePx, opts.colorHex, opts.bold, run.marks, ctx));
    });
  }
  if (!runs.length) {
    return `<a:p>${pPr}<a:endParaRPr lang="zh-CN" sz="${sz100(opts.sizePx)}"/></a:p>`;
  }
  return `<a:p>${pPr}${runs.join("")}</a:p>`;
}

function lineXml(stroke: PptxColor | null, widthPx = 1.5, dashed = false): string {
  if (!stroke) return `<a:ln><a:noFill/></a:ln>`;
  const dash = dashed ? `<a:prstDash val="dash"/>` : "";
  return `<a:ln w="${Math.round(widthPx * 9525)}">${solidFillXml(stroke)}${dash}</a:ln>`;
}

function renderCardShape(el: Block, ctx: SlideBuildCtx): string {
  const f = el.frame!;
  const style = cardPptxStyle(el.color, ctx.pal);
  const isFramed = style.fill !== null;
  const geom = isFramed && ctx.pal.rounded ? `<a:prstGeom prst="roundRect"><a:avLst><a:gd name="adj" fmla="val 4500"/></a:avLst></a:prstGeom>` : `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>`;
  const fillXml = style.fill ? solidFillXml(style.fill) : `<a:noFill/>`;
  const lnXml = lineXml(style.stroke, 1.25);
  const padX = isFramed ? emu(ctx.pal.isBrief ? 20 : 24) : emu(ctx.pal.isBrief ? 4 : 6);
  const padY = isFramed ? emu(ctx.pal.isBrief ? 14 : 18) : emu(ctx.pal.isBrief ? 2 : 4);
  const cardTone = resolvePptxTextColor(el.color, ctx.pal);

  const paras: string[] = [];
  const headText = inlinePlainText(el.content).trim();
  if (headText) {
    paras.push(renderInlineParagraph(
      el.content,
      { sizePx: ctx.pal.isBrief ? 21 : 26, bold: true, colorHex: cardTone ?? ctx.pal.ink, spaceAfterPt: 6, linePct: 125_000 },
      ctx,
    ));
  }

  for (const child of orderedBlocks(ctx.page.block_tree, el.id)) {
    if (child.kind === "divider") {
      paras.push(renderInlineParagraph(
        [{ text: "────────────────────────" }],
        { sizePx: 10, bold: false, colorHex: ctx.pal.line.hex, spaceAfterPt: 4, linePct: 100_000 },
        ctx,
      ));
      continue;
    }
    const metric = blockTypography(child.kind, ctx.pal.isBrief);
    const colorHex = resolvePptxTextColor(child.color, ctx.pal) ?? cardTone ?? (metric.muted ? ctx.pal.muted : ctx.pal.ink);
    paras.push(renderInlineParagraph(
      child.content,
      {
        sizePx: metric.sizePx,
        bold: metric.bold,
        colorHex,
        align: child.align,
        bullet: child.kind === "bullet" ? "dot" : child.kind === "numbered" ? "num" : undefined,
        spaceAfterPt: metric.spaceAfterPt,
        linePct: metric.linePct,
      },
      ctx,
    ));
  }
  if (!paras.length) {
    paras.push(`<a:p><a:endParaRPr lang="zh-CN" sz="${sz100(17)}"/></a:p>`);
  }

  const id = ctx.nextShapeId();
  return `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${escXml(headText || `Card ${id}`)}"/><p:cNvSpPr txBox="${isFramed ? "0" : "1"}"/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="${emu(f.x)}" y="${emu(f.y)}"/><a:ext cx="${emu(f.w)}" cy="${emu(f.h)}"/></a:xfrm>${geom}${fillXml}${lnXml}</p:spPr><p:txBody><a:bodyPr wrap="square" lIns="${padX}" tIns="${padY}" rIns="${padX}" bIns="${padY}" anchor="t"><a:noAutofit/></a:bodyPr><a:lstStyle/>${paras.join("")}</p:txBody></p:sp>`;
}

function renderCanvasShape(el: Block, ctx: SlideBuildCtx): string {
  const f = el.frame!;
  const isGray = el.color === "gray_background";
  const isYellow = el.color === "yellow_background" || el.color === "orange_background";
  const fill: PptxColor = isGray
    ? ctx.pal.card
    : isYellow
      ? { hex: "CB912F", alpha: 14_000 }
      : ctx.pal.accSoft;
  const stroke: PptxColor | null = isGray
    ? null
    : isYellow
      ? { hex: "CB912F", alpha: 70_000 }
      : { hex: ctx.pal.acc, alpha: 75_000 };
  const prst = el.shape?.kind === "ellipse"
    ? "ellipse"
    : el.shape?.kind === "diamond"
      ? "diamond"
      : ctx.pal.rounded ? "roundRect" : "rect";
  const avLst = prst === "roundRect" ? `<a:avLst><a:gd name="adj" fmla="val 6000"/></a:avLst>` : `<a:avLst/>`;
  const text = inlinePlainText(el.content).trim();
  const para = text
    ? renderInlineParagraph(el.content, { sizePx: 22, bold: true, colorHex: ctx.pal.ink, align: "center", linePct: 120_000 }, ctx)
    : `<a:p><a:pPr algn="ctr"/><a:endParaRPr lang="zh-CN" sz="${sz100(18)}"/></a:p>`;
  const id = ctx.nextShapeId();
  return `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${escXml(text || `Shape ${id}`)}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="${emu(f.x)}" y="${emu(f.y)}"/><a:ext cx="${emu(f.w)}" cy="${emu(f.h)}"/></a:xfrm><a:prstGeom prst="${prst}">${avLst}</a:prstGeom>${solidFillXml(fill)}${lineXml(stroke, 2, !isGray)}</p:spPr><p:txBody><a:bodyPr wrap="square" lIns="${emu(12)}" tIns="${emu(8)}" rIns="${emu(12)}" bIns="${emu(8)}" anchor="ctr"/><a:lstStyle/>${para}</p:txBody></p:sp>`;
}

function renderTableShape(el: Block, ctx: SlideBuildCtx): string {
  const f = el.frame!;
  if (!el.table) return "";
  const grid = tableGrid(el.table);
  const cols = grid.columns;
  const rows = grid.rows;
  if (!cols.length || !rows.length) return "";
  const colW = Math.max(emu(40), Math.floor(emu(f.w) / cols.length));
  const rowH = Math.max(emu(32), Math.floor(emu(f.h) / rows.length));
  const gridCols = cols.map(() => `<a:gridCol w="${colW}"/>`).join("");

  const trXml = rows.map((row, ri) => {
    const isHeader = Boolean(grid.header_row && ri === 0);
    const cellFill = isHeader ? solidFillXml(ctx.pal.card) : solidFillXml({ hex: ctx.pal.bg });
    const lnB = ri < rows.length - 1
      ? `<a:lnB w="9525">${solidFillXml(ctx.pal.line)}</a:lnB>`
      : `<a:lnB><a:noFill/></a:lnB>`;
    const cells = cols.map((col) => {
      const content = row.cells[col.id] ?? [];
      const para = renderInlineParagraph(
        content,
        { sizePx: isHeader ? 20 : 19, bold: isHeader, colorHex: isHeader ? ctx.pal.muted : ctx.pal.ink, linePct: 124_000 },
        ctx,
      );
      return `<a:tc><a:txBody><a:bodyPr wrap="square"/><a:lstStyle/>${para}</a:txBody><a:tcPr marL="${emu(16)}" marR="${emu(16)}" marT="${emu(10)}" marB="${emu(10)}" anchor="ctr"><a:lnL><a:noFill/></a:lnL><a:lnR><a:noFill/></a:lnR><a:lnT><a:noFill/></a:lnT>${lnB}${cellFill}</a:tcPr></a:tc>`;
    }).join("");
    return `<a:tr h="${rowH}">${cells}</a:tr>`;
  }).join("");

  const id = ctx.nextShapeId();
  return `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="${id}" name="Table ${id}"/><p:cNvGraphicFramePr><a:graphicFrameLocks noGrp="1"/></p:cNvGraphicFramePr><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="${emu(f.x)}" y="${emu(f.y)}"/><a:ext cx="${emu(f.w)}" cy="${emu(f.h)}"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblPr firstRow="${grid.header_row ? "1" : "0"}" bandRow="0"/><a:tblGrid>${gridCols}</a:tblGrid>${trXml}</a:tbl></a:graphicData></a:graphic></p:graphicFrame>`;
}

async function defaultBrowserRasterizeSvg(svgBytes: Uint8Array, widthPx: number, heightPx: number): Promise<Uint8Array | null> {
  if (typeof document === "undefined" || typeof Image === "undefined" || typeof URL === "undefined") return null;
  const blob = new Blob([new Uint8Array(svgBytes)], { type: "image/svg+xml;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(widthPx));
    canvas.height = Math.max(1, Math.round(heightPx));
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    const pngBlob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
    if (!pngBlob) return null;
    return new Uint8Array(await pngBlob.arrayBuffer());
  } catch {
    return null;
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function renderImageShape(el: Block, ctx: SlideBuildCtx): Promise<string> {
  const f = el.frame!;
  const file = el.file;
  const caption = inlinePlainText(el.content).trim();
  const framed = Boolean(caption || el.color);
  const parts: string[] = [];

  if (framed) {
    const bgId = ctx.nextShapeId();
    const geom = ctx.pal.rounded ? `<a:prstGeom prst="roundRect"><a:avLst><a:gd name="adj" fmla="val 4500"/></a:avLst></a:prstGeom>` : `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>`;
    parts.push(`<p:sp><p:nvSpPr><p:cNvPr id="${bgId}" name="Image Frame ${bgId}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="${emu(f.x)}" y="${emu(f.y)}"/><a:ext cx="${emu(f.w)}" cy="${emu(f.h)}"/></a:xfrm>${geom}${solidFillXml(ctx.pal.card)}${lineXml(ctx.pal.cardStroke, 1.25)}</p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p/></p:txBody></p:sp>`);
  }

  const asset = file && ctx.options.loadFile ? await ctx.options.loadFile(file) : null;
  if (!file || !asset) {
    if (file) ctx.missing.push(file.path);
    const missId = ctx.nextShapeId();
    const label = file?.name ? `缺失图片：${file.name}` : "图片占位";
    const para = renderInlineParagraph([{ text: label }], { sizePx: 18, bold: false, colorHex: ctx.pal.muted, align: "center" }, ctx);
    parts.push(`<p:sp><p:nvSpPr><p:cNvPr id="${missId}" name="Missing Image ${missId}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="${emu(f.x)}" y="${emu(f.y)}"/><a:ext cx="${emu(f.w)}" cy="${emu(f.h)}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom>${solidFillXml(ctx.pal.card)}${lineXml(ctx.pal.line, 1.5, true)}</p:spPr><p:txBody><a:bodyPr anchor="ctr"/><a:lstStyle/>${para}</p:txBody></p:sp>`);
    return parts.join("");
  }

  const pad = framed ? 12 : 0;
  const capH = caption ? 42 : 0;
  const imgBox = { x: f.x + pad, y: f.y + pad, w: Math.max(12, f.w - pad * 2), h: Math.max(12, f.h - pad * 2 - capH) };
  const detected = extFromMime(asset.mime || file.type, file.name);
  const probed = probeImageSize(asset.bytes, detected.mime) ?? (file.width && file.height ? { w: file.width, h: file.height } : null);
  const placed = fitContain(imgBox, probed);

  let blipXml: string;
  if (detected.ext === "svg") {
    const svgPart = ctx.addMedia(`svg:${file.path}`, "svg", "image/svg+xml", asset.bytes);
    const rasterW = Math.max(64, Math.min(3200, Math.round((probed?.w ?? placed.w) * 2)));
    const rasterH = Math.max(64, Math.min(1800, Math.round((probed?.h ?? placed.h) * 2)));
    const rasterize = ctx.options.rasterizeSvg ?? defaultBrowserRasterizeSvg;
    const pngBytes = await rasterize(asset.bytes, rasterW, rasterH).catch(() => null);
    const pngPart = pngBytes
      ? ctx.addMedia(`svg-png:${file.path}:${rasterW}x${rasterH}`, "png", "image/png", pngBytes)
      : ctx.addMedia("builtin:transparent-1x1.png", "png", "image/png", TRANSPARENT_PNG_1X1);
    const pngRid = ctx.addRel(REL_IMAGE, pngPart.relTarget);
    const svgRid = ctx.addRel(REL_IMAGE, svgPart.relTarget);
    blipXml = `<a:blip r:embed="${pngRid}"><a:extLst><a:ext uri="{96DAC541-7B7A-43D3-8B79-37D633B846F1}"><asvg:svgBlip xmlns:asvg="http://schemas.microsoft.com/office/drawing/2016/SVG/main" r:embed="${svgRid}"/></a:ext></a:extLst></a:blip>`;
  } else {
    const part = ctx.addMedia(`bin:${file.path}`, detected.ext, detected.mime, asset.bytes);
    const rid = ctx.addRel(REL_IMAGE, part.relTarget);
    blipXml = `<a:blip r:embed="${rid}"/>`;
  }

  const picId = ctx.nextShapeId();
  parts.push(`<p:pic><p:nvPicPr><p:cNvPr id="${picId}" name="${escXml(file.name)}"/><p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr><p:nvPr/></p:nvPicPr><p:blipFill>${blipXml}<a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr><a:xfrm><a:off x="${emu(placed.x)}" y="${emu(placed.y)}"/><a:ext cx="${emu(placed.w)}" cy="${emu(placed.h)}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>`);

  if (caption) {
    const capId = ctx.nextShapeId();
    const para = renderInlineParagraph(el.content, { sizePx: 18, bold: false, colorHex: ctx.pal.muted }, ctx);
    parts.push(`<p:sp><p:nvSpPr><p:cNvPr id="${capId}" name="Caption ${capId}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="${emu(f.x + 14)}" y="${emu(f.y + f.h - 38)}"/><a:ext cx="${emu(Math.max(40, f.w - 28))}" cy="${emu(34)}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/><a:ln><a:noFill/></a:ln></p:spPr><p:txBody><a:bodyPr wrap="square" lIns="0" tIns="0" rIns="0" bIns="0"/><a:lstStyle/>${para}</p:txBody></p:sp>`);
  }
  return parts.join("");
}

function renderEdgeConnector(edgeBlk: Block, ctx: SlideBuildCtx): string {
  if (!edgeBlk.edge) return "";
  const geom = resolveSlideEdgeGeometry(ctx.page.block_tree.by_id, edgeBlk.edge);
  if (!geom) return "";
  const minX = Math.min(geom.fromX, geom.toX);
  const minY = Math.min(geom.fromY, geom.toY);
  const cx = Math.max(1, Math.abs(geom.toX - geom.fromX));
  const cy = Math.max(1, Math.abs(geom.toY - geom.fromY));
  const flipH = geom.toX < geom.fromX ? ` flipH="1"` : "";
  const flipV = geom.toY < geom.fromY ? ` flipV="1"` : "";
  const strokeHex = resolvePptxTextColor(edgeBlk.color, ctx.pal) ?? ctx.pal.acc;
  const dash = edgeBlk.edge.style === "dashed" ? `<a:prstDash val="dash"/>` : "";
  const headEnd = edgeBlk.edge.arrow === "both" ? `<a:headEnd type="triangle" w="med" len="med"/>` : "";
  const tailEnd = edgeBlk.edge.arrow !== "none" ? `<a:tailEnd type="triangle" w="med" len="med"/>` : "";
  const id = ctx.nextShapeId();
  const out = [`<p:cxnSp><p:nvCxnSpPr><p:cNvPr id="${id}" name="Connector ${id}"/><p:cNvCxnSpPr/><p:nvPr/></p:nvCxnSpPr><p:spPr><a:xfrm${flipH}${flipV}><a:off x="${emu(minX)}" y="${emu(minY)}"/><a:ext cx="${emu(cx)}" cy="${emu(cy)}"/></a:xfrm><a:prstGeom prst="straightConnector1"><a:avLst/></a:prstGeom><a:ln w="25400"><a:solidFill><a:srgbClr val="${strokeHex}"/></a:solidFill>${dash}${headEnd}${tailEnd}</a:ln></p:spPr></p:cxnSp>`];
  const label = inlinePlainText(edgeBlk.content).trim();
  if (label) {
    const lid = ctx.nextShapeId();
    const lx = (geom.fromX + geom.toX) / 2 - 90;
    const ly = (geom.fromY + geom.toY) / 2 - 18;
    const para = renderInlineParagraph(edgeBlk.content, { sizePx: 16, bold: true, colorHex: strokeHex, align: "center" }, ctx);
    out.push(`<p:sp><p:nvSpPr><p:cNvPr id="${lid}" name="Edge Label ${lid}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="${emu(lx)}" y="${emu(ly)}"/><a:ext cx="${emu(180)}" cy="${emu(34)}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/><a:ln><a:noFill/></a:ln></p:spPr><p:txBody><a:bodyPr anchor="ctr" lIns="0" tIns="0" rIns="0" bIns="0"/><a:lstStyle/>${para}</p:txBody></p:sp>`);
  }
  return out.join("");
}

async function buildOneSlidePart(
  page: LoadedNotePage,
  slide: Block,
  slideIdx: number,
  slideCount: number,
  pool: MediaPool,
  options: BuildSlidesPptxOptions,
  missing: string[],
): Promise<{ xml: string; rels: string; notesXml?: string; notesRels?: string }> {
  const theme = effectiveSlideTheme(page.slides, slide.slide);
  const pal = pptxPalette(theme);
  const rels: RelEntry[] = [{ id: "rId1", type: REL_LAYOUT, target: "../slideLayouts/slideLayout1.xml" }];
  let nextRid = 2;
  let nextId = 2;

  const ctx: SlideBuildCtx = {
    page,
    pal,
    nextShapeId: () => nextId++,
    addRel: (type, target, external) => {
      const id = `rId${nextRid++}`;
      rels.push({ id, type, target, external });
      return id;
    },
    addMedia: (key, ext, mime, bytes) => {
      const existing = pool.byKey.get(key);
      if (existing) return existing;
      const num = pool.parts.length + 1;
      const part: MediaPart = {
        zipPath: `ppt/media/image${num}.${ext}`,
        relTarget: `../media/image${num}.${ext}`,
        ext,
        mime,
        bytes,
      };
      pool.parts.push(part);
      pool.byKey.set(key, part);
      pool.exts.set(ext, mime);
      return part;
    },
    options,
    missing,
  };

  const shapes: string[] = [];
  for (const el of slideVisualElements(page.block_tree, slide.id)) {
    if (!el.frame) continue;
    if (el.kind === "canvas_card") shapes.push(renderCardShape(el, ctx));
    else if (el.kind === "canvas_shape") shapes.push(renderCanvasShape(el, ctx));
    else if (el.kind === "table") shapes.push(renderTableShape(el, ctx));
    else if (el.kind === "file") shapes.push(await renderImageShape(el, ctx));
  }
  for (const edge of slideEdges(page.block_tree, slide.id)) {
    shapes.push(renderEdgeConnector(edge, ctx));
  }

  if (!pal.isBrief) {
    const pid = ctx.nextShapeId();
    const para = renderInlineParagraph([{ text: `${slideIdx + 1} / ${slideCount}` }], { sizePx: 16, bold: false, colorHex: pal.muted, align: "right" }, ctx);
    shapes.push(`<p:sp><p:nvSpPr><p:cNvPr id="${pid}" name="Slide Number"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="${emu(SLIDE_WIDTH - 140)}" y="${emu(SLIDE_HEIGHT - 44)}"/><a:ext cx="${emu(104)}" cy="${emu(28)}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/><a:ln><a:noFill/></a:ln></p:spPr><p:txBody><a:bodyPr lIns="0" tIns="0" rIns="0" bIns="0"/><a:lstStyle/>${para}</p:txBody></p:sp>`);
  }

  const notes = slide.slide?.notes?.trim();
  let notesPart: { xml: string; rels: string } | undefined;
  if (notes) {
    ctx.addRel(REL_NOTES, `../notesSlides/notesSlide${slideIdx + 1}.xml`);
    notesPart = buildNotesSlideXml(slideIdx + 1, notes);
  }

  const xml = `${XML_DECL}<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:bg><p:bgPr><a:solidFill><a:srgbClr val="${pal.bg}"/></a:solidFill><a:effectLst/></p:bgPr></p:bg><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>${shapes.join("")}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`;
  return { xml, rels: buildRelsXml(rels), notesXml: notesPart?.xml, notesRels: notesPart?.rels };
}

/** Compile a HeiNote `kind: "slides"` page into a native editable `.pptx` archive. */
export async function buildSlidesPptx(page: LoadedNotePage, options: BuildSlidesPptxOptions = {}): Promise<BuiltPptx> {
  const slides = orderedSlides(page.block_tree);
  if (!slides.length) {
    throw new Error("当前演示文稿没有可导出的幻灯片。");
  }
  const now = options.now ?? new Date();
  const nowIso = now.toISOString().replace(/\.\d{3}Z$/, "Z");
  const pool: MediaPool = { parts: [], byKey: new Map(), exts: new Map() };
  const missing: string[] = [];
  const entries: Array<{ name: string; data: Uint8Array | string }> = [];
  const noteIndices: number[] = [];

  for (let i = 0; i < slides.length; i++) {
    const built = await buildOneSlidePart(page, slides[i], i, slides.length, pool, options, missing);
    entries.push({ name: `ppt/slides/slide${i + 1}.xml`, data: built.xml });
    entries.push({ name: `ppt/slides/_rels/slide${i + 1}.xml.rels`, data: built.rels });
    if (built.notesXml && built.notesRels) {
      noteIndices.push(i + 1);
      entries.push({ name: `ppt/notesSlides/notesSlide${i + 1}.xml`, data: built.notesXml });
      entries.push({ name: `ppt/notesSlides/_rels/notesSlide${i + 1}.xml.rels`, data: built.notesRels });
    }
  }

  for (const part of pool.parts) {
    entries.push({ name: part.zipPath, data: part.bytes });
  }

  const pres = buildPresentationXml(slides.length, noteIndices.length > 0);
  const master = buildSlideMasterXml();
  const layout = buildSlideLayoutXml();

  const packageEntries: Array<{ name: string; data: Uint8Array | string }> = [
    { name: "[Content_Types].xml", data: buildContentTypesXml(slides.length, noteIndices, pool.exts) },
    { name: "_rels/.rels", data: buildRootRelsXml() },
    { name: "docProps/core.xml", data: buildCorePropsXml(pageName(page), nowIso) },
    { name: "docProps/app.xml", data: buildAppPropsXml(slides.length) },
    { name: "ppt/presentation.xml", data: pres.xml },
    { name: "ppt/_rels/presentation.xml.rels", data: pres.rels },
    { name: "ppt/theme/theme1.xml", data: buildThemeXml() },
    { name: "ppt/slideMasters/slideMaster1.xml", data: master.xml },
    { name: "ppt/slideMasters/_rels/slideMaster1.xml.rels", data: master.rels },
    { name: "ppt/slideLayouts/slideLayout1.xml", data: layout.xml },
    { name: "ppt/slideLayouts/_rels/slideLayout1.xml.rels", data: layout.rels },
  ];

  if (noteIndices.length > 0) {
    const nm = buildNotesMasterXml();
    packageEntries.push(
      { name: "ppt/notesMasters/notesMaster1.xml", data: nm.xml },
      { name: "ppt/notesMasters/_rels/notesMaster1.xml.rels", data: nm.rels },
    );
  }
  packageEntries.push(...entries);

  return {
    bytes: buildStoredZip(packageEntries, now),
    missing,
    slideCount: slides.length,
  };
}
