import { useCallback, useEffect, useRef, useState } from "react";
import { useUi } from "../../workspace/ui-context";
import { useWorkspace } from "../../workspace/workspace-context";
import {
  closeCollaborativePage,
  subscribeJoinRequests,
  subscribeJoinResolved,
} from "../../collaboration/client";
import { descendantPageIds } from "../../core/page-tree";
import { useFold } from "../../hooks/useFold";
import { PERSONAL } from "../../platform/records";
import { api } from "../account/api";
import { notifyPublicLinksChanged } from "./usePublicLinks";

export interface OwnerJoinRequest {
  id: string;
  shareId: string;
  pageId: string;
  pageTitle: string;
  pageIcon: string;
  requester: {
    id: string;
    handle: string;
    displayName: string;
    avatarUrl: string | null;
  };
  note: string;
  createdAt: string;
  expiresAt: string;
}

export interface JoinResolveResult {
  status: "approved" | "rejected";
  id: string;
  pageId: string;
  spaceId?: string;
  role?: "editor" | "viewer";
  promoted?: boolean;
}

const EMPTY_LIST: OwnerJoinRequest[] = [];

let storeUserId = "";
let storeItems: OwnerJoinRequest[] = [];
let storeLoading = false;
let watchCount = 0;
let stopSocket: (() => void) | null = null;
let stopFocus: (() => void) | null = null;
let fetchSeq = 0;
const storeListeners = new Set<() => void>();

function emitStore(): void {
  for (const listener of [...storeListeners]) listener();
}

async function fetchJoinRequests(expectedUserId: string): Promise<void> {
  if (!expectedUserId) return;
  const seq = ++fetchSeq;
  storeLoading = true;
  emitStore();
  try {
    const list = await api<OwnerJoinRequest[]>("/api/shares/join-requests");
    if (seq !== fetchSeq || storeUserId !== expectedUserId) return;
    storeItems = list;
  } catch {
    /* Keep the previous list when a transient network/session check fails. */
  } finally {
    if (seq === fetchSeq) {
      storeLoading = false;
      emitStore();
    }
  }
}

