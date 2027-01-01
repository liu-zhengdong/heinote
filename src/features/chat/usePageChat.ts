import { useCallback, useEffect, useRef, useState } from "react";
import { subscribeChatEvents } from "../../collaboration/client";
import type {
  ChatAgentCandidate,
  ChatAgentRunStatus,
  ChatMessageDto,
  ChatMode,
  ChatPageListResponse,
  ChatQuoteSnapshot,
  PublicChatListResponse,
} from "../../core/page-chat";
import type { StoredFile } from "../../core/types";
import { api, errorMessage } from "../account/api";
import { getRemoteMount, requestForScope, rewriteRemoteAvatarUrl } from "../../platform/remote-mounts";
import { notifyPageQuotesChanged } from "./usePageQuotes";
import { refreshChatUnread, setActiveOpenChatPage, useChatNotifications, useChatUnread } from "./chat-unread";
import { uploadChatAttachment } from "./chat-attachments";

export { refreshChatUnread, setActiveOpenChatPage, uploadChatAttachment, useChatNotifications, useChatUnread };

export interface PageChatController {
  loading: boolean;
  loadingMore: boolean;
  error: string;
  messages: ChatMessageDto[];
  pinnedMessages: ChatMessageDto[];
  hasMore: boolean;
  totalCount: number;
  blockCounts: Record<string, number>;
  canPost: boolean;
  canUpload: boolean;
  canManage: boolean;
  canMentionMembers: boolean;
  agents: ChatAgentCandidate[];
  activeRuns?: ChatAgentRunStatus[];
  chatMode?: ChatMode;
  scope: string;
  searchQuery: string;
  setSearchQuery(q: string): void;
  reload(): Promise<void>;
  loadMore(): Promise<void>;
  loadAround?(messageId: string): Promise<boolean>;
  cancelAgentRun?(runId: string): Promise<void>;
  dismissAgentRun?(runId: string): void;
  send(input: {
    body: string;
    attachments?: StoredFile[];
    replyToId?: string | null;
    quoteBlockId?: string | null;
    quotePreview?: string | null;
    quoteSnapshot?: ChatQuoteSnapshot | null;
  }): Promise<ChatMessageDto>;
  togglePin(messageId: string, pinned: boolean): Promise<ChatMessageDto>;
  remove(messageId: string): Promise<void>;
  react(messageId: string, emoji: string): Promise<ChatMessageDto>;
}

type ChatListState = {
  messages: ChatMessageDto[];
  pinnedMessages: ChatMessageDto[];
  hasMore: boolean;
  nextBefore: string | null;
  totalCount: number;
};

function mergeOlderChatMessages<T extends ChatListState>(prev: T | null, res: T): T {
  if (!prev) return res;
  const existingIds = new Set(prev.messages.map((m) => m.id));
  const older = res.messages.filter((m) => !existingIds.has(m.id));
  return {
    ...prev,
    messages: [...older, ...prev.messages],
    hasMore: res.hasMore,
    nextBefore: res.nextBefore,
  };
}

function removeChatMessageFromState<T extends ChatListState>(prev: T | null, messageId: string): T | null {
  if (!prev) return prev;
  return {
    ...prev,
    messages: prev.messages.filter((m) => m.id !== messageId),
    pinnedMessages: prev.pinnedMessages.filter((m) => m.id !== messageId),
    totalCount: Math.max(0, prev.totalCount - 1),
  };
}

function replaceChatMessageInState<T extends ChatListState>(prev: T | null, updated: ChatMessageDto): T | null {
  if (!prev) return prev;
  return {
    ...prev,
    messages: prev.messages.map((m) => (m.id === updated.id ? updated : m)),
    pinnedMessages: prev.pinnedMessages.map((m) => (m.id === updated.id ? updated : m)),
  };
}

