import { useEffect, useRef } from "react";
import { createId } from "../core/ids";
import { resolveIncomingAppRoute } from "../core/deep-link";
import { readBlobText } from "../core/file-read";
import { isMarkdownFileName, prepareMarkdownPage } from "../core/markdown-import";
import type { NotePage, SpaceSummary, WorkspacePreferences } from "../core/types";
import { subscribeDesktopNavigate } from "../collaboration/client";
import { useSession } from "../features/account/AuthGate";
import {
  refreshLocalFiles,
  selectAndLoadLocalFile,
} from "../features/editor/local-files/local-files-store";
import { linkedPageId } from "../features/editor/mentions";
import { consumePendingShare, type SharedPayload } from "../platform/pwa";
import { routes } from "../platform/schema";
import { useUi, type ToastOptions } from "./ui-context";
import { useWorkspace, type CreatePageOptions } from "./workspace-context";
import { useWorkspaceStore } from "../workspace/workspace-store";
import type { ToastTone } from "../components/Toast";
import type { TodoNavTarget } from "../features/todos/todo-api";

export interface LaunchFileHandle {
  getFile(): Promise<File>;
}

export interface LaunchParams {
  files?: LaunchFileHandle[];
  targetURL?: string;
}

interface LaunchQueue {
  setConsumer(consumer: (params: LaunchParams) => void): void;
}

export interface RouteSession {
  initialRawHref: string | null;
  consumedInitialLaunch: boolean;
  initialRoute: string | null;
  initialRouteUrl: URL;
  openedFromHash: string;
  wantedPage: string | null;
  wantedChat: string | null;
  wantedLocalFile: string | null;
  locating: Set<string>;
  handledPwaAction: boolean;
}

export interface RoutingBrowserEnv {
  getHref(): string;
  getOrigin(): string;
  getPathname(): string;
  getHash(): string;
  replaceUrl(url: string | URL): void;
  focus(): void;
}

export interface RoutingDeps {
  loading: boolean;
  sidebarView: WorkspacePreferences["sidebar_view"];
  activeSpace: SpaceSummary | null;
  getPages(): Record<string, NotePage>;
  getSelectedPageId?: () => string;
  switchSpace(spaceId: string): void;
  createPage(parentId?: string | null, kind?: NotePage["kind"], options?: CreatePageOptions): string | null;
  selectPage(pageId: string): unknown;
  openLocatedPage(wanted: string): Promise<boolean>;
  setPreference<K extends keyof WorkspacePreferences>(key: K, value: WorkspacePreferences[K]): void;
  closeGraph(): void;
  setAdminOpen(open: boolean): void;
  openChat(options?: { pageId?: string; messageId?: string }): void;
  focusMemoComposer(): void;
  setTodoNav(nav: TodoNavTarget): void;
  focusTodoComposer(): void;
  setPendingMemoShare(payload: SharedPayload | null): void;
  selectImport(id: string | null): void;
  toast(message: string, tone?: ToastTone, options?: ToastOptions): void;
  loadLocalFile?: (fileId: string) => void;
}

const DEFAULT_BROWSER_ENV: RoutingBrowserEnv = {
  getHref: () => window.location.href,
  getOrigin: () => window.location.origin,
  getPathname: () => window.location.pathname,
  getHash: () => window.location.hash,
  replaceUrl: (url) => window.history.replaceState(window.history.state, "", url),
  focus: () => { window.focus?.(); },
};

export function createRouteSession(loc?: { href: string; origin: string } | null): RouteSession {
  const initialRawHref = loc ? loc.href : null;
  const initialRoute = loc ? (resolveIncomingAppRoute(loc.href, loc.origin) ?? "/") : null;
  const initialRouteUrl = new URL(initialRoute ?? "/", "http://heinote.local");
  return {
    initialRawHref,
    consumedInitialLaunch: false,
    initialRoute,
    initialRouteUrl,
    openedFromHash: "",
    wantedPage: initialRouteUrl.searchParams.get("page"),
    wantedChat: initialRouteUrl.searchParams.get("chat"),
    wantedLocalFile: initialRouteUrl.searchParams.get("localFile"),
    locating: new Set<string>(),
    handledPwaAction: false,
  };
}

function replaceCurrentUrl(env: RoutingBrowserEnv, mutate: (url: URL) => void): void {
  const currentHref = env.getHref();
  const next = new URL(currentHref);
  mutate(next);
  if (next.href !== currentHref) env.replaceUrl(next);
}

