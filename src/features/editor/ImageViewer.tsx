import { ArrowRight, Check, ChevronLeft, ChevronRight, Copy, Download, Eraser, Expand, PenLine, Square, Type, Undo2, X, ZoomIn, ZoomOut } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { Modal } from "../../components/Modal";
import { copyImageBlob } from "../../core/clipboard";
import { imeComposing } from "../../core/keyboard";
import type { StoredFile } from "../../core/types";
import { useFileUrl, type MediaActions } from "./MediaBlocks";
import {
  ANNOTATION_COLORS,
  ANNOTATION_TEXT_SIZE,
  renderAnnotatedPng,
  useImageAnnotations,
  type ImagePoint,
} from "./useImageAnnotations";
import "./image-viewer.css";

export interface ViewerBrowse {
  count: number;
  index: number;
  onStep(step: number): void;
}

const ZOOM_MIN = 0.1;
const ZOOM_MAX = 8;

const clampZoom = (zoom: number) => Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, zoom));

function clampPan(pan: ImagePoint, stage: DOMRect | null, width: number, height: number, zoom: number): ImagePoint {
  if (!stage) return pan;
  const w = width * zoom;
  const h = height * zoom;
  return {
    x: w <= stage.width ? (stage.width - w) / 2 : Math.min(0, Math.max(stage.width - w, pan.x)),
    y: h <= stage.height ? (stage.height - h) / 2 : Math.min(0, Math.max(stage.height - h, pan.y)),
  };
}

let lastAnnouncement = "";

