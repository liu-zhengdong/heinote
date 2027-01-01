import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react";
import { openWhenDocument } from "../collaboration/client";
import {
  createPaneNavHistory,
  emptyNavStack,
  recordNav,
  stepNav,
  type PaneNavHistory,
} from "../core/nav-history";
import { inTrash, isPurging, spaceOfPage } from "../core/page-tree";
import { firstPageInSpace, isNavigableSpace, navigationSpaceOf } from "../core/space-navigation";
import {
  activePageOfLayout,
  activateTabInLayout,
  closeOtherTabsInLayout,
  closeRightTabsInLayout,
  closeTabInLayout,
  emptySpaceTabLayout,
  focusPaneInLayout,
  moveTabInLayout,
  normalizeSpaceTabLayout,
  openPageInLayout,
  pruneSpaceTabLayout,
  setSplitRatioInLayout,
  togglePinTabInLayout,
  toggleSplitInLayout,
  writeTabLayouts,
  type OpenPageMode,
  type PaneId,
  type SpaceTabLayout,
  type StoredTabLayouts,
} from "../core/tab-layout";
import type { SpaceSummary } from "../core/types";
import type { PlatformClient } from "../platform/client";
import type { WorkspaceDocument } from "../platform/workspace-document";
import type { WorkspaceStateStore } from "../workspace/workspace-store";
import { readSpaceNavigation, rememberSpacePage } from "./space-navigation-state";

export interface WorkspaceTabCore {
  selectedPageId: string;
  selectedRef: MutableRefObject<string>;
  tabLayouts: StoredTabLayouts;
  tabLayoutsRef: MutableRefObject<StoredTabLayouts>;
  setTabLayouts: Dispatch<SetStateAction<StoredTabLayouts>>;
  setSelectedPageIdRaw: Dispatch<SetStateAction<string>>;
  graphFor: string | null;
  setGraphFor: Dispatch<SetStateAction<string | null>>;
  applySpaceLayout(spaceId: string, updater: (prev: SpaceTabLayout) => SpaceTabLayout, syncSelected?: boolean): SpaceTabLayout;
  setSelectedPageId(value: SetStateAction<string>): void;
}

export function useWorkspaceTabCore({
  store,
  platformRef,
  spacesRef,
  activeSpaceRef,
  setEmptySpaceId,
}: {
  store: WorkspaceStateStore;
  platformRef: MutableRefObject<PlatformClient | null>;
  spacesRef: MutableRefObject<Record<string, SpaceSummary>>;
  activeSpaceRef: MutableRefObject<string>;
  setEmptySpaceId: Dispatch<SetStateAction<string>>;
}): WorkspaceTabCore {
  const [selectedPageId, setSelectedPageIdRaw] = useState("");
  const selectedRef = useRef(selectedPageId);
  const [tabLayouts, setTabLayouts] = useState<StoredTabLayouts>({ v: 1, spaces: {} });
  const tabLayoutsRef = useRef<StoredTabLayouts>(tabLayouts);
  const [graphFor, setGraphFor] = useState<string | null>(null);

  const applySpaceLayout = useCallback((
    spaceId: string,
    updater: (prev: SpaceTabLayout) => SpaceTabLayout,
    syncSelected = true,
  ): SpaceTabLayout => {
    const prev = tabLayoutsRef.current.spaces[spaceId]
      ?? emptySpaceTabLayout(spaceId === activeSpaceRef.current ? selectedRef.current : "");
    const nextSpace = normalizeSpaceTabLayout(updater(prev));
    const nextAll: StoredTabLayouts = {
      v: 1,
      spaces: { ...tabLayoutsRef.current.spaces, [spaceId]: nextSpace },
    };
    tabLayoutsRef.current = nextAll;
    setTabLayouts(nextAll);
    if (platformRef.current) writeTabLayouts(platformRef.current.bootstrap.user.id, nextAll);
    if (syncSelected && spaceId === activeSpaceRef.current) {
      const nextActive = activePageOfLayout(nextSpace);
      selectedRef.current = nextActive;
      setSelectedPageIdRaw(nextActive);
    }
    return nextSpace;
  }, [activeSpaceRef, platformRef]);

  const setSelectedPageId = useCallback((value: SetStateAction<string>) => {
    const nextPageId = typeof value === "function" ? value(selectedRef.current) : value;
    const pages = store.getState().pages;
    const targetSpaceId = nextPageId && pages[nextPageId]
      ? navigationSpaceOf(pages, spacesRef.current, nextPageId)
      : activeSpaceRef.current;
    activeSpaceRef.current = targetSpaceId;
    setEmptySpaceId(targetSpaceId);
    if (!nextPageId) {
      const active = selectedRef.current;
      applySpaceLayout(targetSpaceId, (prev) => pruneSpaceTabLayout(prev, (id) => id !== active));
      return;
    }
    applySpaceLayout(targetSpaceId, (prev) => openPageInLayout(prev, nextPageId, { mode: "replace" }).layout);
  }, [activeSpaceRef, applySpaceLayout, setEmptySpaceId, spacesRef, store]);

  return {
    selectedPageId,
    selectedRef,
    tabLayouts,
    tabLayoutsRef,
    setTabLayouts,
    setSelectedPageIdRaw,
    graphFor,
    setGraphFor,
    applySpaceLayout,
    setSelectedPageId,
  };
}

