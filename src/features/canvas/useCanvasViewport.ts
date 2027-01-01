import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  type SetStateAction,
} from "react";
import type { CanvasPoint } from "../../core/canvas";
import type { CanvasBackground } from "../../core/types";

export const CANVAS_MIN_ZOOM = 0.15;
export const CANVAS_MAX_ZOOM = 3;

export interface ViewportState {
  panX: number;
  panY: number;
  zoom: number;
}

export const clampCanvasZoom = (z: number) => Math.min(CANVAS_MAX_ZOOM, Math.max(CANVAS_MIN_ZOOM, z));

function useCanvasWheelAndPinch(
  stageRef: RefObject<HTMLDivElement | null>,
  viewportRef: MutableRefObject<ViewportState>,
  touchPointersRef: MutableRefObject<Map<number, { x: number; y: number }>>,
  pinchStateRef: MutableRefObject<{ dist: number; zoom: number; panX: number; panY: number; midX: number; midY: number } | null>,
  setViewport: Dispatch<SetStateAction<ViewportState>>,
) {
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const onWheel = (event: WheelEvent) => {
      if ((event.target as Element | null)?.closest(".canvas-node.is-editing")) return;
      event.preventDefault();
      const rect = el.getBoundingClientRect();
      if (event.ctrlKey || event.metaKey || Math.abs(event.deltaX) < 1) {
        const factor = Math.exp(-event.deltaY * 0.0022);
        setViewport((prev) => {
          const nextZoom = clampCanvasZoom(prev.zoom * factor);
          const scale = nextZoom / prev.zoom;
          const cx = event.clientX - rect.left;
          const cy = event.clientY - rect.top;
          return { zoom: nextZoom, panX: cx - (cx - prev.panX) * scale, panY: cy - (cy - prev.panY) * scale };
        });
      } else {
        setViewport((prev) => ({ ...prev, panX: prev.panX - event.deltaX, panY: prev.panY - event.deltaY }));
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [setViewport, stageRef]);

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const onPointerDown = (event: PointerEvent) => {
      if (event.pointerType !== "touch") return;
      if ((event.target as Element | null)?.closest(".canvas-node.is-editing")) return;
      touchPointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (touchPointersRef.current.size === 2) {
        const rect = el.getBoundingClientRect();
        const pts = [...touchPointersRef.current.values()];
        pinchStateRef.current = {
          dist: Math.max(1, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y)),
          zoom: viewportRef.current.zoom,
          panX: viewportRef.current.panX,
          panY: viewportRef.current.panY,
          midX: (pts[0].x + pts[1].x) / 2 - rect.left,
          midY: (pts[0].y + pts[1].y) / 2 - rect.top,
        };
      }
    };
    const onPointerMove = (event: PointerEvent) => {
      if (event.pointerType !== "touch" || !touchPointersRef.current.has(event.pointerId)) return;
      touchPointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
      const pinch = pinchStateRef.current;
      if (!pinch || touchPointersRef.current.size !== 2) return;
      event.preventDefault();
      const rect = el.getBoundingClientRect();
      const pts = [...touchPointersRef.current.values()];
      const dist = Math.max(1, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y));
      const midX = (pts[0].x + pts[1].x) / 2 - rect.left;
      const midY = (pts[0].y + pts[1].y) / 2 - rect.top;
      const nextZoom = clampCanvasZoom(pinch.zoom * (dist / pinch.dist));
      const scale = nextZoom / pinch.zoom;
      setViewport({ zoom: nextZoom, panX: midX - (pinch.midX - pinch.panX) * scale, panY: midY - (pinch.midY - pinch.panY) * scale });
    };
    const onPointerEnd = (event: PointerEvent) => {
      if (event.pointerType !== "touch") return;
      touchPointersRef.current.delete(event.pointerId);
      if (touchPointersRef.current.size < 2) pinchStateRef.current = null;
    };
    el.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("pointermove", onPointerMove, { passive: false });
    window.addEventListener("pointerup", onPointerEnd);
    window.addEventListener("pointercancel", onPointerEnd);
    return () => {
      el.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerEnd);
      window.removeEventListener("pointercancel", onPointerEnd);
    };
  }, [pinchStateRef, setViewport, stageRef, touchPointersRef, viewportRef]);
}

