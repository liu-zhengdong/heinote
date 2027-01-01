import {
  Bot,
  Download,
  FilePlus2,
  History,
  LocateFixed,
  Pin,
  PinOff,
  Quote,
  Reply,
  Smile,
  Trash2,
  X,
} from "lucide-react";
import { TokenAvatar } from "../../components/AgentMark";
import { ProfileAvatar } from "../../components/ProfileAvatar";
import { downloadFileName } from "../../core/files";
import {
  CHAT_QUICK_EMOJIS,
  evaluateQuoteStatus,
  findQuoteHistoryVersion,
  type ChatMessageDto,
} from "../../core/page-chat";
import type { NotePage, PageVersion, StoredFile } from "../../core/types";
import { pointRect, type AnchorRect } from "../../hooks/useAnchoredPosition";
import { downloadHrefFile, isDesktopWebView } from "../../platform/download";
import {
  ChatMessageBody,
  fileExtensionOf,
  formatBytes,
  formatChatTime,
  formatVersionTime,
  renderFileKindIcon,
  renderHighlightedBlockText,
} from "./chat-format";
import type { PageChatController } from "./usePageChat";
import { setHoveredQuoteAnchor } from "./usePageQuotes";

export interface ChatMessageItemProps {
  msg: ChatMessageDto;
  mode: "workspace" | "public";
  docked: boolean;
  pageId: string;
  page?: NotePage | null;
  pageVersions?: Readonly<Record<string, PageVersion>>;
  canPost: boolean;
  isHighlighted: boolean;
  isContextOpen: boolean;
  expandedQuoteId: string | null;
  reactPickerOpen: boolean;
  historyLoading: boolean;
  historyCheckedPageId: string | null;
  resolveFileUrl(file: StoredFile): string;
  onNavigatePage(pageId: string, newTab?: boolean): void;
  onLocateBlock?(blockId: string, quotePreview?: string): void;
  onOpenHistoryVersion?(versionId: string, blockId: string, query?: string): void;
  onEnsureHistoryLoaded(): Promise<void>;
  onSetExpandedQuoteId(id: string | null): void;
  onScrollToMessage(messageId: string): void;
  onOpenLightbox(image: { src: string; name: string }): void;
  onOpenContextMenu(msg: ChatMessageDto, anchor: AnchorRect): void;
  onToggleReactPicker(messageId: string): void;
  onReact(messageId: string, emoji: string): void;
  onReply(msg: ChatMessageDto): void;
  onCopyForAgent(msg: ChatMessageDto): void;
  onTogglePin(msg: ChatMessageDto): void;
  onInsertToPage?(msg: ChatMessageDto): void;
  onDelete(msg: ChatMessageDto): void;
}

