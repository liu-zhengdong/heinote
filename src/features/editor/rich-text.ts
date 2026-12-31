import { isContentColor } from "../../core/colors";
import { decodeHtmlEntities } from "../../core/html-entities";
import {
  inlineFromText,
  inlinePlainText,
  isKeptLink,
  MENTION_CHAR,
  mentionFromAttributes,
  normalizeInlineContent,
  sameInlineContent,
  sharedEnds,
  sliceInlineContent,
} from "../../core/inline-content";
import { markdownInlineToContent } from "../../core/inline-markdown";
import type { InlineContent, InlineMarks } from "../../core/types";

/* What says which page or date a mention is. How it looks — its label and
   icon — is drawn afresh from the workspace, never read back. */
const MENTION_KINDS = new Set(["page", "date", "image", "equation"]);
const SKIP_TAGS = new Set(["STYLE", "SCRIPT", "NOSCRIPT", "TEMPLATE", "HEAD", "TITLE", "META", "LINK", "SVG"]);

/** Tags an inline block editable may contain in its Light DOM (plus `SPAN`
 *  for colour marks and atomic mention tokens). */
export const BLOCK_EDITABLE_TAGS: ReadonlySet<string> = new Set([
  "A", "STRONG", "B", "EM", "I", "U", "S", "CODE", "BR", "SPAN",
]);

/** Where a caret at `offset` in `before` belongs once the text is `after`:
 *  in place when the change is past it, shifted when the change is before it,
 *  and at the end of the change when it fell inside it. */
export function keptOffset(before: string, after: string, offset: number): number {
  const { prefix, suffix } = sharedEnds(before, after);
  if (offset <= prefix) return offset;
  if (offset >= before.length - suffix) return offset + after.length - before.length;
  return after.length - suffix;
}

/** The mark an element is, when it is one of HeiNote': a span only as one of
 *  Notion's colours, a link only to the web or a page. Any other element —
 *  a pasted style, a browser's wrapper — gives way to its words. */
function markOf(element: Element): InlineMarks | undefined {
  switch (element.tagName) {
    case "B":
    case "STRONG": {
      const style = element.getAttribute("style") ?? "";
      return /\bfont-weight\s*:\s*(?:normal|[1-4]00)\b/i.test(style) ? undefined : { bold: true };
    }
    case "I":
    case "EM": {
      const style = element.getAttribute("style") ?? "";
      return /\bfont-style\s*:\s*normal\b/i.test(style) ? undefined : { italic: true };
    }
    case "U": {
      const style = element.getAttribute("style") ?? "";
      return /\btext-decoration(?:-line)?\s*:\s*none\b/i.test(style) ? undefined : { underline: true };
    }
    case "S":
    case "DEL":
    case "STRIKE": {
      const style = element.getAttribute("style") ?? "";
      return /\btext-decoration(?:-line)?\s*:\s*none\b/i.test(style) ? undefined : { strike: true };
    }
    case "CODE": return { code: true };
    case "A": {
      const href = element.getAttribute("href") ?? "";
      return isKeptLink(href) ? { link: href } : undefined;
    }
    case "SPAN": {
      const color = element.getAttribute("data-color");
      return isContentColor(color) ? { color } : undefined;
    }
    default: return undefined;
  }
}

/** Whether `root` holds only canonical semantic markup allowed by `tags` —
 *  no foreign wrappers, inline `style`, or `class` attributes from pasted
 *  HTML. Mention tokens manage their own attributes and Shadow DOM. */
export function hasCleanEditableDom(
  root: HTMLElement,
  tags: ReadonlySet<string>,
  options: { mentions?: boolean } = {},
): boolean {
  const clean = (parent: Element): boolean => {
    for (const element of parent.children) {
      if (!tags.has(element.tagName)) return false;
      if (element.tagName === "SPAN") {
        if (options.mentions && MENTION_KINDS.has(element.getAttribute("data-mention") ?? "")) continue;
        if (!isContentColor(element.getAttribute("data-color")) || element.hasAttribute("style") || element.hasAttribute("class")) {
          return false;
        }
      } else {
        if (element.hasAttribute("style") || element.hasAttribute("class")) return false;
        if (element.tagName === "A" && !isKeptLink(element.getAttribute("href") ?? "")) return false;
      }
      if (!clean(element)) return false;
    }
    return true;
  };
  return clean(root);
}

