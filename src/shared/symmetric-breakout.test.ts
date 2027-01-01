import { afterEach, describe, expect, it, vi } from "vitest";
import { measureSymmetricBreakout } from "./symmetric-breakout";

type FakeEl = {
  style: { paddingLeft?: string; paddingRight?: string; marginLeft?: string };
  closest(selector: string): FakeEl | null;
  getBoundingClientRect(): { left: number; right: number; width: number };
};

function makeEl(
  left: number,
  width: number,
  style: FakeEl["style"] = {},
  ancestors: Record<string, FakeEl | null> = {},
): FakeEl {
  return {
    style,
    closest: (sel) => sel.split(",").map((s) => s.trim()).map((p) => ancestors[p]).find(Boolean) ?? null,
    getBoundingClientRect: () => ({ left, right: left + width, width }),
  };
}

describe("measureSymmetricBreakout", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stubStyle() {
    vi.stubGlobal("getComputedStyle", (el: FakeEl) => ({
      paddingLeft: el.style.paddingLeft ?? "0px",
      paddingRight: el.style.paddingRight ?? "0px",
      marginLeft: el.style.marginLeft ?? "0px",
    }));
  }

  it("expands symmetrically up to tighter safe margin and honors desiredWidth", () => {
    stubStyle();
    const doc = makeEl(0, 1200, { paddingLeft: "60px", paddingRight: "60px" });
    const inner = makeEl(248, 704);
    const host = makeEl(248, 704, {}, { ".doc": doc, ".doc__inner": inner }) as unknown as HTMLElement;

    expect(measureSymmetricBreakout(host)).toEqual({ eligible: true, columnWidth: 704, outset: 188, width: 1080 });
    expect(measureSymmetricBreakout(host, { desiredWidth: 900 })).toEqual({ eligible: true, columnWidth: 704, outset: 98, width: 900 });
    expect(measureSymmetricBreakout(host, { desiredWidth: 620 })).toEqual({ eligible: true, columnWidth: 704, outset: 0, width: 704 });
    // Tiny overflow (< 12px/side) does not activate desiredWidth breakout.
    expect(measureSymmetricBreakout(host, { desiredWidth: 714 }).outset).toBe(0);
  });

  it("shrinks outset to avoid a pinned right outline", () => {
    stubStyle();
    const doc = makeEl(0, 1200, { paddingLeft: "60px", paddingRight: "268px" });
    const inner = makeEl(144, 704);
    const host = makeEl(144, 704, {}, { ".doc": doc, ".doc__inner": inner }) as unknown as HTMLElement;

    expect(measureSymmetricBreakout(host)).toEqual({ eligible: true, columnWidth: 704, outset: 84, width: 872 });
  });

  it("disables breakout on full-width, mobile, side peek, quotes, indented blocks, and nested frames", () => {
    stubStyle();
    const doc = makeEl(0, 1200, { paddingLeft: "60px", paddingRight: "60px" });
    const inner = makeEl(248, 704);

    // Full-width page: inner fills doc content box (0 room each side).
    const fullHost = makeEl(60, 1080, {}, { ".doc": doc, ".doc__inner": makeEl(60, 1080) }) as unknown as HTMLElement;
    expect(measureSymmetricBreakout(fullHost).eligible).toBe(false);

    // Disabled (mobile / non-main)
    const normal = makeEl(248, 704, {}, { ".doc": doc, ".doc__inner": inner }) as unknown as HTMLElement;
    expect(measureSymmetricBreakout(normal, { disabled: true }).eligible).toBe(false);

    for (const blocker of [".side-peek", ".block--quote", ".block--callout", ".page-frame:not([data-head-kind='database'])"]) {
      const blocked = makeEl(248, 704, {}, { ".doc": doc, ".doc__inner": inner, [blocker]: makeEl(0, 704) }) as unknown as HTMLElement;
      expect(measureSymmetricBreakout(blocked).eligible).toBe(false);
    }

    const indented = makeEl(274, 678, {}, { ".doc": doc, ".doc__inner": inner, ".block": makeEl(274, 678, { marginLeft: "26px" }) }) as unknown as HTMLElement;
    expect(measureSymmetricBreakout(indented).eligible).toBe(false);
  });
});