function useWorkspaceTabHealthSync({
  store,
  document,
  platform,
  spaces,
  spacesRef,
  activeSpaceId,
  activeSpaceRef,
  autoLandPageId,
  selectedPageExists,
  loading,
  directoryLoading,
  directorySynced,
  tabLayout,
  core,
  setEmptySpaceId,
}: {
  store: WorkspaceStateStore;
  document: WorkspaceDocument | null;
  platform: PlatformClient | null;
  spaces: Record<string, SpaceSummary>;
  spacesRef: MutableRefObject<Record<string, SpaceSummary>>;
  activeSpaceId: string;
  activeSpaceRef: MutableRefObject<string>;
  autoLandPageId: string;
  selectedPageExists: boolean;
  loading: boolean;
  directoryLoading: boolean;
  directorySynced: boolean;
  tabLayout: SpaceTabLayout;
  core: WorkspaceTabCore;
  setEmptySpaceId: Dispatch<SetStateAction<string>>;
}) {
  const { selectedPageId, selectedRef, tabLayoutsRef, setSelectedPageIdRaw, applySpaceLayout } = core;

  useEffect(() => {
    if (!platform || !selectedPageId || !document?.state.pages[selectedPageId] || inTrash(document.state.pages, selectedPageId)) return;
    rememberSpacePage(platform.bootstrap.user.id, activeSpaceId, selectedPageId);
  }, [document, platform, activeSpaceId, selectedPageId]);

  useEffect(() => {
    if (!document) return;
    const ids = new Set<string>();
    if (tabLayout.left.activePageId) ids.add(tabLayout.left.activePageId);
    if (tabLayout.split && tabLayout.right.activePageId) ids.add(tabLayout.right.activePageId);
    if (selectedPageId && selectedPageExists) ids.add(selectedPageId);
    const loadable: string[] = [];
    for (const id of ids) {
      if (!document.state.pages[id]) continue;
      loadable.push(id);
      const scope = spaceOfPage(document.state.pages, id) ?? "personal";
      void openWhenDocument(scope, id).catch(() => undefined);
    }
    if (loadable.length) void document.loadPages(loadable).catch(() => undefined);
  }, [document, selectedPageExists, selectedPageId, tabLayout.left.activePageId, tabLayout.right.activePageId, tabLayout.split]);

  const tabHealthKey = useSyncExternalStore(store.subscribe, () => {
    const pages = store.getState().pages;
    const ids = new Set<string>([
      ...tabLayout.left.tabs.map((tab) => tab.pageId),
      ...tabLayout.right.tabs.map((tab) => tab.pageId),
    ]);
    return [...ids]
      .map((id) => `${id}:${pages[id] && !isPurging(pages, id) ? (inTrash(pages, id) ? "t" : "1") : "0"}`)
      .join(",");
  });

  useLayoutEffect(() => {
    if (loading || directoryLoading || !directorySynced || !platform) return;
    const pages = store.getState().pages;
    const spaceAuthorized = activeSpaceId === "personal" || isNavigableSpace(spaces[activeSpaceId]);
    if (!spaceAuthorized) {
      activeSpaceRef.current = "personal";
      setEmptySpaceId("personal");
      const remembered = readSpaceNavigation(platform.bootstrap.user.id);
      const savedPersonal = tabLayoutsRef.current.spaces.personal;
      const prunedPersonal = savedPersonal
        ? pruneSpaceTabLayout(savedPersonal, (id) => Boolean(pages[id] && !isPurging(pages, id)), (id) => inTrash(pages, id))
        : emptySpaceTabLayout();
      const landed = prunedPersonal.left.tabs.length > 0
        ? prunedPersonal
        : emptySpaceTabLayout(firstPageInSpace(store.getState(), spacesRef.current, "personal", remembered.pages.personal));
      applySpaceLayout("personal", () => landed);
      return;
    }

    const pruned = pruneSpaceTabLayout(
      tabLayout,
      (id) => Boolean(pages[id] && !isPurging(pages, id)),
      (id) => inTrash(pages, id),
    );
    const sameTabs = (left: typeof pruned.left, right: typeof tabLayout.left) =>
      left.activePageId === right.activePageId
      && left.tabs.length === right.tabs.length
      && left.tabs.every((tab, index) => tab.pageId === right.tabs[index]?.pageId && tab.pinned === right.tabs[index]?.pinned);

    if (pruned.left.tabs.length === 0) {
      const remembered = readSpaceNavigation(platform.bootstrap.user.id);
      const fallback = firstPageInSpace(store.getState(), spacesRef.current, activeSpaceId, remembered.pages[activeSpaceId]);
      if (fallback) { applySpaceLayout(activeSpaceId, () => emptySpaceTabLayout(fallback)); return; }
    }
    if (pruned.split !== tabLayout.split || pruned.activePane !== tabLayout.activePane || !sameTabs(pruned.left, tabLayout.left) || !sameTabs(pruned.right, tabLayout.right)) {
      applySpaceLayout(activeSpaceId, () => pruned);
    }
  }, [activeSpaceId, activeSpaceRef, applySpaceLayout, directoryLoading, directorySynced, loading, platform, setEmptySpaceId, spaces, spacesRef, store, tabHealthKey, tabLayout, tabLayoutsRef]);

  useLayoutEffect(() => {
    if (loading) return;
    const layoutActive = activePageOfLayout(tabLayout);
    if (layoutActive !== selectedPageId && (!layoutActive || store.getState().pages[layoutActive])) {
      selectedRef.current = layoutActive;
      setSelectedPageIdRaw(layoutActive);
    }
  }, [loading, selectedPageId, selectedRef, setSelectedPageIdRaw, store, tabLayout]);

  useLayoutEffect(() => {
    if (!selectedPageId && autoLandPageId) {
      applySpaceLayout(activeSpaceId, () => emptySpaceTabLayout(autoLandPageId));
    }
  }, [activeSpaceId, applySpaceLayout, autoLandPageId, selectedPageId]);

  useLayoutEffect(() => {
    selectedRef.current = selectedPageId;
  }, [selectedPageId, selectedRef]);
}

