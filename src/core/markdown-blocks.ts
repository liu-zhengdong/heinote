import { BLOCK_ORDER_STEP, createBlock } from "./block-tree";
import { markdownInlineToContent } from "./inline-markdown";
import { isMarkdownTableStart, markdownTableLines, tableFromCells } from "./simple-table";
import type { Block, BlockKind, BlockTree, InlineContent, SimpleTable, StoredFile } from "./types";

/* Markdown in → a page's paragraphs. The same reading a pasted line gets
   (paste → markdown → blocks), so what a body of Markdown becomes is what
   someone typing it would have made. Imports pre-mark their own markup —
   Obsidian wikilinks and file embeds — before this runs. */

interface MarkdownDraft {
  kind: BlockKind;
  content: InlineContent;
  checked?: boolean;
  language?: string;
  table?: SimpleTable;
  file?: StoredFile;
  depth: number;
}

export type ResolveFileLine = (line: string) => { file: StoredFile; caption: string } | null;

function indentationDepth(value: string): number {
  const whitespace = value.match(/^\s*/)?.[0] ?? "";
  return Math.floor(whitespace.replaceAll("\t", "  ").length / 2);
}

/** Reads a `$$...$$` or `\[...\]` display equation across one or multiple lines.
 *  Returns null if unclosed so a stray opener never swallows the rest of a paste. */
function readBlockEquation(
  lines: readonly string[],
  startIndex: number,
  openToken: "$$" | "\\[",
  closeToken: "$$" | "\\]",
): { nextIndex: number; expr: string } | null {
  const first = lines[startIndex].trim();
  if (!first.startsWith(openToken)) return null;
  const afterOpen = first.slice(openToken.length);
  if (afterOpen.endsWith(closeToken) && afterOpen.length >= closeToken.length) {
    return {
      nextIndex: startIndex,
      expr: afterOpen.slice(0, afterOpen.length - closeToken.length).trim(),
    };
  }
  if (afterOpen.includes(closeToken)) return null;

  const body: string[] = [];
  if (afterOpen.trim()) body.push(afterOpen.trimStart());
  for (let cursor = startIndex + 1; cursor < lines.length; cursor += 1) {
    const trimmedEnd = lines[cursor].trimEnd();
    if (trimmedEnd.trimStart() === closeToken || trimmedEnd.endsWith(closeToken)) {
      const beforeClose = trimmedEnd.slice(0, trimmedEnd.length - closeToken.length).trimEnd();
      if (beforeClose.trim()) body.push(beforeClose);
      return { nextIndex: cursor, expr: body.join("\n").trim() };
    }
    body.push(lines[cursor]);
  }
  return null;
}

