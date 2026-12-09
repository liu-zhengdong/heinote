import { useCallback, useMemo } from "react";
import { useUi } from "../../app/ui-context";
import { useWorkspace } from "../../app/workspace-context";
import { usePage, useWorkspaceState } from "../../app/workspace-store";
import { pageName } from "../../core/block-tree";
import { createId } from "../../core/ids";
import { inTrash, isPurging, pageAncestry } from "../../core/page-tree";
import { buildQuoteSnapshot, extractQuotableBlocks, supportsPageChat, type ChatMessageDto } from "../../core/page-chat";
import { useFold } from "../../hooks/useFold";
import type { StoredFile } from "../../core/types";
import { LAND_EVENT, requestLanding } from "../editor/landing";
import { PageChatDrawer, type ChatMemberCandidate, type ChatPageCandidate } from "./PageChatDrawer";
import { uploadChatAttachment, useWorkspacePageChat } from "./usePageChat";

export function WorkspaceChatHost({
  pageId,
  open,
  docked = false,
  onClose,
}: {
  pageId: string;
  open: boolean;
  docked?: boolean;
  onClose(): void;
}) {
  const {
    platform,
    rosters,
    spaceOf,
    selectPage,
    openInNewTab,
    canEdit,
    applyBlockMutations,
    loadHistory,
  } = useWorkspace();
  const { chatTarget, clearChatTarget, openHistoryVersion, toast } = useUi();

  const mobile = useFold();
  const page = usePage(pageId);
  const pageVersions = useWorkspaceState((state) => (pageId ? state.versions[pageId] : undefined));
  const supported = Boolean(page && supportsPageChat(page.kind));
  const activeOpen = open && supported;
  const pageBlocks = useMemo(
    () => (activeOpen ? extractQuotableBlocks(page) : []),
    [activeOpen, page],
  );

  const isTrashed = useWorkspaceState((state) => (
    !pageId || isPurging(state.pages, pageId)
      ? false
      : pageAncestry(state.pages, pageId).some((item) => item.archived)
  ));

  const controller = useWorkspacePageChat(pageId, activeOpen);

  const pageCandidates = useWorkspaceState<ChatPageCandidate[]>((state) => {
    if (!activeOpen) return [];
    const list: ChatPageCandidate[] = [];
    for (const candidate of Object.values(state.pages)) {
      if (!supportsPageChat(candidate.kind)) continue;
      if (inTrash(state.pages, candidate.id) || isPurging(state.pages, candidate.id)) continue;
      const crumb = pageAncestry(state.pages, candidate.id)
        .slice(0, -1)
        .map((p) => pageName(p))
        .join(" / ");
      list.push({
        id: candidate.id,
        title: pageName(candidate) || "Untitled",
        icon: candidate.icon || "",
        crumb,
      });
    }
    return list;
  });

  const currentSpaceId = spaceOf(pageId);
  const members = useMemo<ChatMemberCandidate[]>(() => {
    if (!currentSpaceId) return [];
    const roster = rosters[currentSpaceId]?.members ?? [];
    return roster.map((m) => ({
      id: m.id,
      displayName: m.displayName || m.handle,
      handle: m.handle,
      avatarUrl: m.avatarUrl ?? null,
    }));
  }, [currentSpaceId, rosters]);

  const ownerId = platform?.bootstrap.user.id ?? "";

  const handleUploadFile = useCallback(async (file: File): Promise<StoredFile> => {
    return uploadChatAttachment(file, controller.scope, ownerId);
  }, [controller.scope, ownerId]);

  const resolveFileUrl = useCallback((file: StoredFile): string => {
    const scope = file.space ?? (controller.scope || "personal");
    return `/api/files/${encodeURIComponent(scope)}?path=${encodeURIComponent(file.path)}`;
  }, [controller.scope]);

  const handleNavigatePage = useCallback((targetId: string, newTab?: boolean) => {
    if (newTab) openInNewTab(targetId);
    else selectPage(targetId);
  }, [openInNewTab, selectPage]);

  const handleLocateBlock = useCallback((blockId: string, quotePreview?: string) => {
    requestLanding(pageId, blockId, quotePreview);
    window.requestAnimationFrame(() => window.dispatchEvent(new Event(LAND_EVENT)));
    if (mobile) onClose();
  }, [mobile, onClose, pageId]);

  const editableDoc = Boolean(page && page.kind === "document" && !isTrashed && canEdit(page.id));
  const handleInsertToPage = useCallback((message: ChatMessageDto) => {
    if (!editableDoc || !page) return;
    const text = message.plainText.trim();
    if (!text) return;
    const newId = createId("blk");
    applyBlockMutations(page.id, [{
      action: "put",
      block: {
        id: newId,
        kind: "text",
        parent_id: null,
        order: Date.now(),
        content: [{ text: `${message.author.name}：${text}` }],
      },
    }]);
    toast("已插入到当前页面正文末尾", "success");
  }, [applyBlockMutations, editableDoc, page, toast]);

  const handleEnsureHistory = useCallback(async () => {
    if (!pageId) return;
    await loadHistory([pageId]);
  }, [loadHistory, pageId]);

  const handleOpenHistoryVersion = useCallback((versionId: string, blockId: string, query?: string) => {
    openHistoryVersion({ pageId, versionId, blockId, query });
    if (mobile) onClose();
  }, [mobile, onClose, openHistoryVersion, pageId]);

  const initialQuote = useMemo(() => {
    if (!chatTarget?.quoteBlockId) return null;
    if (chatTarget.pageId && chatTarget.pageId !== pageId) return null;
    const preview = chatTarget.quotePreview || "正文段落";
    return {
      blockId: chatTarget.quoteBlockId,
      preview,
      snapshot: buildQuoteSnapshot(page, chatTarget.quoteBlockId, chatTarget.quotePreview),
    };
  }, [chatTarget, page, pageId]);

  const targetMessageId = chatTarget && (!chatTarget.pageId || chatTarget.pageId === pageId)
    ? (chatTarget.messageId ?? null)
    : null;
  const targetFilterBlockId = chatTarget && (!chatTarget.pageId || chatTarget.pageId === pageId)
    ? (chatTarget.filterBlockId ?? null)
    : null;
  const targetNonce = chatTarget && (!chatTarget.pageId || chatTarget.pageId === pageId)
    ? chatTarget.nonce
    : undefined;

  return (
    <PageChatDrawer
      open={activeOpen}
      mode="workspace"
      docked={docked}
      pageId={pageId}
      pageTitle={page ? (pageName(page) || "Untitled") : ""}
      page={page}
      pageVersions={pageVersions}
      controller={controller}
      pages={pageCandidates}
      members={members}
      pageBlocks={pageBlocks}
      targetMessageId={targetMessageId}
      targetFilterBlockId={targetFilterBlockId}
      targetNonce={targetNonce}
      initialQuote={initialQuote}
      onClearTarget={clearChatTarget}
      onClose={onClose}
      onNavigatePage={handleNavigatePage}
      onLocateBlock={handleLocateBlock}
      onEnsureHistory={handleEnsureHistory}
      onOpenHistoryVersion={handleOpenHistoryVersion}
      onInsertToPage={editableDoc ? handleInsertToPage : undefined}
      onUploadFile={handleUploadFile}
      resolveFileUrl={resolveFileUrl}
      isTrashed={isTrashed}
      onToast={toast}
    />
  );
}
