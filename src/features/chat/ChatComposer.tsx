import { Quote, Reply, X } from "lucide-react";
import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type Dispatch,
  type KeyboardEvent,
  type Ref,
  type RefObject,
  type SetStateAction,
} from "react";
import { imeComposing } from "../../core/keyboard";
import {
  CHAT_COMPOSER_EMOJIS,
  type ChatAgentCandidate,
  type ChatBlockCandidate,
  type ChatMessageDto,
} from "../../core/page-chat";
import type { StoredFile } from "../../core/types";
import { errorMessage } from "../account/api";
import type { ChatMemberCandidate, ChatPageCandidate, ChatQuoteDraft } from "./chat-format";
import {
  ChatComposerAttachments,
  ChatComposerToolbar,
  ChatMentionPicker,
  ChatQuotePicker,
  type DraftMentionToken,
} from "./ChatComposerPickers";
import type { PageChatController } from "./usePageChat";

type MentionOption =
  | { kind: "agent"; agent: ChatAgentCandidate }
  | { kind: "user"; member: ChatMemberCandidate }
  | { kind: "page"; page: ChatPageCandidate };

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

let measureCanvas: HTMLCanvasElement | null = null;
function measureTextWidth(text: string, font: string): number {
  if (typeof document === "undefined") return text.length * 14;
  if (!measureCanvas) measureCanvas = document.createElement("canvas");
  const ctx = measureCanvas.getContext("2d");
  if (!ctx) return text.length * 14;
  ctx.font = font;
  return ctx.measureText(text).width;
}

function encodeDraftMentions(raw: string, mentionTokens: Record<string, DraftMentionToken>): string {
  const entries = Object.values(mentionTokens).sort((a, b) => b.label.length - a.label.length);
  if (!entries.length) return raw;
  const lookup = new Map(entries.map((entry) => [`@${entry.label}`, entry]));
  const pattern = new RegExp(entries.map((entry) => `@${escapeRegExp(entry.label)}`).join("|"), "g");
  return raw.replace(pattern, (matched) => {
    const entry = lookup.get(matched);
    if (!entry) return matched;
    if (entry.kind === "page") return `[[page:${entry.id}]]`;
    if (entry.kind === "agent") return `@[agent:${entry.id}:${entry.label}]`;
    return `@[user:${entry.id}:${entry.label}]`;
  });
}

function useComposerLayout({
  open,
  draft,
  hasContext,
  toolCount,
  composerRef,
  textareaRef,
}: {
  open: boolean;
  draft: string;
  hasContext: boolean;
  toolCount: number;
  composerRef: RefObject<HTMLDivElement | null>;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
}) {
  const [expanded, setExpanded] = useState(false);

  useLayoutEffect(() => {
    if (!open) return;
    if (hasContext || draft.includes("\n")) {
      if (!expanded) setExpanded(true);
      return;
    }
    if (!draft) {
      if (expanded) setExpanded(false);
      return;
    }
    const ta = textareaRef.current;
    const box = composerRef.current;
    if (!ta || !box) return;
    const cs = window.getComputedStyle(ta);
    const width = measureTextWidth(draft, `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`);
    const singleLineBudget = Math.max(92, box.clientWidth - (64 + toolCount * 28));
    if (!expanded && width > singleLineBudget) setExpanded(true);
    else if (expanded && width < singleLineBudget - 24) setExpanded(false);
  }, [composerRef, draft, expanded, hasContext, open, textareaRef, toolCount]);

  useLayoutEffect(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    ta.style.height = "auto";
    ta.style.height = `${Math.max(expanded ? 40 : 26, Math.min(ta.scrollHeight, 148))}px`;
  }, [draft, expanded, open, textareaRef]);

  return expanded;
}

