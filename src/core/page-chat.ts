import { blocksInOrder } from "./block-tree";
import { inlinePlainText } from "./inline-content";
import type { BlockKind, NotePage, StoredFile } from "./types";

export type ChatMode = "open" | "readonly" | "hidden";

export type ChatMessageSource = "workspace" | "public";

export interface ChatAuthorDto {
  userId: string;
  tokenId?: string | null;
  name: string;
  avatarUrl: string | null;
  isAgent: boolean;
}

export interface ChatResolvedPage {
  id: string;
  title: string;
  icon: string;
  accessible: boolean;
  privateRedacted?: boolean;
}

export interface ChatResolvedUser {
  id: string;
  handle: string;
  displayName: string;
  avatarUrl: string | null;
}

export interface ChatReplyPreview {
  id: string;
  authorName: string;
  excerpt: string;
  deleted: boolean;
}

export interface ChatReactionSummary {
  emoji: string;
  count: number;
  reacted: boolean;
  users: Array<{ id: string; name: string }>;
}

export interface ChatMessageDto {
  id: string;
  pageId: string;
  author: ChatAuthorDto;
  source: ChatMessageSource;
  body: string;
  plainText: string;
  attachments: StoredFile[];
  replyToId: string | null;
  replyTo: ChatReplyPreview | null;
  quoteBlockId: string | null;
  quotePreview: string | null;
  pinned: boolean;
  pinnedAt: string | null;
  editedAt: string | null;
  createdAt: string;
  reactions: ChatReactionSummary[];
  resolvedPages: Record<string, ChatResolvedPage>;
  resolvedUsers: Record<string, ChatResolvedUser>;
  canEdit: boolean;
  canDelete: boolean;
  canPin: boolean;
}

export interface ChatPageListResponse {
  pageId: string;
  scope: string;
  messages: ChatMessageDto[];
  pinnedMessages: ChatMessageDto[];
  hasMore: boolean;
  nextBefore: string | null;
  totalCount: number;
  unreadCount: number;
  lastReadMessageId: string | null;
  blockCounts: Record<string, number>;
  canPost: boolean;
  canUpload: boolean;
  canManage: boolean;
  canMentionMembers: boolean;
  publicChatOpen: boolean;
}

export interface PublicChatListResponse {
  pageId: string;
  chatMode: ChatMode;
  messages: ChatMessageDto[];
  pinnedMessages: ChatMessageDto[];
  hasMore: boolean;
  nextBefore: string | null;
  totalCount: number;
  blockCounts: Record<string, number>;
  canPost: boolean;
  canUpload: boolean;
  canManage: boolean;
}

export interface ChatUnreadItem {
  pageId: string;
  scope: string;
  spaceId: string;
  spaceName: string;
  pageTitle: string;
  pageIcon: string;
  unreadCount: number;
  mentionCount: number;
  replyCount: number;
  publicCount: number;
  latestMessageId: string;
  latestAuthorName: string;
  latestExcerpt: string;
  latestSource: ChatMessageSource;
  latestAt: string;
}

export interface ChatUnreadSummary {
  totalUnread: number;
  totalMentions: number;
  pages: ChatUnreadItem[];
}

export interface ChatRealtimeEvent {
  type: "chat_event";
  action: "created" | "updated" | "deleted" | "reaction" | "read";
  scope: string;
  pageId: string;
  messageId?: string;
  message?: ChatMessageDto;
  source?: ChatMessageSource;
  authorUserId?: string;
  authorName?: string;
  excerpt?: string;
  mentionedUserIds?: string[];
  replyToAuthorId?: string | null;
}

export const CHAT_SUPPORTED_KINDS = new Set<NotePage["kind"]>(["document", "database", "app"]);

export function supportsPageChat(kind: NotePage["kind"] | string | undefined): boolean {
  return typeof kind === "string" && CHAT_SUPPORTED_KINDS.has(kind as NotePage["kind"]);
}

export const CHAT_QUICK_EMOJIS = ["👍", "❤️", "😄", "🎉", "👀", "✅", "🔥", "🤔"] as const;

export const CHAT_COMPOSER_EMOJIS = [
  "👍", "👏", "❤️", "🔥", "🎉", "✨", "😄", "😂",
  "🤔", "👀", "🙏", "💡", "✅", "❌", "⚠️", "📌",
  "🚀", "📝", "🔍", "💬", "🙌", "😎", "😅", "🤝",
] as const;

export const PAGE_MENTION_RE = /\[\[page:([A-Za-z0-9_-]+)\]\]/g;
export const PRIVATE_PAGE_TOKEN = "[[private-page]]";
export const USER_MENTION_RE = /@\[user:([A-Za-z0-9_-]+)(?::([^\]]+))?\]/g;
const COMBINED_TOKEN_RE = /\[\[page:([A-Za-z0-9_-]+)\]\]|\[\[private-page\]\]|@\[user:([A-Za-z0-9_-]+)(?::([^\]]+))?\]/g;

export type ChatBodySegment =
  | { kind: "text"; text: string }
  | { kind: "page"; pageId: string }
  | { kind: "private-page" }
  | { kind: "user"; userId: string; fallbackName?: string };

