import { Check, ClipboardCopy, Globe, Maximize2, Menu, MessagesSquare, Search, UserPlus } from "lucide-react";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { BottomSheet } from "../../components/BottomSheet";
import { FullscreenExitPill } from "../../components/FullscreenExitPill";
import { useUi } from "../../workspace/ui-context";
import { copyText } from "../../core/clipboard";
import type { NotePage, StoredFile } from "../../core/types";
import type { ChatQuoteDraft } from "../chat/PageChatDrawer";
import { PageProperties, SidePeek, usePeekLayout } from "../database/SidePeek";
import { DocumentEditor } from "../editor/DocumentEditor";
import { pageIcon } from "../editor/page-decoration";
import { formatPageMarkdown, formatPageMarkdownSync } from "../export/page-markdown";
import type { PageTree } from "../sidebar/tree";
import {
  PUBLIC_NAV_KEY_LARGE_STEP,
  PUBLIC_NAV_KEY_STEP,
  PUBLIC_NAV_MIN_WIDTH,
  clampPublicNavWidth,
  clearPublicNavWidth,
  measurePublicNavNaturalWidth,
  publicNavMaxWidth,
  readPublicNavWidth,
  resolvePublicNavWidth,
  writePublicNavWidth,
} from "./public-nav-width";
import type { PublicShareMeta, PublicViewerState } from "./PublicJoinModal";
import type { PublicSearchSelection } from "./PublicSearch";
import { ReaderInline, ReaderPageIcon, titleOf, type ReaderContext } from "./reader";

export type { PublicSearchSelection };

const DatabaseSheet = lazy(() => import("../database/DatabasePage").then((module) => ({ default: module.DatabaseSheet })));
const CanvasPage = lazy(() => import("../canvas/CanvasPage").then((module) => ({ default: module.CanvasPage })));
const TypstPage = lazy(() => import("../editor/typst/TypstPage").then((module) => ({ default: module.TypstPage })));
const SlidesPage = lazy(() => import("../editor/slides/SlidesPage").then((module) => ({ default: module.SlidesPage })));
const AppSurface = lazy(() => import("../artifact/AppSurface").then((module) => ({ default: module.AppSurface })));
const PublicSearch = lazy(() => import("./PublicSearch").then((module) => ({ default: module.PublicSearch })));

export interface PublicDocument {
  title: string;
  pages: NotePage[];
  share: PublicShareMeta;
  viewer: PublicViewerState;
}

export function buildPublicPageHref(id: string, rootId: string | undefined, token: string, siteRoot: boolean): string {
  const base = siteRoot ? "/" : `/s/${encodeURIComponent(token)}`;
  if (!id || (rootId && id === rootId)) return base;
  return `${base}?page=${encodeURIComponent(id)}`;
}

function searchShortcutLabel(): string {
  return typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent)
    ? "⌘K"
    : "Ctrl K";
}

/** One level of the public page list: each row, then the rows it holds,
 *  nested so their indent says where they live. On a narrow screen the
 *  branch box goes away and the rows read flat, in the same order. */
function NavBranch({
  pages,
  tree,
  active,
  context,
  onSelectPage,
}: {
  pages: NotePage[];
  tree: PageTree;
  active: string;
  context: ReaderContext;
  onSelectPage(id: string): void;
}) {
  return <>
    {pages.map((page) => {
      const title = titleOf(page);
      const href = context.pageHref?.(page.id) ?? `#page=${encodeURIComponent(page.id)}`;
      return (
        <div key={page.id} className="public-reader__nav-item">
          <a
            href={href}
            title={title}
            aria-current={page.id === active ? "page" : undefined}
            onClick={(event) => {
              if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
              event.preventDefault();
              onSelectPage(page.id);
            }}
          >
            <ReaderPageIcon page={page} context={context} size={15} />
            <span className="public-reader__nav-label">{title}</span>
          </a>
          {(tree.children.get(page.id)?.length ?? 0) > 0 ? (
            <div className="public-reader__nav-branch">
              <NavBranch pages={tree.children.get(page.id)!} tree={tree} active={active} context={context} onSelectPage={onSelectPage} />
            </div>
          ) : null}
        </div>
      );
    })}
  </>;
}

