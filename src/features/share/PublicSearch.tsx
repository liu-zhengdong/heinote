import { MessagesSquare, Search, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Modal } from "../../components/Modal";
import { imeComposing } from "../../core/keyboard";
import { findFoldedMatchSpans } from "../../core/landing";
import type { NotePage } from "../../core/types";
import type { PageTree } from "../sidebar/tree";
import { api } from "../account/api";
import { ReaderPageIcon, titleOf, type ReaderContext } from "./reader";
import { searchPublicPages, type PublicSearchHit } from "./public-search";
import "../quickfind/quickfind.css";

export interface PublicSearchSelection extends PublicSearchHit {
  chatMessageId?: string;
}

function markText(content: string, query: string): ReactNode {
  const spans = findFoldedMatchSpans([content], query);
  if (!spans.length) return content;
  const out: ReactNode[] = [];
  let cursor = 0;
  for (const span of spans) {
    if (span.startOffset > cursor) out.push(content.slice(cursor, span.startOffset));
    out.push(<mark key={span.startOffset}>{content.slice(span.startOffset, span.endOffset)}</mark>);
    cursor = span.endOffset;
  }
  if (cursor < content.length) out.push(content.slice(cursor));
  return out;
}

export function PublicSearch({
  open,
  token,
  chatEnabled = false,
  pages,
  tree,
  context,
  onClose,
  onSelect,
}: {
  open: boolean;
  token?: string;
  chatEnabled?: boolean;
  pages: readonly NotePage[];
  tree: PageTree | undefined;
  context: ReaderContext;
  onClose(): void;
  onSelect(hit: PublicSearchSelection, query: string): void;
}) {
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [chatHits, setChatHits] = useState<Array<{ pageId: string; messageId: string; authorName: string; excerpt: string }>>([]);
  const inputRef = useRef<HTMLInputElement>(null);
  const resultsRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setActive(0);
    setChatHits([]);
    window.requestAnimationFrame(() => inputRef.current?.focus());
  }, [open]);

  useEffect(() => {
    const trimmedQuery = query.trim();
    if (!open || !token || !chatEnabled || !trimmedQuery) {
      setChatHits([]);
      return;
    }
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void api<{ hits: Array<{ pageId: string; messageId: string; authorName: string; excerpt: string }> }>(
        `/api/public/${encodeURIComponent(token)}/messages/search?q=${encodeURIComponent(trimmedQuery)}`,
        { signal: controller.signal },
      )
        .then((res) => { if (!controller.signal.aborted) setChatHits(res.hits ?? []); })
        .catch(() => { if (!controller.signal.aborted) setChatHits([]); });
    }, 150);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [chatEnabled, open, query, token]);

  const hits = useMemo<PublicSearchSelection[]>(() => {
    if (!open) return [];
    const base: PublicSearchSelection[] = searchPublicPages(pages, tree, query);
    if (!query.trim() || !chatHits.length) return base;
    const byId = new Map(pages.map((p) => [p.id, p]));
    const existingIds = new Set(base.map((h) => h.page.id));
    const merged = [...base];
    for (const ch of chatHits) {
      const page = byId.get(ch.pageId);
      if (!page || existingIds.has(page.id)) continue;
      existingIds.add(page.id);
      merged.push({
        page,
        crumb: "",
        excerpt: `${ch.authorName}: ${ch.excerpt}`,
        matchCount: 1,
        chatMessageId: ch.messageId,
      });
    }
    return merged;
  }, [chatHits, open, pages, query, tree]);
  const activeIndex = hits.length ? Math.min(active, hits.length - 1) : 0;

  useEffect(() => {
    if (!open) return;
    resultsRef.current?.querySelector<HTMLElement>('[aria-selected="true"]')
      ?.scrollIntoView({ block: "nearest" });
  }, [activeIndex, hits, open]);

  const trimmed = query.trim();

  return (
    <Modal open={open} label="搜索公开页面" className="quickfind public-search" onClose={onClose}>
      <div className="quickfind__input">
        <Search size={18} aria-hidden="true" />
        <input
          ref={inputRef}
          autoFocus
          value={query}
          placeholder="搜索此分享中的所有页面…"
          aria-label="搜索公开页面"
          onChange={(event) => {
            setQuery(event.target.value);
            setActive(0);
          }}
          onKeyDown={(event) => {
            if (imeComposing(event)) return;
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              if (!hits.length) return;
              const delta = event.key === "ArrowDown" ? 1 : -1;
              setActive((index) => (index + delta + hits.length) % hits.length);
              return;
            }
            if (event.key === "Enter" && hits[activeIndex]) {
              event.preventDefault();
              onSelect(hits[activeIndex], trimmed);
            }
          }}
        />
        {query ? (
          <button
            type="button"
            className="icon-btn public-search__clear"
            aria-label="清空搜索"
            onClick={() => {
              setQuery("");
              setActive(0);
              inputRef.current?.focus();
            }}
          >
            <X size={14} aria-hidden="true" />
          </button>
        ) : null}
      </div>

      <div ref={resultsRef} className="menu scroller" role="listbox" aria-label="搜索结果">
        {hits.length ? (
          hits.map((hit, index) => (
            <button
              type="button"
              key={hit.page.id}
              role="option"
              aria-selected={index === activeIndex}
              className={`menu__item ${index === activeIndex ? "is-active" : ""}`}
              onPointerMove={() => setActive(index)}
              onClick={() => onSelect(hit, trimmed)}
            >
              <span className="menu__icon" aria-hidden="true">
                <ReaderPageIcon page={hit.page} context={context} size={15} />
              </span>
              <span className="menu__copy">
                <span className="menu__label">{markText(titleOf(hit.page), query)}</span>
                {hit.excerpt ? (
                  <span className="menu__description">{markText(hit.excerpt, query)}</span>
                ) : null}
              </span>
              {hit.crumb ? <span className="quickfind__crumb">{hit.crumb}</span> : null}
              {hit.chatMessageId ? (
                <span className="quickfind__badge"><MessagesSquare size={10} aria-hidden="true" /> 讨论</span>
              ) : hit.matchCount > 1 ? (
                <span className="quickfind__badge">{hit.matchCount} 处</span>
              ) : null}
            </button>
          ))
        ) : (
          <div className="slash__empty">
            {trimmed ? `没有找到包含「${trimmed}」的公开页面` : "暂无公开页面"}
          </div>
        )}
      </div>
    </Modal>
  );
}