export function useCanvasViewport(stageRef: RefObject<HTMLDivElement | null>, background: CanvasBackground) {
  const [viewport, setViewport] = useState<ViewportState>({ panX: 120, panY: 80, zoom: 1 });
  const viewportRef = useRef(viewport);
  viewportRef.current = viewport;
  const fittedPageIdRef = useRef<string | null>(null);
  const [spacePressed, setSpacePressed] = useState(false);
  const spaceDraggedRef = useRef(false);
  const [panning, setPanning] = useState(false);
  const touchPointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const pinchStateRef = useRef<{ dist: number; zoom: number; panX: number; panY: number; midX: number; midY: number } | null>(null);

  useCanvasWheelAndPinch(stageRef, viewportRef, touchPointersRef, pinchStateRef, setViewport);

  const screenToWorld = useCallback((clientX: number, clientY: number): CanvasPoint => {
    const rect = stageRef.current?.getBoundingClientRect();
    const { panX, panY, zoom } = viewportRef.current;
    return {
      x: (clientX - (rect?.left ?? 0) - panX) / zoom,
      y: (clientY - (rect?.top ?? 0) - panY) / zoom,
    };
  }, [stageRef]);

  const startPan = useCallback((event: ReactPointerEvent<HTMLElement> | PointerEvent) => {
    const startX = event.clientX;
    const startY = event.clientY;
    const origPanX = viewportRef.current.panX;
    const origPanY = viewportRef.current.panY;
    setPanning(true);
    const onMove = (moveEvent: PointerEvent) => {
      if (pinchStateRef.current || touchPointersRef.current.size >= 2) { onEnd(); return; }
      if (Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY) > 4) spaceDraggedRef.current = true;
      setViewport((prev) => ({
        ...prev,
        panX: origPanX + (moveEvent.clientX - startX),
        panY: origPanY + (moveEvent.clientY - startY),
      }));
    };
    const onEnd = () => {
      setPanning(false);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onEnd);
      window.removeEventListener("pointercancel", onEnd);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onEnd);
    window.addEventListener("pointercancel", onEnd);
  }, []);

  const zoomStep = useCallback((factor: number) => {
    const rect = stageRef.current?.getBoundingClientRect();
    const cx = (rect?.width ?? 1000) / 2;
    const cy = (rect?.height ?? 700) / 2;
    setViewport((prev) => {
      const nextZoom = clampCanvasZoom(prev.zoom * factor);
      const scale = nextZoom / prev.zoom;
      return { zoom: nextZoom, panX: cx - (cx - prev.panX) * scale, panY: cy - (cy - prev.panY) * scale };
    });
  }, [stageRef]);

  const resetZoom = useCallback(() => {
    const rect = stageRef.current?.getBoundingClientRect();
    const cx = (rect?.width ?? 1000) / 2;
    const cy = (rect?.height ?? 700) / 2;
    setViewport((prev) => {
      const scale = 1 / prev.zoom;
      return { zoom: 1, panX: cx - (cx - prev.panX) * scale, panY: cy - (cy - prev.panY) * scale };
    });
  }, [stageRef]);

  const backgroundStyle = useMemo(() => {
    const step = 24 * viewport.zoom;
    const pos = `${Math.round(viewport.panX)}px ${Math.round(viewport.panY)}px`;
    if (background === "grid") {
      return {
        backgroundImage: "linear-gradient(to right, var(--canvas-grid) 1px, transparent 1px), linear-gradient(to bottom, var(--canvas-grid) 1px, transparent 1px)",
        backgroundSize: `${step}px ${step}px`,
        backgroundPosition: pos,
      };
    }
    if (background === "dot") {
      return {
        backgroundImage: "radial-gradient(var(--canvas-dot) 1.15px, transparent 1.15px)",
        backgroundSize: `${step}px ${step}px`,
        backgroundPosition: pos,
      };
    }
    return undefined;
  }, [background, viewport.panX, viewport.panY, viewport.zoom]);

  return {
    viewport, setViewport, viewportRef, fittedPageIdRef,
    spacePressed, setSpacePressed, spaceDraggedRef, panning,
    touchPointersRef, pinchStateRef, screenToWorld, startPan,
    zoomStep, resetZoom, backgroundStyle,
  };
}
