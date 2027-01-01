export type ReadingWidthSide = "left" | "right";

export interface ReadingWidthStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export const READING_WIDTH_STORAGE_KEY = "heinote.reading.width";
export const READING_WIDTH_DEFAULT = 704;
export const READING_WIDTH_MIN = 480;
export const READING_WIDTH_MAX = 2560;
export const READING_WIDTH_SNAP_PX = 28;
export const READING_WIDTH_SHOW_MARGIN_PX = 64;
export const READING_WIDTH_STEP_PX = 16;
export const READING_WIDTH_FAST_STEP_PX = 32;

function defaultStorage(): ReadingWidthStorage | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function clampReadingWidth(value: number, availableMax = READING_WIDTH_MAX): number {
  if (!Number.isFinite(value)) return READING_WIDTH_DEFAULT;
  const max = Number.isFinite(availableMax) ? Math.floor(availableMax) : READING_WIDTH_MAX;
  const ceiling = Math.max(READING_WIDTH_MIN, Math.min(READING_WIDTH_MAX, max));
  return Math.max(READING_WIDTH_MIN, Math.min(ceiling, Math.round(value)));
}

/** Unified directional resize & edge-snap rule shared by pointer drags and keyboard steps.
 *  Positive `deltaWidth` widens the centered column; negative narrows it.
 *  Narrowing a non-full page never snaps into full-width. */
export function resolveReadingWidthTarget({
  currentWidth,
  deltaWidth,
  currentlyFull,
  availableWidth,
  allowFullWidthSnap,
  isStep = false,
}: {
  currentWidth: number;
  deltaWidth: number;
  currentlyFull: boolean;
  availableWidth: number;
  allowFullWidthSnap: boolean;
  isStep?: boolean;
}): { width: number; snappedFull: boolean } {
  const max = Math.max(READING_WIDTH_MIN, Math.floor(availableWidth));

  if (currentlyFull && deltaWidth < 0) {
    const next = isStep
      ? Math.min(currentWidth + deltaWidth, max - READING_WIDTH_SNAP_PX - 4)
      : currentWidth + deltaWidth;
    if (!isStep && allowFullWidthSnap && next >= max - READING_WIDTH_SNAP_PX) {
      return { width: max, snappedFull: true };
    }
    return { width: clampReadingWidth(next, max), snappedFull: false };
  }

  const raw = currentWidth + deltaWidth;
  if (allowFullWidthSnap && ((deltaWidth > 0 && raw >= max - READING_WIDTH_SNAP_PX) || (currentlyFull && deltaWidth >= 0))) {
    return { width: max, snappedFull: true };
  }
  return { width: clampReadingWidth(raw, max), snappedFull: false };
}

export function shouldShowReadingHandles(availableWidth: number, disabled = false): boolean {
  return !disabled
    && Number.isFinite(availableWidth)
    && availableWidth >= READING_WIDTH_MIN + READING_WIDTH_SHOW_MARGIN_PX;
}

export function readSavedReadingWidth(storage: ReadingWidthStorage | null = defaultStorage()): number | null {
  if (!storage) return null;
  try {
    const parsed = Number(storage.getItem(READING_WIDTH_STORAGE_KEY) ?? "");
    if (!Number.isFinite(parsed) || parsed <= 0) return null;
    const clamped = clampReadingWidth(parsed);
    return clamped === READING_WIDTH_DEFAULT ? null : clamped;
  } catch {
    return null;
  }
}

export function writeSavedReadingWidth(
  width: number | null,
  storage: ReadingWidthStorage | null = defaultStorage(),
): number | null {
  const clamped = width === null ? null : clampReadingWidth(width);
  const next = clamped === READING_WIDTH_DEFAULT ? null : clamped;
  if (!storage) return next;
  try {
    if (next === null) storage.removeItem(READING_WIDTH_STORAGE_KEY);
    else storage.setItem(READING_WIDTH_STORAGE_KEY, String(next));
  } catch {
    // Ignore quota / private-mode storage restrictions.
  }
  return next;
}

function syncRootVar(width: number | null): void {
  if (typeof document === "undefined") return;
  const { style } = document.documentElement;
  if (width === null) style.removeProperty("--reading-width");
  else style.setProperty("--reading-width", `${width}px`);
}

let initialized = false;
let cachedWidth: number | null = null;
const listeners = new Set<() => void>();

export function getReadingWidthPreference(): number | null {
  if (!initialized) {
    initialized = true;
    cachedWidth = readSavedReadingWidth();
    syncRootVar(cachedWidth);
  }
  return cachedWidth;
}

export function setReadingWidthPreference(width: number | null): number | null {
  getReadingWidthPreference();
  cachedWidth = writeSavedReadingWidth(width);
  syncRootVar(cachedWidth);
  for (const listener of listeners) listener();
  return cachedWidth;
}

export function subscribeReadingWidth(listener: () => void): () => void {
  getReadingWidthPreference();
  listeners.add(listener);
  const onStorage = (event: StorageEvent) => {
    if (event.key !== null && event.key !== READING_WIDTH_STORAGE_KEY) return;
    const next = readSavedReadingWidth();
    if (next === cachedWidth) return;
    cachedWidth = next;
    syncRootVar(next);
    for (const cb of listeners) cb();
  };
  if (typeof window !== "undefined") window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    if (typeof window !== "undefined") window.removeEventListener("storage", onStorage);
  };
}
