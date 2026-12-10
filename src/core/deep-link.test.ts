import { describe, expect, it } from "vitest";
import { buildDeepLink, parseDeepLinkToRoute, resolveIncomingAppRoute } from "./deep-link";

describe("deep-link", () => {
  it("parses valid heinote:// page links across supported forms and preserves ID casing", () => {
    expect(parseDeepLinkToRoute("heinote://open?page=Page_AbC123")).toBe("/?page=Page_AbC123");
    expect(parseDeepLinkToRoute("heinote://open/?page=Page_AbC123")).toBe("/?page=Page_AbC123");
    expect(parseDeepLinkToRoute("heinote:///?page=Page_AbC123")).toBe("/?page=Page_AbC123");
    expect(parseDeepLinkToRoute("heinote://page/Page_AbC123")).toBe("/?page=Page_AbC123");
    expect(parseDeepLinkToRoute("heinote://page/Page_AbC123/")).toBe("/?page=Page_AbC123");
    expect(parseDeepLinkToRoute("heinote:///page/Page_AbC123")).toBe("/?page=Page_AbC123");
    expect(parseDeepLinkToRoute("HEINOTE://PAGE/Page_AbC123")).toBe("/?page=Page_AbC123");
    expect(parseDeepLinkToRoute("  heinote://open?page=Page_AbC123&chat=Msg_XyZ9  ")).toBe("/?page=Page_AbC123&chat=Msg_XyZ9");
    expect(parseDeepLinkToRoute("heinote://page/Page_AbC123?chat=Msg_XyZ9")).toBe("/?page=Page_AbC123&chat=Msg_XyZ9");
  });

  it("parses memos, todos, new, admin, and home forms", () => {
    expect(parseDeepLinkToRoute("heinote://memos")).toBe("/?action=memo");
    expect(parseDeepLinkToRoute("heinote://memo")).toBe("/?action=memo");
    expect(parseDeepLinkToRoute("heinote://open?action=memo")).toBe("/?action=memo");
    expect(parseDeepLinkToRoute("heinote://todos")).toBe("/?action=todo");
    expect(parseDeepLinkToRoute("heinote://todo")).toBe("/?action=todo");
    expect(parseDeepLinkToRoute("heinote://open?action=todo")).toBe("/?action=todo");
    expect(parseDeepLinkToRoute("heinote://new")).toBe("/?action=new");
    expect(parseDeepLinkToRoute("heinote://open?action=new")).toBe("/?action=new");
    expect(parseDeepLinkToRoute("heinote://admin")).toBe("/admin");
    expect(parseDeepLinkToRoute("heinote:///admin")).toBe("/admin");
    expect(parseDeepLinkToRoute("heinote://")).toBe("/");
    expect(parseDeepLinkToRoute("heinote:///")).toBe("/");
    expect(parseDeepLinkToRoute("heinote://open")).toBe("/");
    expect(parseDeepLinkToRoute("heinote://open/")).toBe("/");
  });

  it("parses web+heinote:// links identically", () => {
    expect(parseDeepLinkToRoute("web+heinote://open?page=Page_01&chat=Msg_02")).toBe("/?page=Page_01&chat=Msg_02");
    expect(parseDeepLinkToRoute("WEB+HEINOTE://memos")).toBe("/?action=memo");
    expect(parseDeepLinkToRoute("web+heinote://page/Page_01")).toBe("/?page=Page_01");
  });

  it("rejects unknown schemes, unknown commands, and malformed or unsafe IDs", () => {
    for (const bad of [
      "",
      "   ",
      "https://notes.example.com/?page=p1",
      "http://127.0.0.1:3000/?page=p1",
      "javascript:alert(1)",
      "file:///etc/passwd",
      "data:text/html,hi",
      "heinote://evil.com/steal",
      "heinote://open?page=",
      "heinote://open?page=bad/id",
      "heinote://open?page=bad\\id",
      "heinote://open?page=bad?id",
      "heinote://open?page=bad%3Fid",
      "heinote://open?page=bad#id",
      "heinote://open?page=bad%23id",
      "heinote://open?page=has%20space",
      `heinote://open?page=${"a".repeat(257)}`,
      "heinote://open?page=p1&chat=",
      "heinote://open?page=p1&chat=bad/chat",
      "heinote://open?chat=m1",
      "heinote://open?action=evil",
      "heinote://open?page=p1&action=memo",
      "heinote://page/",
      "heinote://page/p1/extra",
      "heinote://page/bad%2Fid",
      "heinote://memos?page=p1",
      "heinote://user:pass@open?page=p1",
      "heinote://open:8080?page=p1",
      "heinote://open?page=p1\n",
      "heinote://open?page=p1\t",
    ]) {
      expect(parseDeepLinkToRoute(bad), bad).toBeNull();
    }
  });

  it("resolves incoming relative routes, same-origin URLs, and ?protocol= payloads safely", () => {
    const origin = "https://notes.example.com";
    expect(resolveIncomingAppRoute("/?page=Page_1", origin)).toBe("/?page=Page_1");
    expect(resolveIncomingAppRoute("/admin", origin)).toBe("/admin");
    expect(resolveIncomingAppRoute("https://notes.example.com/?page=Page_1&chat=Chat_2", origin)).toBe("/?page=Page_1&chat=Chat_2");
    expect(
      resolveIncomingAppRoute(
        "https://notes.example.com/?protocol=" + encodeURIComponent("web+heinote://open?page=Page_1&chat=Chat_2"),
        origin,
      ),
    ).toBe("/?page=Page_1&chat=Chat_2");
    expect(
      resolveIncomingAppRoute("/?protocol=" + encodeURIComponent("heinote://todos"), origin),
    ).toBe("/?action=todo");
    expect(
      resolveIncomingAppRoute("/?protocol=" + encodeURIComponent("javascript:alert(1)"), origin),
    ).toBe("/");
    expect(resolveIncomingAppRoute("/?protocol=", origin)).toBe("/");

    expect(resolveIncomingAppRoute("https://evil.example.com/?page=Page_1", origin)).toBeNull();
    expect(resolveIncomingAppRoute("//evil.example.com/?page=Page_1", origin)).toBeNull();
    expect(resolveIncomingAppRoute("/\\evil.example.com", origin)).toBeNull();
    expect(resolveIncomingAppRoute("javascript:alert(1)", origin)).toBeNull();
    expect(resolveIncomingAppRoute("", origin)).toBeNull();
  });

  it("builds canonical heinote:// and web+heinote:// links", () => {
    expect(buildDeepLink("heinote", { pageId: "Page_1" })).toBe("heinote://open?page=Page_1");
    expect(buildDeepLink("heinote", { pageId: "Page_1", chatId: "Msg_9" })).toBe("heinote://open?page=Page_1&chat=Msg_9");
    expect(buildDeepLink("web+heinote", { pageId: "Page_1" })).toBe("web+heinote://open?page=Page_1");
    expect(buildDeepLink("heinote", { action: "memo" })).toBe("heinote://memos");
    expect(buildDeepLink("web+heinote", { action: "todo" })).toBe("web+heinote://todos");
    expect(buildDeepLink("heinote", { action: "new" })).toBe("heinote://new");
    expect(buildDeepLink("heinote", {})).toBe("heinote://open");
  });
});
