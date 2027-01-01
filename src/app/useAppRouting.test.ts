import { describe, expect, it, vi } from "vitest";
import type { NotePage } from "../core/types";
import {
  applyIncomingRoute,
  createRouteSession,
  handleLaunchQueueParams,
  importLaunchedMarkdownFiles,
  tryOpenPageFromHash,
  type RoutingBrowserEnv,
  type RoutingDeps,
} from "./useAppRouting";

function makePage(id: string): NotePage {
  return {
    id,
    title: id,
    icon: "",
    kind: "document",
    parent_id: null,
    block_tree: { by_id: {} },
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    created_by: "u1",
    updated_by: "u1",
  };
}

function makeEnv(initialHref = "https://notes.example.com/"): RoutingBrowserEnv & { url: URL; focused: number } {
  const state = {
    url: new URL(initialHref),
    focused: 0,
    getHref: () => state.url.href,
    getOrigin: () => state.url.origin,
    getPathname: () => state.url.pathname,
    getHash: () => state.url.hash,
    replaceUrl: (next: string | URL) => {
      state.url = next instanceof URL ? new URL(next.href) : new URL(next, state.url.origin);
    },
    focus: () => { state.focused += 1; },
  };
  return state;
}

function makeDeps(overrides: Partial<RoutingDeps> = {}): RoutingDeps {
  return {
    loading: false,
    sidebarView: "files",
    activeSpace: null,
    getPages: () => ({}),
    switchSpace: vi.fn(),
    createPage: vi.fn(() => "page_new"),
    selectPage: vi.fn(),
    openLocatedPage: vi.fn(async () => true),
    setPreference: vi.fn(),
    closeGraph: vi.fn(),
    setAdminOpen: vi.fn(),
    openChat: vi.fn(),
    focusMemoComposer: vi.fn(),
    setTodoNav: vi.fn(),
    focusTodoComposer: vi.fn(),
    setPendingMemoShare: vi.fn(),
    selectImport: vi.fn(),
    toast: vi.fn(),
    loadLocalFile: vi.fn(),
    ...overrides,
  };
}

