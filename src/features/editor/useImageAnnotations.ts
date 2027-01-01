import { useCallback, useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from "react";

export interface ImagePoint {
  x: number;
  y: number;
}

export type AnnotationTool = "pen" | "arrow" | "rect" | "text";

export interface AnnotationStroke {
  tool: AnnotationTool;
  color: string;
  weight: number;
  points: ImagePoint[];
  text?: string;
  size?: number;
}

export const ANNOTATION_STROKE_WEIGHT = 0.004;
export const ANNOTATION_TEXT_SIZE = 0.035;
export const ANNOTATION_COLORS = ["#f03e3e", "#fab005", "#40c057", "#228be6", "#ffffff"];

function imagePoint(
  clientX: number,
  clientY: number,
  stage: DOMRect,
  pan: ImagePoint,
  width: number,
  height: number,
  zoom: number,
): ImagePoint {
  return {
    x: (clientX - stage.left - pan.x) / (width * zoom),
    y: (clientY - stage.top - pan.y) / (height * zoom),
  };
}

function paintStrokes(ctx: CanvasRenderingContext2D, w: number, h: number, strokes: readonly AnnotationStroke[], draft: AnnotationStroke | null) {
  const spot = (point: ImagePoint) => ({ x: point.x * w, y: point.y * h });
  for (const stroke of draft ? [...strokes, draft] : strokes) {
    const weight = Math.max(2, stroke.weight * Math.min(w, h));
    ctx.strokeStyle = stroke.color;
    ctx.fillStyle = stroke.color;
    ctx.lineWidth = weight;
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    const points = stroke.points.map(spot);
    if (stroke.tool === "pen" && points.length > 1) {
      ctx.beginPath();
      ctx.moveTo(points[0].x, points[0].y);
      for (const point of points.slice(1)) ctx.lineTo(point.x, point.y);
      ctx.stroke();
    } else if (stroke.tool === "arrow" && points.length > 1) {
      const [from, to] = [points[0], points[points.length - 1]];
      const angle = Math.atan2(to.y - from.y, to.x - from.x);
      const head = Math.max(10, weight * 4);
      ctx.beginPath();
      ctx.moveTo(from.x, from.y);
      ctx.lineTo(to.x, to.y);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(to.x, to.y);
      ctx.lineTo(to.x - head * Math.cos(angle - Math.PI / 6), to.y - head * Math.sin(angle - Math.PI / 6));
      ctx.lineTo(to.x - head * Math.cos(angle + Math.PI / 6), to.y - head * Math.sin(angle + Math.PI / 6));
      ctx.closePath();
      ctx.fill();
    } else if (stroke.tool === "rect" && points.length > 1) {
      const [from, to] = [points[0], points[points.length - 1]];
      ctx.strokeRect(Math.min(from.x, to.x), Math.min(from.y, to.y), Math.abs(to.x - from.x), Math.abs(to.y - from.y));
    } else if (stroke.tool === "text" && stroke.text && points.length) {
      const size = Math.max(10, (stroke.size ?? ANNOTATION_TEXT_SIZE) * h);
      ctx.font = `600 ${size}px sans-serif`;
      ctx.textBaseline = "top";
      ctx.fillText(stroke.text, points[0].x, points[0].y);
    }
  }
}

function drawStrokes(canvas: HTMLCanvasElement, width: number, height: number, strokes: readonly AnnotationStroke[], draft: AnnotationStroke | null) {
  const dpr = window.devicePixelRatio || 1;
  const w = Math.max(1, Math.round(width));
  const h = Math.max(1, Math.round(height));
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  paintStrokes(ctx, w, h, strokes, draft);
}

export function renderAnnotatedPng(image: HTMLImageElement, width: number, height: number, strokes: readonly AnnotationStroke[]): Promise<Blob> {
  return new Promise((resolve, reject) => {
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(width));
    canvas.height = Math.max(1, Math.round(height));
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      reject(new Error("无法创建画布"));
      return;
    }
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    paintStrokes(ctx, canvas.width, canvas.height, strokes, null);
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error("无法导出带标注图片"));
    }, "image/png");
  });
}

