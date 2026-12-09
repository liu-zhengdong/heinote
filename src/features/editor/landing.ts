/* Where a click or search hit asked to land: a page, a block or paragraph on
   it, and optionally the search query to highlight and scroll directly to.
   The editor of that page takes it as soon as it is open — the one on screen,
   or the one opening — so anything can send the reader to a block: a link, a
   backlink, the page list, or ⌘K QuickFind. */

export interface LandingTarget {
  pageId: string;
  blockId: string;
  query?: string;
}

export interface SegmentMatchSpan {
  startSegment: number;
  startOffset: number;
  endSegment: number;
  endOffset: number;
}

const SEARCH_HIGHLIGHT_NAME = "search-landing";
const PAGE_FIND_HIGHLIGHT_NAME = "page-find";
const PAGE_FIND_CURRENT_HIGHLIGHT_NAME = "page-find-current";
const CHAT_QUOTE_HIGHLIGHT_NAME = "chat-quote";
const CHAT_QUOTE_ACTIVE_HIGHLIGHT_NAME = "chat-quote-active";
const CLUSTER_RE = /\P{M}\p{M}*|./gu;

let pending: LandingTarget | null = null;
let highlightTimer: number | null = null;
const chatQuoteOwners = new Map<string, { passive: Range[]; active: Range[] }>();

/** Dispatched on the window when a landing is asked for on the page already
 *  open, so its editor takes it at once. */
export const LAND_EVENT = "notes:land-on-block";

/** Dispatched on the window to open the active page's in-page find bar. */
export const PAGE_FIND_EVENT = "notes:open-page-find";

export function stepMatchIndex(current: number, total: number, delta: 1 | -1): number {
  if (total <= 0) return -1;
  if (current < 0 || current >= total) return delta > 0 ? 0 : total - 1;
  return (current + delta + total) % total;
}

export function requestLanding(pageId: string, blockId: string, query?: string): void {
  const trimmed = query?.trim();
  pending = trimmed ? { pageId, blockId, query: trimmed } : { pageId, blockId };
}

export function clearLanding(): void {
  pending = null;
}

/** The block to land on in `pageId`, if a landing there was asked for — once,
 *  by an editor that `shows` it. */
export function takeLanding(pageId: string, shows: (blockId: string) => boolean = () => true): LandingTarget | null {
  if (!pending || pending.pageId !== pageId || !shows(pending.blockId)) return null;
  const target = pending;
  pending = null;
  return target;
}

export function foldSearchText(text: string): string {
  return text.normalize("NFKC").toLowerCase();
}

/** Finds all non-overlapping matches of `query` across ordered text `segments`,
 *  mapping NFKC-folded and case-folded matches back to exact UTF-16 offsets in
 *  each original segment (including combining marks and ligature expansions). */
export function findFoldedMatchSpans(segments: readonly string[], query: string): SegmentMatchSpan[] {
  const needle = foldSearchText(query.trim());
  if (!needle) return [];

  const foldedParts: string[] = [];
  const map: Array<{ segment: number; start: number; end: number }> = [];

  for (let segIdx = 0; segIdx < segments.length; segIdx += 1) {
    const seg = segments[segIdx];
    if (!seg) continue;
    CLUSTER_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = CLUSTER_RE.exec(seg)) !== null) {
      const start = match.index;
      const end = start + match[0].length;
      const folded = foldSearchText(match[0]);
      for (let i = 0; i < folded.length; i += 1) {
        foldedParts.push(folded[i]);
        map.push({ segment: segIdx, start, end });
      }
    }
  }

  const combined = foldedParts.join("");
  if (!combined) return [];

  const spans: SegmentMatchSpan[] = [];
  let cursor = 0;
  let index = combined.indexOf(needle, cursor);
  while (index !== -1) {
    const first = map[index];
    const last = map[index + needle.length - 1];
    if (first && last) {
      spans.push({
        startSegment: first.segment,
        startOffset: first.start,
        endSegment: last.segment,
        endOffset: last.end,
      });
    }
    cursor = index + needle.length;
    index = combined.indexOf(needle, cursor);
  }
  return spans;
}

function textRootsOf(root: HTMLElement): HTMLElement[] {
  let found: NodeListOf<HTMLElement> | null = null;
  if (root.matches(".block")) {
    found = root.querySelectorAll<HTMLElement>(":scope > .block__content .block__editable, :scope > .block__content .stbl__text");
  } else if (root.matches(".page-frame")) {
    found = root.querySelectorAll<HTMLElement>(
      ":scope > .page-frame__head .page-frame__title, :scope > .page-frame__body .block__editable, :scope > .page-frame__body .stbl__text",
    );
  } else if (root.matches(".doc")) {
    found = root.querySelectorAll<HTMLElement>(
      ".doc__title, .page-props__value, .block__editable, .stbl__text, .page-frame__title-label, .block__file-name, .embed__heading, .embed__text",
    );
  }
  if (!found || found.length === 0) return [root];
  const roots: HTMLElement[] = [];
  for (const el of found) {
    if (el.closest('.page-find, .page-outline, .doc__backlinks, [aria-hidden="true"]')) continue;
    if (roots.some((existing) => existing.contains(el))) continue;
    roots.push(el);
  }
  return roots.length > 0 ? roots : [root];
}

