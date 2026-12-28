import { useEffect } from "react";
import { imeComposing, isApplePlatform } from "../core/keyboard";
import type { SpaceTabLayout, TabItem } from "../core/tab-layout";
import {
  getLocalFilesState,
  saveLocalFile,
} from "../features/editor/local-files/local-files-store";
import { useUi } from "./ui-context";
import { useWorkspace } from "./workspace-context";

export interface HistoryNavKeyLike {
  key: string;
  code: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  defaultPrevented: boolean;
  isComposing?: boolean;
  keyCode?: number;
}

/** Returns the tab to close for ⌘/Ctrl+W when the app should intercept the
 *  browser close shortcut (split active, multiple tabs, or active tab pinned). */
export function getShortcutCloseTabTarget(tabLayout: SpaceTabLayout): TabItem | null {
  const activePaneState = tabLayout[tabLayout.activePane];
  const activeTab = activePaneState.tabs.find((tab) => tab.pageId === activePaneState.activePageId);
  if (!activeTab) return null;
  const shouldHandleInApp = Boolean(
    tabLayout.split
    || activePaneState.tabs.length > 1
    || activeTab.pinned,
  );
  return shouldHandleInApp ? activeTab : null;
}

/** Resolves platform-specific Back/Forward history navigation shortcuts:
 *  - macOS: ⌘[ / ⌘] (leaves Option+←/→ free for word cursor navigation)
 *  - Windows/Linux: Alt+← / Alt+→ (and Ctrl+[ / Ctrl+]). */
export function resolveHistoryNavDirection(
  event: HistoryNavKeyLike,
  apple: boolean,
): "back" | "forward" | null {
  if (imeComposing(event) || event.defaultPrevented || event.shiftKey) return null;
  const bracketBack = event.code === "BracketLeft" || event.key === "[";
  const bracketForward = event.code === "BracketRight" || event.key === "]";
  if (apple) {
    if (!event.metaKey || event.ctrlKey || event.altKey) return null;
    if (bracketBack) return "back";
    if (bracketForward) return "forward";
    return null;
  }
  const altArrow = event.altKey && !event.metaKey && !event.ctrlKey;
  const ctrlBracket = event.ctrlKey && !event.metaKey && !event.altKey;
  if ((altArrow && event.key === "ArrowLeft") || (ctrlBracket && bracketBack)) return "back";
  if ((altArrow && event.key === "ArrowRight") || (ctrlBracket && bracketForward)) return "forward";
  return null;
}

function useHistoryNavigationShortcuts(
  enabled: boolean,
  goBack: () => boolean,
  goForward: () => boolean,
): void {
  useEffect(() => {
    if (!enabled) return;
    const apple = isApplePlatform();
    const onKeyDown = (event: KeyboardEvent) => {
      const direction = resolveHistoryNavDirection(event, apple);
      if (direction === "back") {
        event.preventDefault();
        goBack();
      } else if (direction === "forward") {
        event.preventDefault();
        goForward();
      }
    };
    const onMouseDown = (event: MouseEvent) => {
      if (event.button === 3 || event.button === 4) event.preventDefault();
    };
    const onMouseUp = (event: MouseEvent) => {
      if (event.button === 3) {
        event.preventDefault();
        goBack();
      } else if (event.button === 4) {
        event.preventDefault();
        goForward();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("mousedown", onMouseDown);
    window.addEventListener("mouseup", onMouseUp);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("mouseup", onMouseUp);
    };
  }, [enabled, goBack, goForward]);
}

/** Binds workspace-level keyboard shortcuts, tab pin protection toasts, and
 *  per-pane Back/Forward keyboard & mouse side-button navigation. */
export function useAppShortcuts({
  mobile,
  inPersonalFeed,
}: {
  mobile: boolean;
  inPersonalFeed: boolean;
}): void {
  const {
    tabLayout, preferences, createPage, goBack, goForward, closeTab, setPreference, saveNow,
  } = useWorkspace();
  const {
    quickFindOpen, setQuickFindOpen, drawerOpen, setDrawerOpen, sharePageId, shareImagePageId, toast, adminOpen, accountSettingsOpen,
  } = useUi();

  /* Workspace-level shortcuts: ⌘S saves (even mid-IME), ⌘K opens Quick Find,
     ⌘\ toggles sidebar/drawer, ⌘⇧N creates a page, ⌘W closes tabs in-app. */
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey)) return;
      const key = event.key.toLowerCase();
      if (key === "s") {
        event.preventDefault();
        if (preferences.sidebar_view === "local" && getLocalFilesState().managed) {
          const activeLocalId = getLocalFilesState().selectedId;
          if (activeLocalId) {
            void saveLocalFile(activeLocalId).then((res) => toast(res.ok ? "已保存到原文件" : res.error, res.ok ? "success" : res.conflict ? "info" : "error"));
          }
          return;
        }
        void saveNow().then((status) => {
          if (status === "saved") toast("已保存", "success");
          else if (status === "refused") toast("部分更改未能保存，已保留为草稿", "error");
          else toast("尚未全部保存，联网后会自动完成", "info");
        });
        return;
      }
      if (imeComposing(event)) return;
      if (key === "k" && !event.shiftKey) {
        if (event.defaultPrevented) return;
        event.preventDefault();
        setQuickFindOpen(true);
        return;
      }
      if (key === "\\" || event.code === "Backslash") {
        event.preventDefault();
        if (mobile) setDrawerOpen(!drawerOpen);
        else setPreference("sidebar_collapsed", !preferences.sidebar_collapsed);
        return;
      }
      if (key === "n" && event.shiftKey) {
        event.preventDefault();
        createPage(null, "document");
        return;
      }
      if (key === "w" && !event.shiftKey && !mobile) {
        const activeTab = getShortcutCloseTabTarget(tabLayout);
        if (!activeTab) return;
        event.preventDefault();
        const result = closeTab(tabLayout.activePane, activeTab.pageId, { viaShortcut: true });
        if (result.blockedByPin) toast("已钉住页签受保护，请先取消钉住再关闭", "info");
        else if (result.collapsedSplit) toast("分屏已合并为单栏", "info");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [closeTab, createPage, drawerOpen, mobile, preferences.sidebar_collapsed, preferences.sidebar_view, saveNow, setDrawerOpen, setPreference, setQuickFindOpen, tabLayout, toast]);

  useEffect(() => {
    const onPinProtected = () => {
      toast("当前页签已钉住，已在新页签打开", "info");
    };
    window.addEventListener("notes:tab-pin-protected", onPinProtected);
    return () => window.removeEventListener("notes:tab-pin-protected", onPinProtected);
  }, [toast]);

  const canNavigateHistory = !mobile && !inPersonalFeed && !quickFindOpen && !adminOpen && !accountSettingsOpen && !sharePageId && !shareImagePageId;
  useHistoryNavigationShortcuts(canNavigateHistory, goBack, goForward);
}
