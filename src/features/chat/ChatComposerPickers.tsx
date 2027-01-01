import {
  ArrowUp,
  AtSign,
  Paperclip,
  Quote,
  Search,
  Smile,
  X,
} from "lucide-react";
import type { ChangeEvent, RefObject } from "react";
import { TokenAvatar } from "../../components/AgentMark";
import { ProfileAvatar } from "../../components/ProfileAvatar";
import type { ChatAgentCandidate, ChatBlockCandidate } from "../../core/page-chat";
import type { StoredFile } from "../../core/types";
import {
  fileExtensionOf,
  formatBytes,
  renderFileKindIcon,
  type ChatMemberCandidate,
  type ChatPageCandidate,
} from "./chat-format";

export type DraftMentionToken =
  | { kind: "page"; id: string; label: string }
  | { kind: "user"; id: string; label: string }
  | { kind: "agent"; id: string; label: string };

export function ChatComposerAttachments({
  attachments,
  resolveFileUrl,
  onOpenLightbox,
  onRemove,
}: {
  attachments: StoredFile[];
  resolveFileUrl(file: StoredFile): string;
  onOpenLightbox(image: { src: string; name: string }): void;
  onRemove(path: string): void;
}) {
  if (attachments.length === 0) return null;
  return (
    <div className="chat-composer__files" aria-label="待发送附件">
      {attachments.map((file) => {
        const url = resolveFileUrl(file);
        const ext = fileExtensionOf(file.name);
        if (file.type.startsWith("image/")) {
          return (
            <div key={file.path} className="chat-composer__thumb-card">
              <button type="button" className="chat-composer__thumb-btn" title={`预览图片：${file.name}`} onClick={() => onOpenLightbox({ src: url, name: file.name })}>
                <img src={url} alt={file.name} />
              </button>
              <button type="button" className="chat-composer__att-remove" aria-label={`移除 ${file.name}`} title="移除" onClick={() => onRemove(file.path)}>
                <X size={11} strokeWidth={2.4} />
              </button>
            </div>
          );
        }
        return (
          <div key={file.path} className="chat-composer__file-card" title={file.name}>
            <span className="chat-composer__file-badge">{renderFileKindIcon(file)}</span>
            <div className="chat-composer__file-meta">
              <span className="chat-composer__file-title">{file.name}</span>
              <span className="chat-composer__file-sub">{ext ? `${ext} · ` : ""}{formatBytes(file.size)}</span>
            </div>
            <button type="button" className="chat-composer__att-remove" aria-label={`移除 ${file.name}`} title="移除" onClick={() => onRemove(file.path)}>
              <X size={11} strokeWidth={2.4} />
            </button>
          </div>
        );
      })}
    </div>
  );
}

export function ChatMentionPicker({
  filteredAgents,
  filteredMembers,
  filteredPages,
  mentionIndex,
  onSelect,
}: {
  filteredAgents: ChatAgentCandidate[];
  filteredMembers: ChatMemberCandidate[];
  filteredPages: ChatPageCandidate[];
  mentionIndex: number;
  onSelect(token: DraftMentionToken): void;
}) {
  return (
    <div className="chat-mention-picker scroller" role="listbox" aria-label="提及 Agent、成员或页面">
      {filteredAgents.length > 0 ? (
        <>
          <div className="chat-mention-picker__group">Agent</div>
          {filteredAgents.map((a, idx) => {
            const isOnline = a.online !== false && a.channel !== "offline";
            const subText = a.channel === "runner"
              ? (a.deviceName ? `本机在线 · ${a.deviceName}` : "本机在线")
              : a.channel === "sse"
                ? "实时在线"
                : a.channel === "webhook"
                  ? (a.isOwn ? "Webhook" : `${a.ownerName} · Webhook`)
                  : (a.isOwn ? "离线 · 上线后可收" : `${a.ownerName} · 离线`);
            return (
              <button
                key={`agent-${a.tokenId}`}
                type="button"
                role="option"
                aria-selected={idx === mentionIndex}
                className={`chat-mention-picker__item ${idx === mentionIndex ? "is-active" : ""} ${!isOnline ? "is-offline" : ""}`}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => onSelect({ kind: "agent", id: a.tokenId, label: a.name || "Agent" })}
              >
                <TokenAvatar tokenId={a.tokenId} avatar={a.avatar} name={a.name} size={18} />
                <span className={`chat-agent-dot ${isOnline ? "is-online" : "is-offline"}`} aria-hidden="true" />
                <span className="chat-mention-picker__label">{a.name}</span>
                <span className="chat-mention-picker__sub">{subText}</span>
              </button>
            );
          })}
        </>
      ) : null}
      {filteredMembers.length > 0 ? (
        <>
          <div className="chat-mention-picker__group">成员</div>
          {filteredMembers.map((m, idx) => {
            const index = filteredAgents.length + idx;
            return (
              <button
                key={`user-${m.id}`}
                type="button"
                role="option"
                aria-selected={index === mentionIndex}
                className={`chat-mention-picker__item ${index === mentionIndex ? "is-active" : ""}`}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => onSelect({ kind: "user", id: m.id, label: m.displayName || m.handle })}
              >
                <ProfileAvatar src={m.avatarUrl ?? undefined} name={m.displayName} size={18} />
                <span className="chat-mention-picker__label">{m.displayName}</span>
                <span className="chat-mention-picker__sub">@{m.handle}</span>
              </button>
            );
          })}
        </>
      ) : null}
      {filteredPages.length > 0 ? (
        <>
          <div className="chat-mention-picker__group">页面</div>
          {filteredPages.map((p, idx) => {
            const index = filteredAgents.length + filteredMembers.length + idx;
            return (
              <button
                key={`page-${p.id}`}
                type="button"
                role="option"
                aria-selected={index === mentionIndex}
                className={`chat-mention-picker__item ${index === mentionIndex ? "is-active" : ""}`}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => onSelect({ kind: "page", id: p.id, label: p.title || "Untitled" })}
              >
                <span className="chat-mention-picker__icon">{p.icon || "📄"}</span>
                <span className="chat-mention-picker__label">{p.title}</span>
                {p.crumb ? <span className="chat-mention-picker__sub">{p.crumb}</span> : null}
              </button>
            );
          })}
        </>
      ) : null}
    </div>
  );
}

