import { describe, expect, it } from "vitest";
import type { SpaceTabLayout } from "../core/tab-layout";
import {
  getShortcutCloseTabTarget,
  resolveHistoryNavDirection,
  type HistoryNavKeyLike,
} from "./useAppShortcuts";

function makeKey(overrides: Partial<HistoryNavKeyLike>): HistoryNavKeyLike {
  return {
    key: "",
    code: "",
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    defaultPrevented: false,
    ...overrides,
  };
}

function makeLayout(overrides: Partial<SpaceTabLayout> = {}): SpaceTabLayout {
  return {
    activePane: "left",
    split: false,
    splitRatio: 0.5,
    left: { activePageId: "p1", tabs: [{ pageId: "p1", pinned: false }] },
    right: { activePageId: "", tabs: [] },
    ...overrides,
  };
}

describe("getShortcutCloseTabTarget", () => {
  it("defers to browser when only one unpinned tab is open without split", () => {
    expect(getShortcutCloseTabTarget(makeLayout())).toBeNull();
  });

  it("intercepts when the single tab is pinned, multiple tabs exist, or split is active", () => {
    const pinned = getShortcutCloseTabTarget(makeLayout({
      left: { activePageId: "p1", tabs: [{ pageId: "p1", pinned: true }] },
    }));
    expect(pinned?.pageId).toBe("p1");

    const multi = getShortcutCloseTabTarget(makeLayout({
      left: { activePageId: "p2", tabs: [{ pageId: "p1", pinned: false }, { pageId: "p2", pinned: false }] },
    }));
    expect(multi?.pageId).toBe("p2");

    const split = getShortcutCloseTabTarget(makeLayout({
      split: true,
      activePane: "right",
      right: { activePageId: "p3", tabs: [{ pageId: "p3", pinned: false }] },
    }));
    expect(split?.pageId).toBe("p3");
  });
});

describe("resolveHistoryNavDirection", () => {
  it("handles macOS ⌘[ / ⌘] and leaves Option+Arrow and Ctrl+[ untouched", () => {
    expect(resolveHistoryNavDirection(makeKey({ metaKey: true, key: "[", code: "BracketLeft" }), true)).toBe("back");
    expect(resolveHistoryNavDirection(makeKey({ metaKey: true, key: "]", code: "BracketRight" }), true)).toBe("forward");
    expect(resolveHistoryNavDirection(makeKey({ altKey: true, key: "ArrowLeft", code: "ArrowLeft" }), true)).toBeNull();
    expect(resolveHistoryNavDirection(makeKey({ ctrlKey: true, key: "[", code: "BracketLeft" }), true)).toBeNull();
  });

  it("handles Windows/Linux Alt+Arrow and Ctrl+[ / Ctrl+]", () => {
    expect(resolveHistoryNavDirection(makeKey({ altKey: true, key: "ArrowLeft", code: "ArrowLeft" }), false)).toBe("back");
    expect(resolveHistoryNavDirection(makeKey({ altKey: true, key: "ArrowRight", code: "ArrowRight" }), false)).toBe("forward");
    expect(resolveHistoryNavDirection(makeKey({ ctrlKey: true, key: "[", code: "BracketLeft" }), false)).toBe("back");
    expect(resolveHistoryNavDirection(makeKey({ ctrlKey: true, key: "]", code: "BracketRight" }), false)).toBe("forward");
    expect(resolveHistoryNavDirection(makeKey({ metaKey: true, key: "[", code: "BracketLeft" }), false)).toBeNull();
  });

  it("ignores IME composition, shifted shortcuts, and defaultPrevented events", () => {
    expect(resolveHistoryNavDirection(makeKey({ metaKey: true, key: "[", code: "BracketLeft", isComposing: true }), true)).toBeNull();
    expect(resolveHistoryNavDirection(makeKey({ metaKey: true, shiftKey: true, key: "[", code: "BracketLeft" }), true)).toBeNull();
    expect(resolveHistoryNavDirection(makeKey({ metaKey: true, defaultPrevented: true, key: "[", code: "BracketLeft" }), true)).toBeNull();
  });
});