function normalizeChatMessagesForScope(scope: string | undefined, list: ChatMessageDto[]): ChatMessageDto[] {
  if (!getRemoteMount(scope)) return list;
  return list.map((m) => ({
    ...m,
    author: {
      ...m.author,
      avatarUrl: rewriteRemoteAvatarUrl(scope, m.author.avatarUrl) ?? null,
    },
  }));
}

function normalizeWorkspaceListResponse(scope: string | undefined, raw: ChatPageListResponse): ChatPageListResponse {
  return {
    ...raw,
    scope: scope || raw.scope,
    messages: normalizeChatMessagesForScope(scope, raw.messages),
    pinnedMessages: normalizeChatMessagesForScope(scope, raw.pinnedMessages),
  };
}

/** Workspace page chat hook backed by `/api/v1/pages/:id/messages*` + WS. */
export function useWorkspacePageChat(pageId: string, open: boolean, scope?: string): PageChatController {
  const [data, setData] = useState<ChatPageListResponse | null>(null);
  const [activeRuns, setActiveRuns] = useState<ChatAgentRunStatus[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const seqRef = useRef(0);

  const markRead = useCallback(async (pid: string, lastMsgId?: string) => {
    if (!pid) return;
    try {
      await requestForScope(scope, `/api/v1/pages/${encodeURIComponent(pid)}/chat/read`, {
        method: "POST",
        body: JSON.stringify(lastMsgId ? { messageId: lastMsgId } : {}),
      });
      if (!getRemoteMount(scope)) void refreshChatUnread();
      notifyPageQuotesChanged(pid);
    } catch { /* ignore */ }
  }, [scope]);

  const load = useCallback(async (query = searchQuery) => {
    if (!pageId || !open) return;
    const seq = ++seqRef.current;
    setLoading(true);
    setError("");
    try {
      const qs = new URLSearchParams();
      if (query.trim()) qs.set("q", query.trim());
      const suffix = qs.toString() ? `?${qs.toString()}` : "";
      const raw = await requestForScope<ChatPageListResponse>(scope, `/api/v1/pages/${encodeURIComponent(pageId)}/messages${suffix}`);
      if (seq !== seqRef.current) return;
      const res = normalizeWorkspaceListResponse(scope, raw);
      setData(res);
      setActiveRuns(res.activeRuns ?? []);
      if (!query.trim()) {
        const lastId = res.messages[res.messages.length - 1]?.id;
        void markRead(pageId, lastId);
      }
    } catch (reason) {
      if (seq !== seqRef.current) return;
      setError(errorMessage(reason));
    } finally {
      if (seq === seqRef.current) setLoading(false);
    }
  }, [markRead, open, pageId, scope, searchQuery]);

  useEffect(() => {
    if (!open || !pageId) {
      setActiveOpenChatPage("");
      return;
    }
    setActiveOpenChatPage(pageId);
    void load(searchQuery);
    return () => { setActiveOpenChatPage(""); };
  }, [load, open, pageId, searchQuery]);

  const prevPageIdRef = useRef(pageId);
  useEffect(() => {
    if (prevPageIdRef.current !== pageId) {
      prevPageIdRef.current = pageId;
      setSearchQuery("");
      setActiveRuns([]);
    }
  }, [pageId]);

  useEffect(() => {
    if (!open || !pageId) return;
    return subscribeChatEvents((event) => {
      if (event.action === "agents_changed") {
        void load(searchQuery);
        return;
      }
      if (event.pageId !== pageId) return;
      if (event.action === "agent_run" && event.run) {
        const incoming = event.run;
        setActiveRuns((prev) => {
          if (incoming.phase === "done" || incoming.phase === "cancelled") {
            return prev.filter((r) => r.runId !== incoming.runId);
          }
          const idx = prev.findIndex((r) => r.runId === incoming.runId);
          if (idx === -1) return [...prev, incoming];
          const next = [...prev];
          next[idx] = incoming;
          return next;
        });
        return;
      }
      if (event.action === "created" && event.message) {
        void load(searchQuery);
        void markRead(pageId, event.messageId);
      } else if (event.action === "updated" || event.action === "reaction" || event.action === "deleted") {
        void load(searchQuery);
      }
    });
  }, [load, markRead, open, pageId, searchQuery]);

  const loadMore = useCallback(async () => {
    if (!pageId || !data?.hasMore || !data.nextBefore || loadingMore || searchQuery.trim()) return;
    setLoadingMore(true);
    try {
      const raw = await requestForScope<ChatPageListResponse>(
        scope,
        `/api/v1/pages/${encodeURIComponent(pageId)}/messages?before=${encodeURIComponent(data.nextBefore)}`,
      );
      const res = normalizeWorkspaceListResponse(scope, raw);
      setData((prev) => mergeOlderChatMessages(prev, res));
    } finally {
      setLoadingMore(false);
    }
  }, [data?.hasMore, data?.nextBefore, loadingMore, pageId, scope, searchQuery]);

  const send = useCallback(async (input: {
    body: string;
    attachments?: StoredFile[];
    replyToId?: string | null;
    quoteBlockId?: string | null;
    quotePreview?: string | null;
    quoteSnapshot?: ChatQuoteSnapshot | null;
  }) => {
    const rawCreated = await requestForScope<ChatMessageDto>(scope, `/api/v1/pages/${encodeURIComponent(pageId)}/messages`, {
      method: "POST",
      body: JSON.stringify(input),
    });
    const created = normalizeChatMessagesForScope(scope, [rawCreated])[0]!;
    setData((prev) => {
      if (!prev || prev.messages.some((m) => m.id === created.id)) return prev;
      const nextBlockCounts = { ...prev.blockCounts };
      if (created.quoteBlockId) {
        nextBlockCounts[created.quoteBlockId] = (nextBlockCounts[created.quoteBlockId] ?? 0) + 1;
      }
      return {
        ...prev,
        messages: [...prev.messages, created],
        totalCount: prev.totalCount + 1,
        blockCounts: nextBlockCounts,
      };
    });
    void refreshChatUnread();
    if (created.quoteBlockId) notifyPageQuotesChanged(pageId);
    return created;
  }, [pageId, scope]);

  const loadAround = useCallback(async (messageId: string): Promise<boolean> => {
    if (!pageId || !messageId) return false;
    const seq = ++seqRef.current;
    setLoading(true);
    setError("");
    try {
      const raw = await requestForScope<ChatPageListResponse>(
        scope,
        `/api/v1/pages/${encodeURIComponent(pageId)}/messages?around=${encodeURIComponent(messageId)}`,
      );
      if (seq !== seqRef.current) return false;
      const res = normalizeWorkspaceListResponse(scope, raw);
      setData(res);
      return res.messages.some((m) => m.id === messageId);
    } catch {
      return false;
    } finally {
      if (seq === seqRef.current) setLoading(false);
    }
  }, [pageId, scope]);

  const togglePin = useCallback(async (messageId: string, pinned: boolean) => {
    const rawUpdated = await requestForScope<ChatMessageDto>(
      scope,
      `/api/v1/pages/${encodeURIComponent(pageId)}/messages/${encodeURIComponent(messageId)}`,
      { method: "PATCH", body: JSON.stringify({ pinned }) },
    );
    const updated = normalizeChatMessagesForScope(scope, [rawUpdated])[0]!;
    setData((prev) => {
      if (!prev) return prev;
      const pinnedMessages = pinned
        ? [updated, ...prev.pinnedMessages.filter((m) => m.id !== updated.id)]
        : prev.pinnedMessages.filter((m) => m.id !== updated.id);
      return {
        ...prev,
        messages: prev.messages.map((m) => (m.id === updated.id ? updated : m)),
        pinnedMessages,
      };
    });
    return updated;
  }, [pageId, scope]);

  const remove = useCallback(async (messageId: string) => {
    await requestForScope(scope, `/api/v1/pages/${encodeURIComponent(pageId)}/messages/${encodeURIComponent(messageId)}`, {
      method: "DELETE",
    });
    setData((prev) => removeChatMessageFromState(prev, messageId));
    void refreshChatUnread();
    notifyPageQuotesChanged(pageId);
  }, [pageId, scope]);

  const react = useCallback(async (messageId: string, emoji: string) => {
    const rawUpdated = await requestForScope<ChatMessageDto>(
      scope,
      `/api/v1/pages/${encodeURIComponent(pageId)}/messages/${encodeURIComponent(messageId)}/reactions`,
      { method: "POST", body: JSON.stringify({ emoji }) },
    );
    const updated = normalizeChatMessagesForScope(scope, [rawUpdated])[0]!;
    setData((prev) => replaceChatMessageInState(prev, updated));
    return updated;
  }, [pageId, scope]);

  const cancelAgentRun = useCallback(async (runId: string) => {
    await requestForScope(scope, `/api/v1/runners/runs/${encodeURIComponent(runId)}/cancel`, { method: "POST" });
    setActiveRuns((prev) => prev.filter((r) => r.runId !== runId));
  }, [scope]);

  const dismissAgentRun = useCallback((runId: string) => {
    setActiveRuns((prev) => prev.filter((r) => r.runId !== runId));
  }, []);

  const initialPending = Boolean(open && pageId && !error && data?.pageId !== pageId);

  return {
    loading: loading || initialPending,
    loadingMore,
    error,
    messages: data?.messages ?? [],
    pinnedMessages: data?.pinnedMessages ?? [],
    hasMore: data?.hasMore ?? false,
    totalCount: data?.totalCount ?? 0,
    blockCounts: data?.blockCounts ?? {},
    canPost: data?.canPost ?? false,
    canUpload: data?.canUpload ?? false,
    canManage: data?.canManage ?? false,
    canMentionMembers: data?.canMentionMembers ?? false,
    agents: data?.agents ?? [],
    activeRuns,
    scope: data?.scope ?? "personal",
    searchQuery,
    setSearchQuery,
    reload: () => load(searchQuery),
    loadMore,
    loadAround,
    cancelAgentRun,
    dismissAgentRun,
    send,
    togglePin,
    remove,
    react,
  };
}

function publicMessagesUrl(token: string, params: Record<string, string>): string {
  return `/api/public/${encodeURIComponent(token)}/messages?${new URLSearchParams(params).toString()}`;
}

/** Public share page chat hook backed by `/api/public/:token/messages*`. */
export function usePublicPageChat(
  token: string,
  pageId: string,
  open: boolean,
  enabled: boolean,
  viewerVersion = 0,
): PageChatController {
  const [data, setData] = useState<PublicChatListResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const seqRef = useRef(0);

  const load = useCallback(async (query = searchQuery) => {
    if (!token || !pageId || !open || !enabled) return;
    const seq = ++seqRef.current;
    setLoading(true);
    setError("");
    try {
      const params: Record<string, string> = query.trim() ? { pageId, q: query.trim() } : { pageId };
      const res = await api<PublicChatListResponse>(publicMessagesUrl(token, params));
      if (seq === seqRef.current) setData(res);
    } catch (reason) {
      if (seq === seqRef.current) setError(errorMessage(reason));
    } finally {
      if (seq === seqRef.current) setLoading(false);
    }
  }, [enabled, open, pageId, searchQuery, token]);

  useEffect(() => {
    if (open && enabled && token && pageId) void load(searchQuery);
  }, [enabled, load, open, pageId, searchQuery, token, viewerVersion]);

  const prevPublicPageIdRef = useRef(pageId);
  useEffect(() => {
    if (prevPublicPageIdRef.current !== pageId) {
      prevPublicPageIdRef.current = pageId;
      setSearchQuery("");
    }
  }, [pageId]);

  const loadMore = useCallback(async () => {
    if (!token || !pageId || !data?.hasMore || !data.nextBefore || loadingMore || searchQuery.trim()) return;
    setLoadingMore(true);
    try {
      const res = await api<PublicChatListResponse>(publicMessagesUrl(token, { pageId, before: data.nextBefore }));
      setData((prev) => mergeOlderChatMessages(prev, res));
    } finally {
      setLoadingMore(false);
    }
  }, [data?.hasMore, data?.nextBefore, loadingMore, pageId, searchQuery, token]);

  const send = useCallback(async (input: {
    body: string;
    replyToId?: string | null;
    quoteBlockId?: string | null;
    quotePreview?: string | null;
    quoteSnapshot?: ChatQuoteSnapshot | null;
  }) => {
    const created = await api<ChatMessageDto>(`/api/public/${encodeURIComponent(token)}/messages`, {
      method: "POST",
      body: JSON.stringify({
        pageId,
        body: input.body,
        replyToId: input.replyToId ?? null,
        quoteBlockId: input.quoteBlockId ?? null,
        quotePreview: input.quotePreview ?? null,
        quoteSnapshot: input.quoteSnapshot ?? null,
      }),
    });
    setData((prev) => {
      if (!prev || prev.messages.some((m) => m.id === created.id)) return prev;
      return { ...prev, messages: [...prev.messages, created], totalCount: prev.totalCount + 1 };
    });
    if (created.quoteBlockId) notifyPageQuotesChanged(pageId);
    return created;
  }, [pageId, token]);

  const loadAround = useCallback(async (messageId: string): Promise<boolean> => {
    if (!token || !pageId || !messageId) return false;
    const seq = ++seqRef.current;
    setLoading(true);
    setError("");
    try {
      const res = await api<PublicChatListResponse>(publicMessagesUrl(token, { pageId, around: messageId }));
      if (seq !== seqRef.current) return false;
      setData(res);
      return res.messages.some((m) => m.id === messageId);
    } catch {
      return false;
    } finally {
      if (seq === seqRef.current) setLoading(false);
    }
  }, [pageId, token]);

  const togglePin = useCallback(async () => {
    throw new Error("公开页面不支持置顶操作。");
  }, []);

  const remove = useCallback(async (messageId: string) => {
    await api(`/api/public/${encodeURIComponent(token)}/messages/${encodeURIComponent(messageId)}`, { method: "DELETE" });
    setData((prev) => removeChatMessageFromState(prev, messageId));
    notifyPageQuotesChanged(pageId);
  }, [pageId, token]);

  const react = useCallback(async (messageId: string, emoji: string) => {
    const updated = await api<ChatMessageDto>(
      `/api/public/${encodeURIComponent(token)}/messages/${encodeURIComponent(messageId)}/reactions`,
      { method: "POST", body: JSON.stringify({ emoji }) },
    );
    setData((prev) => replaceChatMessageInState(prev, updated));
    return updated;
  }, [token]);

  const publicInitialPending = Boolean(open && enabled && token && pageId && !error && data?.pageId !== pageId);

  return {
    loading: loading || publicInitialPending,
    loadingMore,
    error,
    messages: data?.messages ?? [],
    pinnedMessages: data?.pinnedMessages ?? [],
    hasMore: data?.hasMore ?? false,
    totalCount: data?.totalCount ?? 0,
    blockCounts: data?.blockCounts ?? {},
    canPost: data?.canPost ?? false,
    canUpload: false,
    canManage: data?.canManage ?? false,
    canMentionMembers: false,
    agents: [],
    chatMode: data?.chatMode,
    scope: "public",
    searchQuery,
    setSearchQuery,
    reload: () => load(searchQuery),
    loadMore,
    loadAround,
    send,
    togglePin,
    remove,
    react,
  };
}
