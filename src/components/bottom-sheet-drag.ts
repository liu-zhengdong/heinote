export const SHEET_DRAG_THRESHOLD_PX = 5;
export const SHEET_EXPAND_GAP_MIN_PX = 48;
export const SHEET_FLICK_VELOCITY = 0.45; // px/ms

export interface DragSample {
  y: number;
  t: number;
}

export interface DragFrame {
  height: number;
  translateY: number;
  scrimOpacity: number;
}

export type DragOutcome = "dismiss" | "expand" | "rest";

/** Progressive resistance when dragging a bottom sheet past its upper height cap. */
export function rubberband(overshoot: number, dimension = 180, constant = 0.35): number {
  if (overshoot === 0 || dimension <= 0 || constant <= 0) return 0;
  return (overshoot * dimension * constant) / (dimension + constant * Math.abs(overshoot));
}

/** Computes live sheet height, downward translation, and scrim opacity for a pointer delta. */
export function computeDragFrame({
  startHeight,
  restHeight,
  maxHeight,
  dy,
}: {
  startHeight: number;
  restHeight: number;
  maxHeight: number;
  dy: number;
}): DragFrame {
  const rawHeight = startHeight - dy;
  const expandCap = Math.max(restHeight, maxHeight);
  if (rawHeight >= restHeight) {
    const height = rawHeight <= expandCap ? rawHeight : expandCap + rubberband(rawHeight - expandCap);
    return { height, translateY: 0, scrimOpacity: 1 };
  }
  const translateY = restHeight - rawHeight;
  const scrimOpacity = Math.max(0, 1 - translateY / Math.max(restHeight, 120));
  return { height: restHeight, translateY, scrimOpacity };
}

/** Computes release velocity (px/ms, downward positive) from recent pointer samples. */
export function computeReleaseVelocity(samples: ReadonlyArray<DragSample>, now: number): number {
  const recent = samples.filter((sample) => now - sample.t <= 100);
  if (recent.length < 2) return 0;
  const first = recent[0];
  const last = recent[recent.length - 1];
  if (now - last.t > 80) return 0;
  const dt = last.t - first.t;
  if (dt <= 0) return 0;
  return (last.y - first.y) / dt;
}

/** Resolves the snap target ("dismiss", "expand", or "rest") upon pointer release. */
export function decideDragOutcome({
  startedExpanded,
  canExpand,
  restHeight,
  maxHeight,
  dy,
  frame,
  velocityY,
  reducedMotion = false,
}: {
  startedExpanded: boolean;
  canExpand: boolean;
  restHeight: number;
  maxHeight: number;
  dy: number;
  frame: DragFrame;
  velocityY: number;
  reducedMotion?: boolean;
}): DragOutcome {
  const vy = reducedMotion ? 0 : velocityY;
  const dismissThreshold = Math.min(Math.max(restHeight * 0.32, 72), 160);
  if (frame.translateY > 0 && (frame.translateY >= dismissThreshold || (vy > SHEET_FLICK_VELOCITY && frame.translateY > 16))) {
    return "dismiss";
  }
  if (!canExpand) return "rest";

  const span = Math.max(1, maxHeight - restHeight);
  if (!startedExpanded) {
    return frame.height >= restHeight + span * 0.35 || (vy < -SHEET_FLICK_VELOCITY && dy < -16)
      ? "expand"
      : "rest";
  }
  return frame.height < maxHeight - span * 0.35 || (vy > SHEET_FLICK_VELOCITY && dy > 16)
    ? "rest"
    : "expand";
}
