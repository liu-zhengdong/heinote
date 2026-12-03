import { ChevronDown, ChevronUp, Search, X } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { imeComposing } from "../core/keyboard";
import {
  PAGE_FIND_EVENT,
  clearPageFindHighlights,
  findMatchRanges,
  scrollToMatchRange,
  setPageFindHighlights,
  stepMatchIndex,
} from "../features/editor/landing";
import { useLayer } from "./layer-stack";
import "./page-find.css";

export interface PageFindOpenDetail {
  pageId?: string;
  inPeek?: boolean;
}

export interface PageFindBarProps {
  pageId: string;
  contentRoot: HTMLElement | null;
  onEnsureAllRendered?: () => void;
  renderRevision?: number;
}

interface BarPosition {
  top: number;
  right: number;
}

export function isActiveFindHost(contentRoot: HTMLElement | null, barEl: HTMLElement | null = null): boolean {
  if (!contentRoot || !contentRoot.isConnected || typeof document === "undefined") return false;
  const hasOpenModal = Array.from(
    document.querySelectorAll<HTMLElement>('[role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]'),
  ).some((dialog) => {
    const overlay = dialog.closest<HTMLElement>(".overlay");
    if (overlay) return overlay.classList.contains("is-shown");
    if (dialog.classList.contains("bottom-sheet")) return dialog.classList.contains("is-shown");
    return true;
  });
  if (hasOpenModal) return false;
  const activeEl = document.activeElement instanceof Element ? document.activeElement : null;
  if (activeEl instanceof HTMLIFrameElement) return false;
  if (barEl && activeEl && barEl.contains(activeEl)) return true;

  const peek = contentRoot.closest<HTMLElement>(".side-peek");
  if (peek) {
    if (!peek.classList.contains("is-shown")) return false;
    return Boolean(activeEl && (peek.contains(activeEl) || !activeEl.closest(".workspace-pane, .public-reader__surface")));
  }

  const openPeek = document.querySelector<HTMLElement>(".side-peek.is-shown");
  if (openPeek && activeEl && openPeek.contains(activeEl)) return false;

  const pane = contentRoot.closest<HTMLElement>(".workspace-pane");
  if (pane) return pane.classList.contains("is-focused");
  return true;
}

function pickNearestMatchIndex(ranges: readonly Range[], scrollContainer: HTMLElement | null): number {
  if (!ranges.length) return -1;
  const threshold = scrollContainer ? scrollContainer.getBoundingClientRect().top + 48 : 48;
  for (let i = 0; i < ranges.length; i += 1) {
    const rect = ranges[i].getClientRects()[0] ?? ranges[i].getBoundingClientRect();
    if (rect.bottom >= threshold) return i;
  }
  return 0;
}

/** Floating in-page find bar shared by workspace editing/reading and public
 *  shares. Intercepts ⌘/Ctrl+F on the active document host without mutating
 *  content DOM or touching browser selection/history. */
