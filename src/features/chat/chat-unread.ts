import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useUi } from "../../workspace/ui-context";
import { useWorkspace } from "../../workspace/workspace-context";
import { subscribeChatEvents } from "../../collaboration/client";
import type { ChatRealtimeEvent, ChatUnreadItem, ChatUnreadSummary } from "../../core/page-chat";
import {
  getDesktopAlertState,
  isWindowInBackground,
  refreshNotificationPermission,
  resolveChatBadgeCount,
  showSystemNotification,
  subscribeDesktopAlertState,
  syncUnreadIndicators,
} from "../../platform/desktop-alerts";
import { api } from "../account/api";

const EMPTY_SUMMARY: ChatUnreadSummary = { totalUnread: 0, totalMentions: 0, pages: [] };

let storeUserId = "";
let storeSummary: ChatUnreadSummary = EMPTY_SUMMARY;
let watchCount = 0;
let stopSocket: (() => void) | null = null;
let stopFocus: (() => void) | null = null;
let fetchSeq = 0;
let activeOpenChatPageId = "";
const storeListeners = new Set<() => void>();

function emitUnread(): void {
  for (const listener of [...storeListeners]) listener();
}

export function setActiveOpenChatPage(pageId: string): void {
  activeOpenChatPageId = pageId;
}

export async function refreshChatUnread(expectedUserId?: string): Promise<void> {
  const uid = expectedUserId ?? storeUserId;
  if (!uid) return;
  const seq = ++fetchSeq;
  try {
    const summary = await api<ChatUnreadSummary>("/api/v1/chat/unread");
    if (seq !== fetchSeq || storeUserId !== uid) return;
    storeSummary = summary;
    emitUnread();
  } catch {
    /* keep existing summary on transient failure */
  }
}

function acquireUnreadWatch(userId: string): () => void {
  if (storeUserId !== userId) {
    storeUserId = userId;
    storeSummary = EMPTY_SUMMARY;
    fetchSeq += 1;
    stopSocket?.();
    stopSocket = null;
    stopFocus?.();
    stopFocus = null;
  }
  watchCount += 1;
  if (!stopSocket && userId) {
    void refreshChatUnread(userId);
    stopSocket = subscribeChatEvents((event) => {
      if (storeUserId !== userId) return;
      if (event.action === "created" || event.action === "deleted" || event.action === "read") {
        void refreshChatUnread(userId);
      }
    });
    const onFocus = () => {
      if (storeUserId === userId) void refreshChatUnread(userId);
    };
    window.addEventListener("focus", onFocus);
    stopFocus = () => window.removeEventListener("focus", onFocus);
  }
  return () => {
    watchCount = Math.max(0, watchCount - 1);
    if (watchCount === 0) {
      stopSocket?.();
      stopSocket = null;
      stopFocus?.();
      stopFocus = null;
    }
  };
}

/** Reactive global chat unread summary across personal & joined spaces. */
export function useChatUnread(enabled = true): {
  summary: ChatUnreadSummary;
  unreadByPage: Map<string, ChatUnreadItem>;
  refresh: () => Promise<void>;
} {
  const { platform, shareToken } = useWorkspace();
  const userId = enabled && !shareToken ? (platform?.bootstrap.user.id ?? "") : "";
  const [summary, setSummary] = useState<ChatUnreadSummary>(() => (userId && storeUserId === userId ? storeSummary : EMPTY_SUMMARY));

  useEffect(() => {
    if (!userId) {
      setSummary(EMPTY_SUMMARY);
      return;
    }
    const sync = () => setSummary(storeSummary);
    storeListeners.add(sync);
    const release = acquireUnreadWatch(userId);
    sync();
    return () => {
      storeListeners.delete(sync);
      release();
    };
  }, [userId]);

  const unreadByPage = new Map<string, ChatUnreadItem>();
  for (const item of summary.pages) unreadByPage.set(item.pageId, item);

  const refresh = useCallback(async () => {
    if (userId) await refreshChatUnread(userId);
  }, [userId]);

  return { summary, unreadByPage, refresh };
}

