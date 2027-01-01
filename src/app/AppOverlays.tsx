import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import { DelegatedTooltip } from "../components/Tooltip";
import { pageName } from "../core/block-tree";
import { descendantCount, isPurging, pageAncestry } from "../core/page-tree";
import type { NotePage } from "../core/types";
import { useSession } from "../features/account/AuthGate";
import { SidePeek } from "../features/database/SidePeek";
import { MobileEditBar } from "../features/editor/MobileEditBar";
import { MobileDock } from "../features/mobile/MobileDock";
import { QuickFind } from "../features/quickfind/QuickFind";
import { DeletePageConfirm } from "../features/sidebar/TrashView";
import { useUi } from "./ui-context";
import { useWorkspace } from "./workspace-context";
import { usePage, useWorkspaceState } from "../workspace/workspace-store";

/* Sharing, page history, chat, settings and the admin console are loaded the
   first time they are opened. */
const AccountSettings = lazy(() => import("../features/account/AccountSettings").then((module) => ({ default: module.AccountSettings })));
const ShareDialog = lazy(() => import("../features/share/ShareDialog").then((module) => ({ default: module.ShareDialog })));
const ShareImageDialog = lazy(() => import("../features/export/ShareImageDialog").then((module) => ({ default: module.ShareImageDialog })));
const HistoryPanel = lazy(() => import("../features/history/HistoryPanel").then((module) => ({ default: module.HistoryPanel })));
export const WorkspaceChatHost = lazy(() => import("../features/chat/WorkspaceChatHost").then((module) => ({ default: module.WorkspaceChatHost })));
const AdminConsole = lazy(() => import("../features/admin/AdminConsole").then((module) => ({ default: module.AdminConsole })));

export interface AppOverlaysProps {
  mobile: boolean;
  peekDocked: boolean;
  peekWidth: number;
  peekPane: number;
  onPeekResize(width: number): void;
  onPeekHistory(): void;
  historyUsed: boolean;
  onCloseHistory(): void;
  onHistoryPreview(page: NotePage | null): void;
  chatUsed: boolean;
  chatDocked: boolean;
  deleteTargetId: string | null;
  onClearDeleteTarget(): void;
}

export function AppOverlays({
  mobile,
  peekDocked,
  peekWidth,
  peekPane,
  onPeekResize,
  onPeekHistory,
  historyUsed,
  onCloseHistory,
  onHistoryPreview,
  chatUsed,
  chatDocked,
  deleteTargetId,
  onClearDeleteTarget,
}: AppOverlaysProps) {
  const { selectedPageId, deletePage } = useWorkspace();
  const { user } = useSession();
  const {
    sharePageId,
    closeShare,
    shareImagePageId,
    closeShareImage,
    peekPageId,
    toast,
    adminOpen,
    closeAdmin,
    historyOpen,
    chatOpen,
    setChatOpen,
    accountSettingsOpen,
    accountSettingsNotice,
    accountSettingsSection,
    closeAccountSettings,
  } = useUi();

  const selectedKind = useWorkspaceState((state) => {
    if (!selectedPageId || isPurging(state.pages, selectedPageId)) return null;
    return state.pages[selectedPageId]?.kind ?? null;
  });

  const [deleting, setDeleting] = useState(false);
  const trashedTitle = useWorkspaceState((state) => (
    deleteTargetId && state.pages[deleteTargetId] ? pageName(state.pages[deleteTargetId]) || "Untitled" : ""
  ));
  const trashedChildCount = useWorkspaceState((state) => (
    deleteTargetId ? descendantCount(state.pages, deleteTargetId) : 0
  ));

  const removeTrashedPage = useCallback(async () => {
    if (!deleteTargetId || deleting) return;
    setDeleting(true);
    const target = deleteTargetId;
    onClearDeleteTarget();
    try { await deletePage(target); toast("Deleted permanently", "success"); }
    catch (reason) { toast(reason instanceof Error ? reason.message : "页面未删除。", "error"); }
    finally { setDeleting(false); }
  }, [deletePage, deleteTargetId, deleting, onClearDeleteTarget, toast]);

  const sharePage = usePage(sharePageId);
  const shareImagePage = usePage(shareImagePageId);
  /* Sharing follows the page it was opened for — the page, the row open
     beside it, or a page inside either, as a block drawn in it is. */
  const shareFollows = useWorkspaceState((state) => !sharePageId
    || pageAncestry(state.pages, sharePageId).some((page) => page.id === selectedPageId || page.id === peekPageId));

  useEffect(() => {
    if (shareImagePageId && (!shareImagePage || shareImagePage.kind !== "document")) {
      closeShareImage();
    }
  }, [closeShareImage, shareImagePage, shareImagePageId]);

  useEffect(() => {
    if (!shareFollows) closeShare();
  }, [closeShare, shareFollows]);

  return (
    <>
      {!peekDocked ? (
        <SidePeek
          docked={false}
          width={peekWidth}
          pane={peekPane}
          onResize={onPeekResize}
          onHistory={onPeekHistory}
        />
      ) : null}
      {historyUsed ? (
        <Suspense fallback={null}>
          <HistoryPanel
            pageId={selectedKind ? selectedPageId : null}
            open={historyOpen}
            onClose={onCloseHistory}
            onPreview={onHistoryPreview}
          />
        </Suspense>
      ) : null}
      {chatUsed && selectedPageId && !chatDocked ? (
        <Suspense fallback={null}>
          <WorkspaceChatHost
            pageId={selectedPageId}
            open={chatOpen}
            onClose={() => setChatOpen(false)}
          />
        </Suspense>
      ) : null}
      {sharePage ? (
        <Suspense fallback={null}>
          <ShareDialog page={sharePage} onClose={closeShare} />
        </Suspense>
      ) : null}
      {shareImagePage && shareImagePage.kind === "document" ? (
        <Suspense fallback={null}>
          <ShareImageDialog key={shareImagePage.id} page={shareImagePage} onClose={closeShareImage} />
        </Suspense>
      ) : null}
      <DeletePageConfirm
        open={Boolean(deleteTargetId)}
        title={trashedTitle}
        childCount={trashedChildCount}
        onCancel={onClearDeleteTarget}
        onConfirm={() => void removeTrashedPage()}
      />
      <QuickFind />
      <DelegatedTooltip />
      {mobile ? <MobileDock historyOpen={historyOpen || chatOpen} /> : null}
      {mobile ? <MobileEditBar /> : null}
      {user && accountSettingsOpen ? (
        <Suspense fallback={null}>
          <AccountSettings
            key={`${user.id}:${accountSettingsNotice || "default"}:${accountSettingsSection || "profile"}`}
            notice={accountSettingsNotice}
            initialSection={accountSettingsSection}
            onClose={() => {
              closeAccountSettings();
              requestAnimationFrame(() => {
                const trigger = document.querySelector<HTMLElement>('.sidebar [aria-label="设置"], .rail [aria-label="设置"]');
                if (trigger?.getClientRects().length && !trigger.closest("[inert]")) trigger.focus({ preventScroll: true });
              });
            }}
          />
        </Suspense>
      ) : null}
      {adminOpen ? (
        <Suspense fallback={null}>
          <AdminConsole onClose={closeAdmin} />
        </Suspense>
      ) : null}
    </>
  );
}
