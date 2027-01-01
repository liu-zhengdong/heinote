import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CANVAS_TOOL_PREFS_KEY,
  COLOR_MEMORY_KEY,
  DEFAULT_CANVAS_TOOL_PREFS,
  DEFAULT_SHARE_IMAGE_PREFS,
  EXPORT_FORMAT_PREF_KEY,
  SHARE_IMAGE_PREFS_KEY,
  TODO_DRAFT_COLOR_KEY,
  getColorMemorySnapshot,
  lastRememberedColor,
  readCanvasToolPrefs,
  readColorMemory,
  readExportFormatPref,
  readShareImagePrefs,
  readTodoDraftColorPref,
  rememberColor,
  resetColorMemoryCache,
  subscribeColorMemory,
  writeCanvasToolPrefs,
  writeExportFormatPref,
  writeShareImagePrefs,
  writeTodoDraftColorPref,
  type PrefStorage,
} from "./local-prefs";

function createMemoryStorage(): PrefStorage & { store: Map<string, string> } {
  const store = new Map<string, string>();
  return {
    store,
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => { store.set(key, value); },
    removeItem: (key) => { store.delete(key); },
  };
}

function createThrowingStorage(): PrefStorage {
  return {
    getItem: () => { throw new Error("storage disabled"); },
    setItem: () => { throw new Error("quota exceeded"); },
    removeItem: () => { throw new Error("storage disabled"); },
  };
}

function stubWindowStorage(storage: PrefStorage) {
  const handlers = new Set<(event: StorageEvent) => void>();
  vi.stubGlobal("window", {
    localStorage: storage,
    addEventListener: (type: string, cb: (event: StorageEvent) => void) => {
      if (type === "storage") handlers.add(cb);
    },
    removeEventListener: (type: string, cb: (event: StorageEvent) => void) => {
      if (type === "storage") handlers.delete(cb);
    },
  });
  resetColorMemoryCache();
  return handlers;
}

afterEach(() => {
  vi.unstubAllGlobals();
  resetColorMemoryCache();
});

describe("color memory", () => {
  it("deduplicates, keeps newest first, caps at 5, and ignores default clears", () => {
    const storage = createMemoryStorage();
    expect(readColorMemory(storage)).toEqual([]);
    expect(lastRememberedColor(storage)).toBeUndefined();

    rememberColor("red", storage);
    rememberColor("yellow_background", storage);
    rememberColor("blue", storage);
    rememberColor("green_background", storage);
    rememberColor("purple", storage);
    rememberColor("orange_background", storage);

    expect(readColorMemory(storage)).toEqual([
      "orange_background",
      "purple",
      "green_background",
      "blue",
      "yellow_background",
    ]);
    expect(lastRememberedColor(storage)).toBe("orange_background");

    rememberColor("blue", storage);
    expect(readColorMemory(storage)).toEqual([
      "blue",
      "orange_background",
      "purple",
      "green_background",
      "yellow_background",
    ]);

    rememberColor(undefined, storage);
    expect(readColorMemory(storage)).toEqual([
      "blue",
      "orange_background",
      "purple",
      "green_background",
      "yellow_background",
    ]);
  });

  it("degrades safely on corrupted, invalid, or unavailable storage", () => {
    const storage = createMemoryStorage();
    storage.setItem(COLOR_MEMORY_KEY, "{not-valid-json");
    expect(readColorMemory(storage)).toEqual([]);

    storage.setItem(COLOR_MEMORY_KEY, JSON.stringify(["red", "bogus", 123, "red", "blue_background", null]));
    expect(readColorMemory(storage)).toEqual(["red", "blue_background"]);

    storage.setItem(COLOR_MEMORY_KEY, JSON.stringify({ recent: ["pink"] }));
    expect(readColorMemory(storage)).toEqual([]);

    stubWindowStorage(createThrowingStorage());
    expect(getColorMemorySnapshot()).toEqual([]);
    expect(() => rememberColor("red")).not.toThrow();
    expect(lastRememberedColor()).toBe("red");
  });

  it("stays fresh after unsubscribed external storage writes without losing cross-tab entries", () => {
    const storage = createMemoryStorage();
    const handlers = stubWindowStorage(storage);

    const listener = vi.fn();
    const unsub = subscribeColorMemory(listener);
    const snap0 = getColorMemorySnapshot();
    expect(snap0).toEqual([]);
    expect(getColorMemorySnapshot()).toBe(snap0);

    rememberColor("red");
    const snapRed = getColorMemorySnapshot();
    expect(snapRed).toEqual(["red"]);
    expect(getColorMemorySnapshot()).toBe(snapRed);
    expect(listener).toHaveBeenCalledTimes(1);

    // Tab A unmounts toolbar/menu (no active subscriber) while Tab B writes a new colour.
    unsub();
    expect(handlers.size).toBe(0);
    storage.setItem(COLOR_MEMORY_KEY, JSON.stringify(["blue_background", "red"]));

    // Tab A reads shortcut / reopens toolbar and writes a third colour without clobbering Tab B.
    expect(lastRememberedColor()).toBe("blue_background");
    rememberColor("green");
    expect(readColorMemory(storage)).toEqual(["green", "blue_background", "red"]);

    // Active subscribers still get notified on storage events from other tabs.
    const unsub2 = subscribeColorMemory(listener);
    storage.setItem(COLOR_MEMORY_KEY, JSON.stringify(["purple", "green", "blue_background", "red"]));
    for (const h of handlers) h({ key: COLOR_MEMORY_KEY } as StorageEvent);
    expect(getColorMemorySnapshot()).toEqual(["purple", "green", "blue_background", "red"]);
    expect(listener).toHaveBeenCalledTimes(2);
    unsub2();
  });
});

