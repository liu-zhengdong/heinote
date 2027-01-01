import { COLOR_NAMES } from "../../schema";
import { isContentColor } from "./colors";
import type { CanvasShapeKind, ColorName, ContentColor } from "./types";

export interface PrefStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function browserStorage(): PrefStorage | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function readLocalPref<T>(
  key: string,
  fallback: T,
  parse: (raw: unknown) => T,
  storage: PrefStorage | null = browserStorage(),
): T {
  if (!storage) return fallback;
  try {
    const text = storage.getItem(key);
    return text === null ? fallback : parse(JSON.parse(text));
  } catch {
    return fallback;
  }
}

export function writeLocalPref(
  key: string,
  value: unknown,
  storage: PrefStorage | null = browserStorage(),
): boolean {
  if (!storage) return false;
  try {
    if (value === null || value === undefined) storage.removeItem(key);
    else storage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

function pickFrom<T extends string>(allowed: readonly T[], value: unknown, fallback: T): T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value) ? value as T : fallback;
}

/* ── Unified text & background colour memory ────────────────────────────── */

export const COLOR_MEMORY_KEY = "notes.color-memory";
export const COLOR_MEMORY_LIMIT = 5;

const EMPTY_COLORS: readonly ContentColor[] = Object.freeze([]);
let colorCacheRaw: string | null | undefined;
let colorCache: readonly ContentColor[] = EMPTY_COLORS;
const colorListeners = new Set<() => void>();

function parseColorMemory(raw: unknown): readonly ContentColor[] {
  if (!Array.isArray(raw)) return EMPTY_COLORS;
  const out: ContentColor[] = [];
  for (const item of raw) {
    if (isContentColor(item) && !out.includes(item)) {
      out.push(item);
      if (out.length >= COLOR_MEMORY_LIMIT) break;
    }
  }
  return out.length ? Object.freeze(out) : EMPTY_COLORS;
}

const sameColorList = (a: readonly ContentColor[], b: readonly ContentColor[]) =>
  a.length === b.length && a.every((item, index) => item === b[index]);

export function readColorMemory(storage: PrefStorage | null = browserStorage()): readonly ContentColor[] {
  return readLocalPref(COLOR_MEMORY_KEY, EMPTY_COLORS, parseColorMemory, storage);
}

/** Reads the latest persisted colour memory while returning a referentially
 *  stable snapshot for `useSyncExternalStore` (falls back to in-memory cache
 *  when `localStorage` is unavailable). */
export function getColorMemorySnapshot(): readonly ContentColor[] {
  const storage = browserStorage();
  if (!storage) return colorCache;
  let raw: string | null;
  try {
    raw = storage.getItem(COLOR_MEMORY_KEY);
  } catch {
    return colorCache;
  }
  if (raw === colorCacheRaw) return colorCache;
  colorCacheRaw = raw;
  let parsed = EMPTY_COLORS;
  if (raw !== null) {
    try { parsed = parseColorMemory(JSON.parse(raw)); } catch { parsed = EMPTY_COLORS; }
  }
  if (!sameColorList(parsed, colorCache)) colorCache = parsed;
  return colorCache;
}

export const getServerColorMemorySnapshot = (): readonly ContentColor[] => EMPTY_COLORS;

export function lastRememberedColor(storage?: PrefStorage | null): ContentColor | undefined {
  return (storage === undefined ? getColorMemorySnapshot() : readColorMemory(storage))[0];
}

/** Records a non-default colour at the head of the recent queue (deduplicated,
 *  capped at 5). Clearing to default (`undefined`) leaves history untouched. */
export function rememberColor(
  color: ContentColor | undefined,
  storage?: PrefStorage | null,
): readonly ContentColor[] {
  const useDefault = storage === undefined;
  const current = useDefault ? getColorMemorySnapshot() : readColorMemory(storage);
  if (!color || !isContentColor(color)) return current;
  const next = Object.freeze([color, ...current.filter((item) => item !== color)].slice(0, COLOR_MEMORY_LIMIT));
  const wrote = writeLocalPref(COLOR_MEMORY_KEY, next, useDefault ? browserStorage() : storage);
  if (useDefault) {
    if (wrote) colorCacheRaw = JSON.stringify(next);
    if (!sameColorList(colorCache, next)) {
      colorCache = next;
      for (const listener of colorListeners) listener();
    }
  }
  return next;
}

