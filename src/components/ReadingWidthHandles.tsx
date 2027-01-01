import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react";
import {
  getReadingWidthPreference,
  READING_WIDTH_DEFAULT,
  READING_WIDTH_FAST_STEP_PX,
  READING_WIDTH_MIN,
  READING_WIDTH_STEP_PX,
  resolveReadingWidthTarget,
  setReadingWidthPreference,
  shouldShowReadingHandles,
  subscribeReadingWidth,
  type ReadingWidthSide,
} from "../core/reading-width";
import "./reading-width-handles.css";

export type ReadingWidthAnchor = "doc-head" | "memo-composer" | "todo-header";

export interface ReadingWidthHandlesProps {
  scopeRef?: RefObject<HTMLElement | null>;
  anchor: ReadingWidthAnchor;
  disabled?: boolean;
  fullWidth?: boolean;
  allowFullWidthSnap?: boolean;
  pageKey?: string;
  onFullWidthChange?: (fullWidth: boolean) => void;
}

interface PreviewTarget {
  scope: HTMLElement;
  target: HTMLElement;
}

interface DragSession extends PreviewTarget {
  side: ReadingWidthSide;
  pointerId: number;
  startX: number;
  startWidth: number;
  startFull: boolean;
  availableWidth: number;
  latestWidth: number;
  snappedFull: boolean;
  moved: boolean;
}

const SCOPE_SELECTOR = ".doc, .memo-page-surface, .todo-ws__scroll";
const PREVIEW_SELECTOR = ".page-surface, .public-reader__surface, .todo-ws__scroll";

function measureAvailableWidth(scope: HTMLElement): number {
  const style = getComputedStyle(scope);
  const pad = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
  return Math.max(0, Math.floor(scope.clientWidth - pad));
}

function clearPreview(pair: PreviewTarget | null): void {
  if (!pair) return;
  pair.target.style.removeProperty("--reading-preview");
  pair.scope.classList.remove("is-reading-resizing");
}

function setReadout(el: HTMLSpanElement | null, width: number, isFull: boolean): void {
  if (!el) return;
  el.textContent = isFull ? "本页全宽" : `${width}px`;
  el.classList.toggle("is-full", isFull);
}

interface ScopeWidthOptions {
  rootRef: RefObject<HTMLDivElement | null>;
  scopeRef?: RefObject<HTMLElement | null>;
  disabled: boolean;
  fullWidth: boolean;
  allowFullWidthSnap: boolean;
  pageKey?: string;
}

function useScopeWidth({
  rootRef,
  scopeRef,
  disabled,
  fullWidth,
  allowFullWidthSnap,
  pageKey,
}: ScopeWidthOptions) {
  const [available, setAvailable] = useState(0);
  const [localOverride, setLocalOverride] = useState(false);

  const resolveScope = useCallback((): HTMLElement | null => (
    scopeRef?.current ?? rootRef.current?.closest<HTMLElement>(SCOPE_SELECTOR) ?? null
  ), [rootRef, scopeRef]);

  useEffect(() => { setLocalOverride(false); }, [pageKey]);

  useLayoutEffect(() => {
    const scope = resolveScope();
    if (!scope) return undefined;
    scope.classList.toggle("is-reading-override", !allowFullWidthSnap && fullWidth && localOverride);
    return () => { scope.classList.remove("is-reading-override"); };
  }, [allowFullWidthSnap, fullWidth, localOverride, resolveScope]);

  useEffect(() => {
    if (disabled) {
      setAvailable(0);
      return undefined;
    }
    const scope = resolveScope();
    if (!scope) return undefined;
    const update = () => {
      const next = measureAvailableWidth(scope);
      setAvailable((prev) => (prev === next ? prev : next));
    };
    update();
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(update) : null;
    observer?.observe(scope);
    window.addEventListener("resize", update, { passive: true });
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", update);
    };
  }, [disabled, fullWidth, localOverride, resolveScope]);

  return { available, localOverride, setLocalOverride, resolveScope };
}

