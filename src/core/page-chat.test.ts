import { describe, expect, it } from "vitest";
import {
  extractMentionedPageIds,
  extractMentionedUserIds,
  formatChatAgentReference,
  formatChatPlainText,
  normalizeChatMode,
  parseChatBodySegments,
  redactPrivatePagesInBody,
  supportsPageChat,
  type ChatMessageDto,
} from "./page-chat";

describe("core/page-chat", () => {
  it("supports document, database, and app pages, and excludes memo and todo", () => {
    expect(supportsPageChat("document")).toBe(true);
    expect(supportsPageChat("database")).toBe(true);
    expect(supportsPageChat("app")).toBe(true);
    expect(supportsPageChat("memo")).toBe(false);
    expect(supportsPageChat("todo")).toBe(false);
    expect(supportsPageChat(undefined)).toBe(false);
  });

  it("parses page mentions, private redactions, and user mentions in order", () => {
    const raw = "参考 [[page:pg_1]] 和 [[private-page]]，请 @[user:u_1:小明] 看看";
    expect(extractMentionedPageIds(raw)).toEqual(["pg_1"]);
    expect(extractMentionedUserIds(raw)).toEqual(["u_1"]);
    expect(parseChatBodySegments(raw)).toEqual([
      { kind: "text", text: "参考 " },
      { kind: "page", pageId: "pg_1" },
      { kind: "text", text: " 和 " },
      { kind: "private-page" },
      { kind: "text", text: "，请 " },
      { kind: "user", userId: "u_1", fallbackName: "小明" },
      { kind: "text", text: " 看看" },
    ]);
  });

  it("redacts non-public page IDs without leaking titles and formats plain text", () => {
    const raw = "对比 [[page:pub_1]] 和 [[page:secret_99]]";
    const redacted = redactPrivatePagesInBody(raw, new Set(["pub_1"]));
    expect(redacted).toBe("对比 [[page:pub_1]] 和 [[private-page]]");
    expect(redacted).not.toContain("secret_99");

    const plain = formatChatPlainText(
      redacted,
      (id) => (id === "pub_1" ? "公开方案" : null),
      (_uid, fb) => fb || "用户",
    );
    expect(plain).toBe("对比 「公开方案」 和 「未公开页面」");
  });

  it("normalizes chat modes with open as default", () => {
    expect(normalizeChatMode("open")).toBe("open");
    expect(normalizeChatMode("readonly")).toBe("readonly");
    expect(normalizeChatMode("hidden")).toBe("hidden");
    expect(normalizeChatMode(undefined)).toBe("open");
    expect(normalizeChatMode("invalid")).toBe("open");
  });

  it("formats structured Agent message reference with IDs, deep link, quote, reply, and attachments", () => {
    const msg: ChatMessageDto = {
      id: "msg_abc123",
      pageId: "pg_42",
      author: { userId: "u_1", name: "小明", avatarUrl: null, isAgent: false },
      source: "workspace",
      body: "请帮我把这段整理成待办",
      plainText: "请帮我把这段整理成待办",
      attachments: [{ path: "chat/spec.pdf", owner: "u_1", name: "spec.pdf", size: 1024, type: "application/pdf" }],
      replyToId: "msg_prev",
      replyTo: { id: "msg_prev", authorName: "小红", excerpt: "原方案如下", deleted: false },
      quoteBlockId: "blk_9",
      quotePreview: "核心架构结论",
      pinned: false,
      pinnedAt: null,
      editedAt: null,
      createdAt: "2026-12-05T09:30:00.000Z",
      reactions: [],
      resolvedPages: {},
      resolvedUsers: {},
      canEdit: false,
      canDelete: true,
      canPin: true,
    };

    const workspaceRef = formatChatAgentReference({
      pageId: "pg_42",
      pageTitle: "架构方案",
      message: msg,
      origin: "https://notes.example.com/",
    });
    expect(workspaceRef).toContain("[HeiNote 讨论消息]");
    expect(workspaceRef).toContain("页面：《架构方案》 (page_id: pg_42)");
    expect(workspaceRef).toContain("msg_id=msg_abc123");
    expect(workspaceRef).toContain("链接：https://notes.example.com/?page=pg_42&chat=msg_abc123");
    expect(workspaceRef).toContain("引用段落：核心架构结论 (block_id: blk_9)");
    expect(workspaceRef).toContain("回复对象：小红 (reply_to: msg_prev)：原方案如下");
    expect(workspaceRef).toContain("内容：请帮我把这段整理成待办");
    expect(workspaceRef).toContain("附件：spec.pdf (chat/spec.pdf)");

    const publicRef = formatChatAgentReference({
      pageId: "pg_42",
      pageTitle: "架构方案",
      message: { ...msg, author: { ...msg.author, isAgent: true }, attachments: [], replyTo: null, quoteBlockId: null, quotePreview: null },
      origin: "https://notes.example.com",
      publicShareUrl: "/s/tok_1#page=pg_42&chat=msg_abc123",
    });
    expect(publicRef).toContain("作者：小明 (Agent)");
    expect(publicRef).toContain("链接：https://notes.example.com/s/tok_1#page=pg_42&chat=msg_abc123");
  });
});
