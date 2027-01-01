import { useCallback, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import {
  discardTextRedo,
  recordTextManaged,
  setTextHistoryView,
  type SemanticLocalOpInput,
} from "../collaboration/client";
import { hasMetadataChange, isStructureChange } from "../collaboration/protocol";
import {
  canDeletePage as canDeletePageIn,
  canMovePage as canMovePageIn,
  canOrderPage as canOrderPageIn,
  canRestorePage as canRestorePageIn,
  canShelvePage as canShelvePageIn,
  canTrashPage as canTrashPageIn,
  spaceOfPage,
} from "../core/page-tree";
import { firstPageInSpace, isNavigableSpace, navigationSpaceOf } from "../core/space-navigation";
import type { PaneId } from "../core/tab-layout";
import type { NotePage, SpaceSummary, WorkspacePreferences } from "../core/types";
import { WorkspaceHistory } from "../core/workspace-history";
import { useSession } from "../features/account/AuthGate";
import type { PlatformClient } from "../platform/client";
import { request } from "../platform/http";
import { writeCachedSpaces } from "../platform/pwa";
import { pageOfRef, recordValue, recordsOfPath, refKey } from "../platform/records";
import type { SyncStatus, WorkspaceMutation } from "../platform/workspace-document";
import {
  ActivityContext,
  WorkspaceActionsContext,
  WorkspaceContext,
  useActivity,
  useWorkspace,
  useWorkspaceActions,
  useWorkspaceOptional,
  type ActivityValue,
  type CreatePageOptions,
  type MovePageOptions,
  type MovePagesOptions,
  type PagePatch,
  type WorkspaceActionsValue,
  type WorkspaceContextValue,
} from "../workspace/workspace-context";
import { WorkspaceStateStore, WorkspaceStoreContext } from "../workspace/workspace-store";
import { readSpaceNavigation } from "./space-navigation-state";
import { useWindowCommands } from "./window-commands";
import { useWorkspaceBootstrap } from "./workspace-bootstrap-hook";
import { useWorkspaceHistory } from "./workspace-history-hook";
import { useWorkspacePageOps } from "./workspace-page-ops";
import { useWorkspacePresence } from "./workspace-presence-hook";
import { useWorkspaceSpaces } from "./workspace-spaces-hook";
import { useWorkspaceTabCore, useWorkspaceTabs } from "./workspace-tabs-hook";

export {
  ActivityContext,
  WorkspaceActionsContext,
  WorkspaceContext,
  useActivity,
  useWorkspace,
  useWorkspaceActions,
  useWorkspaceOptional,
  type ActivityValue,
  type CreatePageOptions,
  type MovePageOptions,
  type MovePagesOptions,
  type PagePatch,
  type WorkspaceActionsValue,
  type WorkspaceContextValue,
};

export function WorkspaceProvider({ children }: { children: ReactNode }) {
  /* The views read the workspace from here, each the part it draws; this
     provider subscribes only to low-frequency slices (preferences and the
     selected page's space/existence) so typing never re-renders it. */
  const [store] = useState(() => new WorkspaceStateStore());
  const [history] = useState(() => new WorkspaceHistory());
  const sessionUser = useSession().user;
  const platformRef = useRef<PlatformClient | null>(null);
  const [spaces, setSpaces] = useState<Record<string, SpaceSummary>>({});
  const spacesRef = useRef(spaces);
  const initialSpacesRef = useRef<SpaceSummary[] | undefined>(undefined);
  const [emptySpaceId, setEmptySpaceId] = useState("personal");
  const activeSpaceRef = useRef("personal");

  const setSpaceCatalog = useCallback((list: readonly SpaceSummary[]) => {
    const next = Object.fromEntries(list.map((space) => [space.spaceId, space]));
    spacesRef.current = next;
    setSpaces(next);
    if (platformRef.current) writeCachedSpaces(platformRef.current.bootstrap.user.id, list);
  }, []);

  const tabCore = useWorkspaceTabCore({
    store, platformRef, spacesRef, activeSpaceRef, setEmptySpaceId,
  });

  const { document, platform, loading, directoryLoading, directorySynced, error, saveStatus } = useWorkspaceBootstrap({
    sessionUser, store, platformRef, spacesRef, initialSpacesRef, activeSpaceRef,
    tabCore, setSpaceCatalog, setEmptySpaceId,
  });

  const { selectedPageId, selectedRef, setSelectedPageId } = tabCore;
  const fallbackSpaceId = isNavigableSpace(spaces[emptySpaceId]) ? emptySpaceId : "personal";
  const preferences = useSyncExternalStore(store.subscribe, () => store.getState().preferences);
  const selectedSummary = useSyncExternalStore(store.subscribe, () => {
    const current = store.getState();
    const exists = Boolean(selectedPageId && current.pages[selectedPageId]);
    const presenceSpace = exists ? (spaceOfPage(current.pages, selectedPageId) ?? "") : "";
    const activeSpaceKey = exists ? navigationSpaceOf(current.pages, spaces, selectedPageId) : fallbackSpaceId;
    const autoLand = !selectedPageId && activeSpaceKey !== "personal"
      ? (firstPageInSpace(current, spaces, activeSpaceKey, platform ? readSpaceNavigation(platform.bootstrap.user.id).pages[activeSpaceKey] : undefined) || "")
      : "";
    return `${exists ? "1" : "0"}|${presenceSpace}|${activeSpaceKey}|${autoLand}`;
  });
  const [selectedExistsFlag, presenceSpaceRaw, activeSpaceId, autoLandPageId] = selectedSummary.split("|");
  const selectedPageExists = selectedExistsFlag === "1";
  const presenceSpaceId = presenceSpaceRaw || undefined;
  const activeSpace = spaces[activeSpaceId] ?? null;
  const sidebarSort = activeSpace?.knowledgeBase?.sort ?? preferences.sidebar_sort;
  activeSpaceRef.current = activeSpaceId;

  const presence = useWorkspacePresence(platform, selectedPageId, presenceSpaceId);
  const tabs = useWorkspaceTabs({
    store, document, platform, spaces, spacesRef, activeSpaceId, activeSpaceRef,
    autoLandPageId, selectedPageExists, loading, directoryLoading, directorySynced,
    core: tabCore, setEmptySpaceId,
  });

  const { selectPage, restoreSpaceLayout } = tabs;

  const loadPages = useCallback((pageIds: readonly string[]) => {
    void document?.loadPages(pageIds).catch(() => undefined);
  }, [document]);

  const loadHistory = useCallback(async (pageIds: readonly string[]) => {
    if (!document) return;
    await document.loadHistory(pageIds).catch(() => undefined);
  }, [document]);

  const activateSpace = useCallback(async (spaceId: string, options: { seedPageId?: string } = {}) => {
    if (!document) return;
    await document.activateSpace(spaceId, options);
  }, [document]);

  const ensureAllSpaces = useCallback(async () => {
    if (!document) return;
    await document.ensureAllSpaces();
  }, [document]);

  const openLocatedPage = useCallback(async (wanted: string): Promise<boolean> => {
    if (!document || !platform) return false;
    const candidate = wanted.startsWith("#") ? wanted.slice(1) : wanted;
    if (!candidate) return false;
    if (document.state.pages[candidate]) { selectPage(candidate); return true; }
    const located = await request<{ scope: string; spaceId: string; pageId?: string }>(
      `/api/records/locate?page=${encodeURIComponent(candidate)}`,
    ).catch(() => null);
    if (!located) return false;
    if (located.spaceId !== "personal" && !isNavigableSpace(spacesRef.current[located.spaceId])) return false;
    const resolvedId = located.pageId || candidate;
    setEmptySpaceId(located.spaceId);
    await document.activateSpace(located.spaceId, { seedPageId: resolvedId });
    if (!document.state.pages[resolvedId]) {
      await document.refreshScope(located.scope);
      await Promise.resolve();
    }
    if (!document.state.pages[resolvedId]) return false;
    selectPage(resolvedId);
    return true;
  }, [document, platform, selectPage]);

  const commit = useCallback((mutations: WorkspaceMutation[], record = true) => {
    if (!document || !mutations.length) return;
    const before = document.state;
    setTextHistoryView(selectedRef.current);
    document.transact(mutations);
    if (record && before !== document.state) {
      history.discardRedo(); discardTextRedo();
      const affected = new Map(mutations.flatMap((mutation) => [...recordsOfPath(before, mutation.path), ...recordsOfPath(document.state, mutation.path)]).map((ref) => [refKey(ref), ref]));
      const unmanaged = [...affected.values()].some((ref) => {
        const pageId = pageOfRef(ref); if (!pageId) return false;
        const scope = spaceOfPage(before.pages, pageId) ?? spaceOfPage(document.state.pages, pageId) ?? "personal";
        return !recordTextManaged(scope, ref.collection, ref.id, recordValue(before, ref) as Record<string, unknown> | undefined, recordValue(document.state, ref) as Record<string, unknown> | undefined);
      });
      const mixed = unmanaged || [...affected.values()].some((ref) => hasMetadataChange(ref.collection, recordValue(before, ref) as Record<string, unknown> | undefined, recordValue(document.state, ref) as Record<string, unknown> | undefined));
      const atomic = [...affected.values()].some((ref) => isStructureChange(ref.collection, recordValue(before, ref) as Record<string, unknown> | undefined, recordValue(document.state, ref) as Record<string, unknown> | undefined));
      history.record(before, document.state, mixed ? mutations : mutations.filter((mutation) => mutation.path[0] !== "pages"), atomic);
    }
  }, [document, history, selectedRef]);

  const commitPageOps = useCallback((
    pageId: string,
    ops: readonly SemanticLocalOpInput[],
    options: { record?: boolean; fold?: boolean } = {},
  ): boolean => {
    if (!document || !ops.length) return false;
    setTextHistoryView(selectedRef.current);
    const applied = document.commitPageOps(pageId, ops, options);
    if (applied && options.record !== false) history.discardRedo();
    return applied;
  }, [document, history, selectedRef]);

  const setPreference = useCallback(<K extends keyof WorkspacePreferences>(key: K, value: WorkspacePreferences[K]) => {
    if (!document) return;
    commit([{ type: "set", path: ["preferences", key], value }]);
  }, [commit, document]);

  const pageOps = useWorkspacePageOps({
    document, platform, activeSpaceId, selectedPageId, selectedRef, spaces, spacesRef,
    commit, selectPage, setSelectedPageId, setEmptySpaceId,
  });

  const { rosters, ...spaceOps } = useWorkspaceSpaces({
    document, platform, spaces, spacesRef, initialSpacesRef, activeSpaceId, presenceSpaceId,
    selectedRef, setSpaceCatalog, setEmptySpaceId, selectPage,
    restoreSpaceLayout, setPreference,
  });

  const { createPage } = pageOps;
  const createPageInPane = useCallback((pane: PaneId, kind: NotePage["kind"] = "document") => (
    createPage(null, kind, { pane, openMode: "new-tab" })
  ), [createPage]);

  const historyOps = useWorkspaceHistory({ document, platform, history, selectedRef, setSelectedPageId });

  const spaceOf = useCallback((pageId: string) => spaceOfPage(store.getState().pages, pageId), [store]);
  const canEdit = useCallback((pageId: string) => {
    const spaceId = spaceOfPage(store.getState().pages, pageId);
    return !spaceId || (!spaces[spaceId]?.knowledgeBase?.archived && spaces[spaceId]?.remote?.status !== "revoked" && ["owner", "admin", "editor"].includes(spaces[spaceId]?.role ?? ""));
  }, [spaces, store]);
  const canMovePage = useCallback((pageId: string, targetId?: string | null) => canMovePageIn(store.getState().pages, spaces, pageId, targetId), [spaces, store]);
  const canOrderPage = useCallback((pageId: string) => canOrderPageIn(store.getState().pages, spaces, pageId), [spaces, store]);
  const canShelvePage = useCallback((pageId: string) => canShelvePageIn(store.getState().pages, spaces, pageId), [spaces, store]);
  const canTrashPage = useCallback((pageId: string) => canTrashPageIn(store.getState().pages, spaces, pageId), [spaces, store]);
  const canRestorePage = useCallback((pageId: string) => canRestorePageIn(store.getState().pages, spaces, pageId), [spaces, store]);
  const canDeletePage = useCallback((pageId: string) => canDeletePageIn(store.getState().pages, spaces, pageId), [spaces, store]);
  const isFavorite = useCallback((pageId: string) => preferences.favorites.includes(pageId), [preferences.favorites]);
  const toggleFavorite = useCallback((pageId: string) => {
    const current = document?.state.preferences.favorites ?? [];
    setPreference("favorites", current.includes(pageId) ? current.filter((id) => id !== pageId) : [...current, pageId]);
  }, [document, setPreference]);
  const setFavorites = useCallback((pageIds: readonly string[], favorite: boolean) => {
    if (!pageIds.length) return;
    const current = document?.state.preferences.favorites ?? [];
    if (favorite) {
      const seen = new Set(current);
      const added = pageIds.filter((id) => !seen.has(id) && seen.add(id));
      if (added.length) setPreference("favorites", [...current, ...added]);
      return;
    }
    const removing = new Set(pageIds);
    const next = current.filter((id) => !removing.has(id));
    if (next.length !== current.length) setPreference("favorites", next);
  }, [document, setPreference]);

  const saveNow = useCallback(async (): Promise<SyncStatus> => {
    if (!document) return "saved";
    try { await document.flush(); document.clearHandledRefusal(); } catch { /* status reports remaining state */ }
    return document.status;
  }, [document]);

  const actions = useMemo<WorkspaceActionsValue>(() => ({
    switchSpace: spaceOps.switchSpace,
    activateSpace,
    ensureAllSpaces,
    openLocatedPage,
    setSidebarSort: spaceOps.setSidebarSort,
    refreshSpaces: spaceOps.refreshSpaces,
    knowledgeBases: spaceOps.knowledgeBases,
    selectPage: tabs.selectPage,
    openInNewTab: tabs.openInNewTab,
    openInRightSplit: tabs.openInRightSplit,
    goBack: tabs.goBack,
    goForward: tabs.goForward,
    activateTab: tabs.activateTab,
    togglePinTab: tabs.togglePinTab,
    closeTab: tabs.closeTab,
    closeOtherTabs: tabs.closeOtherTabs,
    closeRightTabs: tabs.closeRightTabs,
    moveTab: tabs.moveTab,
    toggleSplit: tabs.toggleSplit,
    focusPane: tabs.focusPane,
    setSplitRatio: tabs.setSplitRatio,
    createPageInPane,
    loadPages,
    loadHistory,
    saveNow,
    openGraph: tabs.openGraph,
    closeGraph: tabs.closeGraph,
    createPage: pageOps.createPage,
    updatePage: pageOps.updatePage,
    duplicatePage: pageOps.duplicatePage,
    copyPageTo: pageOps.copyPageTo,
    movePage: pageOps.movePage,
    movePages: pageOps.movePages,
    groupPagesIntoDatabase: pageOps.groupPagesIntoDatabase,
    convertDocumentToDatabase: pageOps.convertDocumentToDatabase,
    convertDatabaseToDocument: pageOps.convertDatabaseToDocument,
    applyBlockMutations: pageOps.applyBlockMutations,
    commitWrites: commit,
    commitPageOps,
    checkpointPage: pageOps.checkpointPage,
    setPageShelved: pageOps.setPageShelved,
    setPagesShelved: pageOps.setPagesShelved,
    archivePage: pageOps.archivePage,
    archivePages: pageOps.archivePages,
    restorePage: pageOps.restorePage,
    restorePages: pageOps.restorePages,
    deletePage: pageOps.deletePage,
    deletePages: pageOps.deletePages,
    restoreVersion: pageOps.restoreVersion,
    savePinnedVersion: pageOps.savePinnedVersion,
    deleteVersion: pageOps.deleteVersion,
    canDeleteVersion: pageOps.canDeleteVersion,
    ensureShareSpace: spaceOps.ensureShareSpace,
    stopSharing: spaceOps.stopSharing,
    leaveShare: spaceOps.leaveShare,
    spaceOf,
    canEdit,
    canMovePage,
    canOrderPage,
    canShelvePage,
    canTrashPage,
    canRestorePage,
    canDeletePage,
    isFavorite,
    toggleFavorite,
    setFavorites,
    setPreference,
    undo: historyOps.undo,
    redo: historyOps.redo,
    canUndo: historyOps.canUndo,
    canRedo: historyOps.canRedo,
    checkpointHistory: historyOps.checkpointHistory,
    annotateHistory: historyOps.annotateHistory,
  }), [
    spaceOps.switchSpace, activateSpace, ensureAllSpaces, openLocatedPage,
    spaceOps.setSidebarSort, spaceOps.refreshSpaces, spaceOps.knowledgeBases,
    tabs.selectPage, tabs.openInNewTab, tabs.openInRightSplit, tabs.goBack, tabs.goForward,
    tabs.activateTab, tabs.togglePinTab, tabs.closeTab, tabs.closeOtherTabs, tabs.closeRightTabs,
    tabs.moveTab, tabs.toggleSplit, tabs.focusPane, tabs.setSplitRatio, createPageInPane,
    loadPages, loadHistory, saveNow, tabs.openGraph, tabs.closeGraph,
    pageOps.createPage, pageOps.updatePage, pageOps.duplicatePage, pageOps.copyPageTo,
    pageOps.movePage, pageOps.movePages, pageOps.groupPagesIntoDatabase,
    pageOps.convertDocumentToDatabase, pageOps.convertDatabaseToDocument,
    pageOps.applyBlockMutations, commit, commitPageOps, pageOps.checkpointPage,
    pageOps.setPageShelved, pageOps.setPagesShelved, pageOps.archivePage, pageOps.archivePages,
    pageOps.restorePage, pageOps.restorePages, pageOps.deletePage, pageOps.deletePages,
    pageOps.restoreVersion, pageOps.savePinnedVersion, pageOps.deleteVersion, pageOps.canDeleteVersion,
    spaceOps.ensureShareSpace, spaceOps.stopSharing, spaceOps.leaveShare,
    spaceOf, canEdit, canMovePage, canOrderPage, canShelvePage, canTrashPage,
    canRestorePage, canDeletePage, isFavorite, toggleFavorite, setFavorites, setPreference,
    historyOps.undo, historyOps.redo, historyOps.canUndo, historyOps.canRedo,
    historyOps.checkpointHistory, historyOps.annotateHistory,
  ]);

  const value = useMemo<WorkspaceContextValue>(() => ({
    ...actions,
    document,
    platform,
    selectedPageId,
    tabLayout: tabs.tabLayout,
    navHistory: tabs.navHistory,
    loading,
    directoryLoading,
    error,
    preferences,
    activeSpaceId,
    activeSpace,
    sidebarSort,
    graphOpen: tabs.graphOpen,
    spaces,
    rosters,
  }), [
    actions, document, platform, selectedPageId, tabs.tabLayout, tabs.navHistory,
    loading, directoryLoading, error, preferences, activeSpaceId, activeSpace,
    sidebarSort, tabs.graphOpen, spaces, rosters,
  ]);

  const activity = useMemo<ActivityValue>(() => ({ saveStatus, presence }), [presence, saveStatus]);

  useWindowCommands(document && platform
    ? { workspace: value, document, author: platform.bootstrap.user.displayName, selectedPageId }
    : null);

  return (
    <WorkspaceStoreContext.Provider value={store}>
      <WorkspaceActionsContext.Provider value={actions}>
        <WorkspaceContext.Provider value={value}>
          <ActivityContext.Provider value={activity}>{children}</ActivityContext.Provider>
        </WorkspaceContext.Provider>
      </WorkspaceActionsContext.Provider>
    </WorkspaceStoreContext.Provider>
  );
}