export function useImageAnnotations({
  stageRef,
  natural,
  shown,
  zoom,
  pan,
}: {
  stageRef: RefObject<HTMLDivElement | null>;
  natural: { w: number; h: number } | null;
  shown: { w: number; h: number } | null;
  zoom: number;
  pan: ImagePoint;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const textRef = useRef<HTMLTextAreaElement>(null);
  const [tool, setTool] = useState<AnnotationTool | null>(null);
  const [color, setColor] = useState(ANNOTATION_COLORS[0]);
  const [strokes, setStrokes] = useState<AnnotationStroke[]>([]);
  const [draft, setDraft] = useState<AnnotationStroke | null>(null);
  const [textSpot, setTextSpot] = useState<ImagePoint | null>(null);
  const [textDraft, setTextDraft] = useState("");
  const drawFrom = useRef<AnnotationStroke | null>(null);

  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    if (canvas && shown) drawStrokes(canvas, shown.w, shown.h, strokes, draft);
  }, [shown?.w, shown?.h, strokes, draft]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (textSpot) textRef.current?.focus();
  }, [textSpot]);

  const resetMarks = useCallback(() => {
    setTool(null);
    setStrokes([]);
    setDraft(null);
    setTextSpot(null);
    setTextDraft("");
    drawFrom.current = null;
  }, []);

  const beginMark = (event: ReactPointerEvent<HTMLElement>) => {
    if (!tool || !natural || event.button !== 0) return;
    const stage = stageRef.current?.getBoundingClientRect() ?? null;
    if (!stage) return;
    event.preventDefault();
    const point = imagePoint(event.clientX, event.clientY, stage, pan, natural.w, natural.h, zoom);
    if (tool === "text") {
      setTextSpot(point);
      setTextDraft("");
      return;
    }
    drawFrom.current = { tool, color, weight: ANNOTATION_STROKE_WEIGHT, points: [point] };
    setDraft(drawFrom.current);
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const moveMark = (event: ReactPointerEvent<HTMLElement>) => {
    if (!drawFrom.current || !natural) return;
    const stage = stageRef.current?.getBoundingClientRect() ?? null;
    if (!stage) return;
    const point = imagePoint(event.clientX, event.clientY, stage, pan, natural.w, natural.h, zoom);
    drawFrom.current = {
      ...drawFrom.current,
      points: drawFrom.current.tool === "pen" ? [...drawFrom.current.points, point] : [drawFrom.current.points[0], point],
    };
    setDraft(drawFrom.current);
  };

  const finishMark = () => {
    if (!drawFrom.current) return;
    const done = draft;
    if (done && done.points.length > 1) setStrokes((all) => [...all, done]);
    drawFrom.current = null;
    setDraft(null);
  };

  const commitText = () => {
    if (textSpot && textDraft.trim()) {
      setStrokes((all) => [...all, { tool: "text", color, weight: ANNOTATION_STROKE_WEIGHT, points: [textSpot], text: textDraft.trim(), size: ANNOTATION_TEXT_SIZE }]);
    }
    setTextSpot(null);
    setTextDraft("");
  };

  const textBoxPlace = () => {
    if (!textSpot || !natural) return null;
    return { left: pan.x + textSpot.x * natural.w * zoom, top: pan.y + textSpot.y * natural.h * zoom };
  };

  const getActiveStrokes = useCallback((): readonly AnnotationStroke[] => (
    textSpot && textDraft.trim()
      ? [...strokes, { tool: "text" as const, color, weight: ANNOTATION_STROKE_WEIGHT, points: [textSpot], text: textDraft.trim(), size: ANNOTATION_TEXT_SIZE }]
      : strokes
  ), [color, strokes, textDraft, textSpot]);

  return {
    canvasRef, textRef, tool, setTool, color, setColor,
    strokes, setStrokes, draft, setDraft, textSpot, setTextSpot, textDraft, setTextDraft,
    annotating: tool !== null,
    hasMarks: strokes.length > 0,
    resetMarks, beginMark, moveMark, finishMark, commitText, textBoxPlace, getActiveStrokes,
  };
}
