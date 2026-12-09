import { describe, expect, it } from "vitest";
import {
  buildQuoteSnapshot,
  evaluateQuoteStatus,
  extractMentionedPageIds,
  extractMentionedUserIds,
  findQuoteHistoryVersion,
  formatChatAgentReference,
  formatChatPlainText,
  groupQuotesByBlock,
  isPhraseQuote,
  normalizeChatMode,
  parseChatBodySegments,
  redactPrivatePagesInBody,
  supportsPageChat,
  type ChatBlockQuoteItem,
  type ChatMessageDto,
} from "./page-chat";
import type { NotePage, PageVersion } from "./types";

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

  it("builds self-contained quote snapshots and evaluates matched / edited / deleted states", () => {
    const page: NotePage = {
      id: "pg_1",
      parent_id: null,
      kind: "document",
      title: "方案文档",
      icon: "",
      created_at: "2026-12-06T00:00:00.000Z",
      created_by: "u1",
      updated_at: "2026-12-06T00:00:00.000Z",
      updated_by: "u1",
      block_tree: {
        by_id: {
          h1: { id: "h1", kind: "heading2", parent_id: null, order: 1, content: [{ text: "核心架构" }] },
          p1: { id: "p1", kind: "text", parent_id: null, order: 2, content: [{ text: "前置背景说明" }] },
          p2: { id: "p2", kind: "text", parent_id: null, order: 3, content: [{ text: "第一版采用单机 SQLite 存储，零外部依赖。" }] },
          p3: { id: "p3", kind: "text", parent_id: null, order: 4, content: [{ text: "后续再考虑扩展。" }] },
        },
      },
    };

    const snap = buildQuoteSnapshot(page, "p2", "单机 SQLite 存储");
    expect(snap).toEqual({
      selected: "单机 SQLite 存储",
      blockText: "第一版采用单机 SQLite 存储，零外部依赖。",
      sectionTitle: "核心架构",
      before: "前置背景说明",
      after: "后续再考虑扩展。",
    });

    // Intact block -> matched
    expect(evaluateQuoteStatus(page, {
      quoteBlockId: "p2",
      quotePreview: "单机 SQLite 存储",
      quoteSnapshot: snap,
    }).status).toBe("matched");

    // Edited block text -> edited (with both original and current text)
    const editedPage: NotePage = {
      ...page,
      block_tree: {
        ...page.block_tree!,
        by_id: {
          ...page.block_tree!.by_id,
          p2: { id: "p2", kind: "text", parent_id: null, order: 3, content: [{ text: "第二版改为分布式对象存储。" }] },
        },
      },
    };
    const editedRes = evaluateQuoteStatus(editedPage, {
      quoteBlockId: "p2",
      quotePreview: "单机 SQLite 存储",
      quoteSnapshot: snap,
    });
    expect(editedRes).toEqual({
      status: "edited",
      originalText: "单机 SQLite 存储",
      currentText: "第二版改为分布式对象存储。",
    });

    // Deleted block -> deleted
    const { p2: _removed, ...restBlocks } = page.block_tree!.by_id;
    const deletedPage: NotePage = {
      ...page,
      block_tree: {
        by_id: restBlocks,
      },
    };
    expect(evaluateQuoteStatus(deletedPage, {
      quoteBlockId: "p2",
      quotePreview: "单机 SQLite 存储",
      quoteSnapshot: snap,
    })).toEqual({
      status: "deleted",
      originalText: "单机 SQLite 存储",
    });

    // Opportunistic history version lookup prefers exact match closest to message time
    const versions: Record<string, PageVersion> = {
      v1: { id: "v1", page_id: "pg_1", created_at: "2026-12-06T08:00:00.000Z", author_id: "u1", author_name: "U1", summary: "Edited page", snapshot: page },
      v2: { id: "v2", page_id: "pg_1", created_at: "2026-12-06T09:50:00.000Z", author_id: "u1", author_name: "U1", summary: "Edited page", snapshot: page },
      v3: { id: "v3", page_id: "pg_1", created_at: "2026-12-06T10:30:00.000Z", author_id: "u1", author_name: "U1", summary: "Edited page", snapshot: editedPage },
      v4: { id: "v4", page_id: "pg_1", created_at: "2026-12-06T11:00:00.000Z", author_id: "u1", author_name: "U1", summary: "Edited page", snapshot: deletedPage },
    };
    const pickedExact = findQuoteHistoryVersion(versions, {
      quoteBlockId: "p2",
      quotePreview: "单机 SQLite 存储",
      quoteSnapshot: snap,
      createdAt: "2026-12-06T10:00:00.000Z",
    });
    expect(pickedExact?.id).toBe("v2");

    // When no exact text match remains in history, falls back to newest version containing the blockId
    const fallbackPicked = findQuoteHistoryVersion({ v3: versions.v3, v4: versions.v4 }, {
      quoteBlockId: "p2",
      quotePreview: "单机 SQLite 存储",
      quoteSnapshot: snap,
      createdAt: "2026-12-06T10:00:00.000Z",
    });
    expect(fallbackPicked?.id).toBe("v3");

    // When no version contains the blockId, returns null cleanly
    expect(findQuoteHistoryVersion({ v4: versions.v4 }, {
      quoteBlockId: "p2",
      quotePreview: "单机 SQLite 存储",
      quoteSnapshot: snap,
      createdAt: "2026-12-06T10:00:00.000Z",
    })).toBeNull();
  });

  it("distinguishes sub-block phrase quotes from whole-block quotes and groups by blockId", () => {
    const blockText = "第一版采用单机 SQLite 存储，零外部依赖。";
    expect(isPhraseQuote(blockText, "单机 SQLite 存储")).toBe(true);
    expect(isPhraseQuote(blockText, "单机 sqlite 存储")).toBe(true);
    // Whole paragraph or near-whole paragraph should NOT be treated as an inline phrase quote
    expect(isPhraseQuote(blockText, blockText)).toBe(false);
    expect(isPhraseQuote(blockText, "第一版采用单机 SQLite 存储，零外部依赖")).toBe(false);
    // Mismatched (edited) or empty text
    expect(isPhraseQuote(blockText, "分布式对象存储")).toBe(false);
    expect(isPhraseQuote(blockText, "")).toBe(false);
    expect(isPhraseQuote("", "SQLite")).toBe(false);

    const makeItem = (id: string, blockId: string): ChatBlockQuoteItem => ({
      messageId: id,
      blockId,
      selected: "SQLite",
      quotePreview: "SQLite",
      author: { userId: "u1", name: "Alice", avatarUrl: null, isAgent: false },
      source: "workspace",
      excerpt: "msg " + id,
      createdAt: "2026-12-09T10:00:00.000Z",
      unread: false,
    });
    const grouped = groupQuotesByBlock([
      makeItem("m1", "blk_a"),
      makeItem("m2", "blk_b"),
      makeItem("m3", "blk_a"),
    ]);
    expect([...grouped.keys()]).toEqual(["blk_a", "blk_b"]);
    expect(grouped.get("blk_a")?.map((x) => x.messageId)).toEqual(["m1", "m3"]);
    expect(grouped.get("blk_b")?.map((x) => x.messageId)).toEqual(["m2"]);
  });
});