function useMentionCandidates({
  mentionPicker,
  mode,
  controller,
  members,
  pages,
}: {
  mentionPicker: { query: string; startIndex: number } | null;
  mode: "workspace" | "public";
  controller: PageChatController;
  members: ChatMemberCandidate[];
  pages: ChatPageCandidate[];
}) {
  const filteredAgents = useMemo(() => {
    if (!mentionPicker || mode === "public" || !controller.canMentionMembers || controller.agents.length === 0) return [];
    const q = mentionPicker.query.trim().toLowerCase();
    return controller.agents
      .filter((a) => !q || a.name.toLowerCase().includes(q) || a.ownerName.toLowerCase().includes(q))
      .slice(0, 6);
  }, [controller.agents, controller.canMentionMembers, mentionPicker, mode]);

  const filteredMembers = useMemo(() => {
    if (!mentionPicker || !controller.canMentionMembers || members.length === 0) return [];
    const q = mentionPicker.query.trim().toLowerCase();
    return members
      .filter((m) => !q || m.displayName.toLowerCase().includes(q) || m.handle.toLowerCase().includes(q))
      .slice(0, 6);
  }, [controller.canMentionMembers, members, mentionPicker]);

  const filteredPages = useMemo(() => {
    if (!mentionPicker) return [];
    const q = mentionPicker.query.trim().toLowerCase();
    return pages
      .filter((p) => !q || p.title.toLowerCase().includes(q) || (p.crumb?.toLowerCase().includes(q) ?? false))
      .slice(0, 8);
  }, [mentionPicker, pages]);

  const options = useMemo<MentionOption[]>(() => [
    ...filteredAgents.map((agent): MentionOption => ({ kind: "agent", agent })),
    ...filteredMembers.map((member): MentionOption => ({ kind: "user", member })),
    ...filteredPages.map((page): MentionOption => ({ kind: "page", page })),
  ], [filteredAgents, filteredMembers, filteredPages]);

  return { filteredAgents, filteredMembers, filteredPages, options };
}

export interface ChatComposerHandle {
  focus(): void;
  dismissTopPopup(): boolean;
}

export interface ChatComposerDraftState {
  draft: string;
  setDraft: Dispatch<SetStateAction<string>>;
  mentionTokens: Record<string, DraftMentionToken>;
  setMentionTokens: Dispatch<SetStateAction<Record<string, DraftMentionToken>>>;
  attachments: StoredFile[];
  setAttachments: Dispatch<SetStateAction<StoredFile[]>>;
  uploading: boolean;
  beginUpload(): void;
  endUpload(): void;
  sending: boolean;
  setSending: Dispatch<SetStateAction<boolean>>;
  clearDraft(): void;
}

/** Holds unsent composer text, mention tokens, attachments, and in-flight upload/send
 *  flags above ChatComposer so closing and reopening the drawer on the same page
 *  preserves pending drafts and keeps send gated until uploads finish. */
export function useChatComposerDraft(): ChatComposerDraftState {
  const [draft, setDraft] = useState("");
  const [mentionTokens, setMentionTokens] = useState<Record<string, DraftMentionToken>>({});
  const [attachments, setAttachments] = useState<StoredFile[]>([]);
  const [uploadingCount, setUploadingCount] = useState(0);
  const [sending, setSending] = useState(false);
  const beginUpload = useCallback(() => { setUploadingCount((n) => n + 1); }, []);
  const endUpload = useCallback(() => { setUploadingCount((n) => Math.max(0, n - 1)); }, []);
  const clearDraft = useCallback(() => {
    setDraft("");
    setMentionTokens({});
    setAttachments([]);
  }, []);
  const uploading = uploadingCount > 0;
  return useMemo(() => ({
    draft, setDraft, mentionTokens, setMentionTokens, attachments, setAttachments,
    uploading, beginUpload, endUpload, sending, setSending, clearDraft,
  }), [attachments, beginUpload, clearDraft, draft, endUpload, mentionTokens, sending, uploading]);
}

export interface ChatComposerProps {
  ref?: Ref<ChatComposerHandle>;
  open: boolean;
  mode: "workspace" | "public";
  controller: PageChatController;
  draftState: ChatComposerDraftState;
  pages: ChatPageCandidate[];
  members: ChatMemberCandidate[];
  pageBlocks: ChatBlockCandidate[];
  replyTo: ChatMessageDto | null;
  quote: ChatQuoteDraft | null;
  onClearReply(): void;
  onClearQuote(): void;
  onSetQuote(quote: ChatQuoteDraft): void;
  onUploadFile?(file: File): Promise<StoredFile>;
  resolveFileUrl(file: StoredFile): string;
  onOpenLightbox(image: { src: string; name: string }): void;
  onError(message: string): void;
  onPopupOpenChange?(open: boolean): void;
}

