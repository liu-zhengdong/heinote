import { blocksInOrder, isLoadedPage, pageName } from "../../core/block-tree";
import { inlinePlainText, inlineReadableText } from "../../core/inline-content";
import { pageAncestry } from "../../core/page-tree";
import { tableCells, tableGrid } from "../../core/simple-table";
import type { NotePage } from "../../core/types";
import { findFoldedMatchSpans, foldSearchText } from "../../core/landing";
import { readableDescriber } from "../editor/mentions";
import type { PageTree } from "../sidebar/tree";

export interface PublicSearchHit {
  page: NotePage;
  crumb: string;
  excerpt?: string;
  blockId?: string;
  matchCount: number;
}

/** Builds a concise single-line excerpt centered around the first match of
 *  `query` inside `text`, reusing NFKC/case-folded matching. */
export function buildSearchExcerpt(text: string, query: string, maxLength = 96): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return "";
  if (clean.length <= maxLength) return clean;

  const spans = findFoldedMatchSpans([clean], query);
  if (!spans.length) {
    return `${clean.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`;
  }

  const { startOffset, endOffset } = spans[0];
  const matchLen = Math.max(1, endOffset - startOffset);
  if (matchLen >= maxLength) {
    const slice = clean.slice(startOffset, startOffset + maxLength);
    return `${startOffset > 0 ? "…" : ""}${slice}${startOffset + maxLength < clean.length ? "…" : ""}`;
  }

  const context = Math.floor((maxLength - matchLen) / 2);
  let start = Math.max(0, startOffset - context);
  let end = Math.min(clean.length, start + maxLength);
  if (end - start < maxLength && start > 0) {
    start = Math.max(0, end - maxLength);
  }
  const prefix = start > 0 ? "…" : "";
  const suffix = end < clean.length ? "…" : "";
  return `${prefix}${clean.slice(start, end).trim()}${suffix}`;
}

function orderedPublicPages(pages: readonly NotePage[], tree: PageTree | undefined): NotePage[] {
  const ordered: NotePage[] = [];
  const seen = new Set<string>();

  if (tree) {
    const visit = (page: NotePage) => {
      if (seen.has(page.id)) return;
      seen.add(page.id);
      ordered.push(page);
      for (const child of tree.children.get(page.id) ?? []) visit(child);
    };
    for (const root of tree.roots) visit(root);
  }

  for (const page of pages) {
    if (seen.has(page.id)) continue;
    seen.add(page.id);
    ordered.push(page);
  }
  return ordered;
}

/** Searches strictly across the pages already published inside a public share
 *  link, ranking title matches ahead of body blocks and database row fields. */
export function searchPublicPages(
  pages: readonly NotePage[],
  tree: PageTree | undefined,
  query: string,
): PublicSearchHit[] {
  if (!pages.length) return [];
  const pagesById = Object.fromEntries(pages.map((page) => [page.id, page]));
  const ordered = orderedPublicPages(pages, tree);
  const describe = (page: NotePage): string => pageAncestry(pagesById, page.id)
    .slice(0, -1)
    .map((item) => pageName(item))
    .join(" / ");

  const normalized = foldSearchText(query.trim());
  if (!normalized) {
    const initial = tree ? ordered.filter((page) => {
      const parent = page.parent_id ? pagesById[page.parent_id] : undefined;
      return parent?.kind !== "database";
    }) : ordered;
    return initial.slice(0, 12).map((page) => ({
      page,
      crumb: describe(page),
      matchCount: 0,
    }));
  }

  const readable = readableDescriber((pageId) => {
    const target = pagesById[pageId];
    return target ? pageName(target) : "";
  });

  const scored: Array<{ hit: PublicSearchHit; rank: number; order: number }> = [];

  for (let order = 0; order < ordered.length; order += 1) {
    const page = ordered[order];
    const title = foldSearchText(pageName(page));
    let rank: number | null = title.startsWith(normalized) ? 0 : title.includes(normalized) ? 1 : null;
    const titleMatched = rank !== null;

    let blockMatchCount = 0;
    let firstBlockId: string | undefined;
    let firstBodyExcerpt: string | undefined;

    if (isLoadedPage(page)) {
      for (const block of blocksInOrder(page.block_tree)) {
        const text = block.kind === "table"
          ? tableCells(tableGrid(block.table)).flat().map(inlinePlainText).filter(Boolean).join(" · ")
          : inlineReadableText(block.content, readable);
        if (!text || !foldSearchText(text).includes(normalized)) continue;
        blockMatchCount += 1;
        if (firstBlockId === undefined) {
          firstBlockId = block.id;
          firstBodyExcerpt = buildSearchExcerpt(text, query);
        }
      }
    }

    let propMatchCount = 0;
    let firstPropExcerpt: string | undefined;
    if (page.properties) {
      for (const value of Object.values(page.properties)) {
        if (typeof value !== "string" || !value.trim()) continue;
        if (!foldSearchText(value).includes(normalized)) continue;
        propMatchCount += 1;
        if (firstPropExcerpt === undefined) {
          firstPropExcerpt = buildSearchExcerpt(value, query);
        }
      }
    }

    if (rank === null) {
      if (blockMatchCount > 0) rank = 2;
      else if (propMatchCount > 0) rank = 3;
    }
    if (rank === null) continue;

    const matchCount = (titleMatched ? 1 : 0) + blockMatchCount + propMatchCount;
    const excerpt = firstBodyExcerpt ?? firstPropExcerpt;
    scored.push({
      rank,
      order,
      hit: {
        page,
        crumb: describe(page),
        ...(excerpt !== undefined ? { excerpt } : {}),
        ...(rank === 2 && firstBlockId !== undefined ? { blockId: firstBlockId } : {}),
        matchCount,
      },
    });
  }

  scored.sort((left, right) => left.rank - right.rank || left.order - right.order);
  return scored.slice(0, 20).map((entry) => entry.hit);
}
