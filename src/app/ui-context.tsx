import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { createId } from "../core/ids";
import { CornerStack, ToastStack, type ToastMessage, type ToastTone } from "../components/Toast";
import type { GithubResult } from "../core/github-auth";
import type { TodoNavTarget } from "../core/todos";
import { SaveRecovery } from "../features/account/SaveRecovery";
import { SyncIndicator } from "../features/account/SyncIndicator";
import { PwaStatusBar } from "../features/account/PwaStatusBar";
import { useSession } from "../features/account/AuthGate";
import { useImportJobs } from "../features/account/useImports";
import type { SharedPayload } from "../platform/pwa";
import { useFold } from "../hooks/useFold";
import { useIsMobileEditing } from "../workspace/edit-surface";
import { useWorkspace } from "../workspace/workspace-context";
import {
  UiContext,
  useThemeAttribute,
  useUi,
  type AccountSettingsSection,
  type ChatOpenTarget,
  type HistoryOpenTarget,
  type MemoJumpTarget,
  type MemoQuickFilter,
  type ToastOptions,
  type TodoJumpTarget,
  type UiContextValue,
} from "../workspace/ui-context";

export {
  UiContext,
  useThemeAttribute,
  useUi,
  type AccountSettingsSection,
  type ChatOpenTarget,
  type HistoryOpenTarget,
  type MemoJumpTarget,
  type MemoQuickFilter,
  type ToastOptions,
  type TodoJumpTarget,
  type UiContextValue,
};

