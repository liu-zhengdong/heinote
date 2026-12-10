import type { Express, Request } from "express";
import { BoundedRateLimiter } from "./rate-limit.ts";
import type { Actor, Store } from "./store.ts";
import { fail } from "./store.ts";
import type { NotePage } from "../src/core/types.ts";
import { pageAncestry, inTrash, isShelved } from "../src/core/page-tree.ts";
import { blocksInOrder, orderedBlocks, pageName } from "../src/core/block-tree.ts";
import { inlinePlainText, inlineReadableText } from "../src/core/inline-content.ts";
import { memoSummaryTitle } from "../src/core/memos.ts";
import { tableCells, tableGrid } from "../src/core/simple-table.ts";
import { readableDescriber } from "../src/core/export-markdown.ts";
import { searchWorkspaceChatMessages } from "./page-chat.ts";

/** Comparison form for search text: NFKC folds width and composition — full-width
 *  ＡＢＣ compares as ABC, half-width katakana as full width, and か + U+3099 as
 *  the single kana が — then lower case makes Latin matching case-free. The excerpt keeps the
 *  page's own text; only the comparison is folded. */
function fold(text: string): string {
  return text.normalize("NFKC").toLowerCase();
}

export interface SearchPagesOptions {
  q: string;
  space?: string;
  includeArchived?: string | boolean;
  limit?: number;
  offset?: number;
}