/** The words under a node, read in one walk of it: what an editable holds as
 *  it is typed in, and what a pasted table's cell does. `collapse`: the
 *  markup's own line breaks and indents are a space, as a browser draws
 *  pasted HTML.
 *
 *  A `<br>` that ends the node is drawing, never a line. A block's line
 *  breaks are drawn as the newlines they are (see `editableHtml`); the editor
 *  puts a `<br>` after a final one so the empty line it starts shows, and it
 *  stays there, unread, while words are typed on that line. A browser keeps an
 *  emptied `contenteditable` visible with a lone `<br>` too. Read as a
 *  newline, either would store a phantom line: a block just cleared that is
 *  not empty — no placeholder, no Backspace-to-unwrap — and a stray blank line
 *  in every export. A `<br>` among the words is still a soft break. */
export function inlineFromNodes(root: Node, options: { collapse?: boolean } = {}): InlineContent {
  let last: Node = root;
  while (last.lastChild) last = last.lastChild;
  const runs: InlineContent = [];
  const read = (node: Node, marks: InlineMarks) => {
    for (const child of node.childNodes) {
      if (child.nodeType === Node.TEXT_NODE) {
        const text = child.textContent ?? "";
        runs.push({ text: options.collapse ? text.replace(/\r?\n\s*/g, " ") : text, marks });
      }
      if (child.nodeType !== Node.ELEMENT_NODE) continue;
      const element = child as Element;
      if (SKIP_TAGS.has(element.tagName)) continue;
      if (element.tagName === "BR") {
        if (element !== last) runs.push({ text: "\n", marks });
      } else if (element.tagName === "SPAN" && MENTION_KINDS.has(element.getAttribute("data-mention") ?? "")) {
        const mention = mentionFromAttributes((name) => element.getAttribute(`data-${name}`) ?? undefined);
        if (mention) runs.push({ text: MENTION_CHAR, mention, marks });
      } else {
        read(element, { ...marks, ...markOf(element) });
      }
    }
  };
  read(root, {});
  return normalizeInlineContent(runs);
}

/** Parses pasted HTML into canonical semantic `InlineContent`, stripping all
 *  foreign CSS styles, wrappers, and non-content elements (`<style>`, etc.). */
export function inlineFromPastedHtml(html: string): InlineContent {
  if (!html || typeof DOMParser === "undefined") return [];
  const startToken = "<!--StartFragment-->";
  const endToken = "<!--EndFragment-->";
  const startIndex = html.indexOf(startToken);
  const endIndex = startIndex >= 0 ? html.indexOf(endToken, startIndex + startToken.length) : -1;
  const source = startIndex >= 0 && endIndex >= 0
    ? html.slice(startIndex + startToken.length, endIndex)
    : html;
  const doc = new DOMParser().parseFromString(source, "text/html");
  if (!doc.body) return [];
  const words = inlineFromNodes(doc.body, { collapse: true });
  const text = inlinePlainText(words);
  const start = text.length - text.trimStart().length;
  const end = text.trimEnd().length;
  return start >= end ? [] : normalizeInlineContent(sliceInlineContent(words, start, end));
}

/** Resolves a single-line clipboard paste into sanitized `InlineContent`,
 *  supporting inline Markdown/math/links/entities and semantic HTML marks
 *  while stripping all foreign presentation styles. */
export function singleLinePasteContent(plain: string, html: string): InlineContent {
  const raw = plain.replace(/^(?:\r?\n)+|(?:\r?\n)+$/g, "");
  if (!raw) {
    if (!html) return [];
    return normalizeInlineContent(inlineFromPastedHtml(html).filter((run) => !run.mention));
  }
  const line = decodeHtmlEntities(raw).replace(/\r\n?/g, "\n");
  const parsed = !/\n/.test(line) ? markdownInlineToContent(line) : null;
  const hasRich = parsed ? !sameInlineContent(parsed, inlineFromText(line)) : false;
  if (html) {
    const fromHtml = inlineFromPastedHtml(html).filter((run) => !run.mention);
    const htmlPlain = inlinePlainText(fromHtml).replace(/\u00a0/g, " ");
    const targetPlain = (hasRich && parsed ? inlinePlainText(parsed) : line.trim()).replace(/\u00a0/g, " ");
    const preservesExtraMarks = !hasRich || fromHtml.some((run) => Boolean(run.marks?.color || run.marks?.underline));
    if (fromHtml.some((run) => Boolean(run.marks)) && preservesExtraMarks && htmlPlain === targetPlain) {
      const leading = line.match(/^[ \t]+/)?.[0] ?? "";
      const trailing = line.match(/[ \t]+$/)?.[0] ?? "";
      return normalizeInlineContent([
        ...(leading ? [{ text: leading }] : []),
        ...fromHtml,
        ...(trailing ? [{ text: trailing }] : []),
      ]);
    }
  }
  if (parsed && (hasRich || line !== raw)) return parsed;
  return inlineFromText(line);
}
