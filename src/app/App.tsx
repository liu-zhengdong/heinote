import { CircleAlert, NotebookPen } from "lucide-react";
import { lazy, Suspense, useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { DesktopTrayStrip } from "../components/DesktopWindowControls";
import { useLayer } from "../hooks/layer-stack";
import { clampSplitRatio, SPLIT_PANE_MIN, type PaneId } from "../core/tab-layout";
import { SIDEBAR_RAIL_WIDTH } from "../core/workspace-state";
import { subscribeAuthRequests } from "../collaboration/client";
import { useSession } from "../features/account/AuthGate";
import { useChatNotifications } from "../features/chat/usePageChat";
import { SidePeek, usePeekLayout } from "../features/database/SidePeek";
import { useLocalFilesState } from "../features/editor/local-files/local-files-store";
import { useJoinRequestNotifications } from "../features/share/useJoinRequests";
import { Sidebar } from "../features/sidebar/Sidebar";
import { useFold } from "../hooks/useFold";
import { useVisualViewport } from "../hooks/useVisualViewport";
import { useClaimDesktopChrome, useDesktopShell } from "../platform/desktop-shell";
import { AppOverlays, WorkspaceChatHost } from "./AppOverlays";
import { getActiveEditSurface } from "../workspace/edit-surface";
import { useUi } from "./ui-context";
import { useAndroidShell } from "./useAndroidShell";
import { useAppPanels } from "./useAppPanels";
import { useAppRouting } from "./useAppRouting";
import { useAppShortcuts } from "./useAppShortcuts";
import { useWorkspace } from "./workspace-context";
import { WorkspacePane } from "./WorkspacePane";

/* Personal workspace feeds are loaded the first time they are opened. */
const MemoStream = lazy(() => import("../features/memos/MemoStream").then((module) => ({ default: module.MemoStream })));
const TodoWorkspace = lazy(() => import("../features/todos/TodoWorkspace").then((module) => ({ default: module.TodoWorkspace })));
const LocalFileWorkspace = lazy(() => import("../features/editor/local-files/LocalFileWorkspace").then((module) => ({ default: module.LocalFileWorkspace })));

export function App() {
  const {
    selectedPageId, tabLayout, loading, error, preferences, activeSpace, openLocatedPage, setSplitRatio, setPreference, graphOpen,
  } = useWorkspace();
  const { user, githubOutcome, clearGithubOutcome } = useSession();
  const {
    toast, adminOpen, chatOpen, setChatOpen, accountSettingsOpen, openAccountSettings,
  } = useUi();

  useJoinRequestNotifications();
  useChatNotifications();
  useAppRouting();
  const {
    selectedImportJob,
    historyUsed,
    chatUsed,
    canDockChatWidth,
    historyPreview,
    setHistoryPreview,
    closeHistory,
    toggleHistoryPanel,
    handlePeekHistory,
    peekOpen,
  } = useAppPanels();

  useEffect(() => {
    if (!user || !githubOutcome) return;
    openAccountSettings(githubOutcome);
    clearGithubOutcome();
  }, [clearGithubOutcome, githubOutcome, openAccountSettings, user]);

  const seenAgentAuthIdsRef = useRef<Set<string>>(new Set());
  const accountSettingsOpenRef = useRef(accountSettingsOpen);
  accountSettingsOpenRef.current = accountSettingsOpen;
  useEffect(() => {
    if (!user) return;
    seenAgentAuthIdsRef.current.clear();
    return subscribeAuthRequests((pending) => {
      const items = Array.isArray(pending)
        ? pending.filter((entry): entry is { id: string; name: string } => Boolean(entry && typeof entry === "object" && typeof (entry as { id?: unknown }).id === "string"))
        : [];
      const fresh = items.filter((entry) => !seenAgentAuthIdsRef.current.has(entry.id));
      for (const entry of items) seenAgentAuthIdsRef.current.add(entry.id);
      if (fresh.length > 0 && !accountSettingsOpenRef.current) {
        const latest = fresh[fresh.length - 1];
        toast(`「${latest.name || "Agent"}」请求接入小黑笔记`, "info", {
          action: {
            label: "去批准",
            onClick: () => openAccountSettings(null, "tokens"),
          },
        });
      }
    });
  }, [openAccountSettings, toast, user]);

  const mobile = useFold();
  const { keyboardOpen } = useVisualViewport(mobile);
  const previousKeyboardOpen = useRef(false);
  useEffect(() => {
    const wasOpen = previousKeyboardOpen.current;
    previousKeyboardOpen.current = keyboardOpen;
    if (!mobile || !wasOpen || keyboardOpen) return;
    // Wait briefly so transient viewport bounces during IME animation or block focus handoff do not blur the editor.
    const timer = window.setTimeout(() => {
      const current = getActiveEditSurface();
      if (current && !current.subOverlayOpen) current.done();
    }, 120);
    return () => window.clearTimeout(timer);
  }, [keyboardOpen, mobile]);

  /* Same sum the Sidebar does. The shell only needs it for the width of the
     first track; on mobile there is no rail track at all. */
  const railed = !mobile && preferences.sidebar_collapsed;

  /* The side peek is laid out by the shell: docked beside the page when the
     page pane holds both, over it when it does not. */
  const [shell, setShell] = useState<HTMLDivElement | null>(null);
  const paneLeft = mobile ? 0 : (railed ? SIDEBAR_RAIL_WIDTH : SIDEBAR_RAIL_WIDTH + preferences.sidebar_width) + 8;
  const peek = usePeekLayout(shell, paneLeft);

  const [deleteTargetId, setDeleteTargetId] = useState<string | null>(null);
  const clearDeleteTarget = useCallback(() => setDeleteTargetId(null), []);
  const [splittingRatio, setSplittingRatio] = useState<number | null>(null);
  const mainContainerRef = useRef<HTMLDivElement | null>(null);
  const liveSplitRatio = splittingRatio ?? tabLayout.splitRatio;

  const startSplitResize = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const container = mainContainerRef.current;
    if (!container) return;
    event.preventDefault();
    const rect = container.getBoundingClientRect();
    let next = liveSplitRatio;
    const seam = event.currentTarget;
    seam.classList.add("is-dragging");
    const onMove = (move: PointerEvent) => {
      const width = Math.max(rect.width, 1);
      const minRatio = Math.min(0.45, SPLIT_PANE_MIN / width);
      const raw = (move.clientX - rect.left) / width;
      next = clampSplitRatio(Math.min(1 - minRatio, Math.max(minRatio, raw)));
      setSplittingRatio(next);
    };
    const onUp = () => {
      seam.classList.remove("is-dragging");
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      setSplittingRatio(null);
      setSplitRatio(next);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  }, [liveSplitRatio, setSplitRatio]);

  const localFiles = useLocalFilesState();
  const inMemos = !activeSpace?.knowledgeBase && preferences.sidebar_view === "memos" && !graphOpen && !adminOpen;
  const inTodos = !activeSpace?.knowledgeBase && preferences.sidebar_view === "todos" && !graphOpen && !adminOpen;
  const inLocalFiles = !activeSpace?.knowledgeBase && !activeSpace?.remote && localFiles.managed && preferences.sidebar_view === "local" && !graphOpen && !adminOpen;
  const inPersonalFeed = inMemos || inTodos || inLocalFiles;
  const desktopShell = useDesktopShell();
  const desktopFeedShell = !mobile && inPersonalFeed && desktopShell.active && !(desktopShell.platform === "darwin" && desktopShell.fullscreen);
  useClaimDesktopChrome(!mobile && !loading && !error);
  useAppShortcuts({ mobile, inPersonalFeed });

  const canFitSplit = !mobile && (peek.pane === 0 || peek.pane >= SPLIT_PANE_MIN * 2 + 8);
  const splitVisible = !mobile && !inPersonalFeed && tabLayout.split && canFitSplit;
  const activePaneId: PaneId = tabLayout.split ? tabLayout.activePane : "left";
  const peekDocked = !mobile && !adminOpen && peekOpen && peek.docked && !splitVisible;
  const chatDocked = chatUsed && Boolean(selectedPageId) && !mobile && !adminOpen && !splitVisible && !inPersonalFeed && canDockChatWidth && !peekDocked;

  const [fullscreenPane, setFullscreenPane] = useState<PaneId | null>(null);
  const exitPaneFullscreen = useCallback(() => {
    setFullscreenPane(null);
    if (typeof document !== "undefined" && document.fullscreenElement) {
      void document.exitFullscreen().catch(() => undefined);
    }
  }, []);
  const togglePaneFullscreen = useCallback((pane: PaneId) => {
    setFullscreenPane((current) => {
      if (current === pane) {
        if (typeof document !== "undefined" && document.fullscreenElement) {
          void document.exitFullscreen().catch(() => undefined);
        }
        return null;
      }
      return pane;
    });
  }, []);
  useEffect(() => {
    if (mobile || inPersonalFeed || adminOpen) {
      exitPaneFullscreen();
      return;
    }
    if (fullscreenPane === "right" && !splitVisible) {
      setFullscreenPane(tabLayout.left.activePageId ? "left" : null);
    }
  }, [adminOpen, exitPaneFullscreen, fullscreenPane, inPersonalFeed, mobile, splitVisible, tabLayout.left.activePageId]);

  useAndroidShell();
  useLayer(Boolean(fullscreenPane), exitPaneFullscreen, { phase: "bubble" });

  if (loading) {
    return (
      <div className="state-screen state-screen--loading" role="status" aria-label="正在打开小黑笔记">
        <span className="state-screen__mark"><NotebookPen size={20} /></span>
        <p>正在打开小黑笔记…</p>
      </div>
    );
  }

  if (error) {
    return (
      <main className="state-screen">
        <span className="state-screen__mark state-screen__mark--danger"><CircleAlert size={20} /></span>
        <h1>小黑笔记无法打开</h1>
        <p>{error}</p>
        <button type="button" className="btn btn--primary" onClick={() => window.location.reload()}>Try again</button>
      </main>
    );
  }

  const dockedSidePeek = peekDocked ? (
    <SidePeek
      docked
      width={peek.width}
      pane={peek.pane}
      onResize={peek.resize}
      onHistory={handlePeekHistory}
    />
  ) : null;

  return (
    <div
      ref={setShell}
      className={`app-shell ${mobile ? "app-shell--mobile" : ""} ${railed ? "app-shell--railed" : ""} ${!mobile && adminOpen ? "app-shell--admin" : ""} ${fullscreenPane ? "app-shell--fullscreen" : ""}`}
      style={{ ["--sidebar-w" as string]: `${preferences.sidebar_width}px`, ["--peek-w" as string]: `${peek.width}px` }}
    >
      <Sidebar />
      <div
        ref={mainContainerRef}
        className={`app-main ${!mobile && !inPersonalFeed ? "app-main--tabbed" : ""} ${!mobile && inPersonalFeed ? (desktopFeedShell ? "app-main--desktop-feed" : "app-main--feed") : ""}`}
      >
        {inPersonalFeed ? (() => {
          const feedContent = (
            <>
              <div className="pane-island__body">
                <Suspense fallback={<div className="page-loading" aria-busy="true"><span className="page-loading__line" /><span className="page-loading__line" /><span className="page-loading__line" /></div>}>
                  {inMemos ? <MemoStream /> : inLocalFiles ? (
                    <LocalFileWorkspace toast={toast} onOpenImportedPage={async (pageId) => { setPreference("sidebar_view", "files"); await openLocatedPage(pageId); }} />
                  ) : <TodoWorkspace />}
                </Suspense>
              </div>
              {dockedSidePeek}
            </>
          );
          return desktopFeedShell ? (
            <>
              <DesktopTrayStrip />
              <div className="pane-island">{feedContent}</div>
            </>
          ) : feedContent;
        })() : splitVisible ? (
          <>
            <WorkspacePane
              paneId="left"
              paneState={tabLayout.left}
              mobile={false}
              splitActive
              showWindowControls={false}
              isFocused={tabLayout.activePane === "left"}
              fullscreen={fullscreenPane === "left"}
              onToggleFullscreen={() => togglePaneFullscreen("left")}
              showSaveStatus={tabLayout.activePane === "left"}
              historyPreview={historyPreview}
              selectedImportJob={selectedImportJob}
              style={{ flex: `${liveSplitRatio} 1 0%` }}
              onHistory={toggleHistoryPanel}
              onConfirmPermanentDelete={setDeleteTargetId}
            />
            <div
              className="split-seam"
              role="separator"
              aria-label="调整左右分屏宽度"
              aria-orientation="vertical"
              onPointerDown={startSplitResize}
            />
            <WorkspacePane
              paneId="right"
              paneState={tabLayout.right}
              mobile={false}
              splitActive
              showWindowControls
              isFocused={tabLayout.activePane === "right"}
              fullscreen={fullscreenPane === "right"}
              onToggleFullscreen={() => togglePaneFullscreen("right")}
              showSaveStatus={tabLayout.activePane === "right"}
              historyPreview={historyPreview}
              selectedImportJob={selectedImportJob}
              style={{ flex: `${1 - liveSplitRatio} 1 0%` }}
              onHistory={toggleHistoryPanel}
              onConfirmPermanentDelete={setDeleteTargetId}
            />
          </>
        ) : (
          <WorkspacePane
            paneId={activePaneId}
            paneState={tabLayout.split ? tabLayout[tabLayout.activePane] : tabLayout.left}
            mobile={mobile}
            splitActive={tabLayout.split}
            showWindowControls
            isFocused
            fullscreen={!mobile && fullscreenPane === activePaneId}
            onToggleFullscreen={mobile ? undefined : () => togglePaneFullscreen(activePaneId)}
            showSaveStatus
            historyPreview={historyPreview}
            selectedImportJob={selectedImportJob}
            style={{ flex: "1 1 0%" }}
            sidePanel={dockedSidePeek ?? (chatDocked && selectedPageId ? (
              <Suspense fallback={null}>
                <WorkspaceChatHost
                  pageId={selectedPageId}
                  open={chatOpen}
                  docked
                  onClose={() => setChatOpen(false)}
                />
              </Suspense>
            ) : undefined)}
            onHistory={toggleHistoryPanel}
            onConfirmPermanentDelete={setDeleteTargetId}
          />
        )}
      </div>

      <AppOverlays
        mobile={mobile}
        peekDocked={peekDocked}
        peekWidth={peek.width}
        peekPane={peek.pane}
        onPeekResize={peek.resize}
        onPeekHistory={handlePeekHistory}
        historyUsed={historyUsed}
        onCloseHistory={closeHistory}
        onHistoryPreview={setHistoryPreview}
        chatUsed={chatUsed}
        chatDocked={chatDocked}
        deleteTargetId={deleteTargetId}
        onClearDeleteTarget={clearDeleteTarget}
      />
    </div>
  );
}