function usePaneNavHistory(
  tabLayout: SpaceTabLayout,
  store: WorkspaceStateStore,
  core: WorkspaceTabCore,
  activeSpaceRef: MutableRefObject<string>,
  selectPage: (pageId: string, options?: { pane?: PaneId; mode?: OpenPageMode }) => { pinProtected?: boolean } | void,
) {
  const [navHistory, setNavHistory] = useState<PaneNavHistory>(() => createPaneNavHistory());
  const navHistoryRef = useRef<PaneNavHistory>(navHistory);
  navHistoryRef.current = navHistory;
  const pendingHistoryStepRef = useRef<Partial<Record<PaneId, string>>>({});

  const leftActivePageId = tabLayout.left.activePageId;
  const rightActivePageId = tabLayout.split ? tabLayout.right.activePageId : "";
  useEffect(() => {
    const skipLeft = Boolean(leftActivePageId && pendingHistoryStepRef.current.left === leftActivePageId);
    if (skipLeft) delete pendingHistoryStepRef.current.left;
    const skipRight = Boolean(rightActivePageId && pendingHistoryStepRef.current.right === rightActivePageId);
    if (skipRight) delete pendingHistoryStepRef.current.right;
    if (!rightActivePageId) delete pendingHistoryStepRef.current.right;

    setNavHistory((prev) => {
      const nextLeft = leftActivePageId && !skipLeft ? recordNav(prev.left, leftActivePageId) : prev.left;
      const nextRight = !rightActivePageId
        ? (prev.right.entries.length > 0 ? emptyNavStack() : prev.right)
        : (!skipRight ? recordNav(prev.right, rightActivePageId) : prev.right);
      if (nextLeft === prev.left && nextRight === prev.right) return prev;
      const next = { left: nextLeft, right: nextRight };
      navHistoryRef.current = next;
      return next;
    });
  }, [leftActivePageId, rightActivePageId]);

  const stepHistory = useCallback((delta: -1 | 1, pane?: PaneId): boolean => {
    const currentLayout = core.tabLayoutsRef.current.spaces[activeSpaceRef.current]
      ?? emptySpaceTabLayout(core.selectedRef.current);
    const targetPane: PaneId = pane ?? (currentLayout.split ? currentLayout.activePane : "left");
    if (targetPane === "right" && !currentLayout.split) return false;
    const currentPageId = currentLayout[targetPane].activePageId;
    const pages = store.getState().pages;
    const isValid = (id: string) => Boolean(pages[id] && !inTrash(pages, id) && !isPurging(pages, id));
    const stepped = stepNav(navHistoryRef.current[targetPane], delta, currentPageId, isValid);
    if (!stepped) return false;
    const nextHistory: PaneNavHistory = { ...navHistoryRef.current, [targetPane]: stepped.stack };
    navHistoryRef.current = nextHistory;
    pendingHistoryStepRef.current[targetPane] = stepped.pageId;
    setNavHistory(nextHistory);
    selectPage(stepped.pageId, { pane: targetPane });
    return true;
  }, [activeSpaceRef, core.selectedRef, core.tabLayoutsRef, selectPage, store]);

  const goBack = useCallback((pane?: PaneId) => stepHistory(-1, pane), [stepHistory]);
  const goForward = useCallback((pane?: PaneId) => stepHistory(1, pane), [stepHistory]);

  return { navHistory, goBack, goForward };
}

