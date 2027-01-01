import {
  Bot,
  Copy,
  FilePlus2,
  Lock,
  MessageSquareQuote,
  MessagesSquare,
  Pin,
  PinOff,
  Reply,
  Search,
  Trash2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import "../../styles/panel.css";
import "./page-chat.css";
import { MenuDivider, MenuItem, MenuList } from "../../components/Menu";
import { Popover } from "../../components/Popover";
import { copyText } from "../../core/clipboard";
import {
  formatChatAgentReference,
  type ChatBlockCandidate,
  type ChatMessageDto,
  type ChatMode,
} from "../../core/page-chat";
import { resolveShareOrigin } from "../../core/share-origin";
import type { NotePage, PageVersion, StoredFile } from "../../core/types";
import { useLayer } from "../../hooks/layer-stack";
import type { AnchorRect } from "../../hooks/useAnchoredPosition";
import { useMountTransition } from "../../hooks/useMountTransition";
import { errorMessage } from "../account/api";
import { ChatComposer, useChatComposerDraft, type ChatComposerHandle } from "./ChatComposer";
import { ChatAgentRuns, ChatMessageItem } from "./ChatMessageItem";
import type { ChatMemberCandidate, ChatPageCandidate, ChatQuoteDraft } from "./chat-format";
import type { PageChatController } from "./usePageChat";
import { setHoveredQuoteAnchor, useShowQuoteAnchors } from "./usePageQuotes";

export type { ChatMemberCandidate, ChatPageCandidate, ChatQuoteDraft } from "./chat-format";

export function PageChatDrawer({
  open,
  mode,
  docked = false,
  pageId,
  pageTitle,
  page,
  pageVersions,
  publicShareUrl,
  controller,
  pages,
  members = [],
  pageBlocks = [],
  targetMessageId,
  targetNonce,
  initialQuote,
  onClearTarget,
  onClose,
  onNavigatePage,
  onLocateBlock,
  onEnsureHistory,
  onOpenHistoryVersion,
  onInsertToPage,
  onUploadFile,
  resolveFileUrl,
  onRequestLogin,
  chatMode,
  isTrashed = false,
  onToast,
}: {
  open: boolean;
  mode: "workspace" | "public";
  /** Docked inside the page pane below the tab bar / header instead of fixed slide-over. */
  docked?: boolean;
  pageId: string;
  pageTitle: string;
  page?: NotePage | null;
  pageVersions?: Readonly<Record<string, PageVersion>>;
  publicShareUrl?: string;
  controller: PageChatController;
  pages: ChatPageCandidate[];
  members?: ChatMemberCandidate[];
  pageBlocks?: ChatBlockCandidate[];
  targetMessageId?: string | null;
  targetNonce?: number;
  initialQuote?: ChatQuoteDraft | null;
  onClearTarget?: () => void;
  onClose(): void;
  onNavigatePage(pageId: string, newTab?: boolean): void;
  onLocateBlock?(blockId: string, quotePreview?: string): void;
  onEnsureHistory?(): Promise<void>;
  onOpenHistoryVersion?(versionId: string, blockId: string, query?: string): void;
  onInsertToPage?(message: ChatMessageDto): void;
  onUploadFile?(file: File): Promise<StoredFile>;
  resolveFileUrl(file: StoredFile): string;
  onRequestLogin?(): void;
  chatMode?: ChatMode;
  isTrashed?: boolean;
  onToast?(message: string, tone?: "info" | "success" | "error"): void;
}) {
  const [replyTo, setReplyTo] = useState<ChatMessageDto | null>(null);
  const [quote, setQuote] = useState<ChatQuoteDraft | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [pinnedExpanded, setPinnedExpanded] = useState(false);
  const [reactPickerMsgId, setReactPickerMsgId] = useState<string | null>(null);
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<{ msg: ChatMessageDto; anchor: AnchorRect } | null>(null);
  const [lightbox, setLightbox] = useState<{ src: string; name: string } | null>(null);
  const [localError, setLocalError] = useState("");
  const [expandedQuoteId, setExpandedQuoteId] = useState<string | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyCheckedPageId, setHistoryCheckedPageId] = useState<string | null>(null);
  const [composerPopupOpen, setComposerPopupOpen] = useState(false);
  const [showQuoteAnchors, setShowQuoteAnchors] = useShowQuoteAnchors();
  const composerDraft = useChatComposerDraft();

  const listRef = useRef<HTMLDivElement | null>(null);
  const composerApiRef = useRef<ChatComposerHandle | null>(null);
  const prevMsgCountRef = useRef(0);
  const attemptedAroundRef = useRef<string | null>(null);

  const ensureHistoryLoaded = useCallback(async () => {
    if (mode !== "workspace" || !onEnsureHistory || historyLoading || historyCheckedPageId === pageId) return;
    setHistoryLoading(true);
    try {
      await onEnsureHistory();
    } catch {
      // History lookup is opportunistic; the inline quote snapshot still works without it.
    } finally {
      setHistoryLoading(false);
      setHistoryCheckedPageId(pageId);
    }
  }, [historyCheckedPageId, historyLoading, mode, onEnsureHistory, pageId]);

  const hasTransientPopup = Boolean(lightbox || contextMenu || composerPopupOpen || reactPickerMsgId);
  useLayer(docked ? (open && hasTransientPopup) : open, () => {
    if (lightbox) { setLightbox(null); return; }
    if (contextMenu) { setContextMenu(null); return; }
    if (composerApiRef.current?.dismissTopPopup()) return;
    if (reactPickerMsgId) { setReactPickerMsgId(null); return; }
    if (!docked) onClose();
  });

  // Apply external quote draft (e.g., from BlockMenu "在聊天室讨论")
  useEffect(() => {
    if (open && initialQuote) {
      setQuote(initialQuote);
      window.requestAnimationFrame(() => composerApiRef.current?.focus());
    }
  }, [initialQuote, open]);

  // Scroll & highlight target message (from search / unread / toast / deep link / reply click)
  const scrollToMessage = useCallback((messageId: string) => {
    const el = listRef.current?.querySelector<HTMLElement>(`[data-chat-msg="${CSS.escape(messageId)}"]`);
    if (!el) return;
    el.scrollIntoView({ behavior: "smooth", block: "center" });
    setHighlightedId(messageId);
    window.setTimeout(() => {
      setHighlightedId((curr) => (curr === messageId ? null : curr));
    }, 2200);
  }, []);

  useEffect(() => {
    if (!open || !targetMessageId || controller.loading) return;
    if (controller.searchQuery) {
      controller.setSearchQuery("");
      return;
    }
    const exists = controller.messages.some((m) => m.id === targetMessageId);
    if (exists) {
      attemptedAroundRef.current = null;
      window.requestAnimationFrame(() => scrollToMessage(targetMessageId));
      onClearTarget?.();
      return;
    }
    if (controller.loadAround && attemptedAroundRef.current !== targetMessageId) {
      attemptedAroundRef.current = targetMessageId;
      void controller.loadAround(targetMessageId).then((found) => {
        if (!found) onClearTarget?.();
      });
    }
  }, [controller, onClearTarget, open, scrollToMessage, targetMessageId, targetNonce]);

  // Auto-scroll to bottom when opening or receiving new message
  useEffect(() => {
    if (!open) {
      prevMsgCountRef.current = 0;
      attemptedAroundRef.current = null;
      return;
    }
    const count = controller.messages.length;
    if (count > prevMsgCountRef.current && !targetMessageId) {
      window.requestAnimationFrame(() => {
        const el = listRef.current;
        if (el) el.scrollTop = el.scrollHeight;
      });
    }
    prevMsgCountRef.current = count;
  }, [controller.messages.length, open, targetMessageId]);

  useEffect(() => {
    if (!open) {
      setReactPickerMsgId(null);
      setContextMenu(null);
      setExpandedQuoteId(null);
      setLocalError("");
      setHoveredQuoteAnchor(null);
    }
    return () => { setHoveredQuoteAnchor(null); };
  }, [open]);

  useEffect(() => {
    setExpandedQuoteId(null);
    setHistoryCheckedPageId(null);
  }, [pageId]);

  const copyMessageForAgent = useCallback(async (msg: ChatMessageDto) => {
    const origin = resolveShareOrigin();
    const shareUrl = publicShareUrl
      ? `${publicShareUrl}${publicShareUrl.includes("#") ? "&" : "#"}chat=${encodeURIComponent(msg.id)}`
      : undefined;
    const text = formatChatAgentReference({
      pageId,
      pageTitle,
      message: msg,
      origin,
      publicShareUrl: shareUrl,
    });
    try {
      await copyText(text);
      onToast?.("已复制消息引用，可直接发给 Agent 定位上下文", "success");
    } catch (reason) {
      setLocalError(errorMessage(reason));
    }
  }, [onToast, pageId, pageTitle, publicShareUrl]);

  const copyMessagePlainText = useCallback(async (msg: ChatMessageDto) => {
    const text = msg.plainText || msg.body || "";
    if (!text) return;
    try {
      await copyText(text);
      onToast?.("已复制消息文本", "info");
    } catch (reason) {
      setLocalError(errorMessage(reason));
    }
  }, [onToast]);

  const handleReact = useCallback((messageId: string, emoji: string) => {
    setReactPickerMsgId(null);
    void controller.react(messageId, emoji).catch((e) => setLocalError(errorMessage(e)));
  }, [controller]);

  const handleReply = useCallback((msg: ChatMessageDto) => {
    setReplyTo(msg);
    composerApiRef.current?.focus();
  }, []);

  const handleTogglePin = useCallback((msg: ChatMessageDto) => {
    void controller.togglePin(msg.id, !msg.pinned).catch((e) => setLocalError(errorMessage(e)));
  }, [controller]);

  const handleDelete = useCallback((msg: ChatMessageDto) => {
    void controller.remove(msg.id)
      .then(() => onToast?.("已删除消息", "info"))
      .catch((e) => setLocalError(errorMessage(e)));
  }, [controller, onToast]);

  const clearReply = useCallback(() => setReplyTo(null), []);
  const clearQuote = useCallback(() => setQuote(null), []);

  const effectiveChatMode = chatMode ?? controller.chatMode;
  const { mounted, shown } = useMountTransition(open && !docked, 320);
  if (docked ? !open : !mounted) return null;

  return (
    <>
      {!docked && open ? <button type="button" className="panel__scrim" aria-label="关闭聊天室" onClick={onClose} /> : null}
      <aside
        className={docked ? "island-dock page-chat page-chat--docked" : `panel page-chat ${shown ? "is-shown" : ""}`}
        aria-label={`页面讨论：${pageTitle}`}
      >
        <div className={docked ? "island-dock__head page-chat__head" : "panel__head page-chat__head"}>
          {!docked ? <MessagesSquare size={15} className="page-chat__head-icon" aria-hidden="true" /> : null}
          <h2>
            讨论
            {controller.totalCount > 0 ? <span className="page-chat__count">{controller.totalCount}</span> : null}
          </h2>
          {page?.kind === "document" ? (
            <button
              type="button"
              className={`icon-btn ${showQuoteAnchors ? "is-active" : ""}`}
              aria-label={showQuoteAnchors ? "隐藏正文引用标记" : "显示正文引用标记"}
              aria-pressed={showQuoteAnchors}
              title={showQuoteAnchors ? "隐藏正文引用标记" : "显示正文引用标记"}
              onClick={() => setShowQuoteAnchors(!showQuoteAnchors)}
            >
              <MessageSquareQuote size={16} />
            </button>
          ) : null}
          <button
            type="button"
            className={`icon-btn ${searchOpen ? "is-active" : ""}`}
            aria-label="搜索本页讨论"
            title="搜索本页讨论"
            onClick={() => {
              setSearchOpen((v) => {
                if (v) controller.setSearchQuery("");
                return !v;
              });
            }}
          >
            <Search size={16} />
          </button>
          <button type="button" className="icon-btn" aria-label="关闭讨论" onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        {searchOpen ? (
          <div className="page-chat__search">
            <Search size={13} aria-hidden="true" />
            <input
              type="search"
              value={controller.searchQuery}
              placeholder="搜索本页聊天记录…"
              aria-label="搜索本页聊天记录"
              autoFocus
              onChange={(event) => controller.setSearchQuery(event.target.value)}
            />
            {controller.searchQuery ? (
              <button type="button" className="icon-btn" aria-label="清空搜索" onClick={() => controller.setSearchQuery("")}>
                <X size={13} />
              </button>
            ) : null}
          </div>
        ) : null}

        {controller.pinnedMessages.length > 0 && !controller.searchQuery ? (
          <div className="page-chat__pinned">
            <div className="page-chat__pinned-head">
              <Pin size={12} aria-hidden="true" />
              <span>置顶讨论 ({controller.pinnedMessages.length})</span>
              {controller.pinnedMessages.length > 1 ? (
                <button type="button" className="page-chat__link-btn" onClick={() => setPinnedExpanded((v) => !v)}>
                  {pinnedExpanded ? "收起" : "展开全部"}
                </button>
              ) : null}
            </div>
            {(pinnedExpanded ? controller.pinnedMessages : controller.pinnedMessages.slice(0, 1)).map((pm) => (
              <button
                key={pm.id}
                type="button"
                className="page-chat__pinned-item"
                onClick={() => scrollToMessage(pm.id)}
              >
                <strong>{pm.author.name}：</strong>
                <span>{pm.plainText || (pm.attachments[0] ? `[附件] ${pm.attachments[0].name}` : "")}</span>
              </button>
            ))}
          </div>
        ) : null}

        <div ref={listRef} className="panel__body page-chat__list scroller">
          {controller.hasMore && !controller.searchQuery ? (
            <div className="page-chat__more">
              <button type="button" className="btn page-chat__more-btn" disabled={controller.loadingMore} onClick={() => void controller.loadMore()}>
                {controller.loadingMore ? "加载中…" : "加载更早的讨论"}
              </button>
            </div>
          ) : null}

          {controller.error ? (
            <div className="page-chat__state page-chat__state--error">
              <p>{controller.error}</p>
              <button type="button" className="btn" onClick={() => void controller.reload()}>重试</button>
            </div>
          ) : controller.loading && controller.messages.length === 0 ? (
            <div className="page-chat__state">加载讨论记录…</div>
          ) : controller.messages.length === 0 ? (
            <div className="page-chat__empty">
              <MessagesSquare size={26} strokeWidth={1.5} aria-hidden="true" />
              <p>{controller.searchQuery ? `没有找到包含「${controller.searchQuery}」的讨论` : "还没有讨论记录"}</p>
              <small>
                {controller.searchQuery
                  ? "换个关键词试试"
                  : mode === "public" && effectiveChatMode === "open"
                    ? "成为第一个围绕这页发表想法的人"
                    : controller.canMentionMembers
                      ? "可以在这里记备注、讨论方案，或用 @ 提及页面和成员"
                      : "可以在这里记备注、讨论方案，或用 @ 提及关联页面"}
              </small>
            </div>
          ) : (
            controller.messages.map((msg) => (
              <ChatMessageItem
                key={msg.id}
                msg={msg}
                mode={mode}
                docked={docked}
                pageId={pageId}
                page={page}
                pageVersions={pageVersions}
                canPost={controller.canPost}
                isHighlighted={highlightedId === msg.id}
                isContextOpen={contextMenu?.msg.id === msg.id}
                expandedQuoteId={expandedQuoteId}
                reactPickerOpen={reactPickerMsgId === msg.id}
                historyLoading={historyLoading}
                historyCheckedPageId={historyCheckedPageId}
                resolveFileUrl={resolveFileUrl}
                onNavigatePage={onNavigatePage}
                onLocateBlock={onLocateBlock}
                onOpenHistoryVersion={onOpenHistoryVersion}
                onEnsureHistoryLoaded={ensureHistoryLoaded}
                onSetExpandedQuoteId={setExpandedQuoteId}
                onScrollToMessage={scrollToMessage}
                onOpenLightbox={setLightbox}
                onOpenContextMenu={(target, anchor) => {
                  setReactPickerMsgId(null);
                  setContextMenu({ msg: target, anchor });
                }}
                onToggleReactPicker={(id) => setReactPickerMsgId((curr) => (curr === id ? null : id))}
                onReact={handleReact}
                onReply={handleReply}
                onCopyForAgent={(target) => void copyMessageForAgent(target)}
                onTogglePin={handleTogglePin}
                onInsertToPage={onInsertToPage}
                onDelete={handleDelete}
              />
            ))
          )}
          <ChatAgentRuns controller={controller} />
        </div>

        <footer className="page-chat__foot">
          {localError ? <div className="page-chat__error" role="alert">{localError}</div> : null}

          {controller.canPost ? (
            <ChatComposer
              ref={composerApiRef}
              open={open}
              mode={mode}
              controller={controller}
              draftState={composerDraft}
              pages={pages}
              members={members}
              pageBlocks={pageBlocks}
              replyTo={replyTo}
              quote={quote}
              onClearReply={clearReply}
              onClearQuote={clearQuote}
              onSetQuote={setQuote}
              onUploadFile={onUploadFile}
              resolveFileUrl={resolveFileUrl}
              onOpenLightbox={setLightbox}
              onError={setLocalError}
              onPopupOpenChange={setComposerPopupOpen}
            />
          ) : mode === "public" && effectiveChatMode === "open" && onRequestLogin ? (
            <div className="page-chat__cta">
              <p>登录或注册小黑笔记账号，即可直接参与本页讨论</p>
              <button type="button" className="btn btn--primary" onClick={onRequestLogin}>
                登录 / 注册参与讨论
              </button>
            </div>
          ) : (
            <div className="page-chat__readonly">
              <Lock size={13} aria-hidden="true" />
              <span>
                {isTrashed
                  ? "页面在回收站中，恢复后可继续讨论"
                  : mode === "public"
                    ? "此公开链接的聊天室仅开放查看"
                    : "当前权限为仅查看，无法发送讨论"}
              </span>
            </div>
          )}
        </footer>
      </aside>

      <Popover
        open={Boolean(contextMenu)}
        anchor={contextMenu?.anchor ?? null}
        placement="bottom-start"
        label="消息菜单"
        mobileSheet={{ title: "消息操作" }}
        onDismiss={() => setContextMenu(null)}
      >
        {contextMenu ? (
          <MenuList label="消息菜单" autoFocus>
            <MenuItem
              icon={<Bot size={14} />}
              label="复制消息引用给 Agent"
              description="含页面与消息定位 ID，便于 Agent 读取上下文"
              onSelect={() => {
                const target = contextMenu.msg;
                setContextMenu(null);
                void copyMessageForAgent(target);
              }}
            />
            {contextMenu.msg.plainText ? (
              <MenuItem
                icon={<Copy size={14} />}
                label="复制纯文本"
                onSelect={() => {
                  const target = contextMenu.msg;
                  setContextMenu(null);
                  void copyMessagePlainText(target);
                }}
              />
            ) : null}
            {(controller.canPost || contextMenu.msg.canPin || (onInsertToPage && contextMenu.msg.plainText)) ? (
              <MenuDivider />
            ) : null}
            {controller.canPost ? (
              <MenuItem
                icon={<Reply size={14} />}
                label="回复"
                onSelect={() => {
                  const target = contextMenu.msg;
                  setContextMenu(null);
                  handleReply(target);
                }}
              />
            ) : null}
            {contextMenu.msg.canPin ? (
              <MenuItem
                icon={contextMenu.msg.pinned ? <PinOff size={14} /> : <Pin size={14} />}
                label={contextMenu.msg.pinned ? "取消置顶" : "置顶"}
                onSelect={() => {
                  const target = contextMenu.msg;
                  setContextMenu(null);
                  handleTogglePin(target);
                }}
              />
            ) : null}
            {onInsertToPage && contextMenu.msg.plainText ? (
              <MenuItem
                icon={<FilePlus2 size={14} />}
                label="插入页面正文末尾"
                onSelect={() => {
                  const target = contextMenu.msg;
                  setContextMenu(null);
                  onInsertToPage(target);
                }}
              />
            ) : null}
            {contextMenu.msg.canDelete ? (
              <>
                <MenuDivider />
                <MenuItem
                  icon={<Trash2 size={14} />}
                  label="删除"
                  tone="danger"
                  onSelect={() => {
                    const target = contextMenu.msg;
                    setContextMenu(null);
                    handleDelete(target);
                  }}
                />
              </>
            ) : null}
          </MenuList>
        ) : null}
      </Popover>

      {lightbox ? (
        <div className="chat-lightbox" role="dialog" aria-label={lightbox.name} onClick={() => setLightbox(null)}>
          <button type="button" className="icon-btn chat-lightbox__close" aria-label="关闭大图" onClick={() => setLightbox(null)}>
            <X size={18} />
          </button>
          <img src={lightbox.src} alt={lightbox.name} onClick={(e) => e.stopPropagation()} />
        </div>
      ) : null}
    </>
  );
}
