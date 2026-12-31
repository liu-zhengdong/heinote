import { useEffect, useState } from "react";

export const KEYBOARD_THRESHOLD_PX = 100;
export const CONTENT_RESIZE_KEYBOARD_THRESHOLD_PX = 150;
const WIDTH_CHANGE_THRESHOLD_PX = 20;

export interface VisualViewportSample {
  innerWidth: number;
  innerHeight: number;
  height: number;
  offsetTop: number;
  scale: number;
}

export interface VisualViewportState {
  keyboardInset: number;
  keyboardOpen: boolean;
  baselineHeight: number;
  lastInnerWidth: number;
}

export const INITIAL_VISUAL_VIEWPORT_STATE: VisualViewportState = {
  keyboardInset: 0,
  keyboardOpen: false,
  baselineHeight: 0,
  lastInnerWidth: 0,
};

function readKeyboardInsetFromSample(sample: VisualViewportSample): number {
  return Math.max(0, Math.round(sample.innerHeight - (sample.height + sample.offsetTop)));
}

/** Pure transition for mobile soft-keyboard detection and `--vv-keyboard` inset.
 *  `keyboardInset` tracks the gap below the visual viewport so fixed editing bars
 *  clear the keyboard, while `keyboardOpen` compares scaled visual height against
 *  both the current layout viewport (`resizes-visual`, ignoring `offsetTop` panning)
 *  and the resting baseline height for the current width (`resizes-content`,
 *  surviving Android WebView padding/inset catch-up and IME toolbar height changes
 *  without false dismissals). */
export function stepVisualViewport(
  prev: VisualViewportState,
  sample: VisualViewportSample,
): VisualViewportState {
  const keyboardInset = readKeyboardInsetFromSample(sample);
  const scale = sample.scale > 0 ? sample.scale : 1;
  const visualHeight = Math.round(sample.height * scale);
  const layoutHeight = Math.round(sample.innerHeight);
  const widthChanged = prev.lastInnerWidth > 0
    && Math.abs(sample.innerWidth - prev.lastInnerWidth) > WIDTH_CHANGE_THRESHOLD_PX;
  const baselineHeight = widthChanged || prev.baselineHeight === 0
    ? layoutHeight
    : Math.max(prev.baselineHeight, layoutHeight);

  const visualGap = Math.max(0, layoutHeight - visualHeight);
  const contentShrink = Math.max(0, baselineHeight - visualHeight);
  const keyboardOpen = visualGap > KEYBOARD_THRESHOLD_PX
    || (!widthChanged && contentShrink > CONTENT_RESIZE_KEYBOARD_THRESHOLD_PX);

  return {
    keyboardInset,
    keyboardOpen,
    baselineHeight,
    lastInnerWidth: sample.innerWidth,
  };
}

function sampleVisualViewport(): VisualViewportSample | null {
  const vv = window.visualViewport;
  if (!vv) return null;
  return {
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
    height: vv.height,
    offsetTop: vv.offsetTop,
    scale: vv.scale,
  };
}

/** Tracks soft-keyboard inset via `window.visualViewport` and keeps `--vv-keyboard`
 *  updated on the root element so fixed mobile editing bars clear the keyboard. */
export function useVisualViewport(enabled: boolean): { keyboardInset: number; keyboardOpen: boolean } {
  const [state, setState] = useState<{ keyboardInset: number; keyboardOpen: boolean }>({
    keyboardInset: 0,
    keyboardOpen: false,
  });

  useEffect(() => {
    const root = document.documentElement;
    if (!enabled) {
      setState((prev) => (prev.keyboardInset === 0 && !prev.keyboardOpen ? prev : { keyboardInset: 0, keyboardOpen: false }));
      root.style.removeProperty("--vv-keyboard");
      return;
    }

    let current = INITIAL_VISUAL_VIEWPORT_STATE;
    const update = () => {
      const sample = sampleVisualViewport();
      const next = sample ? stepVisualViewport(current, sample) : INITIAL_VISUAL_VIEWPORT_STATE;
      current = next;
      root.style.setProperty("--vv-keyboard", `${next.keyboardInset}px`);
      setState((prev) => (
        prev.keyboardInset === next.keyboardInset && prev.keyboardOpen === next.keyboardOpen
          ? prev
          : { keyboardInset: next.keyboardInset, keyboardOpen: next.keyboardOpen }
      ));
    };

    update();
    const vv = window.visualViewport;
    vv?.addEventListener("resize", update);
    vv?.addEventListener("scroll", update);
    window.addEventListener("resize", update);
    return () => {
      vv?.removeEventListener("resize", update);
      vv?.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
      root.style.removeProperty("--vv-keyboard");
    };
  }, [enabled]);

  return state;
}