function consumeWantedChat(deps: RoutingDeps, session: RouteSession, targetPageId: string, env: RoutingBrowserEnv): void {
  const chatId = session.wantedChat;
  if (!chatId) return;
  session.wantedChat = null;
  deps.openChat({ pageId: targetPageId, messageId: chatId });
  replaceCurrentUrl(env, (url) => { url.searchParams.delete("chat"); });
}

export function tryOpenWantedPage(
  getDeps: () => RoutingDeps,
  session: RouteSession,
  env: RoutingBrowserEnv = DEFAULT_BROWSER_ENV,
): void {
  const wanted = session.wantedPage;
  if (!wanted) return;
  const deps = getDeps();
  const id = linkedPageId(wanted, deps.getPages());
  if (id) {
    session.wantedPage = null;
    if (deps.sidebarView === "memos" || deps.sidebarView === "todos" || deps.sidebarView === "local") {
      deps.setPreference("sidebar_view", "files");
    }
    deps.selectPage(id);
    consumeWantedChat(deps, session, id, env);
    return;
  }
  if (!deps.loading && !session.locating.has(wanted)) {
    session.locating.add(wanted);
    void deps.openLocatedPage(wanted).then((opened) => {
      if (!opened) return;
      const latest = getDeps();
      if (latest.sidebarView === "memos" || latest.sidebarView === "todos" || latest.sidebarView === "local") {
        latest.setPreference("sidebar_view", "files");
      }
      if (session.wantedPage === wanted) session.wantedPage = null;
      const resolvedId = latest.getSelectedPageId?.() || wanted;
      consumeWantedChat(latest, session, resolvedId, env);
    });
  }
}

export function tryOpenPageFromHash(
  deps: RoutingDeps,
  session: RouteSession,
  env: RoutingBrowserEnv = DEFAULT_BROWSER_ENV,
): void {
  const link = env.getHash();
  if (!link || session.openedFromHash === link) return;
  const id = linkedPageId(link, deps.getPages());
  if (!id) return;
  session.openedFromHash = link;
  if (deps.sidebarView === "memos" || deps.sidebarView === "local") {
    deps.setPreference("sidebar_view", "files");
  }
  deps.selectPage(id);
}

export function openIncomingLocalFile(
  deps: RoutingDeps,
  fileId: string,
  env: RoutingBrowserEnv = DEFAULT_BROWSER_ENV,
): void {
  deps.setAdminOpen(false);
  deps.closeGraph();
  deps.selectImport(null);
  if (deps.activeSpace?.knowledgeBase || deps.activeSpace?.remote) deps.switchSpace("personal");
  deps.setPreference("sidebar_view", "local");
  replaceCurrentUrl(env, (url) => { url.searchParams.delete("localFile"); });
  if (deps.loadLocalFile) {
    deps.loadLocalFile(fileId);
    return;
  }
  void refreshLocalFiles(fileId).then((snap) => {
    if (snap.managed) void selectAndLoadLocalFile(fileId);
  });
}

export function applyRouteAction(
  getDeps: () => RoutingDeps,
  action: string,
  params: URLSearchParams,
  env: RoutingBrowserEnv = DEFAULT_BROWSER_ENV,
): void {
  const cleanActionUrl = () => {
    replaceCurrentUrl(env, (url) => {
      if (url.pathname === "/admin") url.pathname = "/";
      url.searchParams.delete("protocol");
      url.searchParams.delete("action");
      url.searchParams.delete("title");
      url.searchParams.delete("text");
      url.searchParams.delete("url");
    });
  };
  const leaveKnowledgeBase = (deps: RoutingDeps) => {
    deps.setAdminOpen(false);
    deps.closeGraph();
    deps.selectImport(null);
    if (deps.activeSpace?.knowledgeBase) deps.switchSpace("personal");
  };

  const deps = getDeps();
  if (action === "memo") {
    leaveKnowledgeBase(deps);
    deps.setPreference("sidebar_view", "memos");
    deps.focusMemoComposer();
    cleanActionUrl();
    return;
  }
  if (action === "todo") {
    leaveKnowledgeBase(deps);
    deps.setPreference("sidebar_view", "todos");
    deps.setTodoNav({ kind: "active" });
    deps.focusTodoComposer();
    cleanActionUrl();
    return;
  }
  if (action === "new") {
    leaveKnowledgeBase(deps);
    deps.setPreference("sidebar_view", "files");
    deps.createPage(null, "document");
    cleanActionUrl();
    return;
  }
  if (action === "share") {
    const snapshotParams = new URLSearchParams(params);
    cleanActionUrl();
    void consumePendingShare(snapshotParams).then((payload) => {
      if (!payload) return;
      const latest = getDeps();
      leaveKnowledgeBase(latest);
      latest.setPreference("sidebar_view", "memos");
      latest.setPendingMemoShare(payload);
      latest.focusMemoComposer();
    });
    return;
  }
  if (action === "open-file") {
    cleanActionUrl();
  }
}

