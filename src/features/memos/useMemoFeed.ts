import { useCallback, useEffect, useRef, useState } from "react";
import type { MemoJumpTarget, MemoQuickFilter } from "../../workspace/ui-context";
import { isNetworkError } from "../../platform/pwa";
import { listMemos, listMemoTags, type MemoCommentDto, type MemoCounts, type MemoDto } from "./memo-api";
import {
  EMPTY_COUNTS,
  flattenTagPaths,
  insertMemoInOrder,
  isPendingMemoId,
  memoMatchesActiveView,
} from "./memo-helpers";

export interface FeedPagingState {
  nextCursor: string | null;
  hasMore: boolean;
  loading: boolean;
  loadingMore: boolean;
}

export function useMemoTargetFlash(
  memoTarget: MemoJumpTarget | null,
  memosLength: number,
  onExpandComments: (memoId: string) => void,
) {
  const [flashTarget, setFlashTarget] = useState<{ memoId: string; commentId: string | null } | null>(null);
  const flashTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (!memoTarget) return;
    const { memoId, commentId } = memoTarget;
    if (commentId) onExpandComments(memoId);
    setFlashTarget({ memoId, commentId: commentId ?? null });
    const scrollTimer = window.setTimeout(() => {
      const targetEl = document.getElementById(commentId ? `memo-comment-${commentId}` : `memo-card-${memoId}`);
      targetEl?.scrollIntoView({ behavior: "smooth", block: "center" });
    }, 80);
    const clearTimer = window.setTimeout(() => setFlashTarget(null), 1700);
    return () => {
      window.clearTimeout(scrollTimer);
      window.clearTimeout(clearTimer);
    };
  }, [memoTarget, memosLength, onExpandComments]);

  useEffect(() => () => {
    if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
  }, []);

  const flashCard = useCallback((id: string) => {
    if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
    setFlashTarget({ memoId: id, commentId: null });
    flashTimerRef.current = window.setTimeout(() => {
      setFlashTarget(null);
      flashTimerRef.current = null;
    }, 1400);
  }, []);

  return { flashTarget, setFlashTarget, flashCard };
}