function isIgnoredTextNode(node: Text): boolean {
  if (!node.data) return true;
  const parent = node.parentElement;
  if (!parent) return true;
  if (parent.closest('.page-find, .page-outline, .block__code-bar, .format-bar, [aria-hidden="true"]')) return true;
  const button = parent.closest("button");
  if (button && !parent.closest(".mention, .page-frame__title-label, .block__file-name")) return true;
  return false;
}

/** Collects DOM `Range`s for `query` inside `root` without mutating any DOM.
 *  Matches independently per semantic content root so paragraph or table-cell
 *  boundaries never produce false cross-block matches. */
export function findMatchRanges(root: HTMLElement, query: string): Range[] {
  if (!query.trim() || typeof document === "undefined") return [];
  const roots = textRootsOf(root);
  const ranges: Range[] = [];
  for (const el of roots) {
    const nodes: Text[] = [];
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let current = walker.nextNode();
    while (current) {
      const textNode = current as Text;
      if (!isIgnoredTextNode(textNode)) nodes.push(textNode);
      current = walker.nextNode();
    }
    if (!nodes.length) continue;

    const spans = findFoldedMatchSpans(nodes.map((node) => node.data), query);
    for (const span of spans) {
      const startNode = nodes[span.startSegment];
      const endNode = nodes[span.endSegment];
      if (!startNode || !endNode) continue;
      const range = document.createRange();
      range.setStart(startNode, span.startOffset);
      range.setEnd(endNode, span.endOffset);
      ranges.push(range);
    }
  }
  return ranges;
}

function isScrollableOverflow(value: string): boolean {
  return value === "auto" || value === "scroll" || value === "overlay";
}

function findScrollAncestor(element: HTMLElement, axis: "y" | "x"): HTMLElement | null {
  let current = element.parentElement;
  while (current && current !== document.body && current !== document.documentElement) {
    const style = window.getComputedStyle(current);
    if (axis === "y") {
      if (isScrollableOverflow(style.overflowY) && current.scrollHeight > current.clientHeight + 1) {
        return current;
      }
    } else if (isScrollableOverflow(style.overflowX) && current.scrollWidth > current.clientWidth + 1) {
      return current;
    }
    current = current.parentElement;
  }
  return null;
}

/** Scrolls directly to a matched text `Range` (including tall blocks and
 *  horizontally scrollable containers such as wide tables and code blocks),
 *  falling back to scrolling `fallbackElement` into view. */
export function scrollToMatchRange(range: Range, fallbackElement?: HTMLElement | null): void {
  const startElement = range.startContainer instanceof HTMLElement
    ? range.startContainer
    : range.startContainer.parentElement;
  const anchor = startElement ?? fallbackElement ?? null;
  if (!anchor) return;

  const rect = range.getClientRects()[0] ?? range.getBoundingClientRect();
  if (rect.width > 0 || rect.height > 0) {
    const vScroller = findScrollAncestor(anchor, "y");
    if (vScroller) {
      const vRect = vScroller.getBoundingClientRect();
      const topClearance = Math.min(56, Math.max(0, (vScroller.clientHeight - rect.height) / 2));
      const desiredTop = vRect.top + Math.max(topClearance, (vScroller.clientHeight - rect.height) * 0.38);
      const nextTop = vScroller.scrollTop + (rect.top - desiredTop);
      vScroller.scrollTop = Math.max(0, nextTop);
    } else {
      const topClearance = Math.min(56, Math.max(0, (window.innerHeight - rect.height) / 2));
      const desiredTop = Math.max(topClearance, (window.innerHeight - rect.height) * 0.38);
      const nextY = window.scrollY + (rect.top - desiredTop);
      window.scrollTo(window.scrollX, Math.max(0, nextY));
    }

    const hScroller = findScrollAncestor(anchor, "x");
    if (hScroller) {
      const hRect = hScroller.getBoundingClientRect();
      if (rect.left < hRect.left + 16 || rect.right > hRect.right - 16) {
        const nextLeft = hScroller.scrollLeft + (rect.left - hRect.left) - (hScroller.clientWidth - rect.width) / 2;
        hScroller.scrollLeft = Math.max(0, nextLeft);
      }
    }
    return;
  }

  anchor.scrollIntoView({ block: anchor.offsetHeight > window.innerHeight / 2 ? "start" : "center" });
}

/** Scrolls directly to the first matched text range when available (including
 *  tall blocks and horizontally scrollable containers), falling back to the
 *  containing block row. */
