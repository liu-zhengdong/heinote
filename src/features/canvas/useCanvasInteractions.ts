import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  type SetStateAction,
} from "react";
import type { SemanticLocalOpInput } from "../../collaboration/client";
import type { JsonRecord } from "../../collaboration/protocol";
import { createBlock } from "../../core/block-tree";
import {
  appendStrokeToInkBlock,
  defaultZForKind,
  hitTestInkStrokes,
  nodesInsideGroup,
  removeStrokesFromInkBlock,
  strokeToNormalizedInk,
  type CanvasPoint,
} from "../../core/canvas";
import { createId } from "../../core/ids";
import type { Block, BlockTree, CanvasFrame, CanvasShapeKind } from "../../core/types";
import { storedBlock } from "../../platform/records";
import type { CanvasTool } from "./CanvasChrome";
import type { EdgeDraftPreview } from "./CanvasEdgeLayer";
import type { ResizeCorner } from "./CanvasNodes";
import { clampCanvasZoom, type ViewportState } from "./useCanvasViewport";

const INK_GROUP_PROXIMITY = 160;

export interface CanvasInteractionsDeps {
  pageId: string;
  tree: BlockTree;
  rootNodes: Block[];
  inkBlocks: Block[];
  allNodeFrames: ReadonlyMap<string, CanvasFrame>;
  readOnly: boolean;
  tool: CanvasTool;
  setTool: Dispatch<SetStateAction<CanvasTool>>;
  selectedIds: Set<string>;
  setSelectedIds: Dispatch<SetStateAction<Set<string>>>;
  editingCardId: string | null;
  setEditingCardId: Dispatch<SetStateAction<string | null>>;
  editingLabelId: string | null;
  setEditingLabelId: Dispatch<SetStateAction<string | null>>;
  stageRef: RefObject<HTMLDivElement | null>;
  suppressStageMouseFocusRef: MutableRefObject<boolean>;
  viewportRef: MutableRefObject<ViewportState>;
  setViewport: Dispatch<SetStateAction<ViewportState>>;
  spacePressed: boolean;
  setSpacePressed: Dispatch<SetStateAction<boolean>>;
  spaceDraggedRef: MutableRefObject<boolean>;
  touchPointersRef: MutableRefObject<Map<number, { x: number; y: number }>>;
  pinchStateRef: MutableRefObject<unknown>;
  screenToWorld(clientX: number, clientY: number): CanvasPoint;
  startPan(event: ReactPointerEvent<HTMLElement> | PointerEvent): void;
  applyOps(ops: readonly SemanticLocalOpInput[], record?: boolean): void;
  createCanvasNodeAt(kind: "canvas_card" | "canvas_shape" | "canvas_group", pt: CanvasPoint, shapeKind?: CanvasShapeKind): void;
  enterCardEdit(card: Block): void;
  duplicateSelected(): void;
  deleteSelected(): void;
  canUndo(): boolean;
  canRedo(): boolean;
  undo(): boolean;
  redo(): boolean;
  fitAllToView(): void;
  presentIndexRef: RefObject<number | null>;
  trySpacebarPeek(selected: ReadonlySet<string>): void;
}

function beginInkEraser(
  event: ReactPointerEvent<HTMLDivElement>,
  deps: CanvasInteractionsDeps,
  setHiddenStrokes: Dispatch<SetStateAction<ReadonlyMap<string, ReadonlySet<string>>>>,
) {
  const { inkBlocks, screenToWorld, viewportRef, tree, applyOps } = deps;
  const erasedMap = new Map<string, Set<string>>();
  const markHits = (clientX: number, clientY: number) => {
    const wpt = screenToWorld(clientX, clientY);
    const radius = 14 / viewportRef.current.zoom;
    let touched = false;
    for (const blk of inkBlocks) {
      if (!blk.frame || !blk.ink) continue;
      const hits = hitTestInkStrokes(blk.frame, blk.ink, [wpt.x, wpt.y], radius);
      if (hits.length) {
        let set = erasedMap.get(blk.id);
        if (!set) { set = new Set(); erasedMap.set(blk.id, set); }
        for (const sid of hits) { if (!set.has(sid)) { set.add(sid); touched = true; } }
      }
    }
    if (touched) setHiddenStrokes(new Map(erasedMap));
  };
  markHits(event.clientX, event.clientY);
  const onMove = (m: PointerEvent) => markHits(m.clientX, m.clientY);
  const onEnd = () => {
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onEnd);
    window.removeEventListener("pointercancel", onEnd);
    if (erasedMap.size) {
      const ops: SemanticLocalOpInput[] = [];
      const deleteIds: string[] = [];
      for (const [blockId, removeSet] of erasedMap) {
        const blk = tree.by_id[blockId];
        if (!blk?.frame || !blk.ink) continue;
        const res = removeStrokesFromInkBlock(blk.frame, blk.ink, removeSet);
        if (!res) deleteIds.push(blockId);
        else ops.push({ op: { type: "set_block_fields", blockId, patch: { frame: res.frame as unknown as JsonRecord, ink: res.ink as unknown as JsonRecord } } });
      }
      if (deleteIds.length) ops.push({ op: { type: "delete_blocks", blockIds: deleteIds } });
      applyOps(ops);
    }
    setHiddenStrokes(new Map());
  };
  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onEnd);
  window.addEventListener("pointercancel", onEnd);
}

