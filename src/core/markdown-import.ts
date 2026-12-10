import { BLOCK_ORDER_STEP, createBlock } from "./block-tree";
import { markdownInlineToContent } from "./inline-markdown";
import { markdownToBlockTree, type ResolveFileLine } from "./markdown-blocks";
import type { BlockTree, InlineContent } from "./types";

const MARKDOWN_EXT = /\.(?:md|markdown)$/i;
const FRONTMATTER_BLOCK = /^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/;

/** Whether a file name ends with `.md` or `.markdown`. */
export function isMarkdownFileName(name: string): boolean {
  return MARKDOWN_EXT.test(name.trim());
}

/** Derives a page title from a Markdown file name or path. */
export function markdownTitleFromFileName(fileName: string): string {
  const base = fileName.replace(/^.*[\\/]/, "").trim();
  const stripped = base.replace(MARKDOWN_EXT, "").trim();
  return stripped || "未命名笔记";
}

/** Strips UTF-8 BOM and an optional leading YAML frontmatter block (`--- ... ---`). */
export function stripYamlFrontmatter(source: string): string {
  const clean = source.replace(/^\uFEFF/, "");
  const match = FRONTMATTER_BLOCK.exec(clean);
  return match ? clean.slice(match[0].length) : clean;
}

/** Removes a leading `# <title>` heading when it duplicates the page title so
 *  imported notes do not show the title twice at the top of the page. */
export function stripDuplicateLeadingHeading(body: string, title: string): string {
  const normalized = body.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  let firstNonEmpty = 0;
  while (firstNonEmpty < lines.length && !lines[firstNonEmpty].trim()) firstNonEmpty += 1;
  if (firstNonEmpty >= lines.length) return normalized;
  const heading = lines[firstNonEmpty].match(/^\s*#\s+(.+?)\s*#*\s*$/);
  if (!heading) return normalized;
  if (heading[1].trim().toLowerCase() !== title.trim().toLowerCase()) return normalized;
  return lines.slice(firstNonEmpty + 1).join("\n");
}

export interface PrepareMarkdownOptions {
  inline?: (text: string) => InlineContent;
  resolveFileLine?: ResolveFileLine;
}

/** Converts a single `.md` file's name and text into a page title and BlockTree. */
export function prepareMarkdownPage(
  fileName: string,
  rawText: string,
  idFactory: () => string,
  options?: PrepareMarkdownOptions,
): { title: string; blockTree: BlockTree } {
  const title = markdownTitleFromFileName(fileName);
  const withoutFrontmatter = stripYamlFrontmatter(rawText);
  const body = stripDuplicateLeadingHeading(withoutFrontmatter, title);
  const blockTree = markdownToBlockTree(
    body,
    idFactory,
    options?.inline ?? markdownInlineToContent,
    options?.resolveFileLine,
  );
  if (!Object.keys(blockTree.by_id).length) {
    const emptyBlock = createBlock(idFactory(), "text", { parent_id: null, order: BLOCK_ORDER_STEP });
    return { title, blockTree: { by_id: { [emptyBlock.id]: emptyBlock } } };
  }
  return { title, blockTree };
}
