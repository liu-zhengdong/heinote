import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PUBLIC_NAV_AUTO_MAX_WIDTH,
  PUBLIC_NAV_DEFAULT_WIDTH,
  PUBLIC_NAV_MAX_WIDTH,
  PUBLIC_NAV_MIN_WIDTH,
  clampPublicNavWidth,
  clearPublicNavWidth,
  publicNavMaxWidth,
  readPublicNavWidth,
  resolvePublicNavWidth,
  writePublicNavWidth,
} from "./public-nav-width";

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() { return store.size; },
    clear: () => store.clear(),
    getItem: (key: string) => store.get(key) ?? null,
    key: (index: number) => Array.from(store.keys())[index] ?? null,
    removeItem: (key: string) => { store.delete(key); },
    setItem: (key: string, value: string) => { store.set(key, value); },
  };
}

describe("public-nav-width", () => {
  beforeEach(() => {
    const storage = createMemoryStorage();
    vi.stubGlobal("localStorage", storage);
    vi.stubGlobal("window", { localStorage: storage });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe("publicNavMaxWidth and clampPublicNavWidth", () => {
    it("bounds auto and manual ceilings across wide, non-divisible, breakpoint, and invalid viewports", () => {
      expect(publicNavMaxWidth(1440, "auto")).toBe(PUBLIC_NAV_AUTO_MAX_WIDTH);
      expect(publicNavMaxWidth(1280, "auto")).toBe(PUBLIC_NAV_AUTO_MAX_WIDTH);
      expect(publicNavMaxWidth(1440, "manual")).toBe(PUBLIC_NAV_MAX_WIDTH);
      expect(publicNavMaxWidth(1280, "manual")).toBe(PUBLIC_NAV_MAX_WIDTH);

      // Non-divisible viewport widths
      expect(publicNavMaxWidth(999, "auto")).toBe(359);
      expect(publicNavMaxWidth(999, "manual")).toBe(499);
      expect(publicNavMaxWidth(733, "auto")).toBe(263);
      expect(publicNavMaxWidth(733, "manual")).toBe(366);

      // Breakpoint & narrow viewports
      expect(publicNavMaxWidth(640, "auto")).toBe(230);
      expect(publicNavMaxWidth(640, "manual")).toBe(320);
      expect(publicNavMaxWidth(560, "auto")).toBe(201);
      expect(publicNavMaxWidth(560, "manual")).toBe(240);
      expect(publicNavMaxWidth(480, "auto")).toBe(PUBLIC_NAV_MIN_WIDTH);
      expect(publicNavMaxWidth(480, "manual")).toBe(PUBLIC_NAV_MIN_WIDTH);

      // Invalid viewports fall back to absolute ceiling
      for (const bad of [0, -10, Number.NaN, Number.POSITIVE_INFINITY]) {
        expect(publicNavMaxWidth(bad, "auto")).toBe(PUBLIC_NAV_AUTO_MAX_WIDTH);
        expect(publicNavMaxWidth(bad, "manual")).toBe(PUBLIC_NAV_MAX_WIDTH);
      }
    });

    it("clamps auto and manual widths and handles fractional and invalid values", () => {
      expect(clampPublicNavWidth(120, 1280, "auto")).toBe(PUBLIC_NAV_DEFAULT_WIDTH);
      expect(clampPublicNavWidth(247.3, 1280, "auto")).toBe(247);
      expect(clampPublicNavWidth(312.6, 1280, "auto")).toBe(313);
      expect(clampPublicNavWidth(700, 1280, "auto")).toBe(PUBLIC_NAV_AUTO_MAX_WIDTH);
      expect(clampPublicNavWidth(Number.NaN, 1280, "auto")).toBe(PUBLIC_NAV_DEFAULT_WIDTH);
      expect(clampPublicNavWidth(Number.POSITIVE_INFINITY, 1280, "auto")).toBe(PUBLIC_NAV_DEFAULT_WIDTH);

      // When viewport is narrower than default, auto floor shrinks cleanly to max
      expect(clampPublicNavWidth(220, 480, "auto")).toBe(PUBLIC_NAV_MIN_WIDTH);

      // Manual mode permits shrinking down to 168px and expanding up to manual max
      expect(clampPublicNavWidth(140, 1280, "manual")).toBe(PUBLIC_NAV_MIN_WIDTH);
      expect(clampPublicNavWidth(182.4, 1280, "manual")).toBe(182);
      expect(clampPublicNavWidth(620, 1280, "manual")).toBe(PUBLIC_NAV_MAX_WIDTH);
      expect(clampPublicNavWidth(Number.NaN, 1280, "manual")).toBe(PUBLIC_NAV_MIN_WIDTH);
    });
  });

  describe("resolvePublicNavWidth", () => {
    it("prefers clamped manual width over measured width and falls back to default", () => {
      expect(resolvePublicNavWidth({ manualWidth: null, measuredWidth: null, viewportWidth: 1280 }))
        .toBe(PUBLIC_NAV_DEFAULT_WIDTH);

      expect(resolvePublicNavWidth({ manualWidth: null, measuredWidth: 310, viewportWidth: 1280 }))
        .toBe(310);

      expect(resolvePublicNavWidth({ manualWidth: null, measuredWidth: 310, viewportWidth: 640 }))
        .toBe(230);

      expect(resolvePublicNavWidth({ manualWidth: 180, measuredWidth: 340, viewportWidth: 1280 }))
        .toBe(180);

      // Clamping on a smaller viewport does not require losing the larger manual preference
      expect(resolvePublicNavWidth({ manualWidth: 500, measuredWidth: 340, viewportWidth: 640 }))
        .toBe(320);
      expect(resolvePublicNavWidth({ manualWidth: 500, measuredWidth: 340, viewportWidth: 1280 }))
        .toBe(500);
    });
  });

  describe("localStorage persistence per share token", () => {
    it("isolates widths per token and clears cleanly", () => {
      expect(readPublicNavWidth("tok-a")).toBeNull();
      writePublicNavWidth("tok-a", 312.6);
      writePublicNavWidth("tok-b", 184);

      expect(readPublicNavWidth("tok-a")).toBe(313);
      expect(readPublicNavWidth("tok-b")).toBe(184);

      clearPublicNavWidth("tok-a");
      expect(readPublicNavWidth("tok-a")).toBeNull();
      expect(readPublicNavWidth("tok-b")).toBe(184);

      clearPublicNavWidth("tok-b");
      expect(readPublicNavWidth("tok-b")).toBeNull();
      expect(window.localStorage.getItem("notes.publicNav.widths")).toBeNull();
    });

    it("ignores empty tokens, invalid widths, and corrupted JSON payloads", () => {
      writePublicNavWidth("", 260);
      expect(readPublicNavWidth("")).toBeNull();

      writePublicNavWidth("tok-a", 0);
      writePublicNavWidth("tok-a", -20);
      writePublicNavWidth("tok-a", Number.NaN);
      writePublicNavWidth("tok-a", Number.POSITIVE_INFINITY);
      expect(readPublicNavWidth("tok-a")).toBeNull();

      window.localStorage.setItem("notes.publicNav.widths", "{not-json");
      expect(readPublicNavWidth("tok-a")).toBeNull();

      window.localStorage.setItem("notes.publicNav.widths", "[]");
      expect(readPublicNavWidth("tok-a")).toBeNull();

      window.localStorage.setItem(
        "notes.publicNav.widths",
        JSON.stringify({ "tok-a": -5, "tok-b": "240", "tok-c": 265 }),
      );
      expect(readPublicNavWidth("tok-a")).toBeNull();
      expect(readPublicNavWidth("tok-b")).toBeNull();
      expect(readPublicNavWidth("tok-c")).toBe(265);
    });

    it("caps stored tokens at the 50 most recently updated entries", () => {
      for (let i = 0; i < 55; i += 1) {
        writePublicNavWidth(`token-${i}`, 220 + i);
      }
      // Refresh token-0 so it moves to most-recent before one more eviction
      writePublicNavWidth("token-0", 333);
      writePublicNavWidth("token-55", 299);

      expect(readPublicNavWidth("token-0")).toBe(333);
      expect(readPublicNavWidth("token-55")).toBe(299);
      expect(readPublicNavWidth("token-1")).toBeNull();
      expect(readPublicNavWidth("token-5")).toBeNull();
      expect(readPublicNavWidth("token-7")).toBe(227);
    });
  });
});