function beginStageMarquee(
  event: ReactPointerEvent<HTMLDivElement>,
  startWorld: CanvasPoint,
  deps: CanvasInteractionsDeps,
  setMarqueeRect: Dispatch<SetStateAction<{ left: number; top: number; width: number; height: number } | null>>,
) {
  const { selectedIds, setSelectedIds, screenToWorld, allNodeFrames } = deps;
  if (!event.shiftKey) setSelectedIds(new Set());
  const startClientX = event.clientX;
  const startClientY = event.clientY;
  let started = false;
  const priorSelection = new Set(event.shiftKey ? selectedIds : []);
  const onMove = (m: PointerEvent) => {
    if (!started && Math.hypot(m.clientX - startClientX, m.clientY - startClientY) < 4) return;
    started = true;
    setMarqueeRect({
      left: Math.min(startClientX, m.clientX),
      top: Math.min(startClientY, m.clientY),
      width: Math.abs(m.clientX - startClientX),
      height: Math.abs(m.clientY - startClientY),
    });
    const curWorld = screenToWorld(m.clientX, m.clientY);
    const wx1 = Math.min(startWorld.x, curWorld.x);
    const wy1 = Math.min(startWorld.y, curWorld.y);
    const wx2 = Math.max(startWorld.x, curWorld.x);
    const wy2 = Math.max(startWorld.y, curWorld.y);
    const hit = new Set(priorSelection);
    for (const [id, f] of allNodeFrames) {
      if (f.x <= wx2 && f.x + f.w >= wx1 && f.y <= wy2 && f.y + f.h >= wy1) hit.add(id);
    }
    setSelectedIds(hit);
  };
  const onEnd = () => {
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onEnd);
    window.removeEventListener("pointercancel", onEnd);
    setMarqueeRect(null);
  };
  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onEnd);
  window.addEventListener("pointercancel", onEnd);
}

function beginConnectToolDrag(
  block: Block,
  deps: CanvasInteractionsDeps,
  setEdgeDraft: Dispatch<SetStateAction<EdgeDraftPreview | null>>,
) {
  const { allNodeFrames, screenToWorld, rootNodes, pageId, applyOps, setSelectedIds, setTool } = deps;
  const f = allNodeFrames.get(block.id);
  if (!f) return;
  const origin = { x: f.x + f.w / 2, y: f.y + f.h / 2 };
  setEdgeDraft({ fromPoint: origin, toPoint: origin });
  const onMove = (m: PointerEvent) => setEdgeDraft({ fromPoint: origin, toPoint: screenToWorld(m.clientX, m.clientY) });
  const onEnd = (m: PointerEvent) => {
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onEnd);
    window.removeEventListener("pointercancel", onEnd);
    setEdgeDraft(null);
    const w = screenToWorld(m.clientX, m.clientY);
    const target = rootNodes.slice().reverse().find((cand) => {
      if (cand.id === block.id) return false;
      const cf = allNodeFrames.get(cand.id);
      return cf && w.x >= cf.x && w.x <= cf.x + cf.w && w.y >= cf.y && w.y <= cf.y + cf.h;
    });
    if (target) {
      const edgeId = createId("block");
      const edgeBlock = createBlock(edgeId, "canvas_edge", {
        parent_id: null, order: Date.now(), edge: { from: block.id, to: target.id, arrow: "end", style: "solid" },
      });
      applyOps([{ op: { type: "create_block", block: { ...storedBlock(edgeBlock), page: pageId } as JsonRecord, parentId: null } }]);
      setSelectedIds(new Set([edgeId]));
      setTool("select");
    }
  };
  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onEnd);
  window.addEventListener("pointercancel", onEnd);
}