function PublicPageSurface({
  token,
  active,
  isDatabaseRow,
  mobilePillClass,
  chatVisible,
  chatOpen,
  onQuoteInChat,
  onOpenChatFromQuote,
}: {
  token: string;
  active: NotePage;
  isDatabaseRow: boolean;
  mobilePillClass: string;
  chatVisible: boolean;
  chatOpen: boolean;
  onQuoteInChat?(quote: ChatQuoteDraft): void;
  onOpenChatFromQuote?(messageId: string): void;
}) {
  if (active.kind === "app") {
    return (
      <article key={active.id} className={`public-reader__document public-reader__document--app${mobilePillClass}`} aria-label={titleOf(active)}>
        {active.app?.enabled ? (
          <Suspense fallback={<p className="public-reader__status account-muted" role="status">正在加载应用…</p>}>
            <AppSurface page={active} shareToken={token} fill />
          </Suspense>
        ) : <p className="public-reader__app-empty account-muted">小应用尚未启用。</p>}
      </article>
    );
  }
  if (active.kind === "canvas" || active.kind === "typst" || active.kind === "slides") {
    const pageWithTree = { ...active, block_tree: active.block_tree ?? { by_id: {} } };
    const loadingText = active.kind === "canvas"
      ? "正在加载画布…"
      : active.kind === "typst"
        ? "正在加载 Typst 文档…"
        : "正在加载演示文稿…";
    return (
      <article key={active.id} className={`public-reader__document public-reader__document--canvas${mobilePillClass}`} aria-label={titleOf(active)}>
        <Suspense fallback={<p className="public-reader__status account-muted" role="status">{loadingText}</p>}>
          {active.kind === "canvas" ? (
            <CanvasPage page={pageWithTree} readOnly shareToken={token} />
          ) : active.kind === "typst" ? (
            <TypstPage page={pageWithTree} readOnly shareToken={token} />
          ) : (
            <SlidesPage page={pageWithTree} readOnly shareToken={token} />
          )}
        </Suspense>
      </article>
    );
  }
  if (active.kind === "database") {
    return (
      <div key={active.id} className={`public-reader__document public-reader__document--wide public-reader__document--db${mobilePillClass}`}>
        <Suspense fallback={<p className="public-reader__status account-muted" role="status">正在加载数据库…</p>}>
          <DatabaseSheet database={active} readOnly />
        </Suspense>
      </div>
    );
  }
  return (
    <div key={active.id} className={`public-reader__document${mobilePillClass}`}>
      <DocumentEditor
        key={active.id}
        page={active}
        readOnly
        properties={isDatabaseRow ? <PageProperties page={active} /> : undefined}
        chatVisible={chatVisible}
        chatOpen={chatOpen}
        onQuoteInChat={onQuoteInChat}
        onOpenChatFromQuote={onOpenChatFromQuote}
      />
    </div>
  );
}

function PublicCopyMarkdownButton({
  active,
  pagesMap,
  context,
}: {
  active: NotePage;
  pagesMap: Map<string, NotePage>;
  context: ReaderContext;
}) {
  const { toast } = useUi();
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
  }, []);

  useEffect(() => {
    setCopied(false);
  }, [active.id]);

  const handleCopy = useCallback(async () => {
    const publicFileHref = (file: StoredFile) => new URL(context.fileHref(file), window.location.origin).href;
    try {
      const markdown = active.kind !== "slides"
        ? formatPageMarkdownSync(active, { pages: pagesMap, fileHref: publicFileHref })
        : await formatPageMarkdown(active, { pages: pagesMap, fileHref: publicFileHref });
      if (markdown === null) return;
      await copyText(markdown);
      setCopied(true);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        setCopied(false);
      }, 1800);
      toast("已复制 Markdown", "success");
    } catch {
      toast("复制失败，请重试", "error");
    }
  }, [active, context, pagesMap, toast]);

  return (
    <button
      type="button"
      className={`public-reader__copy-md-btn${copied ? " is-copied" : ""}`}
      aria-label="复制为 Markdown"
      title="复制为 Markdown"
      onClick={() => void handleCopy()}
    >
      {copied ? <Check size={14} aria-hidden="true" /> : <ClipboardCopy size={14} aria-hidden="true" />}
      <span>{copied ? "已复制" : "复制 Markdown"}</span>
    </button>
  );
}