function useComposerSubmission({
  controller,
  draftState,
  replyTo,
  quote,
  onUploadFile,
  onError,
  onSent,
}: {
  controller: PageChatController;
  draftState: ChatComposerDraftState;
  replyTo: ChatMessageDto | null;
  quote: ChatQuoteDraft | null;
  onUploadFile?(file: File): Promise<StoredFile>;
  onError(message: string): void;
  onSent(): void;
}) {
  const { draft, mentionTokens, attachments, setAttachments, uploading, beginUpload, endUpload, sending, setSending } = draftState;

  const handleFiles = useCallback(async (files: FileList | File[]) => {
    if (!controller.canUpload || !onUploadFile) return;
    const list = Array.from(files);
    if (!list.length) return;
    if (attachments.length + list.length > 8) {
      onError("单条消息最多附带 8 个附件。");
      return;
    }
    beginUpload();
    onError("");
    try {
      const uploaded: StoredFile[] = [];
      for (const file of list) uploaded.push(await onUploadFile(file));
      setAttachments((prev) => [...prev, ...uploaded]);
    } catch (reason) {
      onError(errorMessage(reason));
    } finally {
      endUpload();
    }
  }, [attachments.length, beginUpload, controller.canUpload, endUpload, onError, onUploadFile, setAttachments]);

  const handlePaste = useCallback((event: ClipboardEvent<HTMLTextAreaElement>) => {
    if (!controller.canUpload || !onUploadFile) return;
    const items = event.clipboardData?.files;
    if (items && items.length > 0) {
      event.preventDefault();
      void handleFiles(items);
    }
  }, [controller.canUpload, handleFiles, onUploadFile]);

  const handleFileInputChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    if (event.target.files?.length) {
      void handleFiles(event.target.files);
      event.target.value = "";
    }
  }, [handleFiles]);

  const submitMessage = useCallback(async () => {
    if (sending || uploading || !controller.canPost) return;
    const encodedBody = encodeDraftMentions(draft, mentionTokens).trim();
    if (!encodedBody && !attachments.length) return;
    setSending(true);
    onError("");
    try {
      await controller.send({
        body: encodedBody,
        ...(attachments.length ? { attachments } : {}),
        replyToId: replyTo?.id ?? null,
        quoteBlockId: quote?.blockId ?? null,
        quotePreview: quote?.preview ?? null,
        quoteSnapshot: quote?.snapshot ?? null,
      });
      onSent();
    } catch (reason) {
      onError(errorMessage(reason));
    } finally {
      setSending(false);
    }
  }, [attachments, controller, draft, mentionTokens, onError, onSent, quote, replyTo, sending, setSending, uploading]);

  return { sending, handlePaste, handleFileInputChange, submitMessage };
}

