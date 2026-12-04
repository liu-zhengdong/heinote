import { describe, expect, it } from "vitest";
import {
  extractMentionedPageIds,
  extractMentionedUserIds,
  formatChatPlainText,
  normalizeChatMode,
  parseChatBodySegments,
  redactPrivatePagesInBody,
  supportsPageChat,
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
});
