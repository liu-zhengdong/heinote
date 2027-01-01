import { useCallback, useEffect, useLayoutEffect, useMemo, useState, type ReactNode } from "react";
import { CornerStack, ToastStack, type ToastMessage, type ToastTone } from "../../components/Toast";
import { DelegatedTooltip } from "../../components/Tooltip";
import { createId } from "../../core/ids";
import { createPaneNavHistory } from "../../core/nav-history";
import { emptySpaceTabLayout } from "../../core/tab-layout";
import type { NotePage, WorkspacePreferences } from "../../core/types";
import { DEFAULT_PREFERENCES } from "../../core/workspace-state";
import type { PlatformClient } from "../../platform/client";
import {
  ActivityContext,
  WorkspaceActionsContext,
  WorkspaceContext,
  type ActivityValue,
  type WorkspaceActionsValue,
  type WorkspaceContextValue,
} from "../../workspace/workspace-context";
import { UiContext, useThemeAttribute, type UiContextValue } from "../../workspace/ui-context";
import { WorkspaceStateStore, WorkspaceStoreContext } from "../../workspace/workspace-store";

function publicFileHref(token: string, path: string): string {
  return `/api/public/${encodeURIComponent(token)}/files?path=${encodeURIComponent(path)}`;
}

function createPublicPlatform(token: string): PlatformClient {
  const unavailable = () => Promise.reject(new Error("公开只读模式禁止写入"));
  const read = async (path: string): Promise<Blob> => {
    const response = await fetch(publicFileHref(token, path));
    if (!response.ok) {
      throw Object.assign(new Error("无法读取公开附件。"), {
        status: response.status,
        code: response.status === 404 ? "not_found" : "forbidden",
      });
    }
    return response.blob();
  };
  return {
    bootstrap: {
      appId: "notes",
      installationId: "public",
      appName: "HeiNote",
      user: { id: "", handle: "", displayName: "访客", avatarUrl: null },
    },
    presence: {
      set: async () => {},
      watch: async () => () => {},
      release: async () => {},
    },
    users: {
      search: async () => [],
    },
    files: {
      write: unavailable,
      read,
      url: (path) => {
        const href = publicFileHref(token, path);
        return { url: href, ready: Promise.resolve(href), release() {} };
      },
      href: (path, options) => {
        const base = publicFileHref(token, path);
        const extra = new URLSearchParams();
        if (options?.download) extra.set("download", "1");
        if (options?.name) extra.set("name", options.name);
        const suffix = extra.toString();
        return suffix ? `${base}&${suffix}` : base;
      },
    },
    spaces: {
      create: unavailable,
      installations: async () => [],
      watchInstallations: async () => () => {},
      members: async () => [],
      watchRoster: async () => () => {},
      invite: unavailable,
      updateRole: unavailable,
      removeMember: unavailable,
      revokeInvitation: unavailable,
      leave: unavailable,
    },
    knowledgeBases: {
      create: unavailable,
      update: unavailable,
      archive: unavailable,
      transfer: unavailable,
      operation: async () => undefined,
    },
    close: async () => {},
  };
}

const NOOP_ACTIVITY: ActivityValue = { saveStatus: "saved", presence: [] };

/** Read-only Workspace + UI host for unauthenticated `/s/:token` views.
 *  Feeds the shared workspace rendering engine from the public payload without
 *  issuing authenticated API requests, WebSocket connections, or server writes. */