function ChatQuoteBlock({
  msg,
  mode,
  pageId,
  page,
  pageVersions,
  expandedQuoteId,
  historyLoading,
  historyCheckedPageId,
  onLocateBlock,
  onOpenHistoryVersion,
  onEnsureHistoryLoaded,
  onSetExpandedQuoteId,
}: Pick<
  ChatMessageItemProps,
  | "msg"
  | "mode"
  | "pageId"
  | "page"
  | "pageVersions"
  | "expandedQuoteId"
  | "historyLoading"
  | "historyCheckedPageId"
  | "onLocateBlock"
  | "onOpenHistoryVersion"
  | "onEnsureHistoryLoaded"
  | "onSetExpandedQuoteId"
>) {
  const quoteLabel = msg.quotePreview || msg.quoteSnapshot?.selected || "";
  if (!msg.quoteBlockId || !quoteLabel) return null;

  const quoteRes = evaluateQuoteStatus(page, msg);
  const quoteEdited = quoteRes.status === "edited";
  const quoteDeleted = quoteRes.status === "deleted";
  const quoteExpanded = (quoteEdited || quoteDeleted) && expandedQuoteId === msg.id;
  const quoteSnap = msg.quoteSnapshot;
  const matchedVersion = quoteExpanded && mode === "workspace" && onOpenHistoryVersion
    ? findQuoteHistoryVersion(pageVersions, msg)
    : null;

  const handleQuoteClick = () => {
    if (quoteDeleted || quoteEdited) {
      if (quoteEdited) onLocateBlock?.(msg.quoteBlockId!);
      const nextOpen = expandedQuoteId !== msg.id;
      onSetExpandedQuoteId(nextOpen ? msg.id : null);
      if (nextOpen) void onEnsureHistoryLoaded();
      return;
    }
    onLocateBlock?.(msg.quoteBlockId!, quoteSnap?.selected || quoteLabel);
  };

  return (
    <div className="chat-msg__quote-wrap">
      <button
        type="button"
        className={`chat-msg__quote ${quoteEdited ? "is-edited" : ""} ${quoteDeleted ? "is-deleted" : ""} ${quoteExpanded ? "is-expanded" : ""}`}
        aria-expanded={quoteEdited || quoteDeleted ? quoteExpanded : undefined}
        onClick={handleQuoteClick}
        title={
          quoteDeleted
            ? "原段落已从正文删除，点击查看引用时的原文快照"
            : quoteEdited
              ? "原段落已被修改，点击定位当前段落并对照引用原文"
              : "点击定位并高亮原文段落"
        }
      >
        <Quote size={11} className="chat-msg__quote-icon" aria-hidden="true" />
        <span className="chat-msg__quote-text">{quoteLabel}</span>
        {quoteEdited ? <span className="chat-msg__quote-tag chat-msg__quote-tag--edited">已修改</span> : null}
        {quoteDeleted ? <span className="chat-msg__quote-tag chat-msg__quote-tag--deleted">已删除</span> : null}
      </button>

      {quoteExpanded ? (
        <div className="chat-quote-card" role="region" aria-label={quoteDeleted ? "已删除段落的引用快照" : "已修改段落的原文对照"}>
          <div className="chat-quote-card__head">
            <div className="chat-quote-card__title">
              <span>{quoteDeleted ? "原段落已从正文删除" : "原段落已被修改"}</span>
              {quoteSnap?.sectionTitle ? <span className="chat-quote-card__section">· 原位于「{quoteSnap.sectionTitle}」</span> : null}
            </div>
            <button type="button" className="icon-btn chat-quote-card__close" aria-label="收起引用快照" onClick={() => onSetExpandedQuoteId(null)}>
              <X size={12} />
            </button>
          </div>
          <div className="chat-quote-card__section-block">
            <div className="chat-quote-card__label">引用时原文</div>
            {quoteSnap?.before ? <p className="chat-quote-card__ctx">{quoteSnap.before}</p> : null}
            <p className="chat-quote-card__original">{renderHighlightedBlockText(quoteSnap?.blockText || quoteLabel, quoteSnap?.selected)}</p>
            {quoteSnap?.after ? <p className="chat-quote-card__ctx">{quoteSnap.after}</p> : null}
          </div>
          {quoteEdited && quoteRes.status === "edited" ? (
            <div className="chat-quote-card__section-block chat-quote-card__section-block--current">
              <div className="chat-quote-card__label">当前段落</div>
              <p className="chat-quote-card__current">{quoteRes.currentText || "（当前段落内容为空）"}</p>
            </div>
          ) : null}
          <div className="chat-quote-card__foot">
            {quoteEdited && onLocateBlock ? (
              <button type="button" className="chat-quote-card__action" onClick={() => onLocateBlock(msg.quoteBlockId!)}>
                <LocateFixed size={12} aria-hidden="true" />
                <span>定位到当前段落</span>
              </button>
            ) : null}
            {mode === "workspace" && onOpenHistoryVersion ? (
              matchedVersion ? (
                <button
                  type="button"
                  className="chat-quote-card__action chat-quote-card__action--history"
                  onClick={() => onOpenHistoryVersion(matchedVersion.id, msg.quoteBlockId!, quoteSnap?.selected || quoteLabel)}
                >
                  <History size={12} aria-hidden="true" />
                  <span>在历史版本中查看当时整页（{formatVersionTime(matchedVersion.created_at)}）</span>
                </button>
              ) : historyLoading ? (
                <span className="chat-quote-card__hint">正在查找匹配的历史版本…</span>
              ) : historyCheckedPageId === pageId ? (
                <span className="chat-quote-card__hint">已保留消息内原文快照（暂无匹配的历史版本）</span>
              ) : null
            ) : quoteDeleted ? (
              <span className="chat-quote-card__hint">已保留引用时的原文快照</span>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}

function ChatMessageAttachments({
  attachments,
  resolveFileUrl,
  onOpenLightbox,
}: {
  attachments: StoredFile[];
  resolveFileUrl(file: StoredFile): string;
  onOpenLightbox(image: { src: string; name: string }): void;
}) {
  if (attachments.length === 0) return null;
  return (
    <div className="chat-msg__attachments">
      {attachments.map((file) => {
        const url = resolveFileUrl(file);
        if (file.type.startsWith("image/")) {
          return (
            <button
              key={file.path}
              type="button"
              className="chat-msg__img-btn"
              onClick={() => onOpenLightbox({ src: url, name: file.name })}
              title={`查看大图：${file.name}`}
            >
              <img src={url} alt={file.name} loading="lazy" />
            </button>
          );
        }
        return (
          <a
            key={file.path}
            href={url}
            download={downloadFileName(file)}
            target="_blank"
            rel="noopener noreferrer"
            className="chat-msg__file"
            onClick={(event) => {
              if (!isDesktopWebView()) return;
              event.preventDefault();
              void downloadHrefFile(url, downloadFileName(file), { scope: file.space, path: file.path }).catch(() => undefined);
            }}
          >
            <span className="chat-msg__file-badge">{renderFileKindIcon(file)}</span>
            <span className="chat-msg__file-meta">
              <span className="chat-msg__file-name">{file.name}</span>
              <span className="chat-msg__file-size">
                {fileExtensionOf(file.name) ? `${fileExtensionOf(file.name)} · ` : ""}
                {formatBytes(file.size)}
              </span>
            </span>
            <Download size={13} className="chat-msg__file-dl" aria-hidden="true" />
          </a>
        );
      })}
    </div>
  );
}

function ChatMessageActions({
  msg,
  canPost,
  reactPickerOpen,
  onToggleReactPicker,
  onReact,
  onReply,
  onCopyForAgent,
  onTogglePin,
  onInsertToPage,
  onDelete,
}: Pick<
  ChatMessageItemProps,
  | "msg"
  | "canPost"
  | "reactPickerOpen"
  | "onToggleReactPicker"
  | "onReact"
  | "onReply"
  | "onCopyForAgent"
  | "onTogglePin"
  | "onInsertToPage"
  | "onDelete"
>) {
  return (
    <>
      <div className="chat-msg__actions" role="toolbar" aria-label="消息操作">
        {canPost ? (
          <>
            <button type="button" className="icon-btn" title="添加表情回应" aria-label="添加表情回应" onClick={() => onToggleReactPicker(msg.id)}>
              <Smile size={13} />
            </button>
            <button type="button" className="icon-btn" title="回复" aria-label="回复" onClick={() => onReply(msg)}>
              <Reply size={13} />
            </button>
          </>
        ) : null}
        <button type="button" className="icon-btn" title="复制消息引用给 Agent" aria-label="复制消息引用给 Agent" onClick={() => onCopyForAgent(msg)}>
          <Bot size={13} />
        </button>
        {msg.canPin ? (
          <button type="button" className="icon-btn" title={msg.pinned ? "取消置顶" : "置顶"} aria-label={msg.pinned ? "取消置顶" : "置顶"} onClick={() => onTogglePin(msg)}>
            {msg.pinned ? <PinOff size={13} /> : <Pin size={13} />}
          </button>
        ) : null}
        {onInsertToPage && msg.plainText ? (
          <button type="button" className="icon-btn" title="插入页面正文末尾" aria-label="插入页面正文末尾" onClick={() => onInsertToPage(msg)}>
            <FilePlus2 size={13} />
          </button>
        ) : null}
        {msg.canDelete ? (
          <button type="button" className="icon-btn chat-msg__delete" title="删除" aria-label="删除" onClick={() => onDelete(msg)}>
            <Trash2 size={13} />
          </button>
        ) : null}
      </div>

      {reactPickerOpen ? (
        <div className="chat-emoji-pop" role="group" aria-label="快捷表情回应">
          {CHAT_QUICK_EMOJIS.map((emoji) => (
            <button key={emoji} type="button" onClick={() => onReact(msg.id, emoji)}>
              {emoji}
            </button>
          ))}
        </div>
      ) : null}
    </>
  );
}

export function ChatMessageItem(props: ChatMessageItemProps) {
  const {
    msg,
    mode,
    docked,
    pageId,
    canPost,
    isHighlighted,
    isContextOpen,
    resolveFileUrl,
    onNavigatePage,
    onScrollToMessage,
    onOpenLightbox,
    onOpenContextMenu,
    onReact,
  } = props;

  return (
    <article
      data-chat-msg={msg.id}
      className={`chat-msg ${isHighlighted ? "is-highlighted" : ""} ${isContextOpen ? "is-context-open" : ""} ${msg.pinned ? "is-pinned" : ""}`}
      onMouseEnter={docked && msg.quoteBlockId ? () => {
        setHoveredQuoteAnchor({
          pageId,
          blockId: msg.quoteBlockId!,
          messageId: msg.id,
          selected: msg.quoteSnapshot?.selected || msg.quotePreview || undefined,
        });
      } : undefined}
      onMouseLeave={docked && msg.quoteBlockId ? () => setHoveredQuoteAnchor(null) : undefined}
      onContextMenu={(event) => {
        event.preventDefault();
        onOpenContextMenu(msg, pointRect(event.clientX, event.clientY));
      }}
    >
      <div className="chat-msg__avatar">
        <ProfileAvatar src={msg.author.avatarUrl ?? undefined} name={msg.author.name} size={26} />
      </div>
      <div className="chat-msg__main">
        <header className="chat-msg__meta">
          <span className="chat-msg__author">{msg.author.name}</span>
          {msg.author.isAgent ? <span className="chat-msg__badge chat-msg__badge--agent">Agent</span> : null}
          {msg.source === "public" ? <span className="chat-msg__badge chat-msg__badge--public">外部</span> : null}
          <time className="chat-msg__time" dateTime={msg.createdAt} title={new Date(msg.createdAt).toLocaleString()}>
            {formatChatTime(msg.createdAt)}
          </time>
          {msg.pinned ? <Pin size={11} className="chat-msg__pin-mark" aria-label="已置顶" /> : null}
        </header>

        <ChatQuoteBlock {...props} />

        {msg.replyTo ? (
          <button
            type="button"
            className={`chat-msg__reply ${msg.replyTo.deleted ? "is-deleted" : ""}`}
            disabled={msg.replyTo.deleted}
            onClick={() => { if (!msg.replyTo?.deleted) onScrollToMessage(msg.replyTo!.id); }}
          >
            <Reply size={11} aria-hidden="true" />
            {msg.replyTo.deleted
              ? <span>原消息已删除</span>
              : <span><strong>{msg.replyTo.authorName}</strong>：{msg.replyTo.excerpt}</span>}
          </button>
        ) : null}

        {msg.body ? <ChatMessageBody msg={msg} mode={mode} onNavigatePage={onNavigatePage} /> : null}

        <ChatMessageAttachments attachments={msg.attachments} resolveFileUrl={resolveFileUrl} onOpenLightbox={onOpenLightbox} />

        {msg.reactions.length > 0 ? (
          <div className="chat-msg__reactions">
            {msg.reactions.map((r) => (
              <button
                key={r.emoji}
                type="button"
                className={`chat-reaction ${r.reacted ? "is-reacted" : ""}`}
                disabled={!canPost}
                title={r.users.map((u) => u.name).join("、")}
                onClick={() => onReact(msg.id, r.emoji)}
              >
                <span>{r.emoji}</span>
                <span className="chat-reaction__count">{r.count}</span>
              </button>
            ))}
          </div>
        ) : null}

        <ChatMessageActions {...props} />
      </div>
    </article>
  );
}

export function ChatAgentRuns({ controller }: { controller: PageChatController }) {
  if (!controller.activeRuns || controller.activeRuns.length === 0) return null;
  return (
    <div className="chat-agent-runs" aria-live="polite">
      {controller.activeRuns.map((run) => {
        const isError = run.phase === "error";
        const phaseText = isError
          ? (run.error || "执行失败")
          : run.phase === "tool" && run.toolName
            ? `正在调用 ${run.toolName}…`
            : run.phase === "streaming"
              ? "正在生成回复…"
              : run.detail || "正在思考…";
        return (
          <div key={run.runId} className={`chat-agent-run ${isError ? "is-error" : ""}`}>
            <div className="chat-agent-run__head">
              <TokenAvatar tokenId={run.agentId} avatar={run.agentAvatar} name={run.agentName} size={20} />
              <span className="chat-agent-run__name">{run.agentName}</span>
              {run.deviceName ? <span className="chat-agent-run__device">{run.deviceName}</span> : null}
              <span className={`chat-agent-run__status ${isError ? "is-error" : ""}`}>
                {!isError ? <span className="chat-agent-run__pulse" aria-hidden="true" /> : null}
                {phaseText}
              </span>
              {isError ? (
                <button type="button" className="chat-agent-run__action" onClick={() => controller.dismissAgentRun?.(run.runId)}>
                  关闭
                </button>
              ) : controller.cancelAgentRun ? (
                <button type="button" className="chat-agent-run__action" onClick={() => void controller.cancelAgentRun?.(run.runId)}>
                  停止
                </button>
              ) : null}
            </div>
            {run.text ? <div className="chat-agent-run__stream">{run.text}</div> : null}
          </div>
        );
      })}
    </div>
  );
}
