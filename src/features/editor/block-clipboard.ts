/* Blocks on the clipboard.

   Copying inside the editor puts three things on the clipboard, each tailored
   to its consumer:
   - `application/x-notes-blocks` (also mirrored on the wrapper div), for
     lossless round-trip pastes back into HeiNote;
   - `text/html`, self-contained rich HTML with explicit inline styles,
     indentation margins, nested list types, colours, quotes, callouts, and
     table borders so email clients and rich editors keep layout faithfully;
   - `text/plain`, human-readable formatted plain text (clean text with visual
     indentation, list markers, checkboxes, and TSV tables — never raw Markdown
     syntax) so plain-text chat and note apps stay readable.

   Explicit "Copy as Markdown" actions live in `features/export/page-markdown.ts`
   and write pure Markdown to `text/plain` only, keeping the two intents crisp.

   Anything read back is untrusted — it may have been copied from any page on
   the web — so it goes through the same normalisation as stored content:
   unknown kinds become text and only safe links survive. */

import { bulletFor, layout, numberFor } from "../../core/block-layout";
import { createBlock, normalizeBlockTree, orderedBlocks } from "../../core/block-tree";
import { isCanvasBlockKind } from "../../core/canvas";
import { blobToDataUrl, canCopyImage, copyImageBlob } from "../../core/clipboard";
import { contentColorCss, isContentColor } from "../../core/colors";
import { normalizeEmbed } from "../../core/embeds";
import { readableDescriber } from "../../core/export-markdown";
import { createId } from "../../core/ids";
import {
  escapeHtml,
  inlinePlainText,
  inlineReadableText,
  isKeptLink,
  isMailtoLink,
  normalizeInlineContent,
  sliceInlineContent,
  soleImage,
} from "../../core/inline-content";
import {
  alignOf,
  colorOf,
  spanCovering,
  spansInRect,
  tableCells,
  tableGrid,
  tableToHtml,
  tableToTabs,
  type CellRect,
} from "../../core/simple-table";
import type { Block, BlockKind, BlockTree, InlineContent, Mention, StoredFile } from "../../core/types";
import { markdownToBlockTree, readableTree } from "./adapters";
import { BLOCK_DEFINITIONS } from "./block-registry";
import { selectionFragment } from "./editor-commands";
import type { BlockTextRange } from "./selection";

export const BLOCKS_MIME = "application/x-notes-blocks";

const INDENT_PX = 24;
const PLAIN_INDENT = "    ";
const BULLET_LIST_STYLES = ["disc", "circle", "square"] as const;
const NUMBER_LIST_STYLES = ["decimal", "lower-alpha", "lower-roman"] as const;
const WRAPPER_STYLE = "font-family:'Noto Sans SC','PingFang SC','Segoe UI',Helvetica,Arial,sans-serif;font-size:15px;line-height:1.65;color:#37352f";
const INLINE_CODE_STYLE = "font-family:Consolas,Menlo,Monaco,monospace;font-size:0.9em;background-color:#f1f1ef;color:#eb5757;padding:1px 4px;border-radius:3px";
const LINK_STYLE = "color:#2383e2;text-decoration:underline";
const CODE_BLOCK_STYLE = "padding:12px 14px;background-color:#f7f6f3;border:1px solid #e6e5e0;border-radius:4px;font-family:Consolas,Menlo,Monaco,monospace;font-size:13px;line-height:1.55;white-space:pre-wrap;color:#37352f";
const QUOTE_STYLE = "padding:6px 12px;border-left:1px solid #b5b2aa;background-color:#f7f6f3;color:#55534e;line-height:1.65";

const HEADING_STYLE: Record<"heading1" | "heading2" | "heading3" | "heading4" | "heading5", { tag: string; size: number; weight: number; top: number }> = {
  heading1: { tag: "h1", size: 26, weight: 700, top: 16 },
  heading2: { tag: "h2", size: 22, weight: 600, top: 14 },
  heading3: { tag: "h3", size: 18, weight: 600, top: 12 },
  heading4: { tag: "h4", size: 16, weight: 600, top: 10 },
  heading5: { tag: "h5", size: 15, weight: 600, top: 8 },
};

