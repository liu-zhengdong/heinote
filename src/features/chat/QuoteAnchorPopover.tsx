import { ArrowRight, MessageSquarePlus, Quote, X } from "lucide-react";
import { useEffect } from "react";
import { Popover } from "../../components/Popover";
import { ProfileAvatar } from "../../components/ProfileAvatar";
import { evaluateQuoteStatus, isPhraseQuote, type ChatBlockQuoteItem } from "../../core/page-chat";
import type { NotePage } from "../../core/types";
import type { AnchorRect } from "../../hooks/useAnchoredPosition";
import { setHoveredQuoteAnchor } from "./usePageQuotes";

function formatShortTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const now = new Date();
  const diffMs = now.getTime() - d.getTime();
  if (diffMs < 60_000) return "刚刚";
  if (diffMs < 3600_000) return `${Math.floor(diffMs / 60_000)} 分钟前`;
  const sameDay = d.getFullYear() === now.getFullYear()
    && d.getMonth() === now.getMonth()
    && d.getDate() === now.getDate();
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  if (sameDay) return `${hh}:${mm}`;
  const sameYear = d.getFullYear() === now.getFullYear();
  if (sameYear) return `${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}`;
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
}

export function QuoteAnchorPopover({
  anchor,
  page,
  blockText,
  quotes,
  focusedMessageId,
  onOpenMessage,
  onQuoteBlock,
  onClose,
}: {
  anchor: AnchorRect;
  page: NotePage;
  blockText: string;
  quotes: readonly ChatBlockQuoteItem[];
  focusedMessageId?: string | null;
  onOpenMessage(messageId: string): void;
  onQuoteBlock?(): void;
  onClose(): void;
}) {
  useEffect(() => () => {
    setHoveredQuoteAnchor(null);
  }, []);

  // Show newest discussions first in quick-peek popover so recent context is immediately visible.
  const ordered = [...quotes].reverse();

  return (
    <Popover
      open
      anchor={anchor}
      placement="bottom-end"
      gap={6}
      label="引用此段的讨论"
      group="page-menu"
      onDismiss={onClose}
    >
      <div className="quote-pop" role="region" aria-label={`${quotes.length} 条讨论引用了此段`}>
        <div className="quote-pop__head">
          <span className="quote-pop__title">{quotes.length} 条讨论引用了此段</span>
          <button
            type="button"
            className="icon-btn quote-pop__close"
            aria-label="关闭"
            onClick={onClose}
          >
            <X size={13} />
          </button>
        </div>

        <div className="quote-pop__list scroller">
          {ordered.map((item) => {
            const status = evaluateQuoteStatus(page, {
              quoteBlockId: item.blockId,
              quotePreview: item.quotePreview,
              quoteSnapshot: item.quoteSnapshot ?? null,
            });
            const isEdited = status.status === "edited";
            const showSnippet = Boolean(item.selected) && (isEdited || isPhraseQuote(blockText, item.selected));
            const isFocused = focusedMessageId === item.messageId;
            return (
              <button
                key={item.messageId}
                type="button"
                className={`quote-pop__item${isFocused ? " is-focused" : ""}`}
                onMouseEnter={() => setHoveredQuoteAnchor({
                  pageId: page.id,
                  blockId: item.blockId,
                  messageId: item.messageId,
                  selected: item.selected,
                })}
                onMouseLeave={() => setHoveredQuoteAnchor(null)}
                onClick={() => {
                  setHoveredQuoteAnchor(null);
                  onClose();
                  onOpenMessage(item.messageId);
                }}
              >
                <div className="quote-pop__meta">
                  <ProfileAvatar src={item.author.avatarUrl ?? undefined} name={item.author.name} size={18} />
                  <span className="quote-pop__author">{item.author.name}</span>
                  {item.author.isAgent ? <span className="quote-pop__tag quote-pop__tag--agent">Agent</span> : null}
                  {item.source === "public" ? <span className="quote-pop__tag quote-pop__tag--public">外部</span> : null}
                  {isEdited ? <span className="quote-pop__tag quote-pop__tag--edited">原文已改</span> : null}
                  {item.unread ? <span className="quote-pop__unread" aria-label="未读" title="未读讨论" /> : null}
                  <time className="quote-pop__time" dateTime={item.createdAt}>
                    {formatShortTime(item.createdAt)}
                  </time>
                </div>
                {showSnippet ? (
                  <div className="quote-pop__snippet">
                    <Quote size={10} aria-hidden="true" />
                    <span>{item.selected}</span>
                  </div>
                ) : null}
                <div className="quote-pop__body">
                  {item.excerpt || "（无正文内容）"}
                </div>
              </button>
            );
          })}
        </div>

        <div className="quote-pop__foot">
          {onQuoteBlock ? (
            <button
              type="button"
              className="quote-pop__action"
              onClick={() => {
                setHoveredQuoteAnchor(null);
                onClose();
                onQuoteBlock();
              }}
            >
              <MessageSquarePlus size={12} aria-hidden="true" />
              <span>围绕此段发起讨论</span>
            </button>
          ) : <span />}
          {ordered[0] ? (
            <button
              type="button"
              className="quote-pop__action quote-pop__action--primary"
              onClick={() => {
                setHoveredQuoteAnchor(null);
                onClose();
                onOpenMessage(focusedMessageId ?? ordered[0].messageId);
              }}
            >
              <span>定位到讨论</span>
              <ArrowRight size={12} aria-hidden="true" />
            </button>
          ) : null}
        </div>
      </div>
    </Popover>
  );
}