function useTabLayoutActions(
  store: WorkspaceStateStore,
  document: WorkspaceDocument | null,
  activeSpaceRef: MutableRefObject<string>,
  core: WorkspaceTabCore,
) {
  const { applySpaceLayout, setGraphFor } = core;

  const activateTab = useCallback((pane: PaneId, pageId: string) => {
    if (!pageId) return;
    const pages = store.getState().pages;
    if (pages[pageId]) void openWhenDocument(spaceOfPage(pages, pageId) ?? "personal", pageId).catch(() => undefined);
    void document?.loadPages([pageId]).catch(() => undefined);
    applySpaceLayout(activeSpaceRef.current, (prev) => activateTabInLayout(prev, pane, pageId));
    setGraphFor(null);
  }, [activeSpaceRef, applySpaceLayout, document, setGraphFor, store]);

  const togglePinTab = useCallback((pane: PaneId, pageId: string): boolean | null => {
    let pinned: boolean | null = null;
    applySpaceLayout(activeSpaceRef.current, (prev) => {
      const result = togglePinTabInLayout(prev, pane, pageId);
      pinned = result.pinned;
      return result.layout;
    });
    return pinned;
  }, [activeSpaceRef, applySpaceLayout]);

  const closeTab = useCallback((pane: PaneId, pageId: string, options?: { viaShortcut?: boolean }) => {
    let outcome: { blockedByPin?: boolean; collapsedSplit?: boolean } = {};
    const next = applySpaceLayout(activeSpaceRef.current, (prev) => {
      const result = closeTabInLayout(prev, pane, pageId, options);
      outcome = {
        ...(result.blockedByPin ? { blockedByPin: true } : {}),
        ...(result.collapsedSplit ? { collapsedSplit: true } : {}),
      };
      return result.layout;
    });
    const activeAfter = activePageOfLayout(next);
    if (activeAfter) void document?.loadPages([activeAfter]).catch(() => undefined);
    return outcome;
  }, [activeSpaceRef, applySpaceLayout, document]);

  const closeOtherTabs = useCallback((pane: PaneId, keepPageId: string) => {
    applySpaceLayout(activeSpaceRef.current, (prev) => closeOtherTabsInLayout(prev, pane, keepPageId));
  }, [activeSpaceRef, applySpaceLayout]);

  const closeRightTabs = useCallback((pane: PaneId, fromPageId: string) => {
    applySpaceLayout(activeSpaceRef.current, (prev) => closeRightTabsInLayout(prev, pane, fromPageId));
  }, [activeSpaceRef, applySpaceLayout]);

  const moveTab = useCallback((fromPane: PaneId, pageId: string, toPane: PaneId, insertIndex?: number) => {
    applySpaceLayout(activeSpaceRef.current, (prev) => moveTabInLayout(prev, fromPane, pageId, toPane, insertIndex));
  }, [activeSpaceRef, applySpaceLayout]);

  const toggleSplit = useCallback((): { split: boolean; merged?: boolean } => {
    let merged = false;
    const next = applySpaceLayout(activeSpaceRef.current, (prev) => {
      const result = toggleSplitInLayout(prev);
      merged = Boolean(result.merged);
      return result.layout;
    });
    if (next.split && next.right.activePageId) void document?.loadPages([next.right.activePageId]).catch(() => undefined);
    return { split: next.split, ...(merged ? { merged: true } : {}) };
  }, [activeSpaceRef, applySpaceLayout, document]);

  const focusPane = useCallback((pane: PaneId) => {
    applySpaceLayout(activeSpaceRef.current, (prev) => focusPaneInLayout(prev, pane));
  }, [activeSpaceRef, applySpaceLayout]);

  const setSplitRatio = useCallback((ratio: number) => {
    applySpaceLayout(activeSpaceRef.current, (prev) => setSplitRatioInLayout(prev, ratio), false);
  }, [activeSpaceRef, applySpaceLayout]);

  return {
    activateTab, togglePinTab, closeTab, closeOtherTabs, closeRightTabs,
    moveTab, toggleSplit, focusPane, setSplitRatio,
  };
}

