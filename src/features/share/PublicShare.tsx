import { Globe } from "lucide-react";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useThemeAttribute } from "../../workspace/ui-context";
import { useLayer } from "../../hooks/layer-stack";
import { downloadFileName } from "../../core/files";
import { githubMessages, type GithubResult } from "../../core/github-auth";
import { imeComposing } from "../../core/keyboard";
import { buildQuoteSnapshot, normalizeChatMode, supportsPageChat } from "../../core/page-chat";
import type { StoredFile } from "../../core/types";
import { useFold } from "../../hooks/useFold";
import { api, ApiError, errorMessage } from "../account/api";
import type { ChatPageCandidate, ChatQuoteDraft } from "../chat/PageChatDrawer";
import { clearLanding, LAND_EVENT, requestLanding } from "../../core/landing";
import { buildTree, type PageTree } from "../sidebar/tree";
import {
  buildPublicPageHref,
  PublicShareShell,
  type PublicDocument,
  type PublicSearchSelection,
} from "./PublicShareShell";
import { PublicWorkspaceHost } from "./PublicWorkspaceHost";
import { titleOf, type ReaderContext } from "./reader";
import "./public-reader.css";

const PublicChatHost = lazy(() => import("./PublicChatHost").then((module) => ({ default: module.PublicChatHost })));
const PublicJoinModal = lazy(() => import("./PublicJoinModal").then((module) => ({ default: module.PublicJoinModal })));
const FilePreviewModal = lazy(() => import("../editor/FilePreviewModal").then((module) => ({ default: module.FilePreviewModal })));

interface PublicDocState {
  document: PublicDocument | null;
  loading: boolean;
  error: string;
  unavailable: boolean;
}

interface PublicJoinState {
  open: boolean;
  purpose: "join" | "chat";
  autoJoinPending: boolean;
  error: string;
  githubSignupTicket: string | null;
  githubNotice: GithubResult | null;
}

interface PublicChatState {
  open: boolean;
  targetMsgId: string | null;
  targetNonce: number;
  initialQuote: ChatQuoteDraft | null;
}

const INITIAL_JOIN_STATE: PublicJoinState = {
  open: false,
  purpose: "join",
  autoJoinPending: false,
  error: "",
  githubSignupTicket: null,
  githubNotice: null,
};

function readInlinePublicBootstrap(expectedToken: string): PublicDocument | null {
  if (typeof window === "undefined" || !expectedToken) return null;
  const el = window.document.getElementById("heinote-public-bootstrap");
  if (!el) return null;
  const raw = el.textContent ?? "";
  el.remove();
  if (!raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as PublicDocument;
    if (!parsed || !Array.isArray(parsed.pages) || !parsed.share) return null;
    const matched = parsed.share.token === expectedToken
      || (parsed.share.slug && parsed.share.slug.toLowerCase() === expectedToken.toLowerCase());
    return matched ? parsed : null;
  } catch {
    return null;
  }
}

function selectedPage(): string {
  if (typeof window === "undefined") return "";
  const queryPage = new URLSearchParams(window.location.search).get("page");
  if (queryPage) return queryPage;
  return new URLSearchParams(window.location.hash.slice(1)).get("page") ?? "";
}

function selectedChatMessage(): string | null {
  return new URLSearchParams(window.location.hash.slice(1)).get("chat");
}

function tokenFromPath(): string {
  const match = window.location.pathname.match(/^\/s\/([^/]+)\/?$/);
  if (!match) return "";
  try { return decodeURIComponent(match[1]); } catch { return ""; }
}

/** A stored file's bytes on the public route, keyed by its path. */
function fileHref(file: { path: string }, token: string): string {
  return `/api/public/${encodeURIComponent(token)}/files?path=${encodeURIComponent(file.path)}`;
}

function subscribeCanDockChat(onChange: () => void): () => void {
  if (typeof window === "undefined" || !window.matchMedia) return () => {};
  const mq = window.matchMedia("(min-width: 860px)");
  mq.addEventListener("change", onChange);
  return () => mq.removeEventListener("change", onChange);
}

function getCanDockChat(): boolean {
  if (typeof window === "undefined") return true;
  return window.matchMedia ? window.matchMedia("(min-width: 860px)").matches : window.innerWidth >= 860;
}

function useCanDockChat(): boolean {
  return useSyncExternalStore(subscribeCanDockChat, getCanDockChat, () => true);
}