describe("share image, export format, canvas tool, and todo draft preferences", () => {
  it("persists share image preferences and sanitizes invalid fields", () => {
    const storage = createMemoryStorage();
    expect(readShareImagePrefs(storage)).toEqual(DEFAULT_SHARE_IMAGE_PREFS);

    const saved = {
      mode: "xhs-cards" as const,
      theme: "dark" as const,
      tableLayout: "table" as const,
      singleImage: true,
      framed: false,
      showFooter: false,
    };
    writeShareImagePrefs(saved, storage);
    expect(readShareImagePrefs(storage)).toEqual(saved);

    storage.setItem(SHARE_IMAGE_PREFS_KEY, JSON.stringify({ mode: "bogus", theme: "warm", framed: "yes", showFooter: false }));
    expect(readShareImagePrefs(storage)).toEqual({
      ...DEFAULT_SHARE_IMAGE_PREFS,
      theme: "warm",
      showFooter: false,
    });

    storage.setItem(SHARE_IMAGE_PREFS_KEY, "broken");
    expect(readShareImagePrefs(storage)).toEqual(DEFAULT_SHARE_IMAGE_PREFS);
  });

  it("isolates explicit export format preferences by page-kind scope and ignores invalid values", () => {
    const storage = createMemoryStorage();
    expect(readExportFormatPref("document", storage)).toBeNull();
    expect(readExportFormatPref("source", storage)).toBeNull();

    writeExportFormatPref("document", "html", storage);
    expect(readExportFormatPref("document", storage)).toBe("html");
    expect(readExportFormatPref("source", storage)).toBeNull();
    expect(readExportFormatPref("database", storage)).toBeNull();
    expect(readExportFormatPref("slides", storage)).toBeNull();

    writeExportFormatPref("database", "markdown", storage);
    expect(readExportFormatPref("database", storage)).toBe("markdown");
    expect(readExportFormatPref("document", storage)).toBe("html");

    storage.setItem(EXPORT_FORMAT_PREF_KEY, JSON.stringify({ document: "docx", source: "pdf" }));
    expect(readExportFormatPref("document", storage)).toBeNull();
    expect(readExportFormatPref("source", storage)).toBe("pdf");
  });

  it("persists canvas shape, pen colour, and pen width with validation", () => {
    const storage = createMemoryStorage();
    expect(readCanvasToolPrefs(storage)).toEqual(DEFAULT_CANVAS_TOOL_PREFS);

    writeCanvasToolPrefs({ shapeKind: "sticky", penColor: "#2383e2", penWidth: 6 }, storage);
    expect(readCanvasToolPrefs(storage)).toEqual({ shapeKind: "sticky", penColor: "#2383e2", penWidth: 6 });

    storage.setItem(CANVAS_TOOL_PREFS_KEY, JSON.stringify({ shapeKind: "triangle", penColor: "red", penWidth: -5 }));
    expect(readCanvasToolPrefs(storage)).toEqual(DEFAULT_CANVAS_TOOL_PREFS);
  });

  it("persists todo draft colour and allows clearing back to null", () => {
    const storage = createMemoryStorage();
    expect(readTodoDraftColorPref(storage)).toBeNull();

    writeTodoDraftColorPref("orange", storage);
    expect(readTodoDraftColorPref(storage)).toBe("orange");

    writeTodoDraftColorPref(null, storage);
    expect(readTodoDraftColorPref(storage)).toBeNull();

    storage.setItem(TODO_DRAFT_COLOR_KEY, JSON.stringify("not-a-color"));
    expect(readTodoDraftColorPref(storage)).toBeNull();
  });
});
