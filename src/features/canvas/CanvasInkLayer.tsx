import { useCallback, useEffect, useRef } from "react";
import { denormalizeStrokePoints, strokeToSvgPath, type CanvasPoint } from "../../core/canvas";
import type { Block, CanvasFrame } from "../../core/types";

export interface LiveStrokeState {
  points: Array<[number, number]>;
  width: number;
  color: string;
}

export function CanvasInkNodes({
  inkBlocks,
  interactive,
  selectedIds,
  frameOverrides,
  hiddenStrokesByBlock,
  onSelectBlock,
}: {
  inkBlocks: readonly Block[];
  interactive: boolean;
  selectedIds: ReadonlySet<string>;
  frameOverrides: ReadonlyMap<string, CanvasFrame>;
  hiddenStrokesByBlock: ReadonlyMap<string, ReadonlySet<string>>;
  onSelectBlock(id: string, additive: boolean): void;
}) {
  return (
    <>
      {inkBlocks.map((block) => {
        const frame = frameOverrides.get(block.id) ?? block.frame;
        const ink = block.ink;
        if (!frame || !ink?.strokes.length) return null;
        const hidden = hiddenStrokesByBlock.get(block.id);
        const visibleStrokes = hidden ? ink.strokes.filter((s) => !hidden.has(s.id)) : ink.strokes;
        if (!visibleStrokes.length) return null;
        const isSelected = selectedIds.has(block.id);
        return (
          <div
            key={block.id}
            data-canvas-node-id={block.id}
            data-canvas-kind="canvas_ink"
            className={`canvas-ink-node ${isSelected ? "is-selected" : ""}`}
            style={{
              left: `${frame.x}px`,
              top: `${frame.y}px`,
              width: `${frame.w}px`,
              height: `${frame.h}px`,
              zIndex: frame.z ?? 20,
              pointerEvents: interactive ? "auto" : "none",
            }}
            onPointerDown={(event) => {
              if (!interactive || event.button !== 0) return;
              event.stopPropagation();
              onSelectBlock(block.id, event.shiftKey || event.metaKey || event.ctrlKey);
            }}
          >
            <svg
              className="canvas-ink-node__svg"
              viewBox={`0 0 ${Math.max(1, frame.w)} ${Math.max(1, frame.h)}`}
              preserveAspectRatio="none"
              aria-label={`手写笔迹 ${visibleStrokes.length} 笔`}
            >
              {visibleStrokes.map((stroke) => {
                const localPts = denormalizeStrokePoints({ x: 0, y: 0, w: frame.w, h: frame.h }, stroke);
                const d = strokeToSvgPath(localPts);
                if (!d) return null;
                return (
                  <path
                    key={stroke.id}
                    d={d}
                    fill="none"
                    stroke={stroke.color}
                    strokeWidth={stroke.width}
                    strokeOpacity={stroke.opacity ?? 1}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                );
              })}
            </svg>
          </div>
        );
      })}
    </>
  );
}

/** DPR-calibrated HTML5 `<canvas>` overlay capturing live freehand pen strokes in world space. */
export function CanvasLiveInkOverlay({
  active,
  panX,
  panY,
  zoom,
  penColor,
  penWidth,
  screenToWorld,
  onCommitStroke,
}: {
  active: boolean;
  panX: number;
  panY: number;
  zoom: number;
  penColor: string;
  penWidth: number;
  screenToWorld(clientX: number, clientY: number): CanvasPoint;
  onCommitStroke(worldPoints: Array<[number, number]>, width: number, color: string): void;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const strokeRef = useRef<LiveStrokeState | null>(null);
  const pointerIdRef = useRef<number | null>(null);

  const redraw = useCallback(() => {
    const el = canvasRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const dpr = Math.max(1, window.devicePixelRatio || 1);
    const targetW = Math.max(1, Math.round(rect.width * dpr));
    const targetH = Math.max(1, Math.round(rect.height * dpr));
    if (el.width !== targetW || el.height !== targetH) {
      el.width = targetW;
      el.height = targetH;
    }
    const ctx = el.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, rect.width, rect.height);
    const current = strokeRef.current;
    if (!current || !current.points.length) return;
    ctx.save();
    ctx.translate(panX, panY);
    ctx.scale(zoom, zoom);
    const resolvedColor =
      current.color === "#111110" && document.documentElement.dataset.theme === "dark"
        ? (getComputedStyle(el).getPropertyValue("--ink").trim() || "#e6e6e4")
        : current.color;
    ctx.strokeStyle = resolvedColor;
    ctx.fillStyle = resolvedColor;
    ctx.lineWidth = current.width;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    if (current.points.length === 1) {
      ctx.beginPath();
      ctx.arc(current.points[0][0], current.points[0][1], current.width / 2, 0, Math.PI * 2);
      ctx.fill();
    } else {
      ctx.beginPath();
      ctx.moveTo(current.points[0][0], current.points[0][1]);
      for (let i = 1; i < current.points.length - 1; i++) {
        const mx = (current.points[i][0] + current.points[i + 1][0]) / 2;
        const my = (current.points[i][1] + current.points[i + 1][1]) / 2;
        ctx.quadraticCurveTo(current.points[i][0], current.points[i][1], mx, my);
      }
      const last = current.points[current.points.length - 1];
      ctx.lineTo(last[0], last[1]);
      ctx.stroke();
    }
    ctx.restore();
  }, [panX, panY, zoom]);

  useEffect(() => {
    if (!active) return;
    redraw();
    const el = canvasRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => redraw());
    ro.observe(el);
    return () => ro.disconnect();
  }, [active, redraw]);

  if (!active) return null;

  return (
    <canvas
      ref={canvasRef}
      className="canvas-ink-live"
      aria-label="画布手写输入层"
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.stopPropagation();
        pointerIdRef.current = event.pointerId;
        try {
          event.currentTarget.setPointerCapture(event.pointerId);
        } catch {
          // Pointer capture unsupported or lost.
        }
        const pt = screenToWorld(event.clientX, event.clientY);
        strokeRef.current = { points: [[pt.x, pt.y]], width: penWidth, color: penColor };
        redraw();
      }}
      onPointerMove={(event) => {
        if (pointerIdRef.current !== event.pointerId || !strokeRef.current) return;
        const pt = screenToWorld(event.clientX, event.clientY);
        const pts = strokeRef.current.points;
        const last = pts[pts.length - 1];
        if (!last || Math.hypot(pt.x - last[0], pt.y - last[1]) >= 0.75) {
          pts.push([pt.x, pt.y]);
          redraw();
        }
      }}
      onPointerUp={(event) => {
        if (pointerIdRef.current !== event.pointerId || !strokeRef.current) return;
        pointerIdRef.current = null;
        const finished = strokeRef.current;
        strokeRef.current = null;
        try {
          event.currentTarget.releasePointerCapture(event.pointerId);
        } catch {
          // Ignore if already released.
        }
        redraw();
        if (finished.points.length >= 1) {
          onCommitStroke(finished.points, finished.width, finished.color);
        }
      }}
      onPointerCancel={() => {
        pointerIdRef.current = null;
        strokeRef.current = null;
        redraw();
      }}
    />
  );
}
