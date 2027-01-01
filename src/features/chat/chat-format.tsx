import {
  Bot,
  File,
  FileArchive,
  FileCode2,
  FileSpreadsheet,
  FileText,
  Lock,
} from "lucide-react";
import type { ReactNode } from "react";
import { TokenAvatar } from "../../components/AgentMark";
import {
  parseChatBodySegments,
  type ChatMessageDto,
  type ChatQuoteSnapshot,
} from "../../core/page-chat";
import type { StoredFile } from "../../core/types";

export interface ChatPageCandidate {
  id: string;
  title: string;
  icon: string;
  crumb?: string;
}

export interface ChatMemberCandidate {
  id: string;
  displayName: string;
  handle: string;
  avatarUrl: string | null;
}

export interface ChatQuoteDraft {
  blockId: string;
  preview: string;
  snapshot?: ChatQuoteSnapshot | null;
}

export function formatVersionTime(iso: string): string {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return "";
  const d = new Date(ts);
  const now = new Date();
  const hhmm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  if (d.toDateString() === now.toDateString()) return `今天 ${hhmm}`;
  if (d.getFullYear() === now.getFullYear()) return `${d.getMonth() + 1}/${d.getDate()} ${hhmm}`;
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${hhmm}`;
}

export function renderHighlightedBlockText(blockText: string, selected?: string): ReactNode {
  const needle = (selected ?? "").trim();
  if (!needle || needle === blockText.trim()) return blockText;
  const idx = blockText.toLowerCase().indexOf(needle.toLowerCase());
  if (idx < 0) return blockText;
  return (
    <>
      {blockText.slice(0, idx)}
      <mark className="chat-quote-card__hl">{blockText.slice(idx, idx + needle.length)}</mark>
      {blockText.slice(idx + needle.length)}
    </>
  );
}

export function formatChatTime(iso: string): string {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return "";
  const diff = Date.now() - ts;
  if (diff < 45_000) return "刚刚";
  if (diff < 3600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  const d = new Date(ts);
  const now = new Date();
  const hhmm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  if (d.toDateString() === now.toDateString()) return hhmm;
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (d.toDateString() === yesterday.toDateString()) return `昨天 ${hhmm}`;
  if (d.getFullYear() === now.getFullYear()) return `${d.getMonth() + 1}/${d.getDate()} ${hhmm}`;
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function fileExtensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return "";
  return name.slice(dot + 1).toUpperCase().slice(0, 6);
}

export function renderFileKindIcon(file: StoredFile): ReactNode {
  const ext = fileExtensionOf(file.name).toLowerCase();
  const type = (file.type || "").toLowerCase();
  if (["zip", "tar", "gz", "7z", "rar"].includes(ext) || type.includes("zip") || type.includes("archive")) {
    return <FileArchive size={16} aria-hidden="true" />;
  }
  if (["csv", "xls", "xlsx", "numbers"].includes(ext) || type.includes("spreadsheet") || type.includes("csv")) {
    return <FileSpreadsheet size={16} aria-hidden="true" />;
  }
  if (["ts", "tsx", "js", "jsx", "py", "go", "rs", "json", "yaml", "yml", "html", "css", "sql", "sh"].includes(ext)) {
    return <FileCode2 size={16} aria-hidden="true" />;
  }
  if (["pdf", "md", "txt", "doc", "docx", "rtf"].includes(ext) || type.includes("pdf") || type.startsWith("text/")) {
    return <FileText size={16} aria-hidden="true" />;
  }
  return <File size={16} aria-hidden="true" />;
}

function renderTextWithLinks(text: string, keyPrefix: string): ReactNode[] {
  const urlRe = /(https?:\/\/[^\s<>()]+[^\s<>().,!?;:'")\]])/g;
  const parts: ReactNode[] = [];
  let cursor = 0;
  for (const match of text.matchAll(urlRe)) {
    const idx = match.index ?? 0;
    if (idx > cursor) parts.push(text.slice(cursor, idx));
    const url = match[0];
    parts.push(
      <a key={`${keyPrefix}-${idx}`} href={url} target="_blank" rel="noopener noreferrer" className="chat-msg__link">
        {url}
      </a>,
    );
    cursor = idx + url.length;
  }
  if (cursor < text.length) parts.push(text.slice(cursor));
  return parts;
}

export function ChatMessageBody({
  msg,
  mode,
  onNavigatePage,
}: {
  msg: ChatMessageDto;
  mode: "workspace" | "public";
  onNavigatePage(pageId: string, newTab?: boolean): void;
}) {
  const segments = parseChatBodySegments(msg.body);
  return (
    <div className="chat-msg__body">
      {segments.map((seg, idx) => {
        if (seg.kind === "text") {
          return <span key={idx}>{renderTextWithLinks(seg.text, `${msg.id}-${idx}`)}</span>;
        }
        if (seg.kind === "private-page") {
          return (
            <span key={idx} className="chat-mention chat-mention--private" title="该页面未在当前公开分享范围内">
              <Lock size={11} aria-hidden="true" />
              未公开页面
            </span>
          );
        }
        if (seg.kind === "page") {
          const resolved = msg.resolvedPages[seg.pageId];
          if (!resolved || !resolved.accessible) {
            return (
              <span key={idx} className="chat-mention chat-mention--private">
                <Lock size={11} aria-hidden="true" />
                {resolved?.title || "未公开页面"}
              </span>
            );
          }
          return (
            <button
              key={idx}
              type="button"
              className="chat-mention chat-mention--page"
              onClick={(event) => onNavigatePage(seg.pageId, event.metaKey || event.ctrlKey)}
            >
              {resolved.icon ? <span className="chat-mention__icon" aria-hidden="true">{resolved.icon}</span> : <FileText size={11} aria-hidden="true" />}
              <span>{resolved.title}</span>
            </button>
          );
        }
        if (seg.kind === "agent") {
          const resolved = msg.resolvedAgents?.[seg.tokenId];
          const agentName = resolved?.name || seg.fallbackName || "Agent";
          return (
            <span
              key={idx}
              className="chat-mention chat-mention--agent"
              title={resolved?.active === false ? `${agentName}（未启用 Webhook 或已撤销）` : `Agent · ${agentName}`}
            >
              {resolved?.tokenId && mode === "workspace" ? (
                <TokenAvatar tokenId={resolved.tokenId} avatar={resolved.avatar} name={agentName} size={14} />
              ) : (
                <Bot size={11} aria-hidden="true" />
              )}
              <span>@{agentName}</span>
            </span>
          );
        }
        const user = msg.resolvedUsers[seg.userId];
        return (
          <span key={idx} className="chat-mention chat-mention--user">
            @{user?.displayName || seg.fallbackName || "成员"}
          </span>
        );
      })}
    </div>
  );
}