function beginNodeMoveDrag(
  event: ReactPointerEvent<HTMLElement>,
  nextSelected: Set<string>,
  deps: CanvasInteractionsDeps,
  setFrameOverrides: Dispatch<SetStateAction<ReadonlyMap<string, CanvasFrame>>>,
) {
  const { tree, allNodeFrames, rootNodes, inkBlocks, viewportRef, applyOps } = deps;
  const moveSet = new Set<string>(nextSelected);
  for (const id of nextSelected) {
    const b = tree.by_id[id];
    const f = allNodeFrames.get(id);
    if (b?.kind === "canvas_group" && f) {
      for (const inner of nodesInsideGroup(f, [...rootNodes, ...inkBlocks], id)) moveSet.add(inner.id);
    }
  }
  const startFrames = new Map<string, CanvasFrame>();
  for (const id of moveSet) {
    const f = allNodeFrames.get(id);
    if (f) startFrames.set(id, { ...f });
  }
  if (!startFrames.size) return;

  const startClientX = event.clientX;
  const startClientY = event.clientY;
  let dragged = false;
  let latestDx = 0;
  let latestDy = 0;
  const onMove = (m: PointerEvent) => {
    if (!dragged && Math.hypot(m.clientX - startClientX, m.clientY - startClientY) < 4) return;
    dragged = true;
    latestDx = Math.round((m.clientX - startClientX) / viewportRef.current.zoom);
    latestDy = Math.round((m.clientY - startClientY) / viewportRef.current.zoom);
    const nextMap = new Map<string, CanvasFrame>();
    for (const [id, sf] of startFrames) nextMap.set(id, { ...sf, x: sf.x + latestDx, y: sf.y + latestDy });
    setFrameOverrides(nextMap);
  };
  const onEnd = () => {
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onEnd);
    window.removeEventListener("pointercancel", onEnd);
    if (dragged && (Math.abs(latestDx) >= 1 || Math.abs(latestDy) >= 1)) {
      const ops: SemanticLocalOpInput[] = [];
      for (const [id, sf] of startFrames) {
        ops.push({ op: { type: "set_block_fields", blockId: id, patch: { frame: { x: sf.x + latestDx, y: sf.y + latestDy } } } });
      }
      applyOps(ops);
    }
    setFrameOverrides(new Map());
  };
  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onEnd);
  window.addEventListener("pointercancel", onEnd);
}