export function PageFindBar({
  pageId,
  contentRoot,
  onEnsureAllRendered,
  renderRevision = 0,
}: PageFindBarProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [matchCount, setMatchCount] = useState(0);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [position, setPosition] = useState<BarPosition>({ top: 54, right: 16 });

  const barRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const rangesRef = useRef<Range[]>([]);
  const activeIndexRef = useRef(-1);
  const needsInitialJumpRef = useRef(false);
  const lastQueryKeyRef = useRef("");
  const openRef = useRef(open);
  openRef.current = open;
  const queryRef = useRef(query);
  queryRef.current = query;

  const scrollContainer = useMemo(() => {
    if (!contentRoot) return null;
    return contentRoot.closest<HTMLElement>(".side-peek__scroll, .page-surface, .public-reader__surface, .public-reader")
      ?? contentRoot.parentElement;
  }, [contentRoot]);

  const recompute = useCallback((jumpMode: "auto-nearest" | "keep-index" | "none") => {
    const currentQuery = queryRef.current;
    if (!openRef.current || !contentRoot || !contentRoot.isConnected || !currentQuery.trim()) {
      rangesRef.current = [];
      activeIndexRef.current = -1;
      setMatchCount(0);
      setActiveIndex(-1);
      clearPageFindHighlights();
      return;
    }

    onEnsureAllRendered?.();
    const ranges = findMatchRanges(contentRoot, currentQuery);
    rangesRef.current = ranges;
    if (!ranges.length) {
      activeIndexRef.current = -1;
      setMatchCount(0);
      setActiveIndex(-1);
      clearPageFindHighlights();
      return;
    }

    let nextIndex = activeIndexRef.current;
    if (jumpMode === "auto-nearest") {
      nextIndex = pickNearestMatchIndex(ranges, scrollContainer);
    } else if (nextIndex < 0 || nextIndex >= ranges.length) {
      nextIndex = Math.min(Math.max(0, nextIndex), ranges.length - 1);
    }

    activeIndexRef.current = nextIndex;
    setMatchCount(ranges.length);
    setActiveIndex(nextIndex);
    setPageFindHighlights(ranges, nextIndex);
    if (jumpMode === "auto-nearest") {
      scrollToMatchRange(ranges[nextIndex], contentRoot);
    }
  }, [contentRoot, onEnsureAllRendered, scrollContainer]);

  const step = useCallback((delta: 1 | -1) => {
    let ranges = rangesRef.current;
    if ((!ranges.length || ranges.some((range) => !range.startContainer.isConnected)) && contentRoot && queryRef.current.trim()) {
      onEnsureAllRendered?.();
      ranges = findMatchRanges(contentRoot, queryRef.current);
      rangesRef.current = ranges;
      setMatchCount(ranges.length);
    }
    const next = stepMatchIndex(activeIndexRef.current, ranges.length, delta);
    if (next < 0) return;
    activeIndexRef.current = next;
    setActiveIndex(next);
    setPageFindHighlights(ranges, next);
    scrollToMatchRange(ranges[next], contentRoot);
  }, [contentRoot, onEnsureAllRendered]);

  const closeFind = useCallback(() => {
    openRef.current = false;
    setOpen(false);
    clearPageFindHighlights();
    rangesRef.current = [];
    activeIndexRef.current = -1;
    setMatchCount(0);
    setActiveIndex(-1);
    const target = returnFocusRef.current;
    returnFocusRef.current = null;
    if (target && target.isConnected) {
      window.requestAnimationFrame(() => target.focus({ preventScroll: true }));
    }
  }, []);

  const openWithSelection = useCallback(() => {
    onEnsureAllRendered?.();
    let selectedQuery: string | null = null;
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed && sel.rangeCount > 0 && contentRoot) {
      const range = sel.getRangeAt(0);
      if (contentRoot.contains(range.commonAncestorContainer)) {
        const text = sel.toString().trim();
        if (text.length >= 1 && text.length <= 120 && !/[\r\n]/.test(text)) {
          selectedQuery = text;
        }
      }
    }
    if (!openRef.current) {
      const activeEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      returnFocusRef.current = activeEl && (!barRef.current || !barRef.current.contains(activeEl)) ? activeEl : null;
    }
    if (selectedQuery !== null) {
      queryRef.current = selectedQuery;
      setQuery(selectedQuery);
      needsInitialJumpRef.current = true;
    } else if (!openRef.current && queryRef.current.trim()) {
      needsInitialJumpRef.current = true;
    }
    if (openRef.current) {
      inputRef.current?.focus({ preventScroll: true });
      inputRef.current?.select();
      return;
    }
    openRef.current = true;
    setOpen(true);
  }, [contentRoot, onEnsureAllRendered]);

  useLayoutEffect(() => {
    if (!open) return;
    inputRef.current?.focus({ preventScroll: true });
    inputRef.current?.select();
  }, [open]);

  useLayer(open, closeFind, { phase: "capture" });

  useEffect(() => {
    openRef.current = false;
    setOpen(false);
    clearPageFindHighlights();
    rangesRef.current = [];
    activeIndexRef.current = -1;
    returnFocusRef.current = null;
    setMatchCount(0);
    setActiveIndex(-1);
  }, [pageId]);

  useEffect(() => () => {
    clearPageFindHighlights();
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || imeComposing(event)) return;
      const key = event.key.toLowerCase();
      if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && key === "f") {
        if (!isActiveFindHost(contentRoot, barRef.current)) return;
        event.preventDefault();
        openWithSelection();
        return;
      }

      if (!openRef.current) return;
      const activeEl = document.activeElement;
      const inFindOrHost = Boolean(
        (barRef.current && activeEl && barRef.current.contains(activeEl))
        || isActiveFindHost(contentRoot, barRef.current),
      );
      if (!inFindOrHost) return;
      const isF3 = event.key === "F3" && !event.metaKey && !event.ctrlKey && !event.altKey;
      const isModG = (event.metaKey || event.ctrlKey) && !event.altKey && key === "g";
      if (isF3 || isModG) {
        event.preventDefault();
        step(event.shiftKey ? -1 : 1);
      }
    };

    const onOpenEvent = (event: Event) => {
      const detail = event instanceof CustomEvent ? (event.detail as PageFindOpenDetail | undefined) : undefined;
      if (!contentRoot || !contentRoot.isConnected) return;
      if (detail?.pageId) {
        if (detail.pageId !== pageId) return;
        const inPeek = Boolean(contentRoot.closest(".side-peek.is-shown"));
        if (detail.inPeek !== undefined && detail.inPeek !== inPeek) return;
        const pane = contentRoot.closest(".workspace-pane");
        if (pane && !pane.classList.contains("is-focused") && !inPeek) return;
      } else if (!isActiveFindHost(contentRoot, barRef.current)) {
        return;
      }
      openWithSelection();
    };

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener(PAGE_FIND_EVENT, onOpenEvent);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener(PAGE_FIND_EVENT, onOpenEvent);
    };
  }, [contentRoot, openWithSelection, pageId, step]);

  useLayoutEffect(() => {
    if (!open) {
      lastQueryKeyRef.current = "";
      needsInitialJumpRef.current = false;
      clearPageFindHighlights();
      return;
    }
    const key = `${pageId}\0${query}`;
    const shouldAutoJump = needsInitialJumpRef.current || lastQueryKeyRef.current !== key;
    lastQueryKeyRef.current = key;
    needsInitialJumpRef.current = false;
    recompute(shouldAutoJump ? "auto-nearest" : "keep-index");
  }, [open, pageId, query, recompute, renderRevision]);

  useEffect(() => {
    if (!open || !contentRoot || !query.trim() || typeof MutationObserver === "undefined") return;
    let raf = 0;
    const observer = new MutationObserver(() => {
      if (raf) return;
      raf = window.requestAnimationFrame(() => {
        raf = 0;
        recompute("none");
      });
    });
    observer.observe(contentRoot, { childList: true, subtree: true, characterData: true });
    return () => {
      if (raf) window.cancelAnimationFrame(raf);
      observer.disconnect();
    };
  }, [contentRoot, open, query, recompute]);

  useLayoutEffect(() => {
    if (!open || !scrollContainer) return;
    const updatePosition = () => {
      const rect = scrollContainer.getBoundingClientRect();
      const top = Math.max(8, Math.round(rect.top) + 10);
      const right = Math.max(12, Math.round(window.innerWidth - (rect.left + scrollContainer.clientWidth)) + 16);
      setPosition((prev) => (prev.top === top && prev.right === right ? prev : { top, right }));
    };
    updatePosition();
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(updatePosition) : null;
    observer?.observe(scrollContainer);
    window.addEventListener("resize", updatePosition, { passive: true });
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", updatePosition);
    };
  }, [open, scrollContainer]);

  if (!open || typeof document === "undefined") return null;

  const trimmed = query.trim();
  const hasMatches = matchCount > 0;
  const counterLabel = trimmed
    ? `${hasMatches && activeIndex >= 0 ? activeIndex + 1 : 0} / ${matchCount}`
    : "";

  const style = {
    top: `${position.top}px`,
    right: `${position.right}px`,
  } as CSSProperties;

  return createPortal(
    <div
      ref={barRef}
      className="page-find"
      role="search"
      aria-label="在当前页查找"
      style={style}
      data-match-count={matchCount}
      data-active-index={activeIndex}
      onMouseDown={(event) => {
        if ((event.target as Element | null)?.closest("button")) event.preventDefault();
      }}
    >
      <Search className="page-find__icon" size={14} aria-hidden="true" />
      <input
        ref={inputRef}
        type="search"
        className="page-find__input"
        value={query}
        placeholder="在当前页查找…"
        aria-label="在当前页查找"
        onChange={(event) => {
          setQuery(event.target.value);
        }}
        onKeyDown={(event) => {
          if (imeComposing(event)) return;
          if (event.key === "Enter") {
            event.preventDefault();
            step(event.shiftKey ? -1 : 1);
          }
        }}
      />
      {trimmed ? (
        <span className={`page-find__count${hasMatches ? "" : " is-empty"}`} aria-live="polite">
          {counterLabel}
        </span>
      ) : null}
      <span className="page-find__divider" aria-hidden="true" />
      <button
        type="button"
        className="page-find__btn"
        aria-label="上一个匹配"
        title="上一个匹配 (Shift+Enter)"
        disabled={!hasMatches}
        onClick={() => step(-1)}
      >
        <ChevronUp size={15} aria-hidden="true" />
      </button>
      <button
        type="button"
        className="page-find__btn"
        aria-label="下一个匹配"
        title="下一个匹配 (Enter)"
        disabled={!hasMatches}
        onClick={() => step(1)}
      >
        <ChevronDown size={15} aria-hidden="true" />
      </button>
      <button
        type="button"
        className="page-find__btn"
        aria-label="关闭页内查找"
        title="关闭 (Esc)"
        onClick={closeFind}
      >
        <X size={15} aria-hidden="true" />
      </button>
    </div>,
    document.body,
  );
}