const STRUCTURED_BLOCK_KINDS: ReadonlySet<BlockKind> = new Set([
  "heading1",
  "heading2",
  "heading3",
  "heading4",
  "heading5",
  "todo",
  "bullet",
  "numbered",
  "quote",
  "callout",
]);

export interface CopiedBlocks {
  /** The blocks as a body of their own: top-level blocks are its roots. */
  tree: BlockTree;
  /** Cut rather than copied. Pasting a cut page block moves the page. */
  cut: boolean;
  /** The page the blocks came from. */
  source: string;
  sourceMount?: string;
}

interface Payload extends Omit<CopiedBlocks, "tree"> {
  notes: 1;
  blocks: Block[];
}

const KINDS = new Set<BlockKind>(BLOCK_DEFINITIONS.map((definition) => definition.kind).filter((kind) => !isCanvasBlockKind(kind)));
const LIST_TAG: Partial<Record<BlockKind, "ul" | "ol">> = { bullet: "ul", numbered: "ol" };

/** Serializes inline runs to semantic HTML with explicit inline presentation
 *  styles so colours, highlights, inline code, and links survive pastes into
 *  email clients and word processors while keeping `data-color` intact for
 *  lossless round-trip pastes into HeiNote. */
export function inlineToRichHtml(content: InlineContent): string {
  return normalizeInlineContent(content).map((run) => {
    let html = escapeHtml(run.text).replaceAll("\n", "<br>");
    const marks = run.marks;
    if (!marks) return html;
    if (marks.code) html = `<code style="${INLINE_CODE_STYLE}">${html}</code>`;
    if (marks.bold) html = `<strong>${html}</strong>`;
    if (marks.italic) html = `<em>${html}</em>`;
    if (marks.underline) html = `<u>${html}</u>`;
    if (marks.strike) html = `<s>${html}</s>`;
    if (marks.color && isContentColor(marks.color)) {
      const css = contentColorCss(marks.color);
      const pad = marks.color.endsWith("_background") ? ";padding:0 2px;border-radius:2px" : "";
      html = `<span data-color="${marks.color}" style="${css}${pad}">${html}</span>`;
    }
    if (marks.link && isKeptLink(marks.link)) {
      const target = isMailtoLink(marks.link) ? "" : ' rel="noreferrer" target="_blank"';
      html = `<a href="${escapeHtml(marks.link)}" title="${escapeHtml(marks.link)}" style="${LINK_STYLE}"${target}>${html}</a>`;
    }
    return html;
  }).join("");
}

function marginDecl(top: number, bottom: number, left: number): string {
  return left > 0 ? `margin:${top}px 0 ${bottom}px ${left}px` : `margin:${top}px 0 ${bottom}px 0`;
}

function blockDecorations(block: Block, options: { padBackground?: boolean } = {}): string[] {
  const styles: string[] = [];
  if (block.align) styles.push(`text-align:${block.align}`);
  const colorCss = contentColorCss(block.color);
  if (colorCss) {
    styles.push(colorCss);
    if (options.padBackground && block.color?.endsWith("_background")) {
      styles.push("padding:4px 8px", "border-radius:4px");
    }
  }
  return styles;
}

function renderTableHtml(block: Block, extraLeft: number): string {
  const grid = tableGrid(block.table);
  const whole: CellRect = { row: 0, column: 0, rows: grid.rows.length, columns: grid.columns.length };
  const alignments = grid.rows.map((_, r) => grid.columns.map((_, c) => {
    const covered = spanCovering(grid, r, c);
    return alignOf(grid, covered?.rect.row ?? r, covered?.rect.column ?? c);
  }));
  const fills = grid.rows.map((_, r) => grid.columns.map((_, c) => {
    const covered = spanCovering(grid, r, c);
    return colorOf(grid, covered?.rect.row ?? r, covered?.rect.column ?? c);
  }));
  return tableToHtml(tableCells(grid), grid.header_row, spansInRect(grid, whole), alignments, fills, {
    styled: true,
    marginLeft: extraLeft,
    formatInline: inlineToRichHtml,
  });
}