describe("useAppRouting helpers", () => {
  it("extracts page, chat, and localFile targets from initial URL and ?protocol= deep links", () => {
    const protocolHref =
      "https://notes.example.com/?protocol=" + encodeURIComponent("web+heinote://open?page=Page_1&chat=Msg_2");
    const session = createRouteSession({ href: protocolHref, origin: "https://notes.example.com" });
    expect(session.initialRoute).toBe("/?page=Page_1&chat=Msg_2");
    expect(session.wantedPage).toBe("Page_1");
    expect(session.wantedChat).toBe("Msg_2");
    expect(session.wantedLocalFile).toBeNull();
  });

  it("routes deep-link actions (memo, todo, new), /admin, and ?localFile= cleanly", () => {
    const env = makeEnv("https://notes.example.com/admin?action=memo&title=x");
    const session = createRouteSession({ href: env.getHref(), origin: env.getOrigin() });
    const deps = makeDeps({
      activeSpace: {
        spaceId: "kb1",
        name: "KB",
        role: "owner",
        canInvite: true,
        canManageRoles: true,
        canRemoveMembers: true,
        canLeave: false,
        knowledgeBase: {
          homePageId: "r1",
          description: "",
          archived: false,
          sort: "manual",
          revision: 1,
          createdAt: "2026-01-01T00:00:00Z",
        },
      },
    });

    applyIncomingRoute(() => deps, session, "/?protocol=" + encodeURIComponent("heinote://memos"), env);
    expect(deps.switchSpace).toHaveBeenCalledWith("personal");
    expect(deps.setPreference).toHaveBeenCalledWith("sidebar_view", "memos");
    expect(deps.focusMemoComposer).toHaveBeenCalledTimes(1);
    expect(env.url.pathname).toBe("/");
    expect(env.url.search).toBe("");

    applyIncomingRoute(() => deps, session, "/?action=todo", env);
    expect(deps.setPreference).toHaveBeenCalledWith("sidebar_view", "todos");
    expect(deps.setTodoNav).toHaveBeenCalledWith({ kind: "active" });
    expect(deps.focusTodoComposer).toHaveBeenCalledTimes(1);

    applyIncomingRoute(() => deps, session, "/?action=new", env);
    expect(deps.createPage).toHaveBeenCalledWith(null, "document");

    applyIncomingRoute(() => deps, session, "/admin", env);
    expect(deps.setAdminOpen).toHaveBeenCalledWith(true);
    expect(env.url.pathname).toBe("/admin");

    applyIncomingRoute(() => deps, session, "/?localFile=lf_1", env);
    expect(deps.setAdminOpen).toHaveBeenCalledWith(false);
    expect(deps.setPreference).toHaveBeenCalledWith("sidebar_view", "local");
    expect(deps.loadLocalFile).toHaveBeenCalledWith("lf_1");
    expect(env.url.pathname).toBe("/");
    expect(env.url.searchParams.has("localFile")).toBe(false);
  });

  it("selects an already-loaded page with ?chat=, strips chat param, and switches off feed views", () => {
    const env = makeEnv("https://notes.example.com/?page=Page_1&chat=Msg_9");
    const session = createRouteSession({ href: env.getHref(), origin: env.getOrigin() });
    const deps = makeDeps({
      sidebarView: "memos",
      getPages: () => ({ Page_1: makePage("Page_1") }),
    });

    applyIncomingRoute(() => deps, session, "/?page=Page_1&chat=Msg_9", env);
    expect(deps.setPreference).toHaveBeenCalledWith("sidebar_view", "files");
    expect(deps.selectPage).toHaveBeenCalledWith("Page_1");
    expect(deps.openChat).toHaveBeenCalledWith({ pageId: "Page_1", messageId: "Msg_9" });
    expect(env.url.searchParams.has("chat")).toBe(false);
    expect(session.wantedPage).toBeNull();
  });

  it("deduplicates hash opens and ignores unsafe external routes", () => {
    const env = makeEnv("https://notes.example.com/#Page_1");
    const session = createRouteSession({ href: env.getHref(), origin: env.getOrigin() });
    const deps = makeDeps({
      sidebarView: "local",
      getPages: () => ({ Page_1: makePage("Page_1") }),
    });

    tryOpenPageFromHash(deps, session, env);
    tryOpenPageFromHash(deps, session, env);
    expect(deps.selectPage).toHaveBeenCalledTimes(1);
    expect(deps.setPreference).toHaveBeenCalledWith("sidebar_view", "files");

    applyIncomingRoute(() => deps, session, "https://evil.example.com/?page=Page_1", env);
    expect(env.focused).toBe(0);
  });

  it("suppresses initial duplicate launchQueue targetURL and imports markdown files", async () => {
    const env = makeEnv("https://notes.example.com/?page=Page_1");
    const session = createRouteSession({ href: env.getHref(), origin: env.getOrigin() });
    const deps = makeDeps({ getPages: () => ({ Page_1: makePage("Page_1") }) });

    handleLaunchQueueParams(() => deps, session, { targetURL: "https://notes.example.com/?page=Page_1" }, env);
    expect(deps.selectPage).not.toHaveBeenCalled();

    handleLaunchQueueParams(() => deps, session, { targetURL: "https://notes.example.com/?page=Page_1" }, env);
    expect(deps.selectPage).toHaveBeenCalledWith("Page_1");

    const mdFile = new File(["# Hello\nBody"], "hello.md", { type: "text/markdown" });
    await importLaunchedMarkdownFiles(deps, [{ getFile: async () => mdFile }]);
    expect(deps.createPage).toHaveBeenCalledTimes(1);
    expect(deps.toast).toHaveBeenCalledWith(expect.stringContaining("已导入《"), "success");

    const txtFile = new File(["nope"], "notes.txt", { type: "text/plain" });
    await importLaunchedMarkdownFiles(deps, [{ getFile: async () => txtFile }]);
    expect(deps.toast).toHaveBeenCalledWith("仅支持打开 .md 或 .markdown 文件", "info");
  });

  it("opens chat using the resolved canonical page ID after locating a legacy short prefix", async () => {
    const fullId = "217b669f-4b9b-4c3a-8eaf-13958a502815";
    const env = makeEnv("https://notes.example.com/?page=217b669f&chat=Msg_7");
    const session = createRouteSession({ href: env.getHref(), origin: env.getOrigin() });
    let currentSelected = "";
    const deps = makeDeps({
      getSelectedPageId: () => currentSelected,
      openLocatedPage: vi.fn(async () => {
        currentSelected = fullId;
        return true;
      }),
    });

    applyIncomingRoute(() => deps, session, "/?page=217b669f&chat=Msg_7", env);
    await vi.waitFor(() => {
      expect(deps.openChat).toHaveBeenCalledWith({ pageId: fullId, messageId: "Msg_7" });
    });
    expect(session.wantedPage).toBeNull();
  });
});