function useReadingWidthDrag(
  rootRef: RefObject<HTMLDivElement | null>,
  readoutRefs: RefObject<Record<ReadingWidthSide, HTMLSpanElement | null>>,
  resolveScope: () => HTMLElement | null,
  setLocalOverride: (next: boolean) => void,
  state: {
    disabled: boolean;
    visible: boolean;
    available: number;
    fullWidth: boolean;
    effectiveFull: boolean;
    effectiveWidth: number;
    allowFullWidthSnap: boolean;
    onFullWidthChange?: (fullWidth: boolean) => void;
  },
) {
  const dragRef = useRef<DragSession | null>(null);
  const holdRef = useRef<PreviewTarget | null>(null);
  const [draggingSide, setDraggingSide] = useState<ReadingWidthSide | null>(null);

  const cancelActive = useCallback(() => {
    clearPreview(dragRef.current);
    clearPreview(holdRef.current);
    dragRef.current = null;
    holdRef.current = null;
    setDraggingSide(null);
    document.body.classList.remove("is-col-resizing");
  }, []);

  useEffect(() => {
    if (!draggingSide) return undefined;
    document.body.classList.add("is-col-resizing");
    return () => { document.body.classList.remove("is-col-resizing"); };
  }, [draggingSide]);

  // Abort any in-flight drag immediately when viewport shrink hides the handles.
  useEffect(() => { if (!state.visible) cancelActive(); }, [state.visible, cancelActive]);
  useEffect(() => cancelActive, [cancelActive]);
  useLayoutEffect(() => { clearPreview(holdRef.current); holdRef.current = null; }, [state.fullWidth]);

  const commit = (nextWidth: number | null, nextFull: boolean, session?: DragSession) => {
    const fullChanged = state.allowFullWidthSnap && nextFull !== state.fullWidth;
    if (nextFull && state.allowFullWidthSnap) {
      if (!state.fullWidth) state.onFullWidthChange?.(true);
    } else {
      setReadingWidthPreference(nextWidth);
      if (state.allowFullWidthSnap && state.fullWidth) state.onFullWidthChange?.(false);
      else if (!state.allowFullWidthSnap && state.fullWidth) setLocalOverride(true);
    }
    if (!session) return;
    if (fullChanged) holdRef.current = { scope: session.scope, target: session.target };
    else clearPreview(session);
  };

  const finishDrag = (el: HTMLDivElement | null, pointerId?: number) => {
    const session = dragRef.current;
    if (!session || (pointerId !== undefined && session.pointerId !== pointerId)) return;
    dragRef.current = null;
    setDraggingSide(null);
    el?.classList.remove("is-snapped");
    if (el?.hasPointerCapture(session.pointerId)) {
      try { el.releasePointerCapture(session.pointerId); } catch { /* already released */ }
    }
    if (!session.moved) return clearPreview(session);
    commit(session.snappedFull ? null : session.latestWidth, session.snappedFull, session);
  };

  const onPointerDown = (side: ReadingWidthSide, event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    const scope = resolveScope();
    if (!scope) return;
    clearPreview(holdRef.current);
    holdRef.current = null;

    const liveMax = measureAvailableWidth(scope);
    if (!shouldShowReadingHandles(liveMax, state.disabled)) return;
    const measured = Math.round(rootRef.current?.parentElement?.getBoundingClientRect().width ?? 0);
    const startWidth = measured > 0 ? Math.min(measured, liveMax) : Math.min(state.effectiveWidth, liveMax);
    const target = scope.closest<HTMLElement>(PREVIEW_SELECTOR) ?? scope;

    event.currentTarget.setPointerCapture(event.pointerId);
    target.style.setProperty("--reading-preview", `${startWidth}px`);
    scope.classList.add("is-reading-resizing");
    event.currentTarget.classList.toggle("is-snapped", state.effectiveFull && state.allowFullWidthSnap);
    setReadout(readoutRefs.current[side], startWidth, state.effectiveFull);

    dragRef.current = {
      side, pointerId: event.pointerId, startX: event.clientX, startWidth, startFull: state.effectiveFull,
      availableWidth: liveMax, latestWidth: startWidth, snappedFull: state.effectiveFull && state.allowFullWidthSnap,
      moved: false, scope, target,
    };
    setDraggingSide(side);
  };

  const onPointerMove = (side: ReadingWidthSide, event: ReactPointerEvent<HTMLDivElement>) => {
    const session = dragRef.current;
    if (!session || session.pointerId !== event.pointerId) return;
    const dx = event.clientX - session.startX;
    if (!session.moved && Math.abs(dx) < 2) return;

    const res = resolveReadingWidthTarget({
      currentWidth: session.startWidth, deltaWidth: 2 * (side === "left" ? -dx : dx),
      currentlyFull: session.startFull, availableWidth: session.availableWidth,
      allowFullWidthSnap: state.allowFullWidthSnap,
    });
    session.moved = true;
    session.latestWidth = res.width;
    session.snappedFull = res.snappedFull;
    session.target.style.setProperty("--reading-preview", `${res.width}px`);
    event.currentTarget.classList.toggle("is-snapped", res.snappedFull);
    setReadout(readoutRefs.current[side], res.width, res.snappedFull);
  };

  const onDoubleClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    cancelActive();
    commit(null, false);
  };

  const onKeyDown = (side: ReadingWidthSide, event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Home" || event.key === "0") {
      event.preventDefault();
      event.stopPropagation();
      return commit(null, false);
    }
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    event.stopPropagation();
    const scope = resolveScope();
    const liveMax = scope ? measureAvailableWidth(scope) : state.available;
    if (!shouldShowReadingHandles(liveMax, state.disabled)) return;
    const step = event.shiftKey ? READING_WIDTH_FAST_STEP_PX : READING_WIDTH_STEP_PX;
    const res = resolveReadingWidthTarget({
      currentWidth: state.effectiveWidth,
      deltaWidth: (side === "left" ? -1 : 1) * (event.key === "ArrowRight" ? 1 : -1) * step,
      currentlyFull: state.effectiveFull, availableWidth: liveMax,
      allowFullWidthSnap: state.allowFullWidthSnap, isStep: true,
    });
    commit(res.snappedFull ? null : res.width, res.snappedFull);
  };

  return { draggingSide, finishDrag, onPointerDown, onPointerMove, onDoubleClick, onKeyDown };
}