function listOpenTag(tag: "ul" | "ol", depth: number, extraLeft: number): string {
  const listStyle = tag === "ul" ? BULLET_LIST_STYLES[depth % 3] : NUMBER_LIST_STYLES[depth % 3];
  return `<${tag} style="${marginDecl(4, 4, extraLeft)};padding-left:${INDENT_PX}px;list-style-type:${listStyle}">`;
}

function renderSingleBlockHtml(block: Block, inner: string, children: string, extraLeft: number): string {
  if (block.kind in HEADING_STYLE) {
    const h = HEADING_STYLE[block.kind as keyof typeof HEADING_STYLE];
    const styles = [
      marginDecl(h.top, 6, extraLeft),
      `font-size:${h.size}px`,
      `font-weight:${h.weight}`,
      "line-height:1.35",
      "color:#111110",
      ...blockDecorations(block, { padBackground: true }),
    ];
    return `<${h.tag} style="${styles.join(";")}">${inner}</${h.tag}>${children}`;
  }
  switch (block.kind) {
    case "todo": {
      const styles = [marginDecl(4, 4, extraLeft), "line-height:1.65", ...blockDecorations(block, { padBackground: true })];
      const body = block.checked
        ? `<span style="text-decoration:line-through;color:#787774">${inner}</span>`
        : inner;
      return `<p style="${styles.join(";")}">${block.checked ? "☑" : "☐"} ${body}</p>${children}`;
    }
    case "quote": {
      const styles = [marginDecl(8, 8, extraLeft), QUOTE_STYLE, ...blockDecorations(block)];
      return `<blockquote style="${styles.join(";")}">${inner}</blockquote>${children}`;
    }
    case "callout": {
      const hasBg = Boolean(block.color?.endsWith("_background"));
      const styles = [
        marginDecl(8, 8, extraLeft),
        "padding:10px 14px",
        ...(hasBg ? [] : ["background-color:#f7f6f3"]),
        "border-radius:4px",
        "line-height:1.65",
        ...blockDecorations(block),
      ];
      return `<div style="${styles.join(";")}">${escapeHtml(block.icon || "💡")} ${inner}</div>${children}`;
    }
    case "code":
      return `<pre style="${marginDecl(8, 8, extraLeft)};${CODE_BLOCK_STYLE}"><code>${escapeHtml(inlinePlainText(block.content))}</code></pre>${children}`;
    case "equation":
      return `<p style="${marginDecl(6, 6, extraLeft)};line-height:1.65">${escapeHtml(inlinePlainText(block.content))}</p>${children}`;
    case "divider":
      return `<hr style="border:0;border-top:1px solid #e6e5e0;${marginDecl(14, 14, extraLeft)}">${children}`;
    case "table":
      return `${renderTableHtml(block, extraLeft)}${children}`;
    case "page": {
      const head = block.name
        ? `<p style="${marginDecl(6, 4, extraLeft)};font-weight:600;line-height:1.65">${escapeHtml(block.name)}</p>`
        : "";
      return `${head}${children}`;
    }
    case "file": {
      const styles = [marginDecl(4, 4, extraLeft), "line-height:1.65", ...blockDecorations(block)];
      return `<p style="${styles.join(";")}">${escapeHtml(block.file?.name ?? "")}${inner ? ` — ${inner}` : ""}</p>${children}`;
    }
    case "embed": {
      const address = normalizeEmbed(block.embed)?.url;
      if (!address) return children;
      return `<p style="${marginDecl(4, 4, extraLeft)};line-height:1.65"><a href="${escapeHtml(address)}" style="${LINK_STYLE}">${escapeHtml(address)}</a></p>${children}`;
    }
    default: {
      const styles = [marginDecl(4, 4, extraLeft), "line-height:1.65", ...blockDecorations(block, { padBackground: true })];
      return `<p style="${styles.join(";")}">${inner || "<br>"}</p>${children}`;
    }
  }
}