/** App-level WebSocket listener keeping Dock/Taskbar/tab unread badges in sync
 *  and showing quiet Toasts or OS desktop notifications on @mentions, replies,
 *  or new external reader messages on public share links. */
export function useChatNotifications(): void {
  const { platform, shareToken, selectPage, openLocatedPage, preferences, setPreference } = useWorkspace();
  const { toast, openChat } = useUi();
  const userId = !shareToken ? (platform?.bootstrap.user.id ?? "") : "";
  const { summary } = useChatUnread(Boolean(userId));
  const alertState = useSyncExternalStore(
    subscribeDesktopAlertState,
    getDesktopAlertState,
    getDesktopAlertState,
  );
  const alertStateRef = useRef(alertState);
  alertStateRef.current = alertState;
  const sidebarViewRef = useRef(preferences.sidebar_view);
  sidebarViewRef.current = preferences.sidebar_view;

  // Keep PWA app icon badge (Dock / Taskbar), tab title, and tab favicon synchronized.
  const badgeCount = userId ? resolveChatBadgeCount(summary, alertState.badgeScope) : 0;
  useEffect(() => {
    if (shareToken) return;
    syncUnreadIndicators(badgeCount);
  }, [badgeCount, shareToken]);

  useEffect(() => {
    if (shareToken) return;
    const onFocus = () => {
      refreshNotificationPermission();
    };
    window.addEventListener("focus", onFocus);
    return () => {
      window.removeEventListener("focus", onFocus);
      syncUnreadIndicators(0);
    };
  }, [shareToken]);

  useEffect(() => {
    if (!userId) return;
    const seen = new Set<string>();
    return subscribeChatEvents((event: ChatRealtimeEvent) => {
      if (event.action !== "created" || !event.messageId) return;
      if (seen.has(event.messageId)) return;
      seen.add(event.messageId);
      if (seen.size > 200) seen.clear();

      // Skip own human messages. When the window is focused on this page's open chat drawer,
      // the user is already reading the thread in real time.
      const isOwnHuman = event.authorUserId === userId && !event.message?.author.isAgent;
      if (isOwnHuman) return;
      const background = isWindowInBackground();
      if (!background && activeOpenChatPageId === event.pageId) return;

      const mentionedMe = Boolean(event.mentionedUserIds?.includes(userId));
      const repliedMe = event.replyToAuthorId === userId;
      const isPublicExternal = event.source === "public";

      if (!mentionedMe && !repliedMe && !isPublicExternal) return;

      const who = event.authorName || "有人";
      const excerpt = event.excerpt ? `：${event.excerpt.slice(0, 48)}` : "";
      const prefix = mentionedMe
        ? `${who} 在讨论中提到了你`
        : repliedMe
          ? `${who} 回复了你的讨论`
          : `外部读者 ${who} 在公开页留言`;
      const targetPageId = event.pageId;
      const targetMessageId = event.messageId;

      const jumpToChat = () => {
        void (async () => {
          const opened = await openLocatedPage(targetPageId);
          if (!opened) selectPage(targetPageId);
          if (sidebarViewRef.current === "memos" || sidebarViewRef.current === "todos") {
            setPreference("sidebar_view", "files");
          }
          openChat({ pageId: targetPageId, messageId: targetMessageId });
        })();
      };

      const alerts = alertStateRef.current;
      if (background && alerts.systemNotificationsEnabled && alerts.notificationPermission === "granted") {
        const title = mentionedMe
          ? `${who} 提到了你`
          : repliedMe
            ? `${who} 回复了你`
            : `外部读者 ${who} 留言`;
        showSystemNotification({
          title,
          body: event.excerpt || "点击查看这条讨论",
          icon: event.message?.author.avatarUrl ?? null,
          tag: `heinote-chat-${targetMessageId}`,
          url: `/?page=${encodeURIComponent(targetPageId)}&chat=${encodeURIComponent(targetMessageId)}`,
          onClick: jumpToChat,
        });
        return;
      }

      toast(`${prefix}${excerpt}`, "info", {
        action: {
          label: "查看讨论",
          onClick: jumpToChat,
        },
      });
    });
  }, [openChat, openLocatedPage, selectPage, setPreference, toast, userId]);
}
