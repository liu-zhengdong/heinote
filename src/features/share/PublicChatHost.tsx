import { useEffect, useMemo } from "react";
import type { NotePage, StoredFile } from "../../core/types";
import { extractQuotableBlocks, type ChatMode } from "../../core/page-chat";
import { PageChatDrawer, type ChatPageCandidate, type ChatQuoteDraft } from "../chat/PageChatDrawer";
import { usePublicPageChat } from "../chat/usePageChat";

export interface PublicChatHostProps {
  token: string;
  open: boolean;
  docked: boolean;
  chatMode: ChatMode;
  active: NotePage;
  pageTitle: string;
  publicShareUrl: string;
  pages: ChatPageCandidate[];
  viewerVersion: number;
  targetMessageId: string | null;
  targetNonce: number;
  initialQuote: ChatQuoteDraft | null;
  onClearTarget(): void;
  onClose(): void;
  onNavigatePage(targetId: string): void;
  onLocateBlock(blockId: string, quotePreview?: string): void;
  resolveFileUrl(file: StoredFile): string;
  onRequestLogin(): void;
  onCountChange?(pageId: string, count: number): void;
}

export function PublicChatHost({
  token,
  open,
  docked,
  chatMode,
  active,
  pageTitle,
  publicShareUrl,
  pages,
  viewerVersion,
  targetMessageId,
  targetNonce,
  initialQuote,
  onClearTarget,
  onClose,
  onNavigatePage,
  onLocateBlock,
  resolveFileUrl,
  onRequestLogin,
  onCountChange,
}: PublicChatHostProps) {
  const controller = usePublicPageChat(token, active.id, open, true, viewerVersion);
  const pageBlocks = useMemo(
    () => (open ? extractQuotableBlocks(active) : []),
    [active, open],
  );

  useEffect(() => {
    if (!controller.loading && onCountChange) {
      onCountChange(active.id, controller.totalCount);
    }
  }, [active.id, controller.loading, controller.totalCount, onCountChange]);

  return (
    <PageChatDrawer
      open={open}
      mode="public"
      docked={docked}
      chatMode={chatMode}
      pageId={active.id}
      pageTitle={pageTitle}
      page={active}
      publicShareUrl={publicShareUrl}
      controller={controller}
      pages={pages}
      pageBlocks={pageBlocks}
      targetMessageId={targetMessageId}
      targetNonce={targetNonce}
      initialQuote={initialQuote}
      onClearTarget={onClearTarget}
      onClose={onClose}
      onNavigatePage={onNavigatePage}
      onLocateBlock={onLocateBlock}
      resolveFileUrl={resolveFileUrl}
      onRequestLogin={onRequestLogin}
    />
  );
}