export function ImageViewer({
  file,
  browse,
  actions,
  onDownload,
  onCopyResult,
  extraActions,
  onClose,
}: {
  file: StoredFile;
  browse?: ViewerBrowse;
  actions: Pick<MediaActions, "showFile">;
  onDownload?: () => void;
  onCopyResult?(ok: boolean, message: string): void;
  extraActions?: ReactNode;
  onClose(): void;
}) {
  const { url, failed, retry } = useFileUrl(file, "original", actions);
  const stageRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState<ImagePoint>({ x: 0, y: 0 });
  const [panning, setPanning] = useState(false);
  const [copied, setCopied] = useState(false);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const [liveStatus, setLiveStatus] = useState("");
  const copyTimer = useRef<number | null>(null);
  const noticeTimer = useRef<number | null>(null);
  const panFrom = useRef<{ start: ImagePoint; at: ImagePoint } | null>(null);
  const touchPointers = useRef<Map<number, ImagePoint>>(new Map());
  const pinchFrom = useRef<{ dist: number; zoom: number; pan: ImagePoint; mid: ImagePoint } | null>(null);
  const swipeFrom = useRef<{ pointerId: number; startX: number; startY: number; lastX: number; lastY: number } | null>(null);
  const suppressStageClick = useRef(false);
  const lastTouchTap = useRef<{ time: number; x: number; y: number } | null>(null);

  const stageRect = () => stageRef.current?.getBoundingClientRect() ?? null;
  const shown = natural ? { w: natural.w * zoom, h: natural.h * zoom } : null;
  const first = !browse || browse.index <= 0;
  const last = !browse || browse.index >= browse.count - 1;

  const ann = useImageAnnotations({ stageRef, natural, shown, zoom, pan });
  const { resetMarks, getActiveStrokes } = ann;

  const announce = useCallback((message: string) => {
    let next = message;
    if (next === lastAnnouncement) next += "\u00A0";
    lastAnnouncement = next;
    setLiveStatus(next);
  }, []);

  const copyCurrentImage = useCallback(() => {
    if (!url) return;
    const activeStrokes = getActiveStrokes();
    const annotated = activeStrokes.length > 0 && Boolean(imgRef.current && natural);
    const loadBlob = annotated
      ? () => renderAnnotatedPng(imgRef.current!, natural!.w, natural!.h, activeStrokes)
      : async () => {
        const response = await fetch(url);
        if (!response.ok) throw new Error("无法读取图片");
        return response.blob();
      };
    void copyImageBlob(loadBlob)
      .then(() => {
        const message = annotated ? "已复制带标注图片" : "图片已复制";
        if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
        setCopied(true);
        copyTimer.current = window.setTimeout(() => { copyTimer.current = null; setCopied(false); }, 1600);
        announce(message);
        if (onCopyResult) {
          onCopyResult(true, message);
        } else {
          if (noticeTimer.current !== null) window.clearTimeout(noticeTimer.current);
          setNotice({ ok: true, text: message });
          noticeTimer.current = window.setTimeout(() => { noticeTimer.current = null; setNotice(null); }, 2000);
        }
      })
      .catch((error: unknown) => {
        const message = error instanceof Error && error.message ? error.message : "复制图片失败，请尝试下载";
        announce(message);
        if (onCopyResult) {
          onCopyResult(false, message);
        } else {
          if (noticeTimer.current !== null) window.clearTimeout(noticeTimer.current);
          setNotice({ ok: false, text: message });
          noticeTimer.current = window.setTimeout(() => { noticeTimer.current = null; setNotice(null); }, 3200);
        }
      });
  }, [announce, getActiveStrokes, natural, onCopyResult, url]);

  useEffect(() => () => {
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
    if (noticeTimer.current !== null) window.clearTimeout(noticeTimer.current);
  }, []);

  const fit = useCallback((image: { w: number; h: number }) => {
    const stage = stageRect();
    if (!stage || !image.w || !image.h) return;
    const scale = Math.min(1, stage.width / image.w, stage.height / image.h);
    setZoom(scale);
    setPan({ x: (stage.width - image.w * scale) / 2, y: (stage.height - image.h * scale) / 2 });
    resetMarks();
  }, [resetMarks]);

  useEffect(() => {
    setNatural(null);
    setCopied(false);
    setNotice(null);
  }, [file]);

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const observer = new ResizeObserver(() => {
      setPan((current) => (natural ? clampPan(current, stageRect(), natural.w, natural.h, zoom) : current));
    });
    observer.observe(stage);
    return () => observer.disconnect();
  }, [natural, zoom]);

  const zoomTo = useCallback((next: number, anchor?: ImagePoint) => {
    if (!natural) return;
    const stage = stageRect();
    if (!stage) return;
    const clamped = clampZoom(next);
    const at = anchor ?? { x: stage.width / 2, y: stage.height / 2 };
    setZoom(clamped);
    setPan((prev) => clampPan({
      x: at.x - (at.x - prev.x) * (clamped / zoom),
      y: at.y - (at.y - prev.y) * (clamped / zoom),
    }, stage, natural.w, natural.h, clamped));
  }, [natural, zoom]);

  const zoomToggle = useCallback((event: { clientX: number; clientY: number }) => {
    if (!natural) return;
    const stage = stageRect();
    if (!stage) return;
    const fitScale = Math.min(1, stage.width / natural.w, stage.height / natural.h);
    const at = { x: event.clientX - stage.left, y: event.clientY - stage.top };
    zoomTo(Math.abs(zoom - 1) < 0.01 ? fitScale : 1, at);
  }, [natural, zoom, zoomTo]);

  const onWheel = useCallback((event: WheelEvent) => {
    event.preventDefault();
    const stage = stageRect();
    if (!stage || !natural) return;
    const at = { x: event.clientX - stage.left, y: event.clientY - stage.top };
    const next = clampZoom(zoom * Math.exp(-event.deltaY * 0.0015));
    setZoom(next);
    setPan((prev) => clampPan({
      x: at.x - (at.x - prev.x) * (next / zoom),
      y: at.y - (at.y - prev.y) * (next / zoom),
    }, stage, natural.w, natural.h, next));
  }, [natural, zoom]);

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    stage.addEventListener("wheel", onWheel, { passive: false });
    return () => stage.removeEventListener("wheel", onWheel);
  }, [onWheel]);

  useEffect(() => {
    const keys = (event: KeyboardEvent) => {
      if (event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLInputElement) return;
      const meta = event.metaKey || event.ctrlKey;
      if (meta && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "c") {
        if (url && window.getSelection()?.isCollapsed !== false) {
          event.preventDefault();
          event.stopPropagation();
          copyCurrentImage();
        }
        return;
      }
      const handled =
        event.key === "+" || event.key === "=" ? (zoomTo(zoom * 1.25), true) :
        event.key === "-" ? (zoomTo(zoom / 1.25), true) :
        event.key === "0" ? (natural && fit(natural), true) :
        event.key === "ArrowLeft" && !first ? (browse!.onStep(-1), true) :
        event.key === "ArrowRight" && !last ? (browse!.onStep(1), true) : false;
      if (handled) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    window.addEventListener("keydown", keys, true);
    return () => window.removeEventListener("keydown", keys, true);
  }, [zoom, zoomTo, natural, fit, first, last, browse, url, copyCurrentImage]);

  const requestClose = ann.annotating ? () => ann.setTool(null) : onClose;

  const startPinch = (stage: DOMRect) => {
    const pts = [...touchPointers.current.values()];
    if (pts.length !== 2) return;
    const dist = Math.max(1, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y));
    const mid = { x: (pts[0].x + pts[1].x) / 2 - stage.left, y: (pts[0].y + pts[1].y) / 2 - stage.top };
    panFrom.current = null;
    swipeFrom.current = null;
    setPanning(false);
    pinchFrom.current = { dist, zoom, pan, mid };
  };

  const onStagePointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    if (event.pointerType !== "touch" || ann.annotating || !natural) return;
    const stage = stageRect();
    if (!stage) return;
    touchPointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (touchPointers.current.size === 2) {
      event.preventDefault();
      startPinch(stage);
      return;
    }
    if (touchPointers.current.size === 1 && browse && browse.count > 1 && shown && shown.w <= stage.width + 1) {
      swipeFrom.current = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, lastX: event.clientX, lastY: event.clientY };
    }
  };

  const onStagePointerMove = (event: ReactPointerEvent<HTMLElement>) => {
    if (event.pointerType !== "touch" || !touchPointers.current.has(event.pointerId)) return;
    touchPointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (pinchFrom.current && touchPointers.current.size === 2 && natural) {
      const stage = stageRect();
      if (!stage) return;
      event.preventDefault();
      const pts = [...touchPointers.current.values()];
      const dist = Math.max(1, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y));
      const mid = { x: (pts[0].x + pts[1].x) / 2 - stage.left, y: (pts[0].y + pts[1].y) / 2 - stage.top };
      const nextZoom = clampZoom(pinchFrom.current.zoom * (dist / pinchFrom.current.dist));
      const scale = nextZoom / pinchFrom.current.zoom;
      setZoom(nextZoom);
      setPan(clampPan({
        x: mid.x - (pinchFrom.current.mid.x - pinchFrom.current.pan.x) * scale,
        y: mid.y - (pinchFrom.current.mid.y - pinchFrom.current.pan.y) * scale,
      }, stage, natural.w, natural.h, nextZoom));
      suppressStageClick.current = true;
      return;
    }
    if (swipeFrom.current && swipeFrom.current.pointerId === event.pointerId) {
      swipeFrom.current.lastX = event.clientX;
      swipeFrom.current.lastY = event.clientY;
    }
  };

  const onStagePointerUp = (event: ReactPointerEvent<HTMLElement>) => {
    if (event.pointerType !== "touch") return;
    touchPointers.current.delete(event.pointerId);
    if (pinchFrom.current && touchPointers.current.size < 2) {
      pinchFrom.current = null;
      suppressStageClick.current = true;
      window.setTimeout(() => { suppressStageClick.current = false; }, 0);
    }
    if (swipeFrom.current && swipeFrom.current.pointerId === event.pointerId) {
      const { startX, startY, lastX, lastY } = swipeFrom.current;
      swipeFrom.current = null;
      const dx = lastX - startX;
      const dy = lastY - startY;
      if (browse && Math.abs(dx) >= 56 && Math.abs(dx) > Math.abs(dy) * 1.3) {
        if (dx < 0 && !last) browse.onStep(1);
        else if (dx > 0 && !first) browse.onStep(-1);
        suppressStageClick.current = true;
        window.setTimeout(() => { suppressStageClick.current = false; }, 0);
      }
    }
  };

  const grab = (event: ReactPointerEvent<HTMLElement>) => {
    if (ann.annotating || event.button !== 0) return;
    if (event.pointerType === "touch") {
      if (touchPointers.current.size >= 2 || pinchFrom.current) return;
      const now = event.timeStamp;
      const prev = lastTouchTap.current;
      if (prev && now - prev.time < 320 && Math.hypot(event.clientX - prev.x, event.clientY - prev.y) < 28) {
        lastTouchTap.current = null;
        zoomToggle({ clientX: event.clientX, clientY: event.clientY });
        return;
      }
      lastTouchTap.current = { time: now, x: event.clientX, y: event.clientY };
    }
    const stage = stageRect();
    if (!stage || !shown) return;
    if (shown.w <= stage.width && shown.h <= stage.height) return;
    event.preventDefault();
    panFrom.current = { start: { x: event.clientX, y: event.clientY }, at: pan };
    try { event.currentTarget.setPointerCapture(event.pointerId); }
    catch { /* Touch pointer already released or captured elsewhere. */ }
    setPanning(true);
  };

  const dragging = (event: ReactPointerEvent<HTMLElement>) => {
    if (pinchFrom.current) return;
    if (panFrom.current && shown) {
      if (event.pointerType === "touch") {
        lastTouchTap.current = null;
        suppressStageClick.current = true;
      }
      setPan(clampPan({
        x: panFrom.current.at.x + (event.clientX - panFrom.current.start.x),
        y: panFrom.current.at.y + (event.clientY - panFrom.current.start.y),
      }, stageRect(), natural!.w, natural!.h, zoom));
      return;
    }
    ann.moveMark(event);
  };

  const release = () => {
    if (panFrom.current) window.setTimeout(() => { suppressStageClick.current = false; }, 0);
    panFrom.current = null;
    setPanning(false);
    ann.finishMark();
  };

  const copyLabel = ann.hasMarks ? "Copy image with marks" : "Copy image";

  return (
    <Modal open label={file.name} className="viewer" mobilePresentation="fullscreen" onClose={requestClose}>
      <div className="viewer__bar">
        <span className="viewer__name">{file.name}</span>
        {browse && browse.count > 1 ? <span className="viewer__count">{browse.index + 1} of {browse.count}</span> : null}
        <div className="viewer__actions">
          {url ? (
            <>
              <button type="button" className="icon-btn" aria-label="Zoom out" title="Zoom out (−)" onClick={() => zoomTo(zoom / 1.25)}>
                <ZoomOut size={15} aria-hidden="true" />
              </button>
              <span className="viewer__zoom">{Math.round(zoom * 100)}%</span>
              <button type="button" className="icon-btn" aria-label="Zoom in" title="Zoom in (+)" onClick={() => zoomTo(zoom * 1.25)}>
                <ZoomIn size={15} aria-hidden="true" />
              </button>
              <button type="button" className="icon-btn" aria-label="Fit to window" title="Fit to window (0)" onClick={() => natural && fit(natural)}>
                <Expand size={15} aria-hidden="true" />
              </button>
              <button
                type="button"
                className={`icon-btn ${ann.annotating ? "is-on" : ""}`}
                aria-label="Annotate"
                aria-pressed={ann.annotating}
                title="Annotate"
                onClick={() => ann.setTool(ann.annotating ? null : "pen")}
              >
                <PenLine size={15} aria-hidden="true" />
              </button>
              <button
                type="button"
                className={`icon-btn ${copied ? "is-copied" : ""}`}
                aria-label={copyLabel}
                title={`${copyLabel} (⌘C)`}
                onClick={copyCurrentImage}
              >
                {copied ? <Check size={15} aria-hidden="true" /> : <Copy size={15} aria-hidden="true" />}
              </button>
            </>
          ) : null}
          {onDownload ? (
            <button type="button" className="icon-btn" aria-label="Download" title="Download" onClick={onDownload}>
              <Download size={15} aria-hidden="true" />
            </button>
          ) : null}
          {extraActions}
        </div>
        <button type="button" className="icon-btn viewer__close" aria-label="Close" title="Close (Esc)" onClick={onClose}>
          <X size={16} aria-hidden="true" />
        </button>
      </div>
      <span className="viewer__sr" role="status" aria-live="polite">{liveStatus}</span>
      {notice ? (
        <div className={`viewer__notice ${notice.ok ? "is-ok" : ""}`} role={notice.ok ? "status" : "alert"}>
          {notice.text}
        </div>
      ) : null}
      {ann.annotating ? (
        <div className="viewer__tools" role="toolbar" aria-label="Annotate tools">
          {(["pen", "arrow", "rect", "text"] as const).map((name) => (
            <button
              key={name}
              type="button"
              className={`icon-btn ${ann.tool === name ? "is-on" : ""}`}
              aria-label={`${name} tool`}
              aria-pressed={ann.tool === name}
              onClick={() => { ann.setTool(name); ann.setTextSpot(null); }}
            >
              {name === "pen" ? <PenLine size={15} /> : name === "arrow" ? <ArrowRight size={15} /> : name === "rect" ? <Square size={15} /> : <Type size={15} />}
            </button>
          ))}
          <span className="viewer__tools-sep" />
          {ANNOTATION_COLORS.map((paint) => (
            <button
              key={paint}
              type="button"
              className={`viewer__swatch ${ann.color === paint ? "is-on" : ""}`}
              style={{ background: paint }}
              aria-label={`Color ${paint}`}
              aria-pressed={ann.color === paint}
              onClick={() => ann.setColor(paint)}
            />
          ))}
          <span className="viewer__tools-sep" />
          <button type="button" className="icon-btn" aria-label="Undo" title="Undo" disabled={!ann.strokes.length && !ann.draft} onClick={() => ann.setStrokes((all) => all.slice(0, -1))}>
            <Undo2 size={15} />
          </button>
          <button type="button" className="icon-btn" aria-label="Clear marks" title="Clear marks" disabled={!ann.strokes.length} onClick={() => { ann.setStrokes([]); ann.setDraft(null); }}>
            <Eraser size={15} />
          </button>
        </div>
      ) : null}
      <div
        ref={stageRef}
        className={`viewer__stage ${ann.annotating ? "is-annotating" : ""} ${panning ? "is-panning" : ""}`}
        onPointerDown={onStagePointerDown}
        onPointerMove={onStagePointerMove}
        onPointerUp={onStagePointerUp}
        onPointerCancel={onStagePointerUp}
        onClick={ann.annotating ? undefined : () => {
          if (suppressStageClick.current) { suppressStageClick.current = false; return; }
          requestClose();
        }}
      >
        {url ? (
          <div
            className="viewer__frame"
            style={shown ? {
              width: shown.w,
              height: shown.h,
              transform: `translate3d(${pan.x}px, ${pan.y}px, 0)`,
            } : undefined}
            onPointerDown={ann.annotating ? ann.beginMark : grab}
            onPointerMove={dragging}
            onPointerUp={release}
            onPointerCancel={release}
            onClick={ann.annotating ? undefined : (event) => event.stopPropagation()}
          >
            <img
              ref={imgRef}
              src={url}
              alt={file.name}
              draggable={false}
              onLoad={(event) => {
                const image = event.currentTarget;
                if (!natural) {
                  setNatural({ w: image.naturalWidth, h: image.naturalHeight });
                  fit({ w: image.naturalWidth, h: image.naturalHeight });
                }
              }}
              onDoubleClick={ann.annotating ? undefined : zoomToggle}
            />
            <canvas ref={ann.canvasRef} className="viewer__marks" />
          </div>
        ) : (
          failed ? (
            <div className="viewer__missing">
              <p>This image could not be loaded.</p>
              <button type="button" onClick={(event) => { event.stopPropagation(); retry(); }}>Retry</button>
            </div>
          ) : (
            <div className="spinner" aria-label="Loading" />
          )
        )}
        {ann.textSpot && ann.textBoxPlace() ? (
          <textarea
            ref={ann.textRef}
            className="viewer__text-spot"
            style={{ ...ann.textBoxPlace(), color: ann.color, fontSize: Math.max(12, ANNOTATION_TEXT_SIZE * shown!.h) }}
            value={ann.textDraft}
            rows={1}
            placeholder="Text"
            onChange={(event) => ann.setTextDraft(event.target.value)}
            onKeyDown={(event) => {
              if (imeComposing(event)) return;
              if (event.key === "Enter") { event.preventDefault(); ann.commitText(); }
              if (event.key === "Escape") { ann.setTextSpot(null); ann.setTextDraft(""); }
            }}
            onBlur={ann.commitText}
            onClick={(event) => event.stopPropagation()}
          />
        ) : null}
        {browse && browse.count > 1 ? (
          <>
            <button
              type="button"
              className="viewer__step viewer__step--back"
              aria-label="Previous image"
              disabled={first}
              onClick={(event) => { event.stopPropagation(); browse.onStep(-1); }}
            >
              <ChevronLeft size={20} />
            </button>
            <button
              type="button"
              className="viewer__step viewer__step--next"
              aria-label="Next image"
              disabled={last}
              onClick={(event) => { event.stopPropagation(); browse.onStep(1); }}
            >
              <ChevronRight size={20} />
            </button>
          </>
        ) : null}
      </div>
    </Modal>
  );
}