export function parseChatBodySegments(body: string): ChatBodySegment[] {
  const out: ChatBodySegment[] = [];
  let cursor = 0;
  for (const match of body.matchAll(COMBINED_TOKEN_RE)) {
    const index = match.index ?? 0;
    if (index > cursor) out.push({ kind: "text", text: body.slice(cursor, index) });
    if (match[0] === PRIVATE_PAGE_TOKEN) {
      out.push({ kind: "private-page" });
    } else if (match[1]) {
      out.push({ kind: "page", pageId: match[1] });
    } else if (match[2]) {
      out.push({ kind: "user", userId: match[2], fallbackName: match[3] || undefined });
    }
    cursor = index + match[0].length;
  }
  if (cursor < body.length) out.push({ kind: "text", text: body.slice(cursor) });
  return out;
}

export function extractMentionedPageIds(body: string): string[] {
  const ids = new Set<string>();
  for (const match of body.matchAll(PAGE_MENTION_RE)) {
    if (match[1]) ids.add(match[1]);
  }
  return [...ids];
}

export function extractMentionedUserIds(body: string): string[] {
  const ids = new Set<string>();
  for (const match of body.matchAll(USER_MENTION_RE)) {
    if (match[1]) ids.add(match[1]);
  }
  return [...ids];
}

export function formatChatPlainText(
  body: string,
  resolvePageTitle: (pageId: string) => string | null,
  resolveUserName: (userId: string, fallbackName?: string) => string,
): string {
  return parseChatBodySegments(body)
    .map((seg) => {
      if (seg.kind === "text") return seg.text;
      if (seg.kind === "private-page") return "「未公开页面」";
      if (seg.kind === "page") {
        const title = resolvePageTitle(seg.pageId);
        return title ? `「${title}」` : "「未公开页面」";
      }
      return `@${resolveUserName(seg.userId, seg.fallbackName)}`;
    })
    .join("")
    .trim();
}

export function redactPrivatePagesInBody(body: string, allowedPageIds: ReadonlySet<string>): string {
  return body.replace(PAGE_MENTION_RE, (_full, pageId: string) =>
    allowedPageIds.has(pageId) ? `[[page:${pageId}]]` : PRIVATE_PAGE_TOKEN,
  );
}

export function normalizeChatMode(raw: unknown): ChatMode {
  return raw === "readonly" || raw === "hidden" ? raw : "open";
}

export interface ChatBlockCandidate {
  id: string;
  kind: BlockKind;
  preview: string;
}

const SKIP_QUOTE_KINDS = new Set<BlockKind>(["divider", "page", "embed"]);

/** Extracts non-empty quotable paragraphs of a document page in reading order. */
export function extractQuotableBlocks(page: NotePage | null | undefined): ChatBlockCandidate[] {
  if (!page || !page.block_tree) return [];
  const out: ChatBlockCandidate[] = [];
  for (const block of blocksInOrder(page.block_tree)) {
    if (SKIP_QUOTE_KINDS.has(block.kind)) continue;
    let text = inlinePlainText(block.content).replace(/\s+/g, " ").trim();
    if (!text && block.kind === "table" && block.table?.rows) {
      text = Object.values(block.table.rows)
        .sort((a, b) => a.order - b.order)
        .flatMap((row) => Object.values(row.cells).map((cell) => inlinePlainText(cell).trim()))
        .filter(Boolean)
        .slice(0, 4)
        .join(" · ");
    }
    if (!text) continue;
    out.push({
      id: block.id,
      kind: block.kind,
      preview: text.slice(0, 140),
    });
  }
  return out;
}

/** Build a structured clipboard snippet carrying page/message IDs, deep link,
 *  and summary so pasting into any Agent lets it fetch exact page + chat context. */
export function formatChatAgentReference(input: {
  pageId: string;
  pageTitle: string;
  message: ChatMessageDto;
  origin?: string;
  publicShareUrl?: string;
}): string {
  const { pageId, pageTitle, message, origin, publicShareUrl } = input;
  const title = (pageTitle || "Untitled").trim();
  const base = origin ? origin.replace(/\/+$/, "") : "";
  const url = publicShareUrl
    ? `${base}${publicShareUrl}`
    : `${base}/?page=${encodeURIComponent(pageId)}&chat=${encodeURIComponent(message.id)}`;
  const d = new Date(message.createdAt);
  const ts = Number.isNaN(d.getTime())
    ? message.createdAt
    : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;

  const lines = [
    "[HeiNote 讨论消息]",
    `页面：《${title}》 (page_id: ${pageId})`,
    `消息：msg_id=${message.id} | 作者：${message.author.name}${message.author.isAgent ? " (Agent)" : ""} | 时间：${ts}`,
    `链接：${url}`,
  ];
  if (message.quoteBlockId && message.quotePreview) {
    lines.push(`引用段落：${message.quotePreview} (block_id: ${message.quoteBlockId})`);
  }
  if (message.replyTo && !message.replyTo.deleted) {
    lines.push(`回复对象：${message.replyTo.authorName} (reply_to: ${message.replyTo.id})：${message.replyTo.excerpt}`);
  }
  if (message.plainText) {
    lines.push(`内容：${message.plainText}`);
  }
  if (message.attachments.length) {
    lines.push(`附件：${message.attachments.map((f) => `${f.name} (${f.path})`).join("、")}`);
  }
  return lines.join("\n");
}
