import { useCallback, useEffect, useRef, useState } from "react";
import { inTrash } from "../core/page-tree";
import type { NotePage } from "../core/types";
import { useUi } from "./ui-context";
import { useWorkspace } from "./workspace-context";
import { useWorkspaceState } from "../workspace/workspace-store";

function useCanDockChatWidth(): boolean {
  const [canDockChatWidth, setCanDockChatWidth] = useState(
    () => typeof window === "undefined" || window.innerWidth >= 860,
  );
  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const mq = window.matchMedia("(min-width: 860px)");
    const sync = () => setCanDockChatWidth(mq.matches);
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);
  return canDockChatWidth;
}

/** Coordinates side panels (History, Chat, SidePeek) and import-progress selection
 *  across page navigation, graph switches, and viewport width changes. */
export function useAppPanels() {
  const { selectedPageId, selectPage, graphOpen } = useWorkspace();
  const {
    setDrawerOpen, peekPageId, closePeek, historyOpen, setHistoryOpen, chatOpen, importJobs, selectedImportId, selectImport,
  } = useUi();

  const selectedImportJob = selectedImportId ? (importJobs.find((job) => job.id === selectedImportId) ?? null) : null;
  /* Opened once, the panel stays mounted so it can slide out as it closes. */
  const [historyUsed, setHistoryUsed] = useState(false);
  const [chatUsed, setChatUsed] = useState(false);
  useEffect(() => {
    if (historyOpen) setHistoryUsed(true);
    if (chatOpen) setChatUsed(true);
  }, [chatOpen, historyOpen]);

  const canDockChatWidth = useCanDockChatWidth();
  const [historyPreview, setHistoryPreview] = useState<NotePage | null>(null);
  const closeHistory = useCallback(() => {
    setHistoryOpen(false);
    setHistoryPreview(null);
  }, [setHistoryOpen]);

  // Gone or trashed, the peek closes.
  const peekOpen = useWorkspaceState((state) => {
    const peeked = peekPageId ? state.pages[peekPageId] : undefined;
    return Boolean(peeked && !inTrash(state.pages, peeked.id));
  });

  const prevPageIdRef = useRef(selectedPageId);
  /* A peeked row's history belongs to the row as a page: selecting it lets
     the page-change cleanup below open history instead of racing to close it. */
  const historyForRef = useRef<string | null>(null);

  useEffect(() => {
    if (prevPageIdRef.current !== selectedPageId) {
      prevPageIdRef.current = selectedPageId;
      selectImport(null);
    }
    if (historyForRef.current === selectedPageId) {
      historyForRef.current = null;
      setHistoryOpen(true);
      setHistoryUsed(true);
    } else {
      closeHistory();
    }
    if (selectedPageId) setDrawerOpen(false);
    closePeek();
  }, [closeHistory, closePeek, selectImport, selectedPageId, setDrawerOpen, setHistoryOpen]);

  useEffect(() => {
    if (!graphOpen) return;
    selectImport(null);
    closeHistory();
  }, [closeHistory, graphOpen, selectImport]);

  useEffect(() => {
    if (peekPageId && !peekOpen) closePeek();
  }, [closePeek, peekOpen, peekPageId]);

  const toggleHistoryPanel = useCallback(() => {
    if (historyOpen) {
      closeHistory();
      return;
    }
    closePeek();
    setHistoryOpen(true);
    setHistoryUsed(true);
  }, [closeHistory, closePeek, historyOpen, setHistoryOpen]);

  const handlePeekHistory = useCallback(() => {
    if (!peekPageId) return;
    if (peekPageId !== selectedPageId) {
      historyForRef.current = peekPageId;
      selectPage(peekPageId);
    } else {
      closePeek();
      setHistoryOpen(true);
      setHistoryUsed(true);
    }
  }, [closePeek, peekPageId, selectPage, selectedPageId, setHistoryOpen]);

  return {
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
  };
}