export function searchPages(store: Store, who: Actor, options: SearchPagesOptions) {
  const q = fold(options.q.trim());
  if (!q) fail(400, "请提供搜索关键词 q。", "bad_request");

  const spaceParam = options.space;
  const wanted = spaceParam === undefined ? undefined
    : store.scope(who, spaceParam === "personal" ? "personal" : spaceParam);
  const spaceNames = new Map<string, string>();
  for (const row of store.all("SELECT s.id, s.name FROM spaces s JOIN members m ON s.id=m.space_id WHERE m.user_id=?", who.user.id)) {
    spaceNames.set(String(row.id), String(row.name));
  }

  const limit = Math.min(Math.max(Number(options.limit) || 12, 1), 100);
  const offset = Math.max(Number(options.offset) || 0, 0);
  const rawArchived = typeof options.includeArchived === "boolean"
    ? (options.includeArchived ? "true" : "false")
    : typeof options.includeArchived === "string" ? options.includeArchived.trim().toLowerCase() : "";
  const archivedMode: "exclude" | "include" | "only" =
    rawArchived === "only" ? "only"
    : rawArchived === "1" || rawArchived === "true" ? "include"
    : "exclude";

  const pages = store.projectScopes(who, ["pages", "blocks"], wanted).pages;
  const readable = readableDescriber((pageId) => pages[pageId] ? pageName(pages[pageId]) : "");
  const scopeOf = (page: NotePage): string => {
    let current = page;
    const seen = new Set<string>();
    while (!current.share_space_id && current.parent_id && !seen.has(current.id)) {
      seen.add(current.id);
      const parent = pages[current.parent_id];
      if (!parent) break;
      current = parent;
    }
    return current.share_space_id ?? `user:${who.user.id}`;
  };
  const crumb = (page: NotePage): string => pageAncestry(pages, page.id).slice(0, -1).map((item) => pageName(item)).join(" / ");

  type ScoredHit = { hit: Record<string, unknown>; rank: number; updated: string };
  const activeScored: ScoredHit[] = [];
  const archivedScored: ScoredHit[] = [];
  const chatHitsByKey = new Map(
    searchWorkspaceChatMessages(store, who, q, wanted).map((m) => [`${m.scope}\0${m.pageId}`, m]),
  );
  for (const page of Object.values(pages)) {
    if (inTrash(pages, page.id)) continue;
    const scope = scopeOf(page);
    if (wanted && scope !== wanted) continue;
    if (page.kind === "memo") {
      if (!scope.startsWith("user:")) continue;
      const parentMemo = page.parent_id ? pages[page.parent_id] : undefined;
      if (page.parent_id && (!parentMemo || parentMemo.kind !== "memo" || inTrash(pages, parentMemo.id))) continue;
      const lines = orderedBlocks(page.block_tree).map((block) => inlineReadableText(block.content, readable));
      const tags = Array.isArray(page.tags) ? page.tags : [];
      const qTag = q.startsWith("#") ? q.slice(1) : q;
      const matchedLine = lines.find((line) => fold(line).includes(q));
      const matchedTag = qTag ? tags.find((tag) => fold(tag).includes(qTag)) : undefined;
      if (!matchedLine && !matchedTag) continue;
      const summary = memoSummaryTitle(lines.join("\n"));
      const isComment = Boolean(page.parent_id);
      const rank = fold(summary).startsWith(q) ? 0 : fold(summary).includes(q) || matchedTag ? 1 : 2;
      const library = store.knowledgeBases.get(scope);
      const archived = Boolean(library?.archived);
      const entry: ScoredHit = {
        hit: {
          id: page.id,
          title: isComment ? (matchedLine ?? summary).slice(0, 60) : summary,
          scope,
          spaceId: "personal",
          icon: "",
          kind: page.kind,
          space: "个人空间",
          crumb: isComment ? "闪念 / 批注" : (tags.length ? `闪念 · #${tags.slice(0, 3).join(" #")}` : "闪念"),
          tags,
          createdAt: page.created_at,
          ...(isComment ? { memoParentId: page.parent_id, memoComment: true } : {}),
          ...(matchedLine ? { excerpt: matchedLine.slice(0, 90) } : matchedTag ? { excerpt: `#${matchedTag}` } : {}),
          ...(archived ? { archived: true } : {}),
        },
        rank,
        updated: page.updated_at,
      };
      if (archived) archivedScored.push(entry);
      else activeScored.push(entry);
      continue;
    }
    if (page.kind === "todo") {
      if (!scope.startsWith("user:")) continue;
      const rawTitle = pageName(page);
      const foldedTitle = fold(rawTitle);
      const noteLines = orderedBlocks(page.block_tree).map((block) => {
        const text = inlineReadableText(block.content, readable);
        if (block.kind === "file" && block.file) return text ? `${text} ${block.file.name}` : block.file.name;
        return text;
      });
      const linkedTitles = Array.isArray(page.linked_page_ids)
        ? page.linked_page_ids.map((pid) => {
          const target = pages[pid];
          if (target) return pageName(target);
          const rec = store.pageRecord(who, pid);
          const runs = Array.isArray(rec?.title_content) ? (rec.title_content as Array<{ text?: string }>) : [];
          return runs.map((r) => r.text ?? "").join("");
        }).filter(Boolean)
        : [];
      let rank: number;
      let excerpt: string | undefined;
      if (foldedTitle.startsWith(q)) rank = 0;
      else if (foldedTitle.includes(q)) rank = 1;
      else {
        rank = 2;
        const matchedNote = noteLines.find((line) => fold(line).includes(q));
        const matchedLink = linkedTitles.find((name) => fold(name).includes(q));
        if (!matchedNote && !matchedLink) continue;
        excerpt = matchedNote ? matchedNote.slice(0, 90) : `@${matchedLink!.slice(0, 88)}`;
      }
      const library = store.knowledgeBases.get(scope);
      const archived = Boolean(library?.archived);
      const completedAt = typeof page.completed_at === "string" && page.completed_at ? page.completed_at : null;
      const entry: ScoredHit = {
        hit: {
          id: page.id,
          title: rawTitle || "无标题待办",
          scope,
          spaceId: "personal",
          icon: "",
          kind: page.kind,
          space: "个人空间",
          crumb: completedAt ? "待办 · 已完成" : "待办",
          completed: Boolean(completedAt),
          completedAt,
          createdAt: page.created_at,
          ...(excerpt !== undefined ? { excerpt } : {}),
          ...(archived ? { archived: true } : {}),
        },
        rank,
        updated: page.updated_at,
      };
      if (archived) archivedScored.push(entry);
      else activeScored.push(entry);
      continue;
    }
    const title = fold(pageName(page));
    let rank: number;
    let excerpt: string | undefined;
    let blockId: string | undefined;
    let chatMessageId: string | undefined;
    if (title.startsWith(q)) rank = 0;
    else if (title.includes(q)) rank = 1;
    else {
      rank = 2;
      const match = [...blocksInOrder(page.block_tree)]
        .map((block) => ({
          blockId: block.id,
          line: block.kind === "table"
            ? tableCells(tableGrid(block.table)).flat().map(inlinePlainText).filter(Boolean).join(" · ")
            : inlineReadableText(block.content, readable),
        }))
        .find((entry) => fold(entry.line).includes(q));
      if (match) {
        excerpt = match.line.slice(0, 90);
        blockId = match.blockId;
      } else {
        const chatMatch = chatHitsByKey.get(`${scope}\0${page.id}`);
        if (!chatMatch) continue;
        rank = 3;
        excerpt = `${chatMatch.authorName}: ${chatMatch.excerpt}`.slice(0, 90);
        chatMessageId = chatMatch.messageId;
      }
    }
    const library = store.knowledgeBases.get(scope);
    const spaceId = scope.startsWith("user:") ? "personal" : (library ? scope : "personal");
    const archived = isShelved(pages, page.id) || Boolean(library?.archived);
    const entry: ScoredHit = {
      hit: {
        id: page.id,
        title: pageName(page),
        scope,
        spaceId,
        icon: typeof page.icon === "string" ? page.icon : "",
        kind: page.kind,
        space: scope.startsWith("user:") ? "个人空间" : (spaceNames.get(scope) ?? scope),
        crumb: crumb(page),
        ...(excerpt !== undefined ? { excerpt } : {}),
        ...(blockId !== undefined ? { blockId } : {}),
        ...(chatMessageId !== undefined ? { chatMessageId, chatMatch: true } : {}),
        ...(archived ? { archived: true } : {}),
      },
      rank,
      updated: page.updated_at,
    };
    if (archived) archivedScored.push(entry);
    else activeScored.push(entry);
  }
  const byRank = (a: ScoredHit, b: ScoredHit) => a.rank - b.rank || b.updated.localeCompare(a.updated);
  activeScored.sort(byRank);
  archivedScored.sort(byRank);
  const pool = archivedMode === "only"
    ? archivedScored
    : archivedMode === "include"
      ? [...activeScored, ...archivedScored]
      : activeScored;
  const total = pool.length;
  const hits = pool.slice(offset, offset + limit).map((entry) => entry.hit);
  return {
    hits,
    total,
    archivedTotal: archivedScored.length,
    hasMore: offset + hits.length < total,
    nextOffset: offset + hits.length < total ? offset + hits.length : null,
  };
}

/** Mirrors the window's quick-find ranking: titles that start with the query,
 *  then titles holding it, then pages whose body holds it — newest first
 *  within each band, at most 12 by default. `space` limits the search to one
 *  scope ("personal" or a space id); without it every scope the actor's token
 *  account can read is searched. */
export function attachAgentSearch(app: Express, store: Store, actor: (req: Request) => Actor): void {
  const searchLimiter = new BoundedRateLimiter({ windowMs: 60_000, max: 120 });
  app.get("/api/v1/search", (req, res) => {
    const who = actor(req);
    searchLimiter.consume(who.user.id, "搜索请求过于频繁，请稍后再试。");
    const q = typeof req.query.q === "string" ? req.query.q.slice(0, 500) : "";
    const space = typeof req.query.space === "string" ? req.query.space : undefined;
    const includeArchived = typeof req.query.include_archived === "string" ? req.query.include_archived : undefined;
    const limit = Number(req.query.limit) || undefined;
    const offset = Number(req.query.offset) || undefined;
    res.json(searchPages(store, who, { q, space, includeArchived, limit, offset }));
  });
}