export function subscribeColorMemory(listener: () => void): () => void {
  getColorMemorySnapshot();
  colorListeners.add(listener);
  const onStorage = (event: StorageEvent) => {
    if (event.key !== null && event.key !== COLOR_MEMORY_KEY) return;
    const prev = colorCache;
    if (getColorMemorySnapshot() !== prev) {
      for (const cb of colorListeners) cb();
    }
  };
  if (typeof window !== "undefined") window.addEventListener("storage", onStorage);
  return () => {
    colorListeners.delete(listener);
    if (typeof window !== "undefined") window.removeEventListener("storage", onStorage);
  };
}

export function resetColorMemoryCache(): void {
  colorCacheRaw = undefined;
  colorCache = EMPTY_COLORS;
}

/* ── Share image, export format, canvas tool & todo draft preferences ───── */

export const SHARE_IMAGE_PREFS_KEY = "notes.share-image-prefs";
export const EXPORT_FORMAT_PREF_KEY = "notes.export-format";
export const CANVAS_TOOL_PREFS_KEY = "notes.canvas-tool-prefs";
export const TODO_DRAFT_COLOR_KEY = "notes.todo-draft-color";

const SHARE_MODES = ["mobile-long", "desktop-long", "xhs-cards"] as const;
const SHARE_THEMES = ["white", "warm", "dark"] as const;
const SHARE_TABLE_LAYOUTS = ["auto", "table"] as const;
const EXPORT_FORMATS = ["source", "markdown", "html", "pdf", "csv", "pptx", "png"] as const;
const EXPORT_SCOPES = ["document", "source", "database", "slides"] as const;
const CANVAS_SHAPES: readonly CanvasShapeKind[] = ["rect", "ellipse", "diamond", "sticky"];
const HEX_COLOR_RE = /^#[0-9a-f]{6}$/i;

export type SavedExportFormat = (typeof EXPORT_FORMATS)[number];
export type ExportFormatScope = (typeof EXPORT_SCOPES)[number];

export interface ShareImagePrefs {
  mode: (typeof SHARE_MODES)[number];
  theme: (typeof SHARE_THEMES)[number];
  tableLayout: (typeof SHARE_TABLE_LAYOUTS)[number];
  singleImage: boolean;
  framed: boolean;
  showFooter: boolean;
}

export const DEFAULT_SHARE_IMAGE_PREFS: ShareImagePrefs = {
  mode: "mobile-long",
  theme: "white",
  tableLayout: "auto",
  singleImage: false,
  framed: true,
  showFooter: true,
};

export function readShareImagePrefs(storage: PrefStorage | null = browserStorage()): ShareImagePrefs {
  return readLocalPref(SHARE_IMAGE_PREFS_KEY, DEFAULT_SHARE_IMAGE_PREFS, (raw) => {
    if (!raw || typeof raw !== "object") return DEFAULT_SHARE_IMAGE_PREFS;
    const obj = raw as Record<string, unknown>;
    return {
      mode: pickFrom(SHARE_MODES, obj.mode, DEFAULT_SHARE_IMAGE_PREFS.mode),
      theme: pickFrom(SHARE_THEMES, obj.theme, DEFAULT_SHARE_IMAGE_PREFS.theme),
      tableLayout: pickFrom(SHARE_TABLE_LAYOUTS, obj.tableLayout, DEFAULT_SHARE_IMAGE_PREFS.tableLayout),
      singleImage: typeof obj.singleImage === "boolean" ? obj.singleImage : DEFAULT_SHARE_IMAGE_PREFS.singleImage,
      framed: typeof obj.framed === "boolean" ? obj.framed : DEFAULT_SHARE_IMAGE_PREFS.framed,
      showFooter: typeof obj.showFooter === "boolean" ? obj.showFooter : DEFAULT_SHARE_IMAGE_PREFS.showFooter,
    };
  }, storage);
}