/** Builds self-contained rich HTML for `tree`. Every non-list block carries its
 *  own explicit `margin-left` (rather than relying on wrapper divs that email
 *  engines like Outlook/Word strip), while `bullet` and `numbered` lists emit
 *  standard nested `<ul>`/`<ol>` with explicit `padding-left` and list styles. */
export function blocksRichHtml(tree: BlockTree, parentId: string | null = null, depth = 0, containerDepth = 0): string {
  let html = "";
  let open: "ul" | "ol" | null = null;
  const extraLeft = Math.max(0, depth - containerDepth) * INDENT_PX;

  for (const block of orderedBlocks(tree, parentId)) {
    const list = LIST_TAG[block.kind] ?? null;
    if (open !== list) {
      if (open) html += `</${open}>`;
      if (list) html += listOpenTag(list, depth, extraLeft);
      open = list;
    }
    const inner = inlineToRichHtml(block.content);
    if (list) {
      const children = blocksRichHtml(tree, block.id, depth + 1, depth + 1);
      const liStyles = ["margin:2px 0", "line-height:1.65", ...blockDecorations(block, { padBackground: true })];
      html += `<li style="${liStyles.join(";")}">${inner}${children}</li>`;
      continue;
    }
    const childDepth = block.kind === "page" ? depth + (block.name ? 1 : 0) : depth + 1;
    const children = blocksRichHtml(tree, block.id, childDepth, containerDepth);
    html += renderSingleBlockHtml(block, inner, children, extraLeft);
  }
  if (open) html += `</${open}>`;
  return html;
}

function indentMultiline(text: string, firstPrefix: string, restPrefix: string): string {
  const lines = text.split("\n");
  return lines.map((line, i) => `${i === 0 ? firstPrefix : restPrefix}${line}`).join("\n");
}

function plainRowText(block: Block, depth: number, index: number, titleOf: (pageId: string) => string): string {
  const indent = PLAIN_INDENT.repeat(depth);
  const text = inlineReadableText(block.content, readableDescriber(titleOf));
  switch (block.kind) {
    case "heading1":
    case "heading2":
    case "heading3":
    case "heading4":
    case "heading5":
      return indentMultiline(text, indent, indent);
    case "bullet": {
      const marker = `${bulletFor(depth)} `;
      return indentMultiline(text, `${indent}${marker}`, `${indent}  `);
    }
    case "numbered": {
      const marker = `${numberFor(index, depth)} `;
      return indentMultiline(text, `${indent}${marker}`, `${indent}${" ".repeat(marker.length)}`);
    }
    case "todo": {
      const marker = `${block.checked ? "☑" : "☐"} `;
      return indentMultiline(text, `${indent}${marker}`, `${indent}  `);
    }
    case "quote":
      return text.split("\n").map((line) => `${indent}│ ${line}`).join("\n");
    case "callout":
      return indentMultiline(text, `${indent}${block.icon || "💡"} `, `${indent}  `);
    case "code": {
      const raw = inlinePlainText(block.content);
      return depth > 0 ? raw.split("\n").map((line) => `${indent}${line}`).join("\n") : raw;
    }
    case "equation":
      return indentMultiline(inlinePlainText(block.content), indent, indent);
    case "divider":
      return `${indent}────────`;
    case "table": {
      const tsv = tableToTabs(tableCells(tableGrid(block.table)));
      return depth > 0 ? tsv.split("\n").map((line) => `${indent}${line}`).join("\n") : tsv;
    }
    case "file":
      return `${indent}${block.file?.name || "file"}${text ? ` — ${text}` : ""}`;
    case "embed":
      return `${indent}${normalizeEmbed(block.embed)?.url ?? ""}`;
    default:
      return indentMultiline(text, indent, indent);
  }
}

/** Formats a block tree into human-readable formatted plain text (clean text
 *  without Markdown syntax markers, keeping visual indentation, list bullets,
 *  numbering, checkboxes, and TSV tables) for plain-text chat and note apps. */
export function blockTreeToPlainText(source: BlockTree, titleOf: (pageId: string) => string): string {
  const { rows } = layout(source);
  const out: string[] = [];
  for (let i = 0; i < rows.length; i += 1) {
    const { block, depth, index } = rows[i];
    const isHeading = block.kind in HEADING_STYLE;
    if (isHeading && out.length > 0 && out.at(-1) !== "") out.push("");
    out.push(plainRowText(block, depth, index, titleOf));
  }
  return out.join("\n");
}

