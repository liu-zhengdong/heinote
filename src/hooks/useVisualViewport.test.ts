import { describe, expect, it } from "vitest";
import {
  CONTENT_RESIZE_KEYBOARD_THRESHOLD_PX,
  INITIAL_VISUAL_VIEWPORT_STATE,
  KEYBOARD_THRESHOLD_PX,
  stepVisualViewport,
} from "./useVisualViewport";

describe("stepVisualViewport", () => {
  it("reports closed baseline when viewport fills innerHeight", () => {
    const next = stepVisualViewport(INITIAL_VISUAL_VIEWPORT_STATE, {
      innerWidth: 390,
      innerHeight: 844,
      height: 844,
      offsetTop: 0,
      scale: 1,
    });
    expect(next).toEqual({
      keyboardInset: 0,
      keyboardOpen: false,
      baselineHeight: 844,
      lastInnerWidth: 390,
    });
  });

  it("applies the 100px threshold boundary strictly", () => {
    const atThreshold = stepVisualViewport(INITIAL_VISUAL_VIEWPORT_STATE, {
      innerWidth: 390,
      innerHeight: 844,
      height: 844 - KEYBOARD_THRESHOLD_PX,
      offsetTop: 0,
      scale: 1,
    });
    expect(atThreshold.keyboardInset).toBe(100);
    expect(atThreshold.keyboardOpen).toBe(false);

    const pastThreshold = stepVisualViewport(INITIAL_VISUAL_VIEWPORT_STATE, {
      innerWidth: 390,
      innerHeight: 844,
      height: 844 - KEYBOARD_THRESHOLD_PX - 1,
      offsetTop: 0,
      scale: 1,
    });
    expect(pastThreshold.keyboardInset).toBe(101);
    expect(pastThreshold.keyboardOpen).toBe(true);
    expect(pastThreshold.baselineHeight).toBe(844);
  });

  it("keeps keyboardOpen true while visualViewport pans down (offsetTop increases) and updates keyboardInset", () => {
    const opened = stepVisualViewport(INITIAL_VISUAL_VIEWPORT_STATE, {
      innerWidth: 390,
      innerHeight: 844,
      height: 508,
      offsetTop: 0,
      scale: 1,
    });
    expect(opened.keyboardOpen).toBe(true);
    expect(opened.keyboardInset).toBe(336);

    const pannedMid = stepVisualViewport(opened, {
      innerWidth: 390,
      innerHeight: 844,
      height: 508,
      offsetTop: 280,
      scale: 1,
    });
    expect(pannedMid.keyboardOpen).toBe(true);
    expect(pannedMid.keyboardInset).toBe(56);

    const pannedMax = stepVisualViewport(pannedMid, {
      innerWidth: 390,
      innerHeight: 844,
      height: 508,
      offsetTop: 336,
      scale: 1,
    });
    expect(pannedMax.keyboardOpen).toBe(true);
    expect(pannedMax.keyboardInset).toBe(0);

    const dismissed = stepVisualViewport(pannedMax, {
      innerWidth: 390,
      innerHeight: 844,
      height: 844,
      offsetTop: 0,
      scale: 1,
    });
    expect(dismissed.keyboardOpen).toBe(false);
    expect(dismissed.keyboardInset).toBe(0);
    expect(dismissed.baselineHeight).toBe(844);
  });

  it("handles Android WebView double-inset rebound, atomic resizes-content, and IME toolbar height changes without false dismiss", () => {
    const rest = stepVisualViewport(INITIAL_VISUAL_VIEWPORT_STATE, {
      innerWidth: 390,
      innerHeight: 844,
      height: 844,
      offsetTop: 0,
      scale: 1,
    });

    // Unconsumed IME inset double-shrink (innerHeight=524, visualHeight=204) then rebound to 524/524.
    const doubleShrunk = stepVisualViewport(rest, {
      innerWidth: 390,
      innerHeight: 524,
      height: 204,
      offsetTop: 0,
      scale: 1,
    });
    expect(doubleShrunk.keyboardOpen).toBe(true);
    expect(doubleShrunk.baselineHeight).toBe(844);

    const rebounded = stepVisualViewport(doubleShrunk, {
      innerWidth: 390,
      innerHeight: 524,
      height: 524,
      offsetTop: 0,
      scale: 1,
    });
    expect(rebounded.keyboardOpen).toBe(true);
    expect(rebounded.keyboardInset).toBe(0);

    // IME candidate/toolbar bar collapses by 70px while keyboard is still 250px tall.
    const imeAdjusted = stepVisualViewport(rebounded, {
      innerWidth: 390,
      innerHeight: 594,
      height: 594,
      offsetTop: 0,
      scale: 1,
    });
    expect(imeAdjusted.keyboardOpen).toBe(true);

    // Genuine dismissal returns to baseline height.
    const dismissed = stepVisualViewport(imeAdjusted, {
      innerWidth: 390,
      innerHeight: 844,
      height: 844,
      offsetTop: 0,
      scale: 1,
    });
    expect(dismissed.keyboardOpen).toBe(false);

    // Atomic resizes-content (innerHeight and visualViewport shrink together from 844 -> 524).
    const atomicOpen = stepVisualViewport(dismissed, {
      innerWidth: 390,
      innerHeight: 524,
      height: 524,
      offsetTop: 0,
      scale: 1,
    });
    expect(atomicOpen.keyboardOpen).toBe(true);
    expect(atomicOpen.keyboardInset).toBe(0);

    const atomicClosed = stepVisualViewport(atomicOpen, {
      innerWidth: 390,
      innerHeight: 844,
      height: 844,
      offsetTop: 0,
      scale: 1,
    });
    expect(atomicClosed.keyboardOpen).toBe(false);
  });

  it("ignores browser URL/toolbar chrome height changes without false opening or blocking dismissal", () => {
    const chromeHidden = stepVisualViewport(INITIAL_VISUAL_VIEWPORT_STATE, {
      innerWidth: 390,
      innerHeight: 844,
      height: 844,
      offsetTop: 0,
      scale: 1,
    });

    // Browser URL + bottom chrome appears (~120px <= 150px threshold): not a soft keyboard.
    const chromeVisible = stepVisualViewport(chromeHidden, {
      innerWidth: 390,
      innerHeight: 844 - (CONTENT_RESIZE_KEYBOARD_THRESHOLD_PX - 30),
      height: 844 - (CONTENT_RESIZE_KEYBOARD_THRESHOLD_PX - 30),
      offsetTop: 0,
      scale: 1,
    });
    expect(chromeVisible.keyboardOpen).toBe(false);

    // Soft keyboard opens while browser chrome is visible, then closes while chrome remains visible.
    const kbOpen = stepVisualViewport(chromeVisible, {
      innerWidth: 390,
      innerHeight: 724,
      height: 404,
      offsetTop: 0,
      scale: 1,
    });
    expect(kbOpen.keyboardOpen).toBe(true);

    const kbClosedWithChrome = stepVisualViewport(kbOpen, {
      innerWidth: 390,
      innerHeight: 724,
      height: 724,
      offsetTop: 0,
      scale: 1,
    });
    expect(kbClosedWithChrome.keyboardOpen).toBe(false);
  });

  it("accounts for pinch-zoom scale and guards against invalid zero scale", () => {
    const zoomedNoKeyboard = stepVisualViewport(INITIAL_VISUAL_VIEWPORT_STATE, {
      innerWidth: 390,
      innerHeight: 844,
      height: 422,
      offsetTop: 100,
      scale: 2,
    });
    expect(zoomedNoKeyboard.keyboardOpen).toBe(false);

    const zoomedWithKeyboard = stepVisualViewport(INITIAL_VISUAL_VIEWPORT_STATE, {
      innerWidth: 390,
      innerHeight: 844,
      height: 254,
      offsetTop: 0,
      scale: 2,
    });
    expect(zoomedWithKeyboard.keyboardOpen).toBe(true);

    const zeroScaleOpen = stepVisualViewport(INITIAL_VISUAL_VIEWPORT_STATE, {
      innerWidth: 390,
      innerHeight: 844,
      height: 508,
      offsetTop: 0,
      scale: 0,
    });
    expect(zeroScaleOpen.keyboardOpen).toBe(true);
    expect(zeroScaleOpen.baselineHeight).toBe(844);
  });

  it("resets keyboardOpen and baselineHeight when viewport width changes significantly (orientation change)", () => {
    const opened = stepVisualViewport(INITIAL_VISUAL_VIEWPORT_STATE, {
      innerWidth: 390,
      innerHeight: 844,
      height: 508,
      offsetTop: 0,
      scale: 1,
    });
    expect(opened.keyboardOpen).toBe(true);

    const rotated = stepVisualViewport(opened, {
      innerWidth: 844,
      innerHeight: 390,
      height: 390,
      offsetTop: 0,
      scale: 1,
    });
    expect(rotated.keyboardOpen).toBe(false);
    expect(rotated.baselineHeight).toBe(390);
    expect(rotated.lastInnerWidth).toBe(844);
  });

  it("does not let an oversized visualViewport height poison baselineHeight", () => {
    const initial = stepVisualViewport(INITIAL_VISUAL_VIEWPORT_STATE, {
      innerWidth: 390,
      innerHeight: 844,
      height: 2120,
      offsetTop: 0,
      scale: 1,
    });
    expect(initial.baselineHeight).toBe(844);
    expect(initial.keyboardOpen).toBe(false);

    const opened = stepVisualViewport(initial, {
      innerWidth: 390,
      innerHeight: 844,
      height: 508,
      offsetTop: 0,
      scale: 1,
    });
    expect(opened.keyboardOpen).toBe(true);

    const closed = stepVisualViewport(opened, {
      innerWidth: 390,
      innerHeight: 844,
      height: 844,
      offsetTop: 0,
      scale: 1,
    });
    expect(closed.keyboardOpen).toBe(false);
  });
});