export function PublicWorkspaceHost({
  token,
  pages,
  selectedPageId,
  onSelectPage,
  children,
}: {
  token: string;
  pages: readonly NotePage[];
  selectedPageId: string;
  onSelectPage(pageId: string): void;
  children: ReactNode;
}) {
  const [preferences, setPreferences] = useState<WorkspacePreferences>(() => ({ ...DEFAULT_PREFERENCES, theme: "system" }));
  const [peekPageId, setPeekPageId] = useState<string | null>(null);
  const [toasts, setToasts] = useState<ToastMessage[]>([]);

  useThemeAttribute(preferences.theme);

  const pagesMap = useMemo(
    () => Object.fromEntries(pages.map((page) => [page.id, page])),
    [pages],
  );

  const [store] = useState(() => {
    const initial = new WorkspaceStateStore();
    initial.set({
      pages: pagesMap,
      roots: pages.filter((page) => !page.parent_id || !pagesMap[page.parent_id]).map((page) => page.id),
      versions: {},
      pageEvents: {},
      preferences: { ...DEFAULT_PREFERENCES, theme: "system" },
    });
    return initial;
  });

  useLayoutEffect(() => {
    store.set({
      pages: pagesMap,
      roots: pages.filter((page) => !page.parent_id || !pagesMap[page.parent_id]).map((page) => page.id),
      versions: {},
      pageEvents: {},
      preferences,
    });
  }, [pages, pagesMap, preferences, store]);

  useEffect(() => {
    setPeekPageId(null);
  }, [selectedPageId, token]);

  const platform = useMemo(() => createPublicPlatform(token), [token]);

  const toast = useCallback((message: string, tone: ToastTone = "info") => {
    setToasts((current) => [...current.slice(-2), { id: createId("toast"), message, tone }]);
  }, []);

  const dismiss = useCallback((id: string) => {
    setToasts((current) => current.filter((item) => item.id !== id));
  }, []);

  const openPeek = useCallback((pageId: string) => {
    if (pagesMap[pageId]) setPeekPageId(pageId);
  }, [pagesMap]);
  const closePeek = useCallback(() => setPeekPageId(null), []);

  const navigate = useCallback((pageId: string) => {
    if (!pagesMap[pageId]) return;
    setPeekPageId(null);
    onSelectPage(pageId);
  }, [onSelectPage, pagesMap]);

  const setPreference = useCallback(<K extends keyof WorkspacePreferences>(key: K, value: WorkspacePreferences[K]) => {
    setPreferences((current) => ({ ...current, [key]: value }));
  }, []);

  const actions = useMemo<WorkspaceActionsValue>(() => ({
    switchSpace: () => {},
    activateSpace: async () => {},
    ensureAllSpaces: async () => {},
    openLocatedPage: async (wanted) => {
      if (!pagesMap[wanted]) return false;
      navigate(wanted);
      return true;
    },
    setSidebarSort: async () => {},
    refreshSpaces: async () => {},
    knowledgeBases: platform.knowledgeBases,
    selectPage: (pageId) => { navigate(pageId); },
    openInNewTab: (pageId) => { navigate(pageId); },
    openInRightSplit: (pageId) => { navigate(pageId); },
    goBack: () => false,
    goForward: () => false,
    activateTab: (_pane, pageId) => { navigate(pageId); },
    togglePinTab: () => null,
    closeTab: () => ({}),
    closeOtherTabs: () => {},
    closeRightTabs: () => {},
    moveTab: () => {},
    toggleSplit: () => ({ split: false }),
    focusPane: () => {},
    setSplitRatio: () => {},
    createPageInPane: () => null,
    loadPages: () => {},
    loadHistory: async () => {},
    saveNow: async () => "saved",
    openGraph: () => {},
    closeGraph: () => {},
    createPage: () => null,
    updatePage: () => {},
    duplicatePage: () => null,
    copyPageTo: async () => null,
    movePage: () => {},
    movePages: () => {},
    groupPagesIntoDatabase: async () => ({ refusal: "只读视图不支持转换" }),
    convertDocumentToDatabase: async () => ({ refusal: "只读视图不支持转换" }),
    convertDatabaseToDocument: () => ({ refusal: "只读视图不支持转换" }),
    applyBlockMutations: () => {},
    commitWrites: () => {},
    commitPageOps: () => false,
    checkpointPage: () => false,
    setPageShelved: () => {},
    setPagesShelved: () => ({ roots: [], totalAffected: 0, skipped: 0 }),
    archivePage: () => {},
    archivePages: () => ({ roots: [], totalAffected: 0, skipped: 0 }),
    restorePage: () => {},
    restorePages: () => ({ restored: [], skipped: 0 }),
    deletePage: async () => {},
    deletePages: async () => ({ deletedRoots: [], totalAffected: 0, failed: 0, skipped: 0 }),
    restoreVersion: () => {},
    savePinnedVersion: async () => { throw new Error("只读视图不支持保存版本"); },
    deleteVersion: async () => { throw new Error("只读视图不支持删除版本"); },
    canDeleteVersion: () => false,
    ensureShareSpace: async () => "",
    stopSharing: async () => {},
    leaveShare: async () => {},
    spaceOf: () => undefined,
    canEdit: () => false,
    canMovePage: () => false,
    canOrderPage: () => false,
    canShelvePage: () => false,
    canTrashPage: () => false,
    canRestorePage: () => false,
    canDeletePage: () => false,
    isFavorite: () => false,
    toggleFavorite: () => {},
    setFavorites: () => {},
    setPreference,
    undo: () => false,
    redo: () => false,
    canUndo: () => false,
    canRedo: () => false,
    checkpointHistory: () => {},
    annotateHistory: () => {},
  }), [navigate, pagesMap, platform.knowledgeBases, setPreference]);

  const tabLayout = useMemo(() => emptySpaceTabLayout(selectedPageId), [selectedPageId]);
  const navHistory = useMemo(() => createPaneNavHistory(), []);

  const workspaceValue = useMemo<WorkspaceContextValue>(() => ({
    ...actions,
    document: null,
    platform,
    selectedPageId,
    tabLayout,
    navHistory,
    loading: false,
    directoryLoading: false,
    error: null,
    preferences,
    activeSpaceId: "public",
    activeSpace: null,
    sidebarSort: preferences.sidebar_sort,
    graphOpen: false,
    spaces: {},
    rosters: {},
    shareToken: token,
  }), [actions, navHistory, platform, preferences, selectedPageId, tabLayout, token]);

  const uiValue = useMemo<UiContextValue>(() => ({
    toast,
    quickFindOpen: false,
    setQuickFindOpen: () => {},
    drawerOpen: false,
    setDrawerOpen: () => {},
    memoQuickFilter: "all",
    setMemoQuickFilter: () => {},
    memoTagFilter: null,
    setMemoTagFilter: () => {},
    memoTarget: null,
    openMemo: () => {},
    memoRefreshNonce: 0,
    bumpMemoRefresh: () => {},
    memoFocusNonce: 0,
    focusMemoComposer: () => {},
    todoNav: { kind: "active" as const },
    setTodoNav: () => {},
    todoTarget: null,
    openTodo: () => {},
    todoRefreshNonce: 0,
    bumpTodoRefresh: () => {},
    todoFocusNonce: 0,
    focusTodoComposer: () => {},
    pendingMemoShare: null,
    setPendingMemoShare: () => {},
    sharePageId: null,
    requestShare: () => {},
    closeShare: () => {},
    shareImagePageId: null,
    openShareImage: () => {},
    closeShareImage: () => {},
    peekPageId,
    openPeek,
    closePeek,
    adminOpen: false,
    setAdminOpen: () => {},
    openAdmin: () => {},
    closeAdmin: () => {},
    historyOpen: false,
    setHistoryOpen: () => {},
    historyTarget: null,
    openHistoryVersion: () => {},
    clearHistoryTarget: () => {},
    chatOpen: false,
    setChatOpen: () => {},
    chatTarget: null,
    openChat: () => {},
    clearChatTarget: () => {},
    accountSettingsOpen: false,
    accountSettingsNotice: null,
    accountSettingsSection: null,
    openAccountSettings: () => {},
    closeAccountSettings: () => {},
    importJobs: [],
    selectedImportId: null,
    selectImport: () => {},
    refreshImports: async () => {},
    cancelImportJob: async () => {},
    dismissImportJob: async () => {},
  }), [closePeek, openPeek, peekPageId, toast]);

  return (
    <WorkspaceStoreContext.Provider value={store}>
      <WorkspaceActionsContext.Provider value={actions}>
        <WorkspaceContext.Provider value={workspaceValue}>
          <ActivityContext.Provider value={NOOP_ACTIVITY}>
            <UiContext.Provider value={uiValue}>
              {children}
              <DelegatedTooltip />
              <CornerStack>
                <ToastStack toasts={toasts} onDismiss={dismiss} />
              </CornerStack>
            </UiContext.Provider>
          </ActivityContext.Provider>
        </WorkspaceContext.Provider>
      </WorkspaceActionsContext.Provider>
    </WorkspaceStoreContext.Provider>
  );
}
