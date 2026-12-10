import { describe, expect, it } from "vitest";
import {
  computeDragFrame,
  computeReleaseVelocity,
  decideDragOutcome,
  rubberband,
  SHEET_FLICK_VELOCITY,
} from "./bottom-sheet-drag";

describe("bottom-sheet-drag", () => {
  it("rubberbands monotonically and stays symmetric across 0, positive, and negative overshoots", () => {
    expect(rubberband(0)).toBe(0);
    expect(rubberband(37.5)).toBeGreaterThan(0);
    expect(rubberband(37.5)).toBeLessThan(37.5);
    expect(rubberband(150)).toBeGreaterThan(rubberband(37.5));
    expect(rubberband(150)).toBeLessThan(180);
    expect(rubberband(-42.25)).toBeCloseTo(-rubberband(42.25), 8);
  });

  it("computes expanding, overshoot, resting, and dismissing drag frames", () => {
    // At rest
    expect(computeDragFrame({ startHeight: 340, restHeight: 340, maxHeight: 777, dy: 0 })).toEqual({
      height: 340,
      translateY: 0,
      scrimOpacity: 1,
    });

    // Expanding within cap (negative dy = dragging up)
    const midExpand = computeDragFrame({ startHeight: 340, restHeight: 340, maxHeight: 777, dy: -183.5 });
    expect(midExpand.height).toBeCloseTo(523.5, 5);
    expect(midExpand.translateY).toBe(0);
    expect(midExpand.scrimOpacity).toBe(1);

    // Overshoot beyond maxHeight applies rubberband resistance
    const over = computeDragFrame({ startHeight: 777, restHeight: 340, maxHeight: 777, dy: -120 });
    expect(over.height).toBeGreaterThan(777);
    expect(over.height).toBeLessThan(777 + 120);
    expect(over.translateY).toBe(0);
    expect(over.scrimOpacity).toBe(1);

    // Dismissing below restHeight moves via translateY and fades scrim down to 0
    const down = computeDragFrame({ startHeight: 340, restHeight: 340, maxHeight: 777, dy: 170 });
    expect(down.height).toBe(340);
    expect(down.translateY).toBe(170);
    expect(down.scrimOpacity).toBeCloseTo(0.5, 5);

    const farDown = computeDragFrame({ startHeight: 340, restHeight: 340, maxHeight: 777, dy: 500 });
    expect(farDown.translateY).toBe(500);
    expect(farDown.scrimOpacity).toBe(0);
  });

  it("computes release velocity only from fresh samples", () => {
    expect(computeReleaseVelocity([], 1000)).toBe(0);
    expect(computeReleaseVelocity([{ y: 500, t: 990 }], 1000)).toBe(0);

    // Stale pause (>80ms since last move) yields 0 velocity
    expect(computeReleaseVelocity([
      { y: 500, t: 880 },
      { y: 600, t: 910 },
    ], 1000)).toBe(0);

    // Downward flick (positive velocity)
    expect(computeReleaseVelocity([
      { y: 200, t: 850 }, // filtered out (>100ms)
      { y: 300, t: 920 },
      { y: 365, t: 970 },
    ], 1000)).toBeCloseTo(1.3, 5);

    // Upward flick (negative velocity)
    expect(computeReleaseVelocity([
      { y: 600, t: 920 },
      { y: 540, t: 980 },
    ], 1000)).toBeCloseTo(-1.0, 5);
  });

  it("decides expand, collapse, and dismiss outcomes from distance, flick velocity, and reduced motion", () => {
    const base = { restHeight: 320, maxHeight: 760, canExpand: true };

    // Small drag up with slow velocity stays at rest
    const smallUp = computeDragFrame({ startHeight: 320, ...base, dy: -40 });
    expect(decideDragOutcome({ ...base, startedExpanded: false, dy: -40, frame: smallUp, velocityY: -0.1 })).toBe("rest");

    // Small drag up with fast upward flick expands
    expect(decideDragOutcome({ ...base, startedExpanded: false, dy: -40, frame: smallUp, velocityY: -(SHEET_FLICK_VELOCITY + 0.2) })).toBe("expand");

    // Reduced motion ignores fast flick velocity
    expect(decideDragOutcome({ ...base, startedExpanded: false, dy: -40, frame: smallUp, velocityY: -1.5, reducedMotion: true })).toBe("rest");

    // Slow drag past 35% of span expands
    const farUp = computeDragFrame({ startHeight: 320, ...base, dy: -200 });
    expect(decideDragOutcome({ ...base, startedExpanded: false, dy: -200, frame: farUp, velocityY: 0 })).toBe("expand");

    // Starting expanded: moderate drag down collapses to rest; dragging all the way down into translateY dismisses
    const moderateDown = computeDragFrame({ startHeight: 760, ...base, dy: 200 });
    expect(decideDragOutcome({ ...base, startedExpanded: true, dy: 200, frame: moderateDown, velocityY: 0 })).toBe("rest");

    const slightDownFlick = computeDragFrame({ startHeight: 760, ...base, dy: 30 });
    expect(decideDragOutcome({ ...base, startedExpanded: true, dy: 30, frame: slightDownFlick, velocityY: SHEET_FLICK_VELOCITY + 0.3 })).toBe("rest");

    const allWayDown = computeDragFrame({ startHeight: 760, ...base, dy: 555 });
    expect(decideDragOutcome({ ...base, startedExpanded: true, dy: 555, frame: allWayDown, velocityY: 0 })).toBe("dismiss");

    // Starting at rest: small downward flick (>16px) or large downward drag dismisses
    const smallDown = computeDragFrame({ startHeight: 320, ...base, dy: 32 });
    expect(decideDragOutcome({ ...base, startedExpanded: false, dy: 32, frame: smallDown, velocityY: 0.1 })).toBe("rest");
    expect(decideDragOutcome({ ...base, startedExpanded: false, dy: 32, frame: smallDown, velocityY: SHEET_FLICK_VELOCITY + 0.2 })).toBe("dismiss");
    expect(decideDragOutcome({ ...base, startedExpanded: false, dy: 32, frame: smallDown, velocityY: 1.5, reducedMotion: true })).toBe("rest");

    // When sheet cannot expand, dragging up still stays at rest
    expect(decideDragOutcome({ ...base, canExpand: false, startedExpanded: false, dy: -200, frame: farUp, velocityY: -1.2 })).toBe("rest");
  });
});
