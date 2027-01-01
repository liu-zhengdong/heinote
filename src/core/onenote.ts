/* Pure OneNote IR -> HeiNote conversion (Document & Canvas smart classification,
   coordinate/ink packing, block mapping, and two-pass internal link rewriting). */

import { MENTION_CHAR, normalizeInlineContent } from "./inline-content";
import {
  INTERNAL_ONENOTE_LINK_PREFIX,
  normalizeOneNoteGuid,
  ONE_NOTE_HALF_INCH_PX,
  type ConvertSectionOptions,
  type ConvertSectionResult,
  type OneNoteBlobResolver,
  type OneNoteInkIr,
  type OneNoteLinkIndex,
  type OneNotePageBuild,
  type OneNotePageContentIr,
  type OneNotePageIr,
  type OneNoteSectionIr,
} from "./onenote-ir";
import {
  appendMediaBlock,
  appendOutlineItems,
  BlockAccumulator,
  classifyOneNotePage,
  extractWorldStrokes,
  hasAnyOutlineContent,
  mediaWorldRect,
  outlineWorldRect,
  packWorldStrokesToCanvasBlocks,
  type OneNoteRect,
  type WorldStroke,
} from "./onenote-blocks";
import type { Block, CanvasFrame, InlineContent, InlineRun } from "./types";

export {
  cleanOneNoteText,
  createOneNoteLinkIndex,
  INTERNAL_ONENOTE_LINK_PREFIX,
  nearestCellColor,
  nearestContentColor,
  normalizeOneNoteGuid,
  ONE_NOTE_HALF_INCH_PX,
  ONE_NOTE_INK_TO_PX,
  onenoteInkColorHex,
  onenoteStrokeOpacity,
  onenoteStrokeWidthPx,
  type ConvertSectionOptions,
  type ConvertSectionResult,
  type OneNoteBlobResolver,
  type OneNoteContentIr,
  type OneNoteEmbeddedFileIr,
  type OneNoteImageIr,
  type OneNoteImportMode,
  type OneNoteInkIr,
  type OneNoteInkStrokeIr,
  type OneNoteLinkIndex,
  type OneNoteListIr,
  type OneNoteMathObjectIr,
  type OneNoteNoteTagIr,
  type OneNoteOutlineElementIr,
  type OneNoteOutlineIr,
  type OneNoteOutlineItemIr,
  type OneNotePageBuild,
  type OneNotePageContentIr,
  type OneNotePageIr,
  type OneNoteRichTextIr,
  type OneNoteSectionIr,
  type OneNoteTableCellIr,
  type OneNoteTableIr,
  type OneNoteTextRunIr,
} from "./onenote-ir";

export { classifyOneNotePage } from "./onenote-blocks";

/* ── Canvas Page Converter ──────────────────────────────────────────────── */

function convertPageToCanvas(
  page: OneNotePageIr,
  resolveBlob: OneNoteBlobResolver,
  idFactory: () => string,
): { blocks: Block[]; attachments: number } {
  const acc = new BlockAccumulator(idFactory);
  const placedNodes: Array<{
    kind: "outline" | "image" | "file";
    rect: OneNoteRect;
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

  const extraEmbeddedInks: Array<{ ink: OneNoteInkIr; cardRect: OneNoteRect }> = [];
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
    } else if (node.content.kind === "image" || node.content.kind === "embedded_file") {
      appendMediaBlock(acc, null, node.content, resolveBlob, frame);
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
    } else if (c.kind === "image" || c.kind === "embedded_file") {
      appendMediaBlock(acc, null, c, resolveBlob);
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