export function applyIncomingRoute(
  getDeps: () => RoutingDeps,
  session: RouteSession,
  rawRoute: string,
  env: RoutingBrowserEnv = DEFAULT_BROWSER_ENV,
): void {
  if (rawRoute === "") {
    env.focus();
    return;
  }
  const resolved = resolveIncomingAppRoute(rawRoute, env.getOrigin());
  if (!resolved) return;
  const place = new URL(resolved, env.getOrigin());
  const action = place.searchParams.get("action");
  if (action) {
    session.wantedPage = null;
    session.wantedChat = null;
    applyRouteAction(getDeps, action, place.searchParams, env);
    env.focus();
    return;
  }
  const deps = getDeps();
  if (place.pathname === "/admin") {
    session.wantedPage = null;
    session.wantedChat = null;
    deps.setAdminOpen(true);
    if (env.getPathname() !== "/admin") env.replaceUrl("/admin");
    env.focus();
    return;
  }
  deps.setAdminOpen(false);
  if (env.getPathname() === "/admin") {
    replaceCurrentUrl(env, (url) => { url.pathname = "/"; });
  }
  const targetLocalFile = place.searchParams.get("localFile");
  if (targetLocalFile) {
    session.wantedPage = null;
    session.wantedChat = null;
    openIncomingLocalFile(deps, targetLocalFile, env);
    env.focus();
    return;
  }
  const targetPage = place.searchParams.get("page") ?? (place.hash.length > 1 ? place.hash : null);
  const targetChat = place.searchParams.get("chat");
  if (targetPage) {
    deps.closeGraph();
    deps.selectImport(null);
    session.locating.delete(targetPage);
  }
  session.wantedPage = targetPage;
  session.wantedChat = targetChat;
  tryOpenWantedPage(getDeps, session, env);
  env.focus();
}

export async function importLaunchedMarkdownFiles(
  deps: RoutingDeps,
  handles: LaunchFileHandle[],
): Promise<void> {
  const loaded: File[] = [];
  for (const handle of handles) {
    try {
      const file = await handle.getFile();
      if (isMarkdownFileName(file.name)) loaded.push(file);
    } catch {
      // Skip unreadable handles.
    }
  }
  if (!loaded.length) {
    deps.toast("仅支持打开 .md 或 .markdown 文件", "info");
    return;
  }
  deps.setAdminOpen(false);
  deps.closeGraph();
  deps.setPreference("sidebar_view", "files");
  let lastTitle = "";
  let count = 0;
  try {
    for (let i = 0; i < loaded.length; i += 1) {
      const file = loaded[i];
      const text = await readBlobText(file, { label: file.name });
      const { title, blockTree } = prepareMarkdownPage(file.name, text, () => createId("block"));
      const id = deps.createPage(null, "document", {
        title,
        blockTree,
        select: i === loaded.length - 1,
      });
      if (id) {
        count += 1;
        lastTitle = title;
      }
    }
  } catch (error) {
    deps.toast(error instanceof Error ? error.message : "读取 Markdown 文件失败", "error");
    return;
  }
  if (count === 1) deps.toast(`已导入《${lastTitle}》`, "success");
  else if (count > 1) deps.toast(`已导入 ${count} 篇 Markdown 笔记`, "success");
}

export function handleLaunchQueueParams(
  getDeps: () => RoutingDeps,
  session: RouteSession,
  params: LaunchParams | null | undefined,
  env: RoutingBrowserEnv = DEFAULT_BROWSER_ENV,
): void {
  const handles = params?.files ?? [];
  if (handles.length > 0) {
    void importLaunchedMarkdownFiles(getDeps(), handles);
    return;
  }
  if (typeof params?.targetURL === "string" && params.targetURL.trim()) {
    let normalizedIncomingHref = params.targetURL;
    try {
      normalizedIncomingHref = new URL(params.targetURL, env.getOrigin()).href;
    } catch {
      // Keep raw value for resolver validation.
    }
    if (!session.consumedInitialLaunch && session.initialRawHref && normalizedIncomingHref === session.initialRawHref) {
      session.consumedInitialLaunch = true;
      return;
    }
    session.consumedInitialLaunch = true;
    applyIncomingRoute(getDeps, session, params.targetURL, env);
  }
}

