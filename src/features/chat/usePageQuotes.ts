import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { subscribeChatEvents } from "../../collaboration/client";
import {
  groupQuotesByBlock,
  type ChatBlockQuoteItem,
  type ChatPageQuotesResponse,
} from "../../core/page-chat";
import { api } from "../account/api";

const STORAGE_KEY = "heinote:show-quote-anchors";
const EMPTY_QUOTES: ChatBlockQuoteItem[] = [];

// ── Global preference: show inline & margin quote anchors (default ON) ─────

let showQuoteAnchorsState: boolean = (() => {
  if (typeof window === "undefined") return true;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    return raw === "0" || raw === "false" ? false : true;
  } catch {
    return true;
  }
})();

const prefListeners = new Set<() => void>();

export function getShowQuoteAnchors(): boolean {
  return showQuoteAnchorsState;
}

export function setShowQuoteAnchors(next: boolean): void {
  if (showQuoteAnchorsState === next) return;
  showQuoteAnchorsState = next;
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(STORAGE_KEY, next ? "1" : "0");
    } catch {
      /* ignore storage errors */
    }
  }
  for (const listener of [...prefListeners]) listener();
}

function subscribeShowQuoteAnchors(listener: () => void): () => void {
  prefListeners.add(listener);
  return () => { prefListeners.delete(listener); };
}

export function useShowQuoteAnchors(): [boolean, (next: boolean) => void] {
  const show = useSyncExternalStore(
    subscribeShowQuoteAnchors,
    getShowQuoteAnchors,
    () => true,
  );
  return [show, setShowQuoteAnchors];
}

// ── Bidirectional hover bus (chat drawer / popover <-> article highlights) ──

export interface HoveredQuoteAnchor {
  pageId: string;
  blockId: string;
  messageId?: string;
  selected?: string;
}

let hoveredAnchor: HoveredQuoteAnchor | null = null;
const hoverListeners = new Set<() => void>();

export function getHoveredQuoteAnchor(): HoveredQuoteAnchor | null {
  return hoveredAnchor;
}

export function setHoveredQuoteAnchor(next: HoveredQuoteAnchor | null): void {
  if (
    hoveredAnchor === next
    || (hoveredAnchor && next
      && hoveredAnchor.pageId === next.pageId
      && hoveredAnchor.blockId === next.blockId
      && hoveredAnchor.messageId === next.messageId
      && hoveredAnchor.selected === next.selected)
  ) {
    return;
  }
  hoveredAnchor = next;
  for (const listener of [...hoverListeners]) listener();
}

export function subscribeHoveredQuoteAnchor(listener: () => void): () => void {
  hoverListeners.add(listener);
  return () => { hoverListeners.delete(listener); };
}

// ── Lightweight quotes cache & change notifications ────────────────────────

const quoteCache = new Map<string, ChatBlockQuoteItem[]>();
const refreshListeners = new Set<(pageId: string) => void>();

export function notifyPageQuotesChanged(pageId: string): void {
  if (!pageId) return;
  for (const listener of [...refreshListeners]) listener(pageId);
}

function cacheKey(pageId: string, shareToken?: string | null): string {
  return `${shareToken ? `pub:${shareToken}` : "ws"}:${pageId}`;
}

/** Fetches and keeps live all chat-quote anchors for a document page without
 *  opening the chat drawer or marking messages as read. */
export function usePageQuotes({
  pageId,
  enabled,
  shareToken,
}: {
  pageId: string;
  enabled: boolean;
  shareToken?: string | null;
}): {
  quotes: ChatBlockQuoteItem[];
  quotesByBlock: Map<string, ChatBlockQuoteItem[]>;
  loading: boolean;
  refresh: () => Promise<void>;
} {
  const key = cacheKey(pageId, shareToken);
  const [quotes, setQuotes] = useState<ChatBlockQuoteItem[]>(() => (enabled && pageId ? (quoteCache.get(key) ?? EMPTY_QUOTES) : EMPTY_QUOTES));
  const [loading, setLoading] = useState(false);
  const seqRef = useRef(0);

  const load = useCallback(async () => {
    if (!enabled || !pageId) return;
    const seq = ++seqRef.current;
    setLoading(true);
    try {
      const endpoint = shareToken
        ? `/api/public/${encodeURIComponent(shareToken)}/chat/quotes?pageId=${encodeURIComponent(pageId)}`
        : `/api/v1/pages/${encodeURIComponent(pageId)}/chat/quotes`;
      const res = await api<ChatPageQuotesResponse>(endpoint);
      if (seq !== seqRef.current) return;
      const items = Array.isArray(res.quotes) ? res.quotes : EMPTY_QUOTES;
      quoteCache.set(key, items);
      setQuotes(items);
    } catch {
      /* keep cached quotes on transient network error */
    } finally {
      if (seq === seqRef.current) setLoading(false);
    }
  }, [enabled, key, pageId, shareToken]);

  useEffect(() => {
    if (!enabled || !pageId) {
      setQuotes(EMPTY_QUOTES);
      return;
    }
    const cached = quoteCache.get(key);
    setQuotes(cached ?? EMPTY_QUOTES);
    void load();
  }, [enabled, key, load, pageId]);

  useEffect(() => {
    if (!enabled || !pageId) return;
    const onRefresh = (changedPageId: string) => {
      if (changedPageId === pageId) void load();
    };
    refreshListeners.add(onRefresh);
    const stopWs = shareToken
      ? undefined
      : subscribeChatEvents((event) => {
          if (event.pageId !== pageId) return;
          if (event.action === "created" || event.action === "deleted" || event.action === "read") {
            void load();
          }
        });
    return () => {
      refreshListeners.delete(onRefresh);
      stopWs?.();
    };
  }, [enabled, load, pageId, shareToken]);

  const quotesByBlock = useMemo(() => groupQuotesByBlock(quotes), [quotes]);

  return { quotes, quotesByBlock, loading, refresh: load };
}