const MAX_INLINE_HTML_IMAGE_BYTES = 4 * 1024 * 1024;

/** When a copied fragment contains exactly one block whose only content is one
 *  image, returns that image mention so the clipboard can also carry its pixels. */
export function singleCopiedImage(tree: BlockTree): Extract<Mention, { kind: "image" }> | null {
  const blocks = Object.values(tree.by_id);
  if (blocks.length !== 1) return null;
  const block = blocks[0];
  if (!block || block.kind === "code" || block.kind === "file" || block.kind === "table" || block.kind === "embed" || block.kind === "divider" || block.kind === "page") {
    return null;
  }
  return soleImage(block.content)?.mention ?? null;
}

export interface ClipboardSource {
  sourceMount?: string;
  loadImage(file: StoredFile): Promise<Blob>;
}

export function buildBlocksHtmlDocument(copied: CopiedBlocks, titleOf: (pageId: string) => string, sourceMount?: string): string {
  const payload: Payload = { notes: 1, cut: copied.cut, source: copied.source, sourceMount, blocks: Object.values(copied.tree.by_id) };
  const json = JSON.stringify(payload);
  return `<meta charset="utf-8"><div data-notes-blocks="${escapeHtml(json)}" style="${WRAPPER_STYLE}">${blocksRichHtml(readableTree(copied.tree, titleOf), null)}</div>`;
}

export function writeBlocks(
  data: DataTransfer,
  copied: CopiedBlocks,
  titleOf: (pageId: string) => string,
  origin: ClipboardSource | null,
): void {
  const payload: Payload = { notes: 1, cut: copied.cut, source: copied.source, sourceMount: origin?.sourceMount, blocks: Object.values(copied.tree.by_id) };
  const json = JSON.stringify(payload);
  data.setData(BLOCKS_MIME, json);
  data.setData("text/html", `<meta charset="utf-8"><div data-notes-blocks="${escapeHtml(json)}" style="${WRAPPER_STYLE}">${blocksRichHtml(readableTree(copied.tree, titleOf), null)}</div>`);
  const plain = blockTreeToPlainText(copied.tree, titleOf);
  data.setData("text/plain", plain);

  // Keep the same block payload when upgrading a single image to PNG for other apps.
  const image = singleCopiedImage(copied.tree);
  if (!origin || !image || !canCopyImage()) return;
  void copyImageBlob(
    () => origin.loadImage(image.file),
    (pngPromise) => ({
      "text/html": pngPromise.then(async (png) => {
        const imgTag = png.size <= MAX_INLINE_HTML_IMAGE_BYTES
          ? `<img src="${await blobToDataUrl(png)}" alt="${escapeHtml(image.file.name)}">`
          : "";
        return new Blob(
          [`<meta charset="utf-8"><div data-notes-blocks="${escapeHtml(json)}">${imgTag}</div>`],
          { type: "text/html" },
        );
      }),
      "text/plain": new Blob([plain], { type: "text/plain" }),
    }),
  ).catch(() => undefined);
}

/* The blocks inside copied HTML: a browser re-serialises it (wrapping it,
   re-quoting it), and reading it as a document undoes whatever it did. */
function payloadFromHtml(html: string): string {
  if (!html.includes("data-notes-blocks")) return "";
  const holder = new DOMParser().parseFromString(html, "text/html").querySelector("[data-notes-blocks]");
  return holder?.getAttribute("data-notes-blocks") ?? "";
}

