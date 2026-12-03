export const PUBLIC_NAV_MIN_WIDTH = 168;
export const PUBLIC_NAV_DEFAULT_WIDTH = 200;
export const PUBLIC_NAV_AUTO_MAX_WIDTH = 420;
export const PUBLIC_NAV_MAX_WIDTH = 560;
export const PUBLIC_NAV_MIN_CONTENT_WIDTH = 320;
export const PUBLIC_NAV_AUTO_MAX_RATIO = 0.36;
export const PUBLIC_NAV_MANUAL_MAX_RATIO = 0.5;
export const PUBLIC_NAV_FIT_CUSHION = 6;
export const PUBLIC_NAV_KEY_STEP = 16;
export const PUBLIC_NAV_KEY_LARGE_STEP = 40;

const PUBLIC_NAV_WIDTHS_KEY = "notes.publicNav.widths";
const PUBLIC_NAV_MAX_STORED_TOKENS = 50;

export function publicNavMaxWidth(viewportWidth: number, mode: "auto" | "manual"): number {
  const absoluteMax = mode === "auto" ? PUBLIC_NAV_AUTO_MAX_WIDTH : PUBLIC_NAV_MAX_WIDTH;
  const ratio = mode === "auto" ? PUBLIC_NAV_AUTO_MAX_RATIO : PUBLIC_NAV_MANUAL_MAX_RATIO;
  if (!Number.isFinite(viewportWidth) || viewportWidth <= 0) return absoluteMax;
  return Math.max(
    PUBLIC_NAV_MIN_WIDTH,
    Math.min(
      absoluteMax,
      Math.floor(viewportWidth * ratio),
      Math.floor(viewportWidth - PUBLIC_NAV_MIN_CONTENT_WIDTH),
    ),
  );
}

export function clampPublicNavWidth(width: number, viewportWidth: number, mode: "auto" | "manual"): number {
  const max = publicNavMaxWidth(viewportWidth, mode);
  const min = mode === "auto" ? Math.min(PUBLIC_NAV_DEFAULT_WIDTH, max) : PUBLIC_NAV_MIN_WIDTH;
  if (!Number.isFinite(width)) return min;
  return Math.round(Math.min(max, Math.max(min, width)));
}

export function resolvePublicNavWidth({
  manualWidth,
  measuredWidth,
  viewportWidth,
}: {
  manualWidth: number | null;
  measuredWidth: number | null;
  viewportWidth: number;
}): number {
  if (manualWidth !== null) {
    return clampPublicNavWidth(manualWidth, viewportWidth, "manual");
  }
  return clampPublicNavWidth(measuredWidth ?? PUBLIC_NAV_DEFAULT_WIDTH, viewportWidth, "auto");
}

/** Measure the widest page title row in the public nav so the sidebar can
 *  initialize wide enough to show full titles without horizontal overflow. */
export function measurePublicNavNaturalWidth(nav: HTMLElement): number | null {
  const navRect = nav.getBoundingClientRect();
  if (navRect.width <= 0) return null;

  const labels = nav.querySelectorAll<HTMLElement>(".public-reader__nav-label");
  if (labels.length === 0) return null;

  const win = nav.ownerDocument.defaultView ?? window;
  const navStyle = win.getComputedStyle(nav);
  const navPaddingRight = Number.parseFloat(navStyle.paddingRight) || 0;
  const navBorderLeft = Number.parseFloat(navStyle.borderLeftWidth) || 0;
  const navBorderRight = Number.parseFloat(navStyle.borderRightWidth) || 0;
  const scrollbarWidth = Math.max(0, nav.offsetWidth - nav.clientWidth - navBorderLeft - navBorderRight);

  const firstLink = labels[0].closest("a");
  const linkPaddingRight = firstLink ? Number.parseFloat(win.getComputedStyle(firstLink).paddingRight) || 0 : 0;

  const range = nav.ownerDocument.createRange();
  let widest = 0;

  for (const label of labels) {
    const labelLeft = label.getBoundingClientRect().left - navRect.left + nav.scrollLeft;
    let rangeWidth = 0;
    if (label.childNodes.length > 0) {
      range.selectNodeContents(label);
      rangeWidth = range.getBoundingClientRect().width;
    }
    const textWidth = Math.max(label.scrollWidth, rangeWidth);
    const required =
      labelLeft +
      textWidth +
      linkPaddingRight +
      navPaddingRight +
      navBorderRight +
      scrollbarWidth +
      PUBLIC_NAV_FIT_CUSHION;
    if (required > widest) widest = required;
  }

  range.detach?.();
  return widest > 0 ? Math.ceil(widest) : null;
}

function getStorage(): Storage | null {
  try {
    if (typeof window !== "undefined" && window.localStorage) return window.localStorage;
    if (typeof localStorage !== "undefined") return localStorage;
  } catch {
    // Storage access may throw in restricted browsing contexts.
  }
  return null;
}

function readStoredMap(storage: Storage): Map<string, number> {
  const result = new Map<string, number>();
  try {
    const raw = storage.getItem(PUBLIC_NAV_WIDTHS_KEY);
    if (!raw) return result;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return result;
    for (const [key, value] of Object.entries(parsed)) {
      if (key && typeof value === "number" && Number.isFinite(value) && value > 0) {
        result.set(key, value);
      }
    }
  } catch {
    return new Map();
  }
  return result;
}

function writeStoredMap(storage: Storage, entries: Map<string, number>): void {
  try {
    if (entries.size === 0) {
      storage.removeItem(PUBLIC_NAV_WIDTHS_KEY);
      return;
    }
    const bounded = [...entries.entries()].slice(-PUBLIC_NAV_MAX_STORED_TOKENS);
    storage.setItem(PUBLIC_NAV_WIDTHS_KEY, JSON.stringify(Object.fromEntries(bounded)));
  } catch {
    // Ignore quota / security errors; width remains active for the current session.
  }
}

export function readPublicNavWidth(token: string): number | null {
  if (!token) return null;
  const storage = getStorage();
  if (!storage) return null;
  const stored = readStoredMap(storage).get(token);
  return typeof stored === "number" && Number.isFinite(stored) && stored > 0 ? stored : null;
}

export function writePublicNavWidth(token: string, width: number): void {
  if (!token || !Number.isFinite(width) || width <= 0) return;
  const storage = getStorage();
  if (!storage) return;
  const entries = readStoredMap(storage);
  entries.delete(token);
  entries.set(token, Math.round(width));
  writeStoredMap(storage, entries);
}

export function clearPublicNavWidth(token: string): void {
  if (!token) return;
  const storage = getStorage();
  if (!storage) return;
  const entries = readStoredMap(storage);
  if (!entries.delete(token)) return;
  writeStoredMap(storage, entries);
}