export const writeShareImagePrefs = (prefs: ShareImagePrefs, storage: PrefStorage | null = browserStorage()): void => {
  writeLocalPref(SHARE_IMAGE_PREFS_KEY, prefs, storage);
};

type ExportFormatMap = Partial<Record<ExportFormatScope, SavedExportFormat>>;

function parseExportFormatMap(raw: unknown): ExportFormatMap {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const obj = raw as Record<string, unknown>;
  const out: ExportFormatMap = {};
  for (const scope of EXPORT_SCOPES) {
    const picked = obj[scope];
    if (typeof picked === "string" && (EXPORT_FORMATS as readonly string[]).includes(picked)) {
      out[scope] = picked as SavedExportFormat;
    }
  }
  return out;
}

export function readExportFormatPref(
  scope: ExportFormatScope,
  storage: PrefStorage | null = browserStorage(),
): SavedExportFormat | null {
  return readLocalPref(EXPORT_FORMAT_PREF_KEY, {}, parseExportFormatMap, storage)[scope] ?? null;
}

export function writeExportFormatPref(
  scope: ExportFormatScope,
  format: SavedExportFormat,
  storage: PrefStorage | null = browserStorage(),
): void {
  if (!(EXPORT_FORMATS as readonly string[]).includes(format)) return;
  const current = readLocalPref(EXPORT_FORMAT_PREF_KEY, {}, parseExportFormatMap, storage);
  writeLocalPref(EXPORT_FORMAT_PREF_KEY, { ...current, [scope]: format }, storage);
}

export interface CanvasToolPrefs {
  shapeKind: CanvasShapeKind;
  penColor: string;
  penWidth: number;
}

export const DEFAULT_CANVAS_TOOL_PREFS: CanvasToolPrefs = {
  shapeKind: "rect",
  penColor: "#111110",
  penWidth: 3.5,
};

export function readCanvasToolPrefs(storage: PrefStorage | null = browserStorage()): CanvasToolPrefs {
  return readLocalPref(CANVAS_TOOL_PREFS_KEY, DEFAULT_CANVAS_TOOL_PREFS, (raw) => {
    if (!raw || typeof raw !== "object") return DEFAULT_CANVAS_TOOL_PREFS;
    const obj = raw as Record<string, unknown>;
    return {
      shapeKind: pickFrom(CANVAS_SHAPES, obj.shapeKind, DEFAULT_CANVAS_TOOL_PREFS.shapeKind),
      penColor: typeof obj.penColor === "string" && HEX_COLOR_RE.test(obj.penColor) ? obj.penColor : DEFAULT_CANVAS_TOOL_PREFS.penColor,
      penWidth: typeof obj.penWidth === "number" && Number.isFinite(obj.penWidth) && obj.penWidth >= 1 && obj.penWidth <= 24 ? obj.penWidth : DEFAULT_CANVAS_TOOL_PREFS.penWidth,
    };
  }, storage);
}

export const writeCanvasToolPrefs = (prefs: CanvasToolPrefs, storage: PrefStorage | null = browserStorage()): void => {
  writeLocalPref(CANVAS_TOOL_PREFS_KEY, prefs, storage);
};

export function readTodoDraftColorPref(storage: PrefStorage | null = browserStorage()): ColorName | null {
  return readLocalPref(TODO_DRAFT_COLOR_KEY, null, (raw) => (
    typeof raw === "string" && (COLOR_NAMES as readonly string[]).includes(raw) ? raw as ColorName : null
  ), storage);
}

export function writeTodoDraftColorPref(color: ColorName | null, storage: PrefStorage | null = browserStorage()): void {
  if (color !== null && !(COLOR_NAMES as readonly string[]).includes(color)) return;
  writeLocalPref(TODO_DRAFT_COLOR_KEY, color, storage);
}