/** Fixed shoulder reading-width handles (zero resting chrome; reveal on anchor/handle hover or focus). */
export function ReadingWidthHandles({
  scopeRef,
  anchor,
  disabled = false,
  fullWidth = false,
  allowFullWidthSnap = false,
  pageKey,
  onFullWidthChange,
}: ReadingWidthHandlesProps) {
  const savedWidth = useSyncExternalStore(subscribeReadingWidth, getReadingWidthPreference, () => null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const readoutRefs = useRef<Record<ReadingWidthSide, HTMLSpanElement | null>>({ left: null, right: null });

  const { available, localOverride, setLocalOverride, resolveScope } = useScopeWidth({
    rootRef, scopeRef, disabled, fullWidth, allowFullWidthSnap, pageKey,
  });
  const visible = shouldShowReadingHandles(available, disabled);
  const effectiveFull = fullWidth && !localOverride;
  const effectiveWidth = effectiveFull
    ? Math.max(READING_WIDTH_MIN, available)
    : Math.min(savedWidth ?? READING_WIDTH_DEFAULT, Math.max(READING_WIDTH_MIN, available));

  const drag = useReadingWidthDrag(rootRef, readoutRefs, resolveScope, setLocalOverride, {
    disabled, visible, available, fullWidth, effectiveFull, effectiveWidth, allowFullWidthSnap, onFullWidthChange,
  });

  const roundedWidth = Math.round(effectiveWidth);
  const tipSub = effectiveFull
    ? "本页全宽 · 往里拉退出 · 双击复位"
    : savedWidth === null
      ? (allowFullWidthSnap ? "双击恢复默认 · 贴边全宽" : "双击恢复默认")
      : `当前 ${roundedWidth}px · 双击恢复默认`;

  return (
    <div ref={rootRef} className={`reading-resize reading-resize--${anchor}${drag.draggingSide ? " is-dragging" : ""}`} hidden={!visible}>
      {visible ? (["left", "right"] as const).map((side) => (
        <div
          key={side}
          role="separator"
          aria-orientation="vertical"
          aria-label={side === "left" ? "调整页面阅读宽度（左侧）" : "调整页面阅读宽度（右侧）"}
          aria-valuemin={READING_WIDTH_MIN}
          aria-valuemax={Math.max(READING_WIDTH_MIN, available)}
          aria-valuenow={roundedWidth}
          tabIndex={0}
          data-side={side}
          className={`reading-resize__handle${drag.draggingSide === side ? " is-dragging" : ""}`}
          onMouseDown={(event) => event.stopPropagation()}
          onPointerDown={(event) => drag.onPointerDown(side, event)}
          onPointerMove={(event) => drag.onPointerMove(side, event)}
          onPointerUp={(event) => drag.finishDrag(event.currentTarget, event.pointerId)}
          onPointerCancel={(event) => drag.finishDrag(event.currentTarget, event.pointerId)}
          onLostPointerCapture={(event) => drag.finishDrag(event.currentTarget)}
          onDoubleClick={drag.onDoubleClick}
          onKeyDown={(event) => drag.onKeyDown(side, event)}
        >
          <span className="reading-resize__tip" aria-hidden="true">
            拖动调整页宽
            <span className="reading-resize__tip-sub">{tipSub}</span>
          </span>
          <span ref={(el) => { readoutRefs.current[side] = el; }} className="reading-resize__readout" aria-hidden="true">
            {effectiveFull ? "本页全宽" : `${roundedWidth}px`}
          </span>
        </div>
      )) : null}
    </div>
  );
}
