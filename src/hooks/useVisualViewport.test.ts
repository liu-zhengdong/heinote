import { describe, expect, it } from "vitest";
import {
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
      openVisualHeight: null,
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
    expect(pastThreshold.openVisualHeight).toBe(743);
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
    expect(dismissed.openVisualHeight).toBeNull();
  });

  it("ignores Android resizes-content innerHeight catch-up and minor jitter until height actually grows back", () => {
    const shrunk = stepVisualViewport(INITIAL_VISUAL_VIEWPORT_STATE, {
      innerWidth: 390,
      innerHeight: 844,
      height: 508,
      offsetTop: 0,
      scale: 1,
    });
    expect(shrunk.keyboardOpen).toBe(true);

    const layoutCaughtUp = stepVisualViewport(shrunk, {
      innerWidth: 390,
      innerHeight: 508,
      height: 508,
      offsetTop: 0,
      scale: 1,
    });
    expect(layoutCaughtUp.keyboardOpen).toBe(true);
    expect(layoutCaughtUp.keyboardInset).toBe(0);
    expect(layoutCaughtUp.openVisualHeight).toBe(508);

    const minorJitter = stepVisualViewport(layoutCaughtUp, {
      innerWidth: 390,
      innerHeight: 557,
      height: 557,
      offsetTop: 0,
      scale: 1,
    });
    expect(minorJitter.keyboardOpen).toBe(true);

    const dismissed = stepVisualViewport(minorJitter, {
      innerWidth: 390,
      innerHeight: 844,
      height: 844,
      offsetTop: 0,
      scale: 1,
    });
    expect(dismissed.keyboardOpen).toBe(false);
    expect(dismissed.openVisualHeight).toBeNull();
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
    expect(zeroScaleOpen.openVisualHeight).toBe(508);
  });

  it("resets keyboardOpen when viewport width changes significantly (orientation change)", () => {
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
    expect(rotated.openVisualHeight).toBeNull();
    expect(rotated.lastInnerWidth).toBe(844);
  });
});