export function ChatQuotePicker({
  blocks,
  filter,
  onFilterChange,
  onSelect,
  onDismiss,
}: {
  blocks: ChatBlockCandidate[];
  filter: string;
  onFilterChange(value: string): void;
  onSelect(block: ChatBlockCandidate): void;
  onDismiss(): void;
}) {
  return (
    <div className="chat-quote-picker" role="dialog" aria-label="选择要引用的段落">
      <div className="chat-quote-picker__head">
        <Search size={12} aria-hidden="true" />
        <input
          type="search"
          value={filter}
          placeholder="筛选本页段落…"
          aria-label="筛选本页段落"
          autoFocus
          onChange={(e) => onFilterChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              onDismiss();
            }
          }}
        />
      </div>
      <div className="chat-quote-picker__list scroller">
        {blocks.length === 0 ? (
          <div className="chat-quote-picker__empty">没有匹配的段落</div>
        ) : (
          blocks.map((blk) => (
            <button key={blk.id} type="button" className="chat-quote-picker__item" onClick={() => onSelect(blk)}>
              <Quote size={11} className="chat-quote-picker__icon" aria-hidden="true" />
              <span className="chat-quote-picker__text">{blk.preview}</span>
            </button>
          ))
        )}
      </div>
    </div>
  );
}

export function ChatComposerToolbar({
  emojiPickerOpen,
  quotePickerOpen,
  mentionPickerOpen,
  hasPageBlocks,
  canMentionMembers,
  hasMembers,
  canUpload,
  uploading,
  sending,
  canSend,
  fileInputRef,
  onToggleEmoji,
  onToggleQuote,
  onTriggerMention,
  onFileInputChange,
  onSubmit,
}: {
  emojiPickerOpen: boolean;
  quotePickerOpen: boolean;
  mentionPickerOpen: boolean;
  hasPageBlocks: boolean;
  canMentionMembers: boolean;
  hasMembers: boolean;
  canUpload: boolean;
  uploading: boolean;
  sending: boolean;
  canSend: boolean;
  fileInputRef: RefObject<HTMLInputElement | null>;
  onToggleEmoji(): void;
  onToggleQuote(): void;
  onTriggerMention(): void;
  onFileInputChange(event: ChangeEvent<HTMLInputElement>): void;
  onSubmit(): void;
}) {
  return (
    <div className="chat-composer__bar">
      <div className="chat-composer__tools">
        <button type="button" className={`icon-btn ${emojiPickerOpen ? "is-active" : ""}`} title="插入表情" aria-label="插入表情" onClick={onToggleEmoji}>
          <Smile size={15} />
        </button>
        {hasPageBlocks ? (
          <button type="button" className={`icon-btn ${quotePickerOpen ? "is-active" : ""}`} title="引用本页段落" aria-label="引用本页段落" onClick={onToggleQuote}>
            <Quote size={14} />
          </button>
        ) : null}
        <button
          type="button"
          className={`icon-btn ${mentionPickerOpen ? "is-active" : ""}`}
          title={canMentionMembers && hasMembers ? "提及页面或成员 (@)" : "提及页面 (@)"}
          aria-label={canMentionMembers && hasMembers ? "提及页面或成员" : "提及页面"}
          onClick={onTriggerMention}
        >
          <AtSign size={15} />
        </button>
        {canUpload ? (
          <>
            <input ref={fileInputRef} type="file" multiple hidden onChange={onFileInputChange} />
            <button type="button" className="icon-btn" title="上传图片或文件（支持粘贴图片）" aria-label="上传图片或文件" disabled={uploading} onClick={() => fileInputRef.current?.click()}>
              <Paperclip size={15} />
            </button>
          </>
        ) : null}
        {uploading ? <span className="chat-composer__status">上传中…</span> : null}
      </div>
      <button type="button" className="chat-composer__send" aria-label="发送" title={sending ? "发送中…" : "发送 (Enter)"} disabled={!canSend} onClick={onSubmit}>
        <ArrowUp size={15} strokeWidth={2.3} aria-hidden="true" />
      </button>
    </div>
  );
}