/** Blocks copied from HeiNote, or null for anything else. */
export function readBlocks(data: DataTransfer): CopiedBlocks | null {
  const raw = data.getData(BLOCKS_MIME) || payloadFromHtml(data.getData("text/html"));
  if (!raw) return null;
  let payload: Partial<Payload>;
  try {
    payload = JSON.parse(raw) as Partial<Payload>;
  } catch {
    return null;
  }
  if (payload?.notes !== 1 || !Array.isArray(payload.blocks)) return null;
  const candidates = Object.fromEntries(payload.blocks
    .filter((block): block is Block => Boolean(block) && typeof block === "object" && typeof block.id === "string")
    .map((block) => [block.id, { ...block, kind: KINDS.has(block.kind) ? block.kind : "text" }]));
  const tree = normalizeBlockTree({ by_id: candidates });
  // A block whose parent did not come along is a root of what was copied.
  for (const block of Object.values(tree.by_id)) {
    if (block.parent_id && !tree.by_id[block.parent_id]) block.parent_id = null;
  }
  if (!Object.keys(tree.by_id).length) return null;
  const sourceMount = typeof payload.sourceMount === "string" ? payload.sourceMount : undefined;
  return { tree, cut: payload.cut === true, source: typeof payload.source === "string" ? payload.source : "", sourceMount };
}

/** Whether a single-block text range covers the whole block of a structured
 *  kind (heading, list, todo, quote, callout) so copying preserves its rich
 *  block formatting and readable prefix. */
export function isWholeStructuredBlockRange(tree: BlockTree, range: BlockTextRange): boolean {
  const block = tree.by_id[range.blockId];
  if (!block || !STRUCTURED_BLOCK_KINDS.has(block.kind)) return false;
  const fullLength = inlinePlainText(block.content).length;
  return fullLength > 0 && range.start === 0 && range.end >= fullLength;
}

export interface SelectionClipboardContent {
  plain: string;
  html?: string;
  copied?: CopiedBlocks;
}

/** Builds clipboard representations (readable plain text, rich HTML, and
 *  optional block payload) for any editor text selection. */
export function buildSelectionClipboard(
  tree: BlockTree,
  ranges: readonly BlockTextRange[],
  titleOf: (pageId: string) => string,
  pageId = "",
  cut = false,
): SelectionClipboardContent | null {
  if (!ranges.length) return null;
  if (ranges.length === 1) {
    const [range] = ranges;
    const block = tree.by_id[range.blockId];
    if (!block) return null;
    const words = sliceInlineContent(block.content, range.start, range.end);
    if (!words.length) return null;
    if (isWholeStructuredBlockRange(tree, range)) {
      const copied: CopiedBlocks = { tree: selectionFragment(tree, [range]), cut, source: pageId };
      return { plain: blockTreeToPlainText(copied.tree, titleOf), html: buildBlocksHtmlDocument(copied, titleOf), copied };
    }
    if (words.some((run) => run.mention)) {
      const lineId = createId("block");
      const copied: CopiedBlocks = { tree: { by_id: { [lineId]: createBlock(lineId, "text", { content: words }) } }, cut, source: pageId };
      return { plain: blockTreeToPlainText(copied.tree, titleOf), html: buildBlocksHtmlDocument(copied, titleOf), copied };
    }
    const plain = block.kind === "code" ? inlinePlainText(words) : inlineReadableText(words, readableDescriber(titleOf));
    const html = block.kind !== "code" && words.some((run) => Boolean(run.marks))
      ? `<meta charset="utf-8">${inlineToRichHtml(words)}`
      : undefined;
    return { plain, html };
  }
  const copied: CopiedBlocks = { tree: selectionFragment(tree, [...ranges]), cut, source: pageId };
  return { plain: blockTreeToPlainText(copied.tree, titleOf), html: buildBlocksHtmlDocument(copied, titleOf), copied };
}

/** Text of more than one line — or a standalone display equation (`$$...$$` /
 *  `\[...\]`) — as blocks, with Markdown read as the blocks it describes.
 *  A single ordinary line is left to inline paste handling. */
export function textToBlocks(text: string, idFactory: () => string): BlockTree | null {
  const trimmed = text.trim();
  const singleDisplayMath = /^\$\$(.+?)\$\$$/.test(trimmed) || /^\\\[(.+?)\\\]$/.test(trimmed);
  if (!/\r?\n/.test(trimmed) && !singleDisplayMath) return null;
  const tree = markdownToBlockTree(text, idFactory);
  return Object.keys(tree.by_id).length ? tree : null;
}