function useChatComposerState({
  ref,
  open,
  mode,
  controller,
  draftState,
  pages,
  members,
  pageBlocks,
  replyTo,
  quote,
  onClearReply,
  onClearQuote,
  onUploadFile,
  onError,
  onPopupOpenChange,
}: ChatComposerProps) {
  const { draft, setDraft, setMentionTokens, attachments, setAttachments, uploading, clearDraft } = draftState;
  const [emojiPickerOpen, setEmojiPickerOpen] = useState(false);
  const [quotePickerOpen, setQuotePickerOpen] = useState(false);
  const [quoteFilter, setQuoteFilter] = useState("");
  const [mentionPicker, setMentionPicker] = useState<{ query: string; startIndex: number } | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);

  const composerRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const hasPopupOpen = Boolean(mentionPicker || quotePickerOpen || emojiPickerOpen);
  useEffect(() => { onPopupOpenChange?.(hasPopupOpen); }, [hasPopupOpen, onPopupOpenChange]);

  useImperativeHandle(ref, () => ({
    focus: () => textareaRef.current?.focus(),
    dismissTopPopup: () => {
      if (mentionPicker) { setMentionPicker(null); return true; }
      if (quotePickerOpen) { setQuotePickerOpen(false); return true; }
      if (emojiPickerOpen) { setEmojiPickerOpen(false); return true; }
      return false;
    },
  }), [emojiPickerOpen, mentionPicker, quotePickerOpen]);

  useEffect(() => {
    if (!open) {
      setEmojiPickerOpen(false);
      setQuotePickerOpen(false);
      setQuoteFilter("");
      setMentionPicker(null);
    }
  }, [open]);

  const canUpload = Boolean(controller.canUpload && onUploadFile);
  const composerExpanded = useComposerLayout({
    open,
    draft,
    hasContext: Boolean(quote || replyTo || attachments.length > 0 || uploading),
    toolCount: 2 + (pageBlocks.length > 0 ? 1 : 0) + (canUpload ? 1 : 0),
    composerRef,
    textareaRef,
  });

  const filteredBlocks = useMemo(() => {
    if (!quotePickerOpen || pageBlocks.length === 0) return [];
    const q = quoteFilter.trim().toLowerCase();
    return pageBlocks.filter((b) => !q || b.preview.toLowerCase().includes(q)).slice(0, 30);
  }, [pageBlocks, quoteFilter, quotePickerOpen]);

  const mentions = useMentionCandidates({ mentionPicker, mode, controller, members, pages });
  const mentionItemsCount = mentions.options.length;
  useEffect(() => {
    if (mentionIndex >= mentionItemsCount && mentionItemsCount > 0) setMentionIndex(0);
  }, [mentionIndex, mentionItemsCount]);

  const insertMentionToken = useCallback((token: DraftMentionToken) => {
    const ta = textareaRef.current;
    const visible = `@${token.label} `;
    setMentionTokens((prev) => ({ ...prev, [token.label]: token }));
    let nextCaret = 0;
    setDraft((prev) => {
      const caret = ta?.selectionStart ?? prev.length;
      const start = mentionPicker ? mentionPicker.startIndex : caret;
      nextCaret = start + visible.length;
      return prev.slice(0, start) + visible + prev.slice(caret);
    });
    setMentionPicker(null);
    window.requestAnimationFrame(() => {
      ta?.focus();
      ta?.setSelectionRange(nextCaret, nextCaret);
    });
  }, [mentionPicker, setDraft, setMentionTokens]);

  const resetAfterSend = useCallback(() => {
    clearDraft();
    onClearReply();
    onClearQuote();
    setMentionPicker(null);
    setEmojiPickerOpen(false);
  }, [clearDraft, onClearQuote, onClearReply]);

  const submission = useComposerSubmission({
    controller, draftState, replyTo, quote,
    onUploadFile, onError, onSent: resetAfterSend,
  });

  const handleComposerKeyDown = useCallback((event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (imeComposing(event)) return;
    if (mentionPicker && mentionItemsCount > 0) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        setMentionIndex((i) => (i + (event.key === "ArrowDown" ? 1 : -1) + mentionItemsCount) % mentionItemsCount);
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        const chosen = mentions.options[mentionIndex];
        if (chosen?.kind === "agent") insertMentionToken({ kind: "agent", id: chosen.agent.tokenId, label: chosen.agent.name || "Agent" });
        else if (chosen?.kind === "page") insertMentionToken({ kind: "page", id: chosen.page.id, label: chosen.page.title || "Untitled" });
        else if (chosen?.kind === "user") insertMentionToken({ kind: "user", id: chosen.member.id, label: chosen.member.displayName || chosen.member.handle });
        return;
      }
      if (event.key === "Escape") { event.preventDefault(); setMentionPicker(null); return; }
    }
    if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); void submission.submitMessage(); }
  }, [insertMentionToken, mentionIndex, mentionItemsCount, mentionPicker, mentions.options, submission]);

  return {
    draft, setDraft, attachments, setAttachments, uploading,
    emojiPickerOpen, setEmojiPickerOpen, quotePickerOpen, setQuotePickerOpen,
    quoteFilter, setQuoteFilter, mentionPicker, setMentionPicker, mentionIndex, setMentionIndex,
    composerRef, textareaRef, fileInputRef, canUpload, composerExpanded,
    filteredBlocks, mentions, mentionItemsCount, insertMentionToken,
    handleComposerKeyDown, ...submission,
  };
}