export function UiProvider({ children }: { children: ReactNode }) {
  const { preferences } = useWorkspace();
  const { user } = useSession();
  const { jobs: importJobs, refresh: refreshImports, cancelJob: cancelImportJob, dismissJob: dismissImportJob } = useImportJobs(Boolean(user));
  const [selectedImportId, setSelectedImportId] = useState<string | null>(null);
  const [toasts, setToasts] = useState<ToastMessage[]>([]);
  const [quickFindOpen, setQuickFindOpen] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [sharePageId, setSharePageId] = useState<string | null>(null);
  const [shareImagePageId, setShareImagePageId] = useState<string | null>(null);
  const [peekPageId, setPeekPageId] = useState<string | null>(null);
  const [historyOpen, setHistoryOpenRaw] = useState(false);
  const [historyTarget, setHistoryTarget] = useState<HistoryOpenTarget | null>(null);
  const [chatOpen, setChatOpenRaw] = useState(false);
  const [chatTarget, setChatTarget] = useState<ChatOpenTarget | null>(null);
  const setHistoryOpen = useCallback((open: boolean) => {
    setHistoryOpenRaw(open);
    if (open) {
      setChatOpenRaw(false);
      setPeekPageId(null);
    } else {
      setHistoryTarget(null);
    }
  }, []);
  const openHistoryVersion = useCallback((target: Omit<HistoryOpenTarget, "nonce">) => {
    setChatOpenRaw(false);
    setPeekPageId(null);
    setHistoryOpenRaw(true);
    setHistoryTarget({ ...target, nonce: Date.now() + Math.random() });
  }, []);
  const clearHistoryTarget = useCallback(() => setHistoryTarget(null), []);
  const setChatOpen = useCallback((open: boolean) => {
    setChatOpenRaw(open);
    if (open) {
      setHistoryOpenRaw(false);
      setPeekPageId(null);
    }
  }, []);
  const openChat = useCallback((options?: { pageId?: string; messageId?: string; quoteBlockId?: string; quotePreview?: string }) => {
    setHistoryOpenRaw(false);
    setPeekPageId(null);
    setChatOpenRaw(true);
    if (options && (options.pageId || options.messageId || options.quoteBlockId || options.quotePreview)) {
      setChatTarget({ ...options, nonce: Date.now() + Math.random() });
    }
  }, []);
  const clearChatTarget = useCallback(() => setChatTarget(null), []);
  const [accountSettingsOpen, setAccountSettingsOpen] = useState(false);
  const [accountSettingsNotice, setAccountSettingsNotice] = useState<GithubResult | null>(null);
  const [accountSettingsSection, setAccountSettingsSection] = useState<AccountSettingsSection | null>(null);
  const [memoQuickFilter, setMemoQuickFilter] = useState<MemoQuickFilter>("all");
  const [memoTagFilter, setMemoTagFilter] = useState<string | null>(null);
  const [memoTarget, setMemoTarget] = useState<MemoJumpTarget | null>(null);
  const [memoRefreshNonce, setMemoRefreshNonce] = useState(0);
  const [memoFocusNonce, setMemoFocusNonce] = useState(0);
  const [todoNav, setTodoNav] = useState<TodoNavTarget>({ kind: "active" });
  const [todoTarget, setTodoTarget] = useState<TodoJumpTarget | null>(null);
  const [todoRefreshNonce, setTodoRefreshNonce] = useState(0);
  const [todoFocusNonce, setTodoFocusNonce] = useState(0);
  const [pendingMemoShare, setPendingMemoShare] = useState<SharedPayload | null>(null);
  // `/admin` is a real URL: deep links and reloads land back on the console.
  const [adminOpen, setAdminOpen] = useState(() => window.location.pathname === "/admin");
  const mobile = useFold();
  const mobileEditing = useIsMobileEditing();

  useThemeAttribute(preferences.theme);

  useEffect(() => {
    const root = document.documentElement;
    if (!mobile) {
      root.style.removeProperty("--mobile-bottom-offset");
      return;
    }
    if (mobileEditing) {
      root.style.setProperty("--mobile-bottom-offset", "calc(var(--vv-keyboard, 0px) + 56px)");
      return;
    }
    const overlayActive = drawerOpen || quickFindOpen || Boolean(peekPageId) || historyOpen || Boolean(sharePageId) || Boolean(shareImagePageId) || adminOpen || accountSettingsOpen;
    root.style.setProperty(
      "--mobile-bottom-offset",
      overlayActive
        ? "calc(max(12px, var(--safe-bottom, env(safe-area-inset-bottom, 0px))) + 16px)"
        : "calc(max(12px, var(--safe-bottom, env(safe-area-inset-bottom, 0px))) + 68px)",
    );
  }, [accountSettingsOpen, adminOpen, drawerOpen, historyOpen, mobile, mobileEditing, peekPageId, quickFindOpen, shareImagePageId, sharePageId]);

  const toast = useCallback((message: string, tone: ToastTone = "info", options?: ToastOptions) => {
    setToasts((current) => [...current.slice(-2), { id: createId("toast"), message, tone, ...(options?.action ? { action: options.action } : {}) }]);
  }, []);

  useEffect(() => {
    const onToast = (event: Event) => {
      const detail = (event as CustomEvent<{ message?: string; tone?: ToastTone }>).detail;
      if (detail?.message) toast(detail.message, detail.tone ?? "info");
    };
    window.addEventListener("notes:toast", onToast);
    return () => window.removeEventListener("notes:toast", onToast);
  }, [toast]);

  const dismiss = useCallback((id: string) => {
    setToasts((current) => current.filter((item) => item.id !== id));
  }, []);

  const requestShare = useCallback((pageId: string) => setSharePageId(pageId), []);
  const closeShare = useCallback(() => setSharePageId(null), []);
  const openShareImage = useCallback((pageId: string) => setShareImagePageId(pageId), []);
  const closeShareImage = useCallback(() => setShareImagePageId(null), []);
  const openPeek = useCallback((pageId: string) => {
    setChatOpenRaw(false);
    setHistoryOpenRaw(false);
    setHistoryTarget(null);
    setPeekPageId(pageId);
  }, []);
  const closePeek = useCallback(() => setPeekPageId(null), []);
  const openAccountSettings = useCallback((notice: GithubResult | null = null, section: AccountSettingsSection | null = null) => {
    setAccountSettingsNotice(notice);
    setAccountSettingsSection(section);
    setAccountSettingsOpen(true);
  }, []);
  const closeAccountSettings = useCallback(() => {
    setAccountSettingsOpen(false);
    setAccountSettingsNotice(null);
    setAccountSettingsSection(null);
  }, []);
  const openAdmin = useCallback(() => {
    if (window.location.pathname !== "/admin") window.history.pushState(null, "", "/admin");
    setAdminOpen(true);
  }, []);
  const closeAdmin = useCallback(() => {
    // The console opened by pushing /admin, so back returns to the
    // workspace; landing straight on the URL has nothing to go back to.
    if (window.location.pathname === "/admin" && window.history.length > 1) window.history.back();
    else if (window.location.pathname === "/admin") window.history.replaceState(null, "", "/");
    setAdminOpen(false);
  }, []);
  const openMemo = useCallback((memoId?: string, commentId?: string) => {
    setAdminOpen(false);
    setDrawerOpen(false);
    setQuickFindOpen(false);
    if (memoId) {
      setMemoQuickFilter("all");
      setMemoTagFilter(null);
      setMemoTarget((prev) => ({ memoId, ...(commentId ? { commentId } : {}), nonce: (prev?.nonce ?? 0) + 1 }));
    }
  }, []);
  const bumpMemoRefresh = useCallback(() => {
    setMemoRefreshNonce((value) => value + 1);
  }, []);
  const focusMemoComposer = useCallback(() => {
    setMemoFocusNonce((value) => value + 1);
  }, []);
  const openTodo = useCallback((id: string, completed?: boolean) => {
    setAdminOpen(false);
    setDrawerOpen(false);
    setQuickFindOpen(false);
    setTodoTarget({ id, ...(completed !== undefined ? { completed } : {}), nonce: Date.now() + Math.random() });
  }, []);
  const bumpTodoRefresh = useCallback(() => {
    setTodoRefreshNonce((value) => value + 1);
  }, []);
  const focusTodoComposer = useCallback(() => {
    setTodoFocusNonce((value) => value + 1);
  }, []);
  const selectImport = useCallback((id: string | null) => {
    setSelectedImportId(id);
    if (id) {
      setAdminOpen(false);
      setPeekPageId(null);
      setHistoryOpen(false);
    }
  }, [setHistoryOpen]);

  useEffect(() => {
    if (selectedImportId && !importJobs.some((job) => job.id === selectedImportId)) {
      setSelectedImportId(null);
    }
  }, [importJobs, selectedImportId]);

  const value = useMemo<UiContextValue>(
    () => ({
      toast,
      quickFindOpen,
      setQuickFindOpen,
      drawerOpen,
      setDrawerOpen,
      memoQuickFilter,
      setMemoQuickFilter,
      memoTagFilter,
      setMemoTagFilter,
      memoTarget,
      openMemo,
      memoRefreshNonce,
      bumpMemoRefresh,
      memoFocusNonce,
      focusMemoComposer,
      todoNav,
      setTodoNav,
      todoTarget,
      openTodo,
      todoRefreshNonce,
      bumpTodoRefresh,
      todoFocusNonce,
      focusTodoComposer,
      pendingMemoShare,
      setPendingMemoShare,
      sharePageId,
      requestShare,
      closeShare,
      shareImagePageId,
      openShareImage,
      closeShareImage,
      peekPageId,
      openPeek,
      closePeek,
      adminOpen,
      setAdminOpen,
      openAdmin,
      closeAdmin,
      historyOpen,
      setHistoryOpen,
      historyTarget,
      openHistoryVersion,
      clearHistoryTarget,
      chatOpen,
      setChatOpen,
      chatTarget,
      openChat,
      clearChatTarget,
      accountSettingsOpen,
      accountSettingsNotice,
      accountSettingsSection,
      openAccountSettings,
      closeAccountSettings,
      importJobs,
      selectedImportId,
      selectImport,
      refreshImports,
      cancelImportJob,
      dismissImportJob,
    }),
    [accountSettingsNotice, accountSettingsOpen, accountSettingsSection, adminOpen, bumpMemoRefresh, bumpTodoRefresh, cancelImportJob, chatOpen, chatTarget, clearChatTarget, clearHistoryTarget, closeAccountSettings, closeAdmin, closePeek, closeShare, closeShareImage, dismissImportJob, drawerOpen, focusMemoComposer, focusTodoComposer, historyOpen, historyTarget, importJobs, memoFocusNonce, memoQuickFilter, memoRefreshNonce, memoTagFilter, memoTarget, openAccountSettings, openAdmin, openChat, openHistoryVersion, openMemo, openPeek, openShareImage, openTodo, peekPageId, pendingMemoShare, quickFindOpen, refreshImports, requestShare, selectImport, selectedImportId, setChatOpen, setHistoryOpen, shareImagePageId, sharePageId, toast, todoFocusNonce, todoNav, todoRefreshNonce, todoTarget],
  );

  return (
    <UiContext.Provider value={value}>
      {children}
      <CornerStack activity={<><PwaStatusBar /><SyncIndicator /><SaveRecovery /></>}>
        <ToastStack toasts={toasts} onDismiss={dismiss} />
      </CornerStack>
    </UiContext.Provider>
  );
}
