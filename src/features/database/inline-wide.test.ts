import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DatabaseProperty, DatabaseView } from "../../core/types";
import { TITLE_COLUMN } from "./database-model";
import {
  doesInlineViewBenefitFromWide,
  INLINE_TALL_STORAGE_KEY,
  INLINE_WIDE_MAX_ENTRIES,
  INLINE_WIDE_STORAGE_KEY,
  isInlineDatabaseTall,
  isInlineDatabaseWide,
  setInlineDatabaseTall,
  setInlineDatabaseWide,
} from "./inline-wide";

describe("inline-wide storage", () => {
  const map = new Map<string, string>();

  beforeEach(() => {
    map.clear();
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (k: string) => map.get(k) ?? null,
        setItem: (k: string, v: string) => { map.set(k, v); },
        removeItem: (k: string) => { map.delete(k); },
      },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("persists per-database wide state and clears storage when empty", () => {
    expect(isInlineDatabaseWide("db-1")).toBe(false);
    setInlineDatabaseWide("db-1", true);
    expect(isInlineDatabaseWide("db-1")).toBe(true);
    expect(isInlineDatabaseWide("db-2")).toBe(false);

    setInlineDatabaseWide("db-1", false);
    expect(isInlineDatabaseWide("db-1")).toBe(false);
    expect(map.get(INLINE_WIDE_STORAGE_KEY)).toBeUndefined();
  });

  it("bounds stored ids with LRU eviction and tolerates corrupt storage", () => {
    map.set(INLINE_WIDE_STORAGE_KEY, "{not-json");
    expect(isInlineDatabaseWide("db-0")).toBe(false);

    for (let i = 0; i < INLINE_WIDE_MAX_ENTRIES + 5; i += 1) setInlineDatabaseWide(`db-${i}`, true);
    expect(JSON.parse(map.get(INLINE_WIDE_STORAGE_KEY) ?? "[]")).toHaveLength(INLINE_WIDE_MAX_ENTRIES);
    expect(isInlineDatabaseWide("db-4")).toBe(false);
    expect(isInlineDatabaseWide("db-5")).toBe(true);

    setInlineDatabaseWide("db-5", true);
    setInlineDatabaseWide("db-new", true);
    expect(isInlineDatabaseWide("db-5")).toBe(true);
    expect(isInlineDatabaseWide("db-6")).toBe(false);
  });

  it("persists per-database tall preference independently from wide state", () => {
    expect(isInlineDatabaseTall("db-1")).toBe(false);
    setInlineDatabaseTall("db-1", true);
    expect(isInlineDatabaseTall("db-1")).toBe(true);
    expect(isInlineDatabaseWide("db-1")).toBe(false);

    setInlineDatabaseTall("db-1", false);
    expect(isInlineDatabaseTall("db-1")).toBe(false);
    expect(map.get(INLINE_TALL_STORAGE_KEY)).toBeUndefined();
  });
});

describe("doesInlineViewBenefitFromWide", () => {
  const threeProps: DatabaseProperty[] = [
    { id: "p1", name: "Status", type: "select" },
    { id: "p2", name: "Due", type: "date" },
    { id: "p3", name: "Score", type: "number" },
  ];

  it("detects overflow on default-width and fixed-width tables while excluding narrow tables", () => {
    const defaultView: DatabaseView = { id: "v0", name: "Default", kind: "table" };
    // 337.92 + 3*180 + 36 = 913.92 > 706
    expect(doesInlineViewBenefitFromWide(null, defaultView, threeProps, false, false, 704)).toBe(true);
    // Single-property default table: 337.92 + 180 + 36 = 553.92 <= 706
    expect(doesInlineViewBenefitFromWide(null, defaultView, threeProps.slice(0, 1), false, false, 704)).toBe(false);
    // Narrow fixed-width table fits cleanly inside 704px
    const narrowView: DatabaseView = { id: "v1", name: "Narrow", kind: "table", widths: { [TITLE_COLUMN]: 180, p1: 120, p2: 120, p3: 100 } };
    expect(doesInlineViewBenefitFromWide(null, narrowView, threeProps, false, false, 704)).toBe(false);
  });

  it("enables wide toggle for gallery/calendar and disables it for list", () => {
    expect(doesInlineViewBenefitFromWide(null, { id: "g", name: "G", kind: "gallery" }, threeProps, false, false, 704)).toBe(true);
    expect(doesInlineViewBenefitFromWide(null, { id: "c", name: "C", kind: "calendar" }, threeProps, false, false, 704)).toBe(true);
    expect(doesInlineViewBenefitFromWide(null, { id: "l", name: "L", kind: "list" }, threeProps, false, false, 704)).toBe(false);
  });
});