export function ChatComposer(props: ChatComposerProps) {
  const {
    mode, controller, members, pageBlocks, replyTo, quote,
    onClearReply, onClearQuote, onSetQuote, resolveFileUrl, onOpenLightbox,
  } = props;
  const s = useChatComposerState(props);

  return (
    <div ref={s.composerRef} className={`chat-composer ${s.composerExpanded ? "is-expanded" : ""}`}>
      {quote ? (
        <div className="chat-composer__context">
          <Quote size={12} aria-hidden="true" />
          <span>引用段落：{quote.preview}</span>
          <button type="button" className="icon-btn" aria-label="取消引用" onClick={onClearQuote}><X size={12} /></button>
        </div>
      ) : null}
      {replyTo ? (
        <div className="chat-composer__context">
          <Reply size={12} aria-hidden="true" />
          <span>回复 {replyTo.author.name}：{replyTo.plainText.slice(0, 60) || "[附件]"}</span>
          <button type="button" className="icon-btn" aria-label="取消回复" onClick={onClearReply}><X size={12} /></button>
        </div>
      ) : null}
      <ChatComposerAttachments
        attachments={s.attachments}
        resolveFileUrl={resolveFileUrl}
        onOpenLightbox={onOpenLightbox}
        onRemove={(path) => s.setAttachments((prev) => prev.filter((item) => item.path !== path))}
      />
      {s.mentionPicker && s.mentionItemsCount > 0 ? (
        <ChatMentionPicker
          filteredAgents={s.mentions.filteredAgents}
          filteredMembers={s.mentions.filteredMembers}
          filteredPages={s.mentions.filteredPages}
          mentionIndex={s.mentionIndex}
          onSelect={s.insertMentionToken}
        />
      ) : null}
      {s.emojiPickerOpen ? (
        <div className="chat-emoji-grid" role="group" aria-label="选择表情">
          {CHAT_COMPOSER_EMOJIS.map((emoji) => (
            <button key={emoji} type="button" onClick={() => {
              const ta = s.textareaRef.current;
              s.setDraft((prev) => { const c = ta?.selectionStart ?? prev.length; return prev.slice(0, c) + emoji + prev.slice(c); });
              s.setEmojiPickerOpen(false);
              window.requestAnimationFrame(() => ta?.focus());
            }}>{emoji}</button>
          ))}
        </div>
      ) : null}
      {s.quotePickerOpen && pageBlocks.length > 0 ? (
        <ChatQuotePicker
          blocks={s.filteredBlocks}
          filter={s.quoteFilter}
          onFilterChange={s.setQuoteFilter}
          onSelect={(blk) => {
            onSetQuote({ blockId: blk.id, preview: blk.preview, snapshot: blk.snapshot });
            s.setQuotePickerOpen(false);
            s.setQuoteFilter("");
            window.requestAnimationFrame(() => s.textareaRef.current?.focus());
          }}
          onDismiss={() => { s.setQuotePickerOpen(false); s.textareaRef.current?.focus(); }}
        />
      ) : null}
      <div className="chat-composer__row">
        <textarea
          ref={s.textareaRef}
          className="chat-composer__input scroller"
          rows={1}
          value={s.draft}
          placeholder={mode === "public" ? "写条讨论，@ 提及页面…" : controller.canMentionMembers ? "写条讨论，@ 提及…" : "写条讨论，@ 提及页面…"}
          aria-label="输入讨论消息"
          onChange={(event) => {
            const value = event.target.value;
            s.setDraft(value);
            const before = value.slice(0, event.target.selectionStart ?? value.length);
            const match = before.match(/(?:^|[^A-Za-z0-9._%+-])@([^\s@\n]{0,40})$/);
            if (match) { s.setMentionPicker({ query: match[1], startIndex: before.lastIndexOf("@") }); s.setMentionIndex(0); }
            else s.setMentionPicker(null);
          }}
          onKeyDown={s.handleComposerKeyDown}
          onPaste={s.handlePaste}
        />
        <ChatComposerToolbar
          emojiPickerOpen={s.emojiPickerOpen}
          quotePickerOpen={s.quotePickerOpen}
          mentionPickerOpen={Boolean(s.mentionPicker)}
          hasPageBlocks={pageBlocks.length > 0}
          canMentionMembers={controller.canMentionMembers}
          hasMembers={members.length > 0}
          canUpload={s.canUpload}
          uploading={s.uploading}
          sending={s.sending}
          canSend={!s.sending && !s.uploading && (Boolean(s.draft.trim()) || s.attachments.length > 0)}
          fileInputRef={s.fileInputRef}
          onToggleEmoji={() => { s.setQuotePickerOpen(false); s.setEmojiPickerOpen((v) => !v); }}
          onToggleQuote={() => { s.setEmojiPickerOpen(false); s.setMentionPicker(null); s.setQuoteFilter(""); s.setQuotePickerOpen((v) => !v); }}
          onTriggerMention={() => {
            const ta = s.textareaRef.current;
            const pos = ta?.selectionStart ?? s.draft.length;
            const prefix = pos > 0 && /[A-Za-z0-9._%+-]/.test(s.draft[pos - 1]) ? " @" : "@";
            const atPos = pos + prefix.length - 1;
            s.setDraft(s.draft.slice(0, pos) + prefix + s.draft.slice(pos));
            s.setMentionPicker({ query: "", startIndex: atPos });
            s.setMentionIndex(0);
            window.requestAnimationFrame(() => { ta?.focus(); ta?.setSelectionRange(atPos + 1, atPos + 1); });
          }}
          onFileInputChange={s.handleFileInputChange}
          onSubmit={() => void s.submitMessage()}
        />
      </div>
    </div>
  );
}
