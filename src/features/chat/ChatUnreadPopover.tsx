import { AtSign, Globe, MessageSquare, Reply } from "lucide-react";
import { Popover } from "../../components/Popover";
import type { AnchorRect } from "../../hooks/useAnchoredPosition";
import type { ChatUnreadSummary } from "../../core/page-chat";
import "./page-chat.css";

export function ChatUnreadPopover({
  open,
  anchor,
  summary,
  onClose,
  onSelectPage,
}: {
  open: boolean;
  anchor: AnchorRect | null;
  summary: ChatUnreadSummary;
  onClose(): void;
  onSelectPage(pageId: string, spaceId: string, messageId: string): void;
}) {
  return (
    <Popover
      open={open}
      anchor={anchor}
      placement="bottom-start"
      label="未读讨论"
      mobileSheet={{ title: "未读讨论" }}
      onDismiss={onClose}
    >
      <div className="chat-unread-pop">
        <div className="chat-unread-pop__head">
          <span>未读讨论</span>
          {summary.totalUnread > 0 ? <span className="chat-unread-pop__total">{summary.totalUnread}</span> : null}
        </div>
        {summary.pages.length === 0 ? (
          <div className="chat-unread-pop__empty">
            <MessageSquare size={20} strokeWidth={1.5} aria-hidden="true" />
            <span>暂无未读讨论</span>
          </div>
        ) : (
          <div className="chat-unread-pop__list scroller">
            {summary.pages.map((item) => (
              <button
                key={`${item.scope}:${item.pageId}`}
                type="button"
                className="chat-unread-pop__item"
                onClick={() => {
                  onClose();
                  onSelectPage(item.pageId, item.spaceId, item.latestMessageId);
                }}
              >
                <div className="chat-unread-pop__row">
                  <span className="chat-unread-pop__title">
                    {item.pageIcon ? <span aria-hidden="true">{item.pageIcon} </span> : null}
                    {item.pageTitle}
                  </span>
                  <span className={`chat-unread-pop__badge ${item.mentionCount > 0 ? "is-mention" : ""}`}>
                    {item.unreadCount > 99 ? "99+" : item.unreadCount}
                  </span>
                </div>
                <div className="chat-unread-pop__excerpt">
                  <strong>{item.latestAuthorName}：</strong>
                  <span>{item.latestExcerpt || "发送了一条消息"}</span>
                </div>
                <div className="chat-unread-pop__tags">
                  <span className="chat-unread-pop__space">{item.spaceName}</span>
                  {item.mentionCount > 0 ? (
                    <span className="chat-unread-pop__tag is-mention"><AtSign size={10} />提到你</span>
                  ) : null}
                  {item.replyCount > 0 ? (
                    <span className="chat-unread-pop__tag"><Reply size={10} />回复</span>
                  ) : null}
                  {item.publicCount > 0 ? (
                    <span className="chat-unread-pop__tag is-public"><Globe size={10} />公开留言</span>
                  ) : null}
                </div>
              </button>
            ))}
          </div>
        )}
      </div>
    </Popover>
  );
}