function usePwaLaunchQueue(
  loading: boolean,
  userPresent: boolean,
  sessionRef: { current: RouteSession | null },
  depsRef: { current: RoutingDeps },
): void {
  useEffect(() => {
    if (loading || !userPresent || typeof window === "undefined") return;
    const queue = (window as unknown as { launchQueue?: LaunchQueue }).launchQueue;
    if (!queue?.setConsumer) return;
    const session = sessionRef.current!;
    queue.setConsumer((params) => handleLaunchQueueParams(() => depsRef.current, session, params));
  }, [depsRef, loading, sessionRef, userPresent]);
}

/** Coordinates incoming URLs, hash links, `?page=` URL sync, PWA launcher
 *  actions / Web Share Target, Desktop WS navigation, and `launchQueue` files. */
export function useAppRouting(): void {
  const {
    selectedPageId, loading, preferences, activeSpace, switchSpace, createPage, selectPage, openLocatedPage, setPreference, closeGraph,
  } = useWorkspace();
  const store = useWorkspaceStore();
  const { user } = useSession();
  const {
    toast, setAdminOpen, openChat, focusMemoComposer, setTodoNav, focusTodoComposer, setPendingMemoShare, selectImport,
  } = useUi();

  const sessionRef = useRef<RouteSession | null>(null);
  if (sessionRef.current === null) {
    sessionRef.current = createRouteSession(typeof window !== "undefined" ? window.location : null);
  }
  const deps: RoutingDeps = {
    loading, sidebarView: preferences.sidebar_view, activeSpace,
    getPages: () => store.getState().pages,
    getSelectedPageId: () => selectedPageId,
    switchSpace, createPage, selectPage, openLocatedPage, setPreference, closeGraph,
    setAdminOpen, openChat, focusMemoComposer, setTodoNav, focusTodoComposer, setPendingMemoShare, selectImport, toast,
  };
  const depsRef = useRef<RoutingDeps>(deps);
  depsRef.current = deps;

  useEffect(() => {
    if (typeof window === "undefined") return;
    const initialRoute = sessionRef.current?.initialRoute;
    if (new URLSearchParams(window.location.search).has("protocol") && initialRoute) {
      window.history.replaceState(window.history.state, "", initialRoute);
    }
  }, []);

  useEffect(() => {
    const session = sessionRef.current!;
    const getDeps = () => depsRef.current;
    const openFromHash = () => tryOpenPageFromHash(depsRef.current, session);
    const open = () => {
      tryOpenWantedPage(getDeps, session);
      openFromHash();
    };
    open();
    const stopStore = store.subscribe(open);
    window.addEventListener("hashchange", openFromHash);
    const stopRoutes = routes.listen((route) => applyIncomingRoute(getDeps, session, route));
    return () => {
      stopStore();
      stopRoutes();
      window.removeEventListener("hashchange", openFromHash);
    };
  }, [loading, store]);

  /* The address says which page is open (`?page=<id>`) so the desktop can tell
     an agent where the window is (`whats_open`). Replaced, never pushed. */
  useEffect(() => {
    if (loading) return;
    replaceCurrentUrl(DEFAULT_BROWSER_ENV, (url) => {
      if (selectedPageId) url.searchParams.set("page", selectedPageId);
      else url.searchParams.delete("page");
    });
  }, [loading, selectedPageId]);

  /* UC-72: handle PWA launcher shortcuts (?action=memo|new) and Web Share Target (?action=share) once ready. */
  useEffect(() => {
    const session = sessionRef.current!;
    if (loading || session.handledPwaAction) return;
    session.handledPwaAction = true;
    if (session.initialRouteUrl.pathname === "/admin") depsRef.current.setAdminOpen(true);
    const action = session.initialRouteUrl.searchParams.get("action");
    if (action) applyRouteAction(() => depsRef.current, action, new URLSearchParams(session.initialRouteUrl.search));
  }, [loading]);

  /* Desktop protocol / launcher in-place window navigation over the local WebSocket. */
  useEffect(() => {
    if (loading || !user) return;
    const session = sessionRef.current!;
    const initialLocal = session.wantedLocalFile;
    if (initialLocal) {
      session.wantedLocalFile = null;
      openIncomingLocalFile(depsRef.current, initialLocal);
    } else {
      void refreshLocalFiles();
    }
    return subscribeDesktopNavigate((path) => applyIncomingRoute(() => depsRef.current, session, path));
  }, [loading, user]);

  usePwaLaunchQueue(loading, Boolean(user), sessionRef, depsRef);
}