export function useWorkspaceTabs({
  store,
  document,
  platform,
  spaces,
  spacesRef,
  activeSpaceId,
  activeSpaceRef,
  autoLandPageId,
  selectedPageExists,
  loading,
  directoryLoading,
  directorySynced,
  core,
  setEmptySpaceId,
}: {
  store: WorkspaceStateStore;
  document: WorkspaceDocument | null;
  platform: PlatformClient | null;
  spaces: Record<string, SpaceSummary>;
  spacesRef: MutableRefObject<Record<string, SpaceSummary>>;
  activeSpaceId: string;
  activeSpaceRef: MutableRefObject<string>;
  autoLandPageId: string;
  selectedPageExists: boolean;
  loading: boolean;
  directoryLoading: boolean;
  directorySynced: boolean;
  core: WorkspaceTabCore;
  setEmptySpaceId: Dispatch<SetStateAction<string>>;
}) {
  const { selectedPageId, selectedRef, tabLayouts, tabLayoutsRef, graphFor, setGraphFor, applySpaceLayout } = core;
  const tabLayout = useMemo(
    () => tabLayouts.spaces[activeSpaceId] ?? emptySpaceTabLayout(selectedPageId),
    [activeSpaceId, selectedPageId, tabLayouts],
  );
  const graphOpen = graphFor !== null && graphFor === selectedPageId;

  useWorkspaceTabHealthSync({
    store, document, platform, spaces, spacesRef, activeSpaceId, activeSpaceRef,
    autoLandPageId, selectedPageExists, loading, directoryLoading, directorySynced,
    tabLayout, core, setEmptySpaceId,
  });

  const selectPage = useCallback((pageId: string, options?: { pane?: PaneId; mode?: OpenPageMode }) => {
    const pages = store.getState().pages;
    const currentLayout = tabLayoutsRef.current.spaces[activeSpaceRef.current];
    const inSplit = Boolean(currentLayout?.split);
    const keepCurrentSpace = Boolean((options?.pane && inSplit) || options?.mode === "split-right" || options?.mode === "new-tab");
    const targetSpaceId = !keepCurrentSpace && pages[pageId]
      ? navigationSpaceOf(pages, spacesRef.current, pageId)
      : activeSpaceRef.current;
    activeSpaceRef.current = targetSpaceId;
    setEmptySpaceId(targetSpaceId);
    if (pages[pageId]) void openWhenDocument(spaceOfPage(pages, pageId) ?? "personal", pageId).catch(() => undefined);
    if (pageId) void document?.loadPages([pageId]).catch(() => undefined);
    let pinProtected = false;
    if (!pageId) {
      applySpaceLayout(targetSpaceId, () => emptySpaceTabLayout());
    } else {
      applySpaceLayout(targetSpaceId, (prev) => {
        const result = openPageInLayout(prev, pageId, options);
        pinProtected = Boolean(result.pinProtected);
        return result.layout;
      });
    }
    if (pinProtected && typeof window !== "undefined") window.dispatchEvent(new CustomEvent("notes:tab-pin-protected"));
    setGraphFor(null);
    return pinProtected ? { pinProtected: true } : undefined;
  }, [activeSpaceRef, applySpaceLayout, document, setEmptySpaceId, setGraphFor, spacesRef, store, tabLayoutsRef]);

  const { navHistory, goBack, goForward } = usePaneNavHistory(tabLayout, store, core, activeSpaceRef, selectPage);
  const layoutActions = useTabLayoutActions(store, document, activeSpaceRef, core);
  const openInNewTab = useCallback((pageId: string, pane?: PaneId) => { selectPage(pageId, { pane, mode: "new-tab" }); }, [selectPage]);
  const openInRightSplit = useCallback((pageId: string) => { selectPage(pageId, { mode: "split-right" }); }, [selectPage]);

  const restoreSpaceLayout = useCallback((spaceId: string, fallbackPageId: string): string => {
    const saved = tabLayoutsRef.current.spaces[spaceId];
    const pages = store.getState().pages;
    const spaceLoaded = spaceId === "personal"
      || Object.values(pages).some((page) => navigationSpaceOf(pages, spacesRef.current, page.id) === spaceId);
    let nextLayout = saved && saved.left.tabs.length > 0
      ? (spaceLoaded
        ? pruneSpaceTabLayout(saved, (id) => Boolean(pages[id] && !isPurging(pages, id)), (id) => inTrash(pages, id))
        : saved)
      : emptySpaceTabLayout(fallbackPageId);
    if (nextLayout.left.tabs.length === 0 && fallbackPageId) nextLayout = emptySpaceTabLayout(fallbackPageId);
    activeSpaceRef.current = spaceId;
    setEmptySpaceId(spaceId);
    const applied = applySpaceLayout(spaceId, () => nextLayout);
    const toLoad = [applied.left.activePageId, applied.split ? applied.right.activePageId : ""].filter(Boolean);
    if (toLoad.length) void document?.loadPages(toLoad).catch(() => undefined);
    setGraphFor(null);
    return activePageOfLayout(applied);
  }, [activeSpaceRef, applySpaceLayout, document, setEmptySpaceId, setGraphFor, spacesRef, store, tabLayoutsRef]);

  const openGraph = useCallback(() => setGraphFor(selectedRef.current), [selectedRef, setGraphFor]);
  const closeGraph = useCallback(() => setGraphFor(null), [setGraphFor]);

  return {
    tabLayout, navHistory, graphOpen, selectPage, openInNewTab, openInRightSplit,
    goBack, goForward, restoreSpaceLayout, openGraph, closeGraph, ...layoutActions,
  };
}