/** Standalone public route. It does not require a workspace or a session. */
export function PublicShare({ token: tokenProp, siteRoot = false }: { token?: string; siteRoot?: boolean } = {}) {
  const token = tokenProp ?? tokenFromPath();
  const initialBootstrapRef = useRef<{ token: string; doc: PublicDocument | null } | null>(null);
  if (initialBootstrapRef.current === null) {
    initialBootstrapRef.current = { token, doc: readInlinePublicBootstrap(token) };
  }
  useThemeAttribute("system");

  const [docState, setDocState] = useState<PublicDocState>(() => ({
    document: initialBootstrapRef.current?.doc ?? null,
    loading: !initialBootstrapRef.current?.doc,
    error: "",
    unavailable: false,
  }));
  const { document, loading, error, unavailable } = docState;
  const [revision, setRevision] = useState(0);
  const [pageId, setPageId] = useState(selectedPage);
  const [navOpen, setNavOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [previewingFile, setPreviewingFile] = useState<StoredFile | null>(null);
  const [joinState, setJoinState] = useState<PublicJoinState>(INITIAL_JOIN_STATE);
  const [viewerVersion, setViewerVersion] = useState(0);
  const [chatState, setChatState] = useState<PublicChatState>(() => {
    const initialMsg = selectedChatMessage();
    return { open: Boolean(initialMsg), targetMsgId: initialMsg, targetNonce: 0, initialQuote: null };
  });
  const [liveChatCounts, setLiveChatCounts] = useState<Record<string, number>>({});
  const [fullscreen, setFullscreen] = useState(
    () => typeof window !== "undefined" && new URLSearchParams(window.location.search).get("fullscreen") === "1",
  );

  const parsedQueryRef = useRef(false);
  const tokenRef = useRef(token);
  tokenRef.current = token;
  const mobile = useFold();
  const canDockChatWidth = useCanDockChat();

  useEffect(() => {
    if (parsedQueryRef.current || typeof window === "undefined") return;
    parsedQueryRef.current = true;
    const params = new URLSearchParams(window.location.search);
    const wantsJoin = params.get("join") === "1";
    const ticket = params.get("github_signup");
    const code = params.get("github");
    if (ticket) {
      setJoinState((prev) => ({ ...prev, githubSignupTicket: ticket, open: true }));
    } else if (code && Object.hasOwn(githubMessages, code)) {
      setJoinState((prev) => ({ ...prev, githubNotice: code as GithubResult, open: true }));
    } else if (wantsJoin) {
      setJoinState((prev) => ({ ...prev, autoJoinPending: true }));
    }
    if (params.has("join") || params.has("github_signup") || params.has("github")) {
      const url = new URL(window.location.href);
      url.searchParams.delete("join");
      url.searchParams.delete("github_signup");
      url.searchParams.delete("github");
      window.history.replaceState(null, "", url);
    }
  }, []);

  useEffect(() => {
    const changed = () => {
      setPageId(selectedPage());
      const chatMsg = selectedChatMessage();
      if (chatMsg) {
        setChatState((prev) => ({ ...prev, targetMsgId: chatMsg, open: true }));
      }
      setNavOpen(false);
      setSearchOpen(false);
    };
    window.addEventListener("hashchange", changed);
    window.addEventListener("popstate", changed);
    return () => {
      window.removeEventListener("hashchange", changed);
      window.removeEventListener("popstate", changed);
    };
  }, []);

  useEffect(() => {
    setSearchOpen(false);
    setJoinState((prev) => (prev.open || prev.error ? { ...prev, open: false, error: "" } : prev));
  }, [token]);

  const handleLiveChatCount = useCallback((targetPageId: string, count: number) => {
    setLiveChatCounts((prev) => (prev[targetPageId] === count ? prev : { ...prev, [targetPageId]: count }));
  }, []);

  useEffect(() => {
    if (revision === 0 && initialBootstrapRef.current?.token === token && initialBootstrapRef.current.doc) {
      // Initial document was already hydrated from SSR bootstrap JSON; skip duplicate round-trip.
      initialBootstrapRef.current = { token, doc: null };
      setDocState((prev) => (prev.loading ? { ...prev, loading: false } : prev));
      return;
    }
    if (!token) {
      setDocState({ document: null, loading: false, error: "链接无效", unavailable: true });
      return;
    }
    const controller = new AbortController();
    setDocState({ document: null, loading: true, error: "", unavailable: false });
    void api<PublicDocument>(`/api/public/${encodeURIComponent(token)}`, { signal: controller.signal }).then((next) => {
      if (!controller.signal.aborted) {
        setDocState({ document: next, loading: false, error: "", unavailable: false });
      }
    }).catch((reason) => {
      if (controller.signal.aborted) return;
      const missing = reason instanceof ApiError && [403, 404, 410].includes(reason.status);
      setDocState({
        document: null,
        loading: false,
        error: missing ? "链接已失效，或页面已停止公开。" : errorMessage(reason),
        unavailable: missing,
      });
    });
    return () => controller.abort();
  }, [token, revision]);

  const refreshDocument = useCallback(async () => {
    if (!token) return;
    const expectedToken = token;
    try {
      const next = await api<PublicDocument>(`/api/public/${encodeURIComponent(token)}`);
      if (tokenRef.current === expectedToken) {
        setDocState((prev) => ({ ...prev, document: next }));
        setViewerVersion((v) => v + 1);
      }
    } catch (reason) {
      if (tokenRef.current !== expectedToken) return;
      if (reason instanceof ApiError && [403, 404, 410].includes(reason.status)) {
        setDocState((prev) => ({ ...prev, unavailable: true, error: "链接已失效，或页面已停止公开。" }));
      }
    }
  }, [token]);

  const autoJoinPending = joinState.autoJoinPending;
  useEffect(() => {
    if (!document || loading || !autoJoinPending || !token) return;
    if (!document.viewer.user || document.viewer.membership !== "none" || document.viewer.joinRequest?.status === "pending" || !document.share.allowJoin) {
      setJoinState((prev) => ({ ...prev, autoJoinPending: false, open: true }));
      return;
    }
    setJoinState((prev) => ({ ...prev, autoJoinPending: false }));
    let note = "";
    try {
      const storageKey = `heinote:share-join-note:${token}`;
      note = window.sessionStorage.getItem(storageKey) ?? "";
      window.sessionStorage.removeItem(storageKey);
    } catch { /* ignore storage restrictions */ }
    void api(`/api/public/${encodeURIComponent(token)}/join-requests`, {
      method: "POST",
      body: JSON.stringify({ note }),
    })
      .catch((reason) => {
        setJoinState((prev) => ({ ...prev, error: errorMessage(reason) }));
      })
      .finally(() => {
        void refreshDocument().finally(() => setJoinState((prev) => ({ ...prev, open: true })));
      });
  }, [autoJoinPending, document, loading, refreshDocument, token]);

  const isPendingJoin = Boolean(document && document.viewer.membership === "none" && document.viewer.joinRequest?.status === "pending");
  useEffect(() => {
    if (!isPendingJoin || !token) return;
    const check = () => {
      if (window.document.visibilityState === "visible") void refreshDocument();
    };
    window.addEventListener("focus", check);
    window.document.addEventListener("visibilitychange", check);
    const timer = window.setInterval(check, 10_000);
    return () => {
      window.removeEventListener("focus", check);
      window.document.removeEventListener("visibilitychange", check);
      window.clearInterval(timer);
    };
  }, [isPendingJoin, refreshDocument, token]);

  const pagesMap = useMemo(() => new Map((document?.pages ?? []).map((page) => [page.id, page])), [document]);
  const root = document?.pages.find((page) => !page.parent_id || !pagesMap.has(page.parent_id)) ?? document?.pages[0];
  const active = pageId ? pagesMap.get(pageId) ?? root : root;

  const effectiveShareKey = document?.share.slug || token;
  const pageHrefFor = useCallback(
    (id: string) => buildPublicPageHref(id, root?.id, effectiveShareKey, siteRoot),
    [effectiveShareKey, root?.id, siteRoot],
  );

  const context = useMemo<ReaderContext>(() => ({
    pages: pagesMap,
    fileHref: (file) => fileHref(file, token),
    pageHref: (id) => (pagesMap.has(id) ? pageHrefFor(id) : undefined),
    unresolvedPageLabel: "未公开页面",
    onFileClick: (file) => setPreviewingFile(file),
  }), [pageHrefFor, pagesMap, token]);

  const tree = useMemo<PageTree | undefined>(() => (document
    ? buildTree(Object.fromEntries(document.pages.map((page) => [page.id, page])), "name")
    : undefined), [document]);
  const listedCount = tree ? tree.roots.length + [...tree.children.values()].reduce((count, pages) => count + pages.length, 0) : 0;
  const hasNav = Boolean(tree && listedCount > 1);

  useEffect(() => {
    if (!hasNav) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || imeComposing(event)) return;
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
      if (event.key.toLowerCase() !== "k") return;
      event.preventDefault();
      setSearchOpen(true);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [hasNav]);

  useEffect(() => {
    if (!document) return;
    const previous = window.document.title;
    const rootTitle = root ? titleOf(root) : document.title;
    const activeTitle = active ? titleOf(active) : rootTitle;
    if (document.share.presentation === "site") {
      window.document.title = !active || (root && active.id === root.id)
        ? rootTitle
        : `${activeTitle} · ${rootTitle}`;
    } else {
      window.document.title = `${activeTitle} · HeiNote`;
    }
    return () => { window.document.title = previous; };
  }, [active, document, root]);

  const exitFullscreen = useCallback(() => {
    setFullscreen(false);
    if (typeof window !== "undefined" && window.document.fullscreenElement) {
      void window.document.exitFullscreen().catch(() => undefined);
    }
  }, []);
  useLayer(fullscreen, exitFullscreen, { phase: "bubble" });

  const closeChat = useCallback(() => {
    setChatState((prev) => ({ ...prev, open: false, initialQuote: null }));
  }, []);

  const navigateToPage = useCallback((targetId: string) => {
    const nextUrl = pageHrefFor(targetId);
    const currentUrl = `${window.location.pathname}${window.location.search}`;
    if (currentUrl !== nextUrl || window.location.hash) {
      window.history.pushState(null, "", nextUrl);
    }
    setPageId(targetId);
    setNavOpen(false);
    setSearchOpen(false);
  }, [pageHrefFor]);

  const handleSelectSearchHit = useCallback((hit: PublicSearchSelection, query: string) => {
    const trimmed = query.trim();
    if (hit.chatMessageId) {
      clearLanding();
      setSearchOpen(false);
      navigateToPage(hit.page.id);
      setChatState((prev) => ({ ...prev, targetMsgId: hit.chatMessageId ?? null, open: true }));
      return;
    }
    if (hit.blockId) requestLanding(hit.page.id, hit.blockId, trimmed || undefined);
    else clearLanding();
    setSearchOpen(false);
    navigateToPage(hit.page.id);
    if (hit.blockId) {
      window.requestAnimationFrame(() => window.dispatchEvent(new Event(LAND_EVENT)));
    }
  }, [navigateToPage]);

  const publicChatMode = normalizeChatMode(document?.share.chatMode);
  const chatVisible = Boolean(active && supportsPageChat(active.kind) && publicChatMode !== "hidden");
  const publicPageCandidates = useMemo<ChatPageCandidate[]>(
    () => (document?.pages ?? [])
      .filter((p) => supportsPageChat(p.kind))
      .map((p) => ({ id: p.id, title: titleOf(p), icon: p.icon || "" })),
    [document?.pages],
  );
  const activeChatCount = active && active.id in liveChatCounts
    ? liveChatCounts[active.id]!
    : (document?.share.chatCounts?.[active?.id ?? ""] ?? 0);

  if (loading || error || !document || !active) {
    return (
      <main className="public-reader">
        <header className="public-reader__head">
          <a href="/" className="public-reader__brand">HeiNote</a>
          <span className="public-reader__badge"><Globe size={14} aria-hidden="true" />公开阅读</span>
        </header>
        {loading ? <p className="public-reader__status account-muted" role="status">正在加载笔记…</p>
          : error ? <section className="public-reader__status"><h1>{unavailable ? "无法打开此页" : "加载失败"}</h1><p className="account-error" role="alert">{error}</p>
            <button type="button" className="btn btn--outline" onClick={() => setRevision((current) => current + 1)}>重试</button></section>
          : <p className="public-reader__status account-muted">暂无公开内容</p>}
      </main>
    );
  }

  const publicChatDocked = Boolean(chatVisible && chatState.open && !mobile && canDockChatWidth);
  const publicChatDrawer = chatVisible && chatState.open ? (
    <Suspense fallback={null}>
      <PublicChatHost
        token={token}
        open={chatState.open}
        docked={publicChatDocked}
        chatMode={publicChatMode}
        active={active}
        pageTitle={titleOf(active)}
        publicShareUrl={pageHrefFor(active.id)}
        pages={publicPageCandidates}
        viewerVersion={viewerVersion}
        targetMessageId={chatState.targetMsgId}
        targetNonce={chatState.targetNonce}
        initialQuote={chatState.initialQuote}
        onClearTarget={() => setChatState((prev) => ({ ...prev, targetMsgId: null }))}
        onClose={closeChat}
        onNavigatePage={navigateToPage}
        onLocateBlock={(blockId, quotePreview) => {
          requestLanding(active.id, blockId, quotePreview);
          window.requestAnimationFrame(() => window.dispatchEvent(new Event(LAND_EVENT)));
          if (mobile) setChatState((prev) => ({ ...prev, open: false }));
        }}
        resolveFileUrl={(file) => fileHref(file, token)}
        onRequestLogin={() => setJoinState((prev) => ({ ...prev, open: true, purpose: "chat", error: "" }))}
        onCountChange={handleLiveChatCount}
      />
    </Suspense>
  ) : null;

  return (
    <PublicWorkspaceHost
      token={token}
      pages={document.pages}
      selectedPageId={active.id}
      onSelectPage={navigateToPage}
    >
      <PublicShareShell
        key={token}
        token={token}
        siteRoot={siteRoot}
        document={document}
        pagesMap={pagesMap}
        root={root ?? active}
        active={active}
        tree={tree}
        listedCount={listedCount}
        context={context}
        mobile={mobile}
        fullscreen={fullscreen}
        onEnterFullscreen={() => setFullscreen(true)}
        onExitFullscreen={exitFullscreen}
        navOpen={navOpen}
        onOpenNav={() => setNavOpen(true)}
        onCloseNav={() => setNavOpen(false)}
        onSelectPage={navigateToPage}
        searchOpen={searchOpen}
        onOpenSearch={() => setSearchOpen(true)}
        onCloseSearch={() => setSearchOpen(false)}
        onSelectSearchHit={handleSelectSearchHit}
        onOpenJoin={() => setJoinState((prev) => ({ ...prev, open: true, purpose: "join", error: "" }))}
        chatVisible={chatVisible}
        chatSearchEnabled={publicChatMode !== "hidden"}
        chatOpen={chatState.open}
        chatDocked={publicChatDocked}
        chatPanel={publicChatDrawer}
        chatCount={activeChatCount}
        onToggleChat={() => setChatState((prev) => ({ ...prev, open: !prev.open }))}
        onCloseChat={closeChat}
        onQuoteInChat={chatVisible && publicChatMode === "open" ? (quote) => {
          setChatState((prev) => ({
            ...prev,
            open: true,
            initialQuote: {
              ...quote,
              snapshot: buildQuoteSnapshot(active, quote.blockId, quote.preview),
            },
          }));
        } : undefined}
        onOpenChatFromQuote={chatVisible ? (messageId) => {
          setChatState((prev) => ({
            ...prev,
            open: true,
            targetMsgId: messageId,
            targetNonce: Date.now() + Math.random(),
          }));
        } : undefined}
      />
      {!publicChatDocked ? publicChatDrawer : null}
      {joinState.open ? (
        <Suspense fallback={null}>
          <PublicJoinModal
            open={joinState.open}
            purpose={joinState.purpose}
            token={token}
            pageTitle={document.title || titleOf(active)}
            activePageId={active.id}
            share={document.share}
            viewer={document.viewer}
            githubSignupTicket={joinState.githubSignupTicket}
            githubNotice={joinState.githubNotice}
            initialError={joinState.error}
            onClearGithubSignup={() => setJoinState((prev) => ({ ...prev, githubSignupTicket: null }))}
            onClearGithubNotice={() => setJoinState((prev) => ({ ...prev, githubNotice: null }))}
            onRefresh={refreshDocument}
            onClose={() => setJoinState((prev) => ({ ...prev, open: false, error: "" }))}
          />
        </Suspense>
      ) : null}
      {previewingFile ? (
        <Suspense fallback={null}>
          <FilePreviewModal
            file={previewingFile}
            streamUrl={fileHref(previewingFile, token)}
            downloadUrl={`${fileHref(previewingFile, token)}&download=1&name=${encodeURIComponent(downloadFileName(previewingFile))}`}
            onClose={() => setPreviewingFile(null)}
          />
        </Suspense>
      ) : null}
    </PublicWorkspaceHost>
  );
}