export function useMemoFeed({
  memoQuickFilter,
  memoTagFilter,
  memoTarget,
  memoRefreshNonce,
  bumpMemoRefresh,
  offlineSession,
  toast,
}: {
  memoQuickFilter: MemoQuickFilter;
  memoTagFilter: string | null;
  memoTarget: MemoJumpTarget | null;
  memoRefreshNonce: number;
  bumpMemoRefresh(): void;
  offlineSession: boolean;
  toast(message: string, tone?: "info" | "success" | "error"): void;
}) {
  const [memos, setMemos] = useState<MemoDto[]>([]);
  const memosRef = useRef(memos);
  memosRef.current = memos;
  const [counts, setCounts] = useState<MemoCounts>(EMPTY_COUNTS);
  const [paging, setPaging] = useState<FeedPagingState>({ nextCursor: null, hasMore: false, loading: true, loadingMore: false });
  const [streamQuery, setStreamQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [allTagPaths, setAllTagPaths] = useState<string[]>([]);

  const clientKeysRef = useRef(new Map<string, string>());
  const pendingCreatesRef = useRef(new Map<string, Promise<MemoDto | MemoCommentDto>>());
  const resolvedIdsRef = useRef(new Map<string, string>());
  const selfRefreshCountRef = useRef(0);
  const loadedOnceRef = useRef(false);
  const lastExternalRefreshRef = useRef(memoRefreshNonce);

  const keyOf = useCallback((id: string) => clientKeysRef.current.get(id) ?? id, []);

  const resolveServerId = useCallback(async (id: string): Promise<string | null> => {
    const mapped = resolvedIdsRef.current.get(id);
    if (mapped) return mapped;
    const pending = pendingCreatesRef.current.get(id);
    if (pending) {
      try { return (await pending).id; } catch { return null; }
    }
    return isPendingMemoId(id) ? null : id;
  }, []);

  useEffect(() => {
    if (!streamQuery.trim()) { setDebouncedQuery(""); return; }
    const timer = window.setTimeout(() => setDebouncedQuery(streamQuery), 180);
    return () => window.clearTimeout(timer);
  }, [streamQuery]);

  const refreshTagPaths = useCallback(() => {
    void listMemoTags().then((res) => setAllTagPaths(flattenTagPaths(res.tags))).catch(() => undefined);
  }, []);

  const notifyExternalMemoRefresh = useCallback((options: { refreshTags?: boolean } = {}) => {
    selfRefreshCountRef.current += 1;
    bumpMemoRefresh();
    if (options.refreshTags) refreshTagPaths();
  }, [bumpMemoRefresh, refreshTagPaths]);

  const loadStream = useCallback((aroundId?: string, includeTags = true) => {
    const controller = new AbortController();
    if (!loadedOnceRef.current) setPaging((prev) => ({ ...prev, loading: true }));
    const listPromise = listMemos({
      limit: 30, filter: memoQuickFilter, tag: memoTagFilter, q: debouncedQuery, around: aroundId, signal: controller.signal,
    });
    const tagPromise = includeTags ? listMemoTags(controller.signal) : Promise.resolve(null);
    void Promise.all([listPromise, tagPromise])
      .then(([listRes, tagRes]) => {
        if (controller.signal.aborted) return;
        loadedOnceRef.current = true;
        setMemos((prev) => {
          const transient = prev.filter((item) => isPendingMemoId(item.id)
            && memoMatchesActiveView(item, memoQuickFilter, memoTagFilter, debouncedQuery));
          if (!transient.length) return listRes.memos;
          let merged = listRes.memos;
          for (const item of transient) merged = insertMemoInOrder(merged, item);
          return merged;
        });
        setCounts(listRes.counts);
        setPaging((prev) => ({ ...prev, nextCursor: listRes.nextCursor, hasMore: listRes.hasMore, loading: false }));
        if (tagRes) setAllTagPaths(flattenTagPaths(tagRes.tags));
      })
      .catch((reason) => {
        if (controller.signal.aborted) return;
        loadedOnceRef.current = true;
        setPaging((prev) => ({ ...prev, loading: false }));
        if (offlineSession || isNetworkError(reason)) return;
        toast(reason instanceof Error ? reason.message : "加载闪念失败。", "error");
      });
    return () => controller.abort();
  }, [debouncedQuery, memoQuickFilter, memoTagFilter, offlineSession, toast]);

  useEffect(() => {
    if (memoRefreshNonce !== lastExternalRefreshRef.current) {
      lastExternalRefreshRef.current = memoRefreshNonce;
      if (selfRefreshCountRef.current > 0) { selfRefreshCountRef.current -= 1; return; }
      return loadStream(memoTarget?.memoId, true);
    }
    return loadStream(memoTarget?.memoId, !loadedOnceRef.current);
  }, [loadStream, memoRefreshNonce, memoTarget?.memoId]);

  const loadMore = useCallback(async () => {
    if (!paging.nextCursor || paging.loadingMore) return;
    setPaging((prev) => ({ ...prev, loadingMore: true }));
    try {
      const res = await listMemos({ limit: 30, cursor: paging.nextCursor, filter: memoQuickFilter, tag: memoTagFilter, q: streamQuery });
      setMemos((prev) => {
        const seen = new Set(prev.map((m) => m.id));
        return [...prev, ...res.memos.filter((m) => !seen.has(m.id))];
      });
      setPaging((prev) => ({ ...prev, nextCursor: res.nextCursor, hasMore: res.hasMore, loadingMore: false }));
    } catch (reason) {
      setPaging((prev) => ({ ...prev, loadingMore: false }));
      toast(reason instanceof Error ? reason.message : "加载更多失败。", "error");
    }
  }, [memoQuickFilter, memoTagFilter, paging.loadingMore, paging.nextCursor, streamQuery, toast]);

  return {
    memos, setMemos, memosRef, counts, setCounts, paging,
    streamQuery, setStreamQuery, debouncedQuery, allTagPaths, setAllTagPaths,
    clientKeysRef, pendingCreatesRef, resolvedIdsRef,
    keyOf, resolveServerId, notifyExternalMemoRefresh, loadMore,
  };
}