export function parseMarkdown(
  value: string,
  idFactory: () => string,
  inline: (text: string) => InlineContent = markdownInlineToContent,
  resolveFileLine?: ResolveFileLine,
): MarkdownDraft[] {
  const lines = value.replace(/\r\n?/g, "\n").split("\n");
  const drafts: MarkdownDraft[] = [];
  let quotedBefore = false;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    // Whether the line just before was quoted; this one says for itself.
    const continuing = quotedBefore;
    quotedBefore = false;
    const fence = line.match(/^\s*```\s*([^\s`]*)\s*$/);
    if (fence) {
      const code: string[] = [];
      index += 1;
      while (index < lines.length && !/^\s*```\s*$/.test(lines[index])) {
        code.push(lines[index]);
        index += 1;
      }
      const language = fence[1] || undefined;
      if (language?.toLowerCase() === "math") {
        drafts.push({ kind: "equation", content: [{ text: code.join("\n").trim() }], depth: 0 });
      } else {
        drafts.push({ kind: "code", content: [{ text: code.join("\n") }], language, depth: 0 });
      }
      continue;
    }
    const mathBlock = readBlockEquation(lines, index, "$$", "$$")
      ?? readBlockEquation(lines, index, "\\[", "\\]");
    if (mathBlock) {
      drafts.push({ kind: "equation", content: [{ text: mathBlock.expr }], depth: 0 });
      index = mathBlock.nextIndex;
      continue;
    }
    if (!line.trim()) continue;
    // A Markdown table — a header, its rule, its rows — is a simple table.
    if (isMarkdownTableStart(line, lines[index + 1])) {
      const { rows, end } = markdownTableLines(lines, index);
      const cells = rows.map((row) => row.map(inline));
      drafts.push({ kind: "table", content: [], table: tableFromCells(cells, idFactory, { headerRow: true }), depth: 0 });
      index = end - 1;
      continue;
    }
    const depth = indentationDepth(line);
    const heading = line.match(/^\s*(#{1,5})\s+(.+)$/);
    if (heading) {
      drafts.push({ kind: `heading${heading[1].length}` as BlockKind, content: inline(heading[2]), depth: 0 });
      continue;
    }
    const todo = line.match(/^\s*[-*+]\s+\[([ xX])\]\s+(.+)$/);
    if (todo) {
      drafts.push({ kind: "todo", content: inline(todo[2]), checked: todo[1].toLowerCase() === "x", depth });
      continue;
    }
    const bullet = line.match(/^\s*[-*+]\s+(.+)$/);
    if (bullet) {
      drafts.push({ kind: "bullet", content: inline(bullet[1]), depth });
      continue;
    }
    const numbered = line.match(/^\s*\d+[.)]\s+(.+)$/);
    if (numbered) {
      drafts.push({ kind: "numbered", content: inline(numbered[1]), depth });
      continue;
    }
    // Lines quoted one after another are one quote, as they are written.
    const quote = line.match(/^\s*>\s?(.*)$/);
    if (quote) {
      const previous = drafts.at(-1);
      const lineContent = inline(quote[1]);
      if (previous?.kind === "quote" && continuing) {
        previous.content = [...previous.content, { text: "\n" }, ...lineContent];
      } else {
        drafts.push({ kind: "quote", content: lineContent, depth: 0 });
      }
      quotedBefore = true;
      continue;
    }
    if (/^\s*(?:---+|___+|\*\*\*+)\s*$/.test(line)) {
      drafts.push({ kind: "divider", content: [], depth: 0 });
      continue;
    }
    if (resolveFileLine) {
      const resolvedFile = resolveFileLine(line.trim());
      if (resolvedFile) {
        drafts.push({
          kind: "file",
          file: resolvedFile.file,
          content: resolvedFile.caption ? inline(resolvedFile.caption) : [],
          depth: 0,
        });
        continue;
      }
    }
    drafts.push({ kind: "text", content: inline(line.trimStart()), depth: 0 });
  }
  return drafts;
}

export function markdownToBlockTree(
  value: string,
  idFactory: () => string,
  inline?: (text: string) => InlineContent,
  resolveFileLine?: ResolveFileLine,
): BlockTree {
  const byId: Record<string, Block> = {};
  const lastListAtDepth = new Map<number, string>();
  const siblingCounts = new Map<string, number>();
  for (const draft of parseMarkdown(value, idFactory, inline, resolveFileLine)) {
    const listKind = draft.kind === "bullet" || draft.kind === "numbered" || draft.kind === "todo";
    const parentId = listKind && draft.depth > 0 ? lastListAtDepth.get(draft.depth - 1) ?? null : null;
    const parentKey = parentId ?? "root";
    const order = ((siblingCounts.get(parentKey) ?? 0) + 1) * BLOCK_ORDER_STEP;
    siblingCounts.set(parentKey, order / BLOCK_ORDER_STEP);
    const block = createBlock(idFactory(), draft.kind, {
      parent_id: parentId,
      order,
      content: draft.content,
      ...(draft.checked === undefined ? {} : { checked: draft.checked }),
      ...(draft.language === undefined ? {} : { language: draft.language }),
      ...(draft.table ? { table: draft.table } : {}),
      ...(draft.file ? { file: draft.file } : {}),
    });
    byId[block.id] = block;
    if (listKind) {
      lastListAtDepth.set(draft.depth, block.id);
      for (const depth of [...lastListAtDepth.keys()]) if (depth > draft.depth) lastListAtDepth.delete(depth);
    } else {
      lastListAtDepth.clear();
    }
  }
  return { by_id: byId };
}