export interface PublicShareShellProps {
  token: string;
  siteRoot: boolean;
  document: PublicDocument;
  pagesMap: Map<string, NotePage>;
  root: NotePage;
  active: NotePage;
  tree: PageTree | undefined;
  listedCount: number;
  context: ReaderContext;
  mobile: boolean;
  fullscreen: boolean;
  onEnterFullscreen(): void;
  onExitFullscreen(): void;
  navOpen: boolean;
  onOpenNav(): void;
  onCloseNav(): void;
  onSelectPage(id: string): void;
  searchOpen: boolean;
  onOpenSearch(): void;
  onCloseSearch(): void;
  onSelectSearchHit(hit: PublicSearchSelection, query: string): void;
  onOpenJoin(): void;
  chatVisible: boolean;
  chatSearchEnabled: boolean;
  chatOpen: boolean;
  chatDocked: boolean;
  chatPanel?: ReactNode;
  chatCount: number;
  onToggleChat(): void;
  onCloseChat(): void;
  onQuoteInChat?(quote: ChatQuoteDraft): void;
  onOpenChatFromQuote?(messageId: string): void;
}

export function PublicShareShell({
  token,
  siteRoot,
  document,
  pagesMap,
  root,
  active,
  tree,
  listedCount,
  context,
  mobile,
  fullscreen,
  onEnterFullscreen,
  onExitFullscreen,
  navOpen,
  onOpenNav,
  onCloseNav,
  onSelectPage,
  searchOpen,
  onOpenSearch,
  onCloseSearch,
  onSelectSearchHit,
  onOpenJoin,
  chatVisible,
  chatSearchEnabled,
  chatOpen,
  chatDocked,
  chatPanel,
  chatCount,
  onToggleChat,
  onCloseChat,
  onQuoteInChat,
  onOpenChatFromQuote,
}: PublicShareShellProps) {
  const { peekPageId, closePeek } = useUi();
  const [shellEl, setShellEl] = useState<HTMLElement | null>(null);
  const [navEl, setNavEl] = useState<HTMLElement | null>(null);
  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const [shellWidth, setShellWidth] = useState(0);
  const [measuredNavWidth, setMeasuredNavWidth] = useState<number | null>(null);
  const [manualNavWidth, setManualNavWidth] = useState<number | null>(() => readPublicNavWidth(token));
  const [resizingNav, setResizingNav] = useState(false);
  const stopNavDragRef = useRef<(() => void) | null>(null);

  useEffect(() => () => { stopNavDragRef.current?.(); }, []);

  useLayoutEffect(() => {
    if (!shellEl) return;
    const measure = () => setShellWidth(Math.round(shellEl.clientWidth));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(shellEl);
    window.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [shellEl]);

  const isApp = active.kind === "app";
  const isCanvas = active.kind === "canvas";
  const isTypst = active.kind === "typst";
  const isSlides = active.kind === "slides";
  const isDatabase = active.kind === "database";
  const isDatabaseRow = Boolean(active.parent_id && pagesMap.get(active.parent_id)?.kind === "database");
  const hasNav = Boolean(tree && listedCount > 1);
  const hasDesktopNav = hasNav && !mobile && !fullscreen;

  useLayoutEffect(() => {
    if (!hasDesktopNav || !navEl) return;
    const measured = measurePublicNavNaturalWidth(navEl);
    if (measured !== null) setMeasuredNavWidth(measured);
  }, [hasDesktopNav, navEl, tree]);

  useEffect(() => {
    if (!hasDesktopNav || !navEl) return;
    const fonts = typeof window !== "undefined" ? window.document.fonts : undefined;
    if (!fonts?.ready) return;
    let cancelled = false;
    void fonts.ready.then(() => {
      if (cancelled) return;
      const measured = measurePublicNavNaturalWidth(navEl);
      if (measured !== null) setMeasuredNavWidth(measured);
    });
    return () => { cancelled = true; };
  }, [hasDesktopNav, navEl, tree]);

  const effectiveViewportWidth = shellWidth > 0
    ? shellWidth
    : (typeof window !== "undefined" && window.innerWidth > 0 ? window.innerWidth : 1280);
  const resolvedNavWidth = resolvePublicNavWidth({
    manualWidth: manualNavWidth,
    measuredWidth: measuredNavWidth,
    viewportWidth: effectiveViewportWidth,
  });
  const navWidth = hasDesktopNav ? resolvedNavWidth : 0;
  const manualNavMax = publicNavMaxWidth(effectiveViewportWidth, "manual");
  const peek = usePeekLayout(shellEl, navWidth);
  const peekOpen = Boolean(peekPageId && pagesMap.has(peekPageId));
  const prevPeekOpenRef = useRef(peekOpen);
  const prevChatOpenRef = useRef(chatOpen);
  useEffect(() => {
    const peekJustOpened = peekOpen && !prevPeekOpenRef.current;
    const chatJustOpened = chatOpen && !prevChatOpenRef.current;
    prevPeekOpenRef.current = peekOpen;
    prevChatOpenRef.current = chatOpen;
    if (peekJustOpened && chatOpen) onCloseChat();
    else if (chatJustOpened && peekOpen) closePeek();
  }, [chatOpen, closePeek, onCloseChat, peekOpen]);
  const peekDocked = !mobile && peekOpen && peek.docked && !chatDocked;

  const resetNavWidth = useCallback(() => {
    setManualNavWidth(null);
    clearPublicNavWidth(token);
  }, [token]);

  const onNavResizeStart = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    if (!navEl || !shellEl) return;
    stopNavDragRef.current?.();
    const startX = event.clientX;
    const startWidth = navEl.getBoundingClientRect().width;
    const liveViewportWidth = shellEl.clientWidth || window.innerWidth;
    let width = startWidth;
    let finished = false;
    setResizingNav(true);
    shellEl.classList.add("is-resizing-nav");
    const onMove = (move: PointerEvent) => {
      width = clampPublicNavWidth(startWidth + move.clientX - startX, liveViewportWidth, "manual");
      const rounded = Math.round(width);
      shellEl.style.setProperty("--public-nav-w", `${rounded}px`);
      shellEl.style.setProperty("--pane-left", `${rounded}px`);
    };
    const cleanup = () => {
      if (finished) return;
      finished = true;
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      shellEl.classList.remove("is-resizing-nav");
      if (stopNavDragRef.current === onCancel) stopNavDragRef.current = null;
      setResizingNav(false);
    };
    const onCancel = () => {
      cleanup();
      const fallback = Math.round(navWidth);
      shellEl.style.setProperty("--public-nav-w", `${fallback}px`);
      shellEl.style.setProperty("--pane-left", `${fallback}px`);
    };
    const onUp = () => {
      cleanup();
      const committed = Math.round(width);
      if (Math.abs(committed - Math.round(startWidth)) >= 1) {
        setManualNavWidth(committed);
        writePublicNavWidth(token, committed);
      } else {
        const fallback = Math.round(navWidth);
        shellEl.style.setProperty("--public-nav-w", `${fallback}px`);
        shellEl.style.setProperty("--pane-left", `${fallback}px`);
      }
    };
    stopNavDragRef.current = onCancel;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
  }, [navEl, navWidth, shellEl, token]);

  const onNavResizeKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Enter") {
      event.preventDefault();
      resetNavWidth();
      return;
    }
    const step = event.shiftKey ? PUBLIC_NAV_KEY_LARGE_STEP : PUBLIC_NAV_KEY_STEP;
    let next: number | null = null;
    if (event.key === "ArrowLeft") next = navWidth - step;
    else if (event.key === "ArrowRight") next = navWidth + step;
    else if (event.key === "Home") next = PUBLIC_NAV_MIN_WIDTH;
    else if (event.key === "End") next = manualNavMax;
    if (next === null) return;
    event.preventDefault();
    const committed = clampPublicNavWidth(next, effectiveViewportWidth, "manual");
    setManualNavWidth(committed);
    writePublicNavWidth(token, committed);
  }, [effectiveViewportWidth, manualNavMax, navWidth, resetNavWidth, token]);

  useEffect(() => {
    if (surfaceRef.current) surfaceRef.current.scrollTop = 0;
  }, [active.id]);

  const shellStyle = {
    "--peek-w": `${peek.width}px`,
    "--pane-left": `${navWidth}px`,
    "--public-nav-w": `${navWidth}px`,
  } as CSSProperties;

  const isSiteMode = document.share.presentation === "site";
  const isRootPage = active.id === root.id;
  const rootHref = buildPublicPageHref(root.id, root.id, token, siteRoot);
  const mobilePillClass = mobile && hasNav ? " public-reader__document--with-mobile-pill" : "";

  return (
    <main
      ref={setShellEl}
      style={shellStyle}
      className={[
        "public-reader",
        isSiteMode ? "public-reader--site" : "",
        isApp ? "public-reader--app" : "",
        isCanvas || isTypst || isSlides ? "public-reader--canvas" : "",
        isDatabase ? "public-reader--db" : "",
        fullscreen ? "public-reader--fullscreen" : "",
      ].filter(Boolean).join(" ")}
    >
      <header className="public-reader__head">
        {isSiteMode ? (
          <a
            href={rootHref}
            className="public-reader__brand public-reader__brand--site"
            onClick={(event) => {
              if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
              event.preventDefault();
              onSelectPage(root.id);
            }}
          >
            {pageIcon(root) ? <ReaderPageIcon page={root} context={context} size={18} /> : null}
            <span>{titleOf(root)}</span>
          </a>
        ) : (
          <a href="/" className="public-reader__brand">HeiNote</a>
        )}
        {(isApp || isCanvas || isTypst || isSlides) && (!isSiteMode || !isRootPage) ? (
          <h1 className="public-reader__head-title">
            {pageIcon(active) ? <ReaderPageIcon page={active} context={context} size={18} /> : null}
            <span>{active.title_content?.length ? <ReaderInline content={active.title_content} context={context} /> : titleOf(active)}</span>
          </h1>
        ) : null}
        {!isSiteMode ? (
          <span className="public-reader__badge"><Globe size={14} aria-hidden="true" />公开阅读</span>
        ) : (
          <span className="public-reader__spacer" aria-hidden="true" />
        )}
        {hasNav ? (
          <button type="button" className="public-reader__search-btn" aria-label="搜索公开页面" onClick={onOpenSearch}>
            <Search size={14} aria-hidden="true" />
            <span>搜索</span>
            <kbd aria-hidden="true">{searchShortcutLabel()}</kbd>
          </button>
        ) : null}
        {!isApp ? <PublicCopyMarkdownButton active={active} pagesMap={pagesMap} context={context} /> : null}
        <button type="button" className="public-reader__fullscreen-btn" aria-label="全屏视图" onClick={onEnterFullscreen}>
          <Maximize2 size={14} aria-hidden="true" />
          <span>全屏</span>
        </button>
        {chatVisible ? (
          <button
            type="button"
            className={`public-reader__chat-btn ${chatOpen ? "is-active" : ""}`}
            aria-label="页面讨论"
            aria-pressed={chatOpen}
            onClick={onToggleChat}
          >
            <MessagesSquare size={14} aria-hidden="true" />
            <span>讨论{chatCount > 0 ? ` (${chatCount})` : ""}</span>
          </button>
        ) : null}
        {document.viewer.membership !== "none" ? (
          <a className="public-reader__join-btn public-reader__join-btn--member" href={`/?page=${encodeURIComponent(active.id)}`}>
            {document.viewer.membership === "viewer" ? "在工作区打开" : "前往编辑"}
          </a>
        ) : !isSiteMode && document.viewer.joinRequest?.status === "pending" ? (
          <button type="button" className="public-reader__join-btn public-reader__join-btn--pending" onClick={onOpenJoin}>
            已申请 · 等待批准
          </button>
        ) : !isSiteMode && document.share.allowJoin ? (
          <button type="button" className="public-reader__join-btn" onClick={onOpenJoin}>
            <UserPlus size={14} aria-hidden="true" />
            <span>加入共建</span>
          </button>
        ) : null}
      </header>
      {fullscreen ? <FullscreenExitPill onExit={onExitFullscreen} /> : null}
      <div className={`public-reader__stage${hasDesktopNav ? " public-reader__stage--with-nav" : ""}${chatDocked ? " public-reader__stage--chat" : ""}${peekDocked ? " public-reader__stage--peek" : ""}`}>
        {hasDesktopNav && tree ? (
          <div className={`public-reader__nav-pane${resizingNav ? " is-resizing" : ""}`}>
            <nav ref={setNavEl} className="public-reader__nav" aria-label="公开页面">
              <NavBranch pages={tree.roots} tree={tree} active={active.id} context={context} onSelectPage={onSelectPage} />
            </nav>
            <div
              className={`public-reader__nav-resize${resizingNav ? " is-dragging" : ""}`}
              role="separator"
              tabIndex={0}
              aria-label="调整目录宽度"
              aria-orientation="vertical"
              aria-valuemin={PUBLIC_NAV_MIN_WIDTH}
              aria-valuemax={manualNavMax}
              aria-valuenow={Math.round(navWidth)}
              onPointerDown={onNavResizeStart}
              onDoubleClick={resetNavWidth}
              onKeyDown={onNavResizeKeyDown}
            />
          </div>
        ) : null}
        <div ref={surfaceRef} className="public-reader__surface scroller">
          <PublicPageSurface
            token={token}
            active={active}
            isDatabaseRow={isDatabaseRow}
            mobilePillClass={mobilePillClass}
            chatVisible={chatVisible}
            chatOpen={chatOpen}
            onQuoteInChat={onQuoteInChat}
            onOpenChatFromQuote={onOpenChatFromQuote}
          />
        </div>
        {peekDocked ? <SidePeek docked width={peek.width} pane={peek.pane} onResize={peek.resize} /> : null}
        {chatDocked ? chatPanel : null}
        {!peekDocked ? <SidePeek docked={false} width={peek.width} pane={peek.pane} onResize={peek.resize} /> : null}
        {mobile && hasNav && tree ? (
          <>
            <div className="public-mobile-pill-wrap">
              <button
                type="button"
                className="public-mobile-pill"
                aria-label="打开公开页面目录"
                aria-expanded={navOpen}
                onClick={onOpenNav}
              >
                <Menu size={16} aria-hidden="true" />
                <span>目录 · {document.title || titleOf(active)}</span>
              </button>
            </div>
            <BottomSheet open={navOpen} label="公开页面" title={document.title || "公开页面"} size="tall" onClose={onCloseNav}>
              <nav className="public-reader__nav public-reader__nav--sheet" aria-label="公开页面" onClick={onCloseNav}>
                <NavBranch pages={tree.roots} tree={tree} active={active.id} context={context} onSelectPage={onSelectPage} />
              </nav>
            </BottomSheet>
          </>
        ) : null}
      </div>
      {hasNav && searchOpen ? (
        <Suspense fallback={null}>
          <PublicSearch
            open={searchOpen}
            token={token}
            chatEnabled={chatSearchEnabled}
            pages={document.pages}
            tree={tree}
            context={context}
            onClose={onCloseSearch}
            onSelect={onSelectSearchHit}
          />
        </Suspense>
      ) : null}
    </main>
  );
}