export function scrollToLandingTarget(row: HTMLElement, ranges: readonly Range[]): void {
  if (ranges.length > 0) {
    scrollToMatchRange(ranges[0], row);
    return;
  }

  row.scrollIntoView({ block: row.offsetHeight > window.innerHeight / 2 ? "start" : "center" });
}

interface HighlightRegistryLike {
  delete(key: string): boolean;
  set(key: string, highlight: unknown): unknown;
}

function getHighlightRegistry(): HighlightRegistryLike | null {
  if (typeof Highlight === "undefined" || typeof CSS === "undefined") return null;
  const registry = (CSS as unknown as { highlights?: HighlightRegistryLike }).highlights;
  return registry ?? null;
}

export function clearSearchHighlight(): void {
  if (highlightTimer !== null && typeof window !== "undefined") {
    window.clearTimeout(highlightTimer);
    highlightTimer = null;
  }
  getHighlightRegistry()?.delete(SEARCH_HIGHLIGHT_NAME);
}

/** Clears active page-find CSS custom highlights. */
export function clearPageFindHighlights(): void {
  const registry = getHighlightRegistry();
  if (!registry) return;
  registry.delete(PAGE_FIND_HIGHLIGHT_NAME);
  registry.delete(PAGE_FIND_CURRENT_HIGHLIGHT_NAME);
}

/** Paints all in-page find matches (`page-find`) and the focused match
 *  (`page-find-current`) via CSS Custom Highlights without mutating DOM. */
export function setPageFindHighlights(ranges: readonly Range[], activeIndex: number): void {
  clearSearchHighlight();
  const registry = getHighlightRegistry();
  if (!registry) return;
  clearPageFindHighlights();
  if (!ranges.length) return;
  const passive: Range[] = [];
  let active: Range | null = null;
  for (let i = 0; i < ranges.length; i += 1) {
    if (i === activeIndex) active = ranges[i];
    else passive.push(ranges[i]);
  }
  if (passive.length) registry.set(PAGE_FIND_HIGHLIGHT_NAME, new Highlight(...passive));
  if (active) registry.set(PAGE_FIND_CURRENT_HIGHLIGHT_NAME, new Highlight(active));
}

/** Briefly highlights matched ranges using the CSS Custom Highlight API without
 *  mutating `contentEditable` DOM. */
export function flashSearchHighlight(ranges: readonly Range[], durationMs = 2600): void {
  clearSearchHighlight();
  if (!ranges.length) return;
  const registry = getHighlightRegistry();
  if (!registry) return;
  registry.set(SEARCH_HIGHLIGHT_NAME, new Highlight(...ranges));
  if (typeof window !== "undefined") {
    highlightTimer = window.setTimeout(() => {
      highlightTimer = null;
      getHighlightRegistry()?.delete(SEARCH_HIGHLIGHT_NAME);
    }, durationMs);
  }
}

function syncChatQuoteHighlights(): void {
  const registry = getHighlightRegistry();
  if (!registry) return;
  const passive: Range[] = [];
  const active: Range[] = [];
  for (const entry of chatQuoteOwners.values()) {
    for (const r of entry.passive) passive.push(r);
    for (const r of entry.active) active.push(r);
  }
  if (passive.length) registry.set(CHAT_QUOTE_HIGHLIGHT_NAME, new Highlight(...passive));
  else registry.delete(CHAT_QUOTE_HIGHLIGHT_NAME);
  if (active.length) registry.set(CHAT_QUOTE_ACTIVE_HIGHLIGHT_NAME, new Highlight(...active));
  else registry.delete(CHAT_QUOTE_ACTIVE_HIGHLIGHT_NAME);
}

/** Registers passive and active chat-quote phrase ranges for a given document
 *  surface without mutating `contentEditable` DOM. Supports multiple mounted
 *  panes (e.g. split view) without clobbering each other. */
export function setChatQuoteHighlights(
  ownerId: string,
  passiveRanges: readonly Range[],
  activeRanges: readonly Range[] = [],
): void {
  if (!passiveRanges.length && !activeRanges.length) {
    chatQuoteOwners.delete(ownerId);
  } else {
    chatQuoteOwners.set(ownerId, {
      passive: [...passiveRanges],
      active: [...activeRanges],
    });
  }
  syncChatQuoteHighlights();
}

/** Removes chat-quote CSS custom highlights registered by `ownerId`. */
export function clearChatQuoteHighlights(ownerId: string): void {
  if (!chatQuoteOwners.delete(ownerId)) return;
  syncChatQuoteHighlights();
}

/** Hit-tests whether a viewport coordinate `(x, y)` falls within any line box
 *  of a DOM `Range`. */
export function rangeContainsPoint(range: Range, x: number, y: number, pad = 2): boolean {
  const rects = range.getClientRects();
  for (let i = 0; i < rects.length; i += 1) {
    const r = rects[i];
    if (r.width <= 0 && r.height <= 0) continue;
    if (x >= r.left - pad && x <= r.right + pad && y >= r.top - pad && y <= r.bottom + pad) {
      return true;
    }
  }
  return false;
}
