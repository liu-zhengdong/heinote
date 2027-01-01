import { useEffect, useRef } from "react";
import { dismissTopLayer } from "../hooks/layer-stack";
import {
  isAndroidApp,
  materializeAndroidShare,
  setAndroidBackHandler,
  subscribeAndroidEvents,
} from "../platform/android-bridge";
import { getActiveEditSurface } from "../workspace/edit-surface";
import { useUi } from "./ui-context";
import { useWorkspace } from "./workspace-context";

/** Wires Android WebView native back gesture and system share events into the workspace. */
export function useAndroidShell(): void {
  const { activeSpace, switchSpace, setPreference, graphOpen, closeGraph } = useWorkspace();
  const {
    drawerOpen,
    setDrawerOpen,
    chatOpen,
    setChatOpen,
    historyOpen,
    setHistoryOpen,
    adminOpen,
    setAdminOpen,
    closeAdmin,
    selectImport,
    setPendingMemoShare,
    focusMemoComposer,
  } = useUi();

  const stateRef = useRef({
    activeSpace,
    switchSpace,
    setPreference,
    graphOpen,
    closeGraph,
    drawerOpen,
    setDrawerOpen,
    chatOpen,
    setChatOpen,
    historyOpen,
    setHistoryOpen,
    adminOpen,
    setAdminOpen,
    closeAdmin,
    selectImport,
    setPendingMemoShare,
    focusMemoComposer,
  });
  stateRef.current = {
    activeSpace,
    switchSpace,
    setPreference,
    graphOpen,
    closeGraph,
    drawerOpen,
    setDrawerOpen,
    chatOpen,
    setChatOpen,
    historyOpen,
    setHistoryOpen,
    adminOpen,
    setAdminOpen,
    closeAdmin,
    selectImport,
    setPendingMemoShare,
    focusMemoComposer,
  };

  useEffect(() => {
    if (!isAndroidApp()) return;
    const unsubBack = setAndroidBackHandler(() => {
      const surface = getActiveEditSurface();
      if (surface && !surface.subOverlayOpen) {
        if (dismissTopLayer("capture")) return true;
        surface.done();
        return true;
      }
      if (dismissTopLayer()) return true;
      const s = stateRef.current;
      if (s.drawerOpen) { s.setDrawerOpen(false); return true; }
      if (s.chatOpen) { s.setChatOpen(false); return true; }
      if (s.historyOpen) { s.setHistoryOpen(false); return true; }
      if (s.adminOpen) { s.closeAdmin(); return true; }
      if (s.graphOpen) { s.closeGraph(); return true; }
      return false;
    });
    const unsubEvents = subscribeAndroidEvents((ev) => {
      if (ev.type !== "share") return;
      const payload = materializeAndroidShare(ev);
      if (!payload) return;
      const s = stateRef.current;
      s.setAdminOpen(false);
      s.closeGraph();
      s.selectImport(null);
      if (s.activeSpace?.knowledgeBase) s.switchSpace("personal");
      s.setPreference("sidebar_view", "memos");
      s.setPendingMemoShare(payload);
      s.focusMemoComposer();
    });
    return () => {
      unsubBack();
      unsubEvents();
    };
  }, []);
}