function acquireWatch(userId: string): () => void {
  if (storeUserId !== userId) {
    storeUserId = userId;
    storeItems = [];
    storeLoading = false;
    fetchSeq += 1;
    stopSocket?.();
    stopSocket = null;
    stopFocus?.();
    stopFocus = null;
  }
  watchCount += 1;
  if (!stopSocket && userId) {
    void fetchJoinRequests(userId);
    stopSocket = subscribeJoinRequests((pending) => {
      if (storeUserId !== userId) return;
      storeItems = pending as OwnerJoinRequest[];
      storeLoading = false;
      emitStore();
    });
    const onFocus = () => {
      if (storeUserId === userId) void fetchJoinRequests(userId);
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

/** Reactive pending join-request list for the signed-in owner workspace.
 *  Strictly disabled in PublicWorkspaceHost (`!shareToken && userId`) so
 *  anonymous readers never trigger authenticated requests. */
export function useJoinRequests(enabled = true) {
  const {
    platform,
    shareToken,
    document: workspaceDocument,
    refreshSpaces,
    selectedPageId,
  } = useWorkspace();
  const userId = !shareToken ? (platform?.bootstrap.user.id ?? "") : "";
  const active = Boolean(enabled && userId);
  const [, setTick] = useState(0);

  useEffect(() => {
    if (!active) return;
    const listener = () => setTick((tick) => tick + 1);
    storeListeners.add(listener);
    const releaseWatch = acquireWatch(userId);
    return () => {
      storeListeners.delete(listener);
      releaseWatch();
    };
  }, [active, userId]);

  const refresh = useCallback(async () => {
    if (!active) return;
    await fetchJoinRequests(userId);
  }, [active, userId]);

  const resolve = useCallback(async (
    requestId: string,
    decision: "approve" | "reject",
    role: "editor" | "viewer" = "editor",
  ): Promise<JoinResolveResult> => {
    if (decision === "approve" && workspaceDocument) {
      await workspaceDocument.flush();
    }
    const result = await api<JoinResolveResult>(
      `/api/shares/join-requests/${encodeURIComponent(requestId)}/resolve`,
      { method: "POST", body: JSON.stringify({ decision, role }) },
    );
    storeItems = storeItems.filter((item) => item.id !== requestId);
    emitStore();

    if (decision === "approve" && workspaceDocument) {
      if (result.promoted) {
        const moved = [result.pageId, ...descendantPageIds(workspaceDocument.state.pages, result.pageId)];
        for (const id of moved) closeCollaborativePage(PERSONAL, id, { consume: false });
        await refreshSpaces();
        await Promise.all([
          workspaceDocument.refreshScope(PERSONAL),
          ...(result.spaceId ? [workspaceDocument.refreshScope(result.spaceId)] : []),
        ]);
        const openTarget = selectedPageId && moved.includes(selectedPageId) ? selectedPageId : result.pageId;
        await workspaceDocument.loadPages([openTarget]);
        notifyPublicLinksChanged();
      } else {
        await refreshSpaces();
      }
    }

    if (userId) void fetchJoinRequests(userId);
    return result;
  }, [refreshSpaces, selectedPageId, userId, workspaceDocument]);

  return {
    items: active ? storeItems : EMPTY_LIST,
    loading: active ? storeLoading : false,
    refresh,
    resolve,
  };
}

/** Workspace-level WebSocket listener for incoming join requests (owner) and
 *  resolution pushes (requester). Mounted once inside `App`. */
export function useJoinRequestNotifications(): void {
  const {
    platform,
    shareToken,
    activeSpace,
    switchSpace,
    setPreference,
    refreshSpaces,
    openLocatedPage,
    closeGraph,
  } = useWorkspace();
  const { toast, setDrawerOpen, setAdminOpen } = useUi();
  const mobile = useFold();

  const userId = !shareToken ? (platform?.bootstrap.user.id ?? "") : "";
  useJoinRequests(Boolean(userId));

  const seenCreatedRef = useRef(new Set<string>());
  const latestRef = useRef({
    activeSpace,
    switchSpace,
    setPreference,
    refreshSpaces,
    openLocatedPage,
    closeGraph,
    toast,
    setDrawerOpen,
    setAdminOpen,
    mobile,
  });
  latestRef.current = {
    activeSpace,
    switchSpace,
    setPreference,
    refreshSpaces,
    openLocatedPage,
    closeGraph,
    toast,
    setDrawerOpen,
    setAdminOpen,
    mobile,
  };

  useEffect(() => {
    if (!userId) return;
    seenCreatedRef.current.clear();
    const stopOwner = subscribeJoinRequests((_pending, event) => {
      if (event?.kind !== "created" || !event.request) return;
      const req = event.request as OwnerJoinRequest;
      if (!req.id || seenCreatedRef.current.has(req.id)) return;
      seenCreatedRef.current.add(req.id);
      const {
        toast: showToast,
        setAdminOpen: toggleAdmin,
        closeGraph: exitGraph,
        activeSpace: currentSpace,
        switchSpace: toSpace,
        setPreference: savePref,
        setDrawerOpen: toggleDrawer,
        mobile: isMobile,
      } = latestRef.current;
      showToast(`${req.requester.displayName} 申请加入共建《${req.pageTitle}》`, "info", {
        action: {
          label: "去处理",
          onClick: () => {
            toggleAdmin(false);
            exitGraph();
            if (currentSpace?.knowledgeBase) toSpace("personal");
            savePref("sidebar_view", "shared");
            if (isMobile) toggleDrawer(true);
          },
        },
      });
    });

    const stopRequester = subscribeJoinResolved((detail) => {
      const {
        toast: showToast,
        refreshSpaces: reloadSpaces,
        setAdminOpen: toggleAdmin,
        closeGraph: exitGraph,
        activeSpace: currentSpace,
        switchSpace: toSpace,
        setPreference: savePref,
        openLocatedPage: openPage,
        setDrawerOpen: toggleDrawer,
      } = latestRef.current;

      if (detail.decision === "approve") {
        const synced = reloadSpaces().catch(() => undefined);
        showToast(`已批准加入《${detail.pageTitle}》`, "success", {
          action: {
            label: "打开页面",
            onClick: () => {
              toggleAdmin(false);
              exitGraph();
              if (currentSpace?.knowledgeBase) toSpace("personal");
              savePref("sidebar_view", "files");
              toggleDrawer(false);
              void synced.then(() => openPage(detail.pageId));
            },
          },
        });
      } else {
        showToast(`加入《${detail.pageTitle}》的申请未通过`, "info");
      }
    });

    return () => {
      stopOwner();
      stopRequester();
    };
  }, [userId]);
}