function useCanvasShortcuts(deps: CanvasInteractionsDeps) {
  const {
    canRedo, canUndo, deleteSelected, duplicateSelected, editingCardId, editingLabelId,
    enterCardEdit, fitAllToView, inkBlocks, presentIndexRef, readOnly, redo, rootNodes,
    selectedIds, setEditingLabelId, setSelectedIds, setSpacePressed, setTool, setViewport,
    spaceDraggedRef, stageRef, tree, trySpacebarPeek, undo,
  } = deps;

  useEffect(() => {
    const isInputFocused = (active: HTMLElement | null) =>
      Boolean(active?.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(active?.tagName ?? ""));

    const onKeyDown = (event: KeyboardEvent) => {
      const active = document.activeElement as HTMLElement | null;
      if (event.code === "Space" && !editingCardId && !editingLabelId && !isInputFocused(active)) {
        if (!event.repeat) spaceDraggedRef.current = false;
        setSpacePressed(true);
      }
      if (editingCardId || editingLabelId || isInputFocused(active)) return;
      const stage = stageRef.current;
      if (!stage || (active && active !== document.body && !stage.contains(active))) return;

      const meta = event.metaKey || event.ctrlKey;
      const lower = event.key.toLowerCase();
      if (meta && lower === "z" && !readOnly) {
        event.preventDefault();
        if (event.shiftKey) { if (canRedo()) redo(); } else if (canUndo()) undo();
        return;
      }
      if (meta && lower === "d" && !readOnly && selectedIds.size) { event.preventDefault(); duplicateSelected(); return; }
      if (meta && lower === "a") { event.preventDefault(); setSelectedIds(new Set([...rootNodes.map((b) => b.id), ...inkBlocks.map((b) => b.id)])); return; }
      if (!meta && event.key === "Escape") { setSelectedIds(new Set()); if (!readOnly) setTool("select"); return; }
      if (!meta && event.key === "0") { event.preventDefault(); fitAllToView(); return; }
      if (!meta && (event.key === "=" || event.key === "+")) { event.preventDefault(); setViewport((prev) => ({ ...prev, zoom: clampCanvasZoom(prev.zoom * 1.2) })); return; }
      if (!meta && event.key === "-") { event.preventDefault(); setViewport((prev) => ({ ...prev, zoom: clampCanvasZoom(prev.zoom / 1.2) })); return; }
      if (readOnly || meta) return;

      const toolMap: Record<string, CanvasTool> = { v: "select", h: "hand", c: "card", s: "shape", g: "group", l: "connect", p: "pen", e: "eraser" };
      if (toolMap[lower]) { setTool(toolMap[lower]); return; }
      if (event.key === "Enter" && selectedIds.size === 1) {
        const only = tree.by_id[[...selectedIds][0]];
        if (only?.kind === "canvas_card") { event.preventDefault(); enterCardEdit(only); }
        else if (only && (only.kind === "canvas_group" || only.kind === "canvas_shape" || only.kind === "canvas_edge")) {
          event.preventDefault();
          setEditingLabelId(only.id);
        }
      } else if ((event.key === "Backspace" || event.key === "Delete") && selectedIds.size) {
        event.preventDefault();
        deleteSelected();
      }
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.code !== "Space") return;
      setSpacePressed(false);
      if (!spaceDraggedRef.current && !editingCardId && !editingLabelId && presentIndexRef.current === null) {
        if (!isInputFocused(document.activeElement as HTMLElement | null)) trySpacebarPeek(selectedIds);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    return () => { window.removeEventListener("keydown", onKeyDown); window.removeEventListener("keyup", onKeyUp); };
  }, [
    canRedo, canUndo, deleteSelected, duplicateSelected, editingCardId, editingLabelId,
    enterCardEdit, fitAllToView, inkBlocks, presentIndexRef, readOnly, redo, rootNodes,
    selectedIds, setEditingLabelId, setSelectedIds, setSpacePressed, setTool, setViewport,
    spaceDraggedRef, stageRef, tree.by_id, trySpacebarPeek, undo,
  ]);
}

export function useCanvasInteractions(deps: CanvasInteractionsDeps) {
  const [frameOverrides, setFrameOverrides] = useState<ReadonlyMap<string, CanvasFrame>>(() => new Map());
  const [hiddenStrokes, setHiddenStrokes] = useState<ReadonlyMap<string, ReadonlySet<string>>>(() => new Map());
  const [edgeDraft, setEdgeDraft] = useState<EdgeDraftPreview | null>(null);
  const [marqueeRect, setMarqueeRect] = useState<{ left: number; top: number; width: number; height: number } | null>(null);
  const lastInkBlockIdRef = useRef<string | null>(null);
  const depsRef = useRef(deps);
  depsRef.current = deps;

  useCanvasShortcuts(deps);

  const handleStagePointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const d = depsRef.current;
    if (event.pointerType === "touch" && (d.touchPointersRef.current.size >= 2 || d.pinchStateRef.current)) return;
    if (event.button === 1 || (event.button === 0 && (d.tool === "hand" || d.spacePressed || d.readOnly || (event.pointerType === "touch" && d.tool === "select")))) {
      if (d.editingCardId) d.setEditingCardId(null);
      if (d.editingLabelId) d.setEditingLabelId(null);
      d.startPan(event);
      return;
    }
    if (d.readOnly || event.button !== 0) return;
    if (d.editingCardId) { d.setEditingCardId(null); return; }
    if (d.editingLabelId) { d.setEditingLabelId(null); return; }

    const pt = d.screenToWorld(event.clientX, event.clientY);
    if (d.tool === "card" || d.tool === "shape" || d.tool === "group") {
      event.preventDefault();
      d.suppressStageMouseFocusRef.current = true;
      requestAnimationFrame(() => { d.suppressStageMouseFocusRef.current = false; });
      d.createCanvasNodeAt(d.tool === "card" ? "canvas_card" : d.tool === "group" ? "canvas_group" : "canvas_shape", pt);
      return;
    }
    if (d.tool === "eraser") { beginInkEraser(event, d, setHiddenStrokes); return; }
    if (d.tool === "select") beginStageMarquee(event, pt, d, setMarqueeRect);
  }, []);

  const handlePointerDownNode = useCallback((event: ReactPointerEvent<HTMLElement>, block: Block) => {
    const d = depsRef.current;
    if (event.button === 1 || d.spacePressed || d.tool === "hand") { event.stopPropagation(); d.startPan(event); return; }
    if (d.readOnly || event.button !== 0) return;
    if (d.tool === "eraser" || d.tool === "card" || d.tool === "shape" || d.tool === "group") return;
    if (d.editingCardId === block.id || d.editingLabelId === block.id) { event.stopPropagation(); return; }
    event.stopPropagation();
    d.setEditingCardId(null);
    d.setEditingLabelId(null);

    if (d.tool === "connect") { beginConnectToolDrag(block, d, setEdgeDraft); return; }

    const additive = event.shiftKey || event.metaKey || event.ctrlKey;
    let nextSelected: Set<string>;
    if (additive) {
      nextSelected = new Set(d.selectedIds);
      if (nextSelected.has(block.id)) nextSelected.delete(block.id); else nextSelected.add(block.id);
      d.setSelectedIds(nextSelected);
    } else if (d.selectedIds.has(block.id)) {
      nextSelected = new Set(d.selectedIds);
    } else {
      nextSelected = new Set([block.id]);
      d.setSelectedIds(nextSelected);
    }
    beginNodeMoveDrag(event, nextSelected, d, setFrameOverrides);
  }, []);

  const handleStartResize = useCallback((event: ReactPointerEvent<HTMLElement>, block: Block, corner: ResizeCorner) => {
    const d = depsRef.current;
    if (d.readOnly || !block.frame) return;
    const startFrame = { ...block.frame };
    const startX = event.clientX;
    const startY = event.clientY;
    const minW = block.kind === "canvas_shape" ? 80 : 180;
    const minH = block.kind === "canvas_shape" ? 60 : 90;
    let latestFrame = startFrame;
    const onMove = (m: PointerEvent) => {
      const dx = (m.clientX - startX) / d.viewportRef.current.zoom;
      const dy = (m.clientY - startY) / d.viewportRef.current.zoom;
      let { x, y, w, h } = startFrame;
      if (corner.includes("e")) w = Math.max(minW, Math.round(startFrame.w + dx));
      if (corner.includes("s")) h = Math.max(minH, Math.round(startFrame.h + dy));
      if (corner.includes("w")) { const nw = Math.max(minW, Math.round(startFrame.w - dx)); x = Math.round(startFrame.x + (startFrame.w - nw)); w = nw; }
      if (corner.includes("n")) { const nh = Math.max(minH, Math.round(startFrame.h - dy)); y = Math.round(startFrame.y + (startFrame.h - nh)); h = nh; }
      latestFrame = { ...startFrame, x, y, w, h };
      setFrameOverrides(new Map([[block.id, latestFrame]]));
    };
    const onEnd = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onEnd);
      window.removeEventListener("pointercancel", onEnd);
      if (latestFrame.x !== startFrame.x || latestFrame.y !== startFrame.y || latestFrame.w !== startFrame.w || latestFrame.h !== startFrame.h) {
        d.applyOps([{ op: { type: "set_block_fields", blockId: block.id, patch: { frame: { x: latestFrame.x, y: latestFrame.y, w: latestFrame.w, h: latestFrame.h } } } }]);
      }
      setFrameOverrides(new Map());
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onEnd);
    window.addEventListener("pointercancel", onEnd);
  }, []);

  const handleCommitInkStroke = useCallback((worldPoints: Array<[number, number]>, width: number, color: string) => {
    const d = depsRef.current;
    if (d.readOnly) return;
    const strokeId = createId("stroke");
    const lastId = lastInkBlockIdRef.current;
    const prevBlock = lastId ? d.tree.by_id[lastId] : undefined;
    if (prevBlock?.kind === "canvas_ink" && prevBlock.frame && prevBlock.ink) {
      const pt = worldPoints[0];
      const f = prevBlock.frame;
      if (pt[0] >= f.x - INK_GROUP_PROXIMITY && pt[0] <= f.x + f.w + INK_GROUP_PROXIMITY && pt[1] >= f.y - INK_GROUP_PROXIMITY && pt[1] <= f.y + f.h + INK_GROUP_PROXIMITY) {
        const appended = appendStrokeToInkBlock(f, prevBlock.ink, worldPoints, width, color, strokeId);
        if (appended.ok) {
          d.applyOps([{ op: { type: "set_block_fields", blockId: prevBlock.id, patch: { frame: appended.frame as unknown as JsonRecord, ink: appended.ink as unknown as JsonRecord } } }]);
          return;
        }
      }
    }
    const fresh = strokeToNormalizedInk(worldPoints, width, color, strokeId);
    const blockId = createId("block");
    const inkBlock = createBlock(blockId, "canvas_ink", {
      parent_id: null, order: Date.now(), frame: { ...fresh.frame, z: defaultZForKind("canvas_ink") }, ink: fresh.ink,
    });
    lastInkBlockIdRef.current = blockId;
    d.applyOps([{ op: { type: "create_block", block: { ...storedBlock(inkBlock), page: d.pageId } as JsonRecord, parentId: null } }]);
  }, []);

  return {
    frameOverrides, hiddenStrokes, edgeDraft, setEdgeDraft, marqueeRect,
    handleStagePointerDown, handlePointerDownNode, handleStartResize, handleCommitInkStroke,
  };
}
