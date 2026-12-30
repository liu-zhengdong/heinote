import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { SemanticLocalOpInput } from "../../collaboration/client";
import type { JsonRecord } from "../../collaboration/protocol";
import { createBlock, pageName } from "../../core/block-tree";
import {
  buildCanvasPresentSteps,
  buildProjectedGraph,
  projectedPageId,
  registerActiveCanvasHost,
  suggestExcerptFrame,
  type CanvasExcerptDraft,
  type CanvasPresentStep,
  type ProjectedGraph,
  type ProjectedNode,
} from "../../core/canvas-projection";
import { createId } from "../../core/ids";
import { inlineFromText } from "../../core/inline-content";
import type {
  Block,
  BlockTree,
  CanvasConfig,
  CanvasEdgeSide,
  CanvasExcerpt,
  CanvasFrame,
  CanvasProjection,
  LoadedNotePage,
  NotePage,
} from "../../core/types";
import { storedBlock } from "../../platform/records";
import { LAND_EVENT, requestLanding } from "../../core/landing";

export interface CanvasViewportLike {
  panX: number;
  panY: number;
  zoom: number;
}

function toggleInList(list: readonly string[] | undefined, target: string): string[] {
  const set = new Set(list ?? []);
  if (set.has(target)) set.delete(target);
  else set.add(target);
  return [...set];
}

export function startCanvasEdgeConnect(opts: {
  sourceId: string;
  fromSide: Exclude<CanvasEdgeSide, "auto">;
  frames: ReadonlyMap<string, CanvasFrame>;
  pageId: string;
  screenToWorld: (x: number, y: number) => { x: number; y: number };
  setEdgeDraft: (draft: { fromPoint: { x: number; y: number }; toPoint: { x: number; y: number } } | null) => void;
  applyOps: (ops: readonly SemanticLocalOpInput[], record?: boolean) => void;
  setSelectedIds: (next: Set<string>) => void;
}): void {
  const f = opts.frames.get(opts.sourceId);
  if (!f) return;
  const startPt =
    opts.fromSide === "top" ? { x: f.x + f.w / 2, y: f.y }
      : opts.fromSide === "right" ? { x: f.x + f.w, y: f.y + f.h / 2 }
        : opts.fromSide === "bottom" ? { x: f.x + f.w / 2, y: f.y + f.h }
          : { x: f.x, y: f.y + f.h / 2 };
  opts.setEdgeDraft({ fromPoint: startPt, toPoint: startPt });
  const onMove = (m: PointerEvent) => opts.setEdgeDraft({ fromPoint: startPt, toPoint: opts.screenToWorld(m.clientX, m.clientY) });
  const onEnd = (m: PointerEvent) => {
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onEnd);
    window.removeEventListener("pointercancel", onEnd);
    opts.setEdgeDraft(null);
    const w = opts.screenToWorld(m.clientX, m.clientY);
    let targetId: string | null = null;
    for (const [candId, cf] of opts.frames) {
      if (candId !== opts.sourceId && w.x >= cf.x && w.x <= cf.x + cf.w && w.y >= cf.y && w.y <= cf.y + cf.h) targetId = candId;
    }
    if (!targetId) return;
    const edgeId = createId("block");
    const edgeBlock = createBlock(edgeId, "canvas_edge", {
      parent_id: null,
      order: Date.now(),
      edge: { from: opts.sourceId, to: targetId, from_side: opts.fromSide, to_side: "auto", arrow: "end", style: "solid" },
    });
    opts.applyOps([{ op: { type: "create_block", block: { ...storedBlock(edgeBlock), page: opts.pageId } as JsonRecord, parentId: null } }]);
    opts.setSelectedIds(new Set([edgeId]));
  };
  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onEnd);
  window.addEventListener("pointercancel", onEnd);
}

function boundsOfFrames(frames: Iterable<CanvasFrame>): CanvasFrame | null {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const f of frames) {
    minX = Math.min(minX, f.x);
    minY = Math.min(minY, f.y);
    maxX = Math.max(maxX, f.x + f.w);
    maxY = Math.max(maxY, f.y + f.h);
  }
  return Number.isFinite(minX) ? { x: minX, y: minY, w: Math.max(1, maxX - minX), h: Math.max(1, maxY - minY) } : null;
}

function useCanvasPresent(
  tree: BlockTree,
  projectedGraph: ProjectedGraph | null,
  mergedFrames: ReadonlyMap<string, CanvasFrame>,
  focusFrameInStage: (bounds: CanvasFrame, maxZoom?: number) => void,
  onEnter: () => void,
  toast: (msg: string) => void,
) {
  const [presentIndex, setPresentIndex] = useState<number | null>(null);
  const presentSteps: CanvasPresentStep[] = useMemo(
    () => buildCanvasPresentSteps(tree, projectedGraph, mergedFrames),
    [mergedFrames, projectedGraph, tree],
  );
  const presentFocusIds = useMemo(() => {
    if (presentIndex === null) return null;
    const step = presentSteps[presentIndex];
    return step ? new Set(step.focusIds) : null;
  }, [presentIndex, presentSteps]);

  const startPresent = useCallback(() => {
    if (!presentSteps.length) {
      toast("画布暂无可演示的节点或分组");
      return;
    }
    onEnter();
    setPresentIndex(0);
    focusFrameInStage(presentSteps[0].bounds);
  }, [focusFrameInStage, onEnter, presentSteps, toast]);

  const stepPresent = useCallback((delta: -1 | 1) => {
    setPresentIndex((prev) => {
      if (prev === null) return null;
      const next = Math.max(0, Math.min(presentSteps.length - 1, prev + delta));
      const target = presentSteps[next];
      if (target) focusFrameInStage(target.bounds);
      return next;
    });
  }, [focusFrameInStage, presentSteps]);

  const exitPresent = useCallback(() => setPresentIndex(null), []);

  useEffect(() => {
    if (presentIndex === null) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.preventDefault(); exitPresent(); }
      else if (event.key === "ArrowRight" || event.key === "PageDown") { event.preventDefault(); stepPresent(1); }
      else if (event.key === "ArrowLeft" || event.key === "PageUp") { event.preventDefault(); stepPresent(-1); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [exitPresent, presentIndex, stepPresent]);

  return { presentIndex, presentSteps, presentFocusIds, startPresent, stepPresent, exitPresent };
}

function useCanvasExcerptHost(opts: {
  pageId: string;
  readOnly: boolean;
  pages: Record<string, NotePage>;
  mergedFrames: ReadonlyMap<string, CanvasFrame>;
  rootNodes: readonly Block[];
  stageRef: RefObject<HTMLDivElement | null>;
  viewportRef: RefObject<CanvasViewportLike>;
  applyOps: (ops: readonly SemanticLocalOpInput[], record?: boolean) => void;
  setSelectedIds: (next: Set<string>) => void;
  setViewport: (next: CanvasViewportLike) => void;
  openPeek: (pageId: string) => void;
  toast: (message: string) => void;
}) {
  const { pageId, readOnly, pages, mergedFrames, rootNodes, stageRef, viewportRef, applyOps, setSelectedIds, setViewport, openPeek, toast } = opts;

  const jumpToExcerpt = useCallback((excerpt: CanvasExcerpt) => {
    const target = pages[excerpt.page_id];
    if (!target || target.archived) {
      toast("原文档已不在当前空间，摘录快照仍已保留");
      return;
    }
    if (excerpt.block_id) requestLanding(excerpt.page_id, excerpt.block_id, excerpt.quote?.slice(0, 80));
    openPeek(excerpt.page_id);
    if (excerpt.block_id) window.setTimeout(() => window.dispatchEvent(new Event(LAND_EVENT)), 60);
  }, [openPeek, pages, toast]);

  const latestRef = useRef({ mergedFrames, rootNodes, applyOps, setSelectedIds, toast });
  latestRef.current = { mergedFrames, rootNodes, applyOps, setSelectedIds, toast };

  useEffect(() => {
    if (readOnly) return;
    return registerActiveCanvasHost(pageId, (draft: CanvasExcerptDraft) => {
      const { mergedFrames: frames, rootNodes: nodes, applyOps: runOps, setSelectedIds: selectIds, toast: show } = latestRef.current;
      const rect = stageRef.current?.getBoundingClientRect();
      const vp = viewportRef.current;
      const center = { x: ((rect?.width ?? 1000) / 2 - vp.panX) / vp.zoom, y: ((rect?.height ?? 700) / 2 - vp.panY) / vp.zoom };
      const { frame, anchorNodeId } = suggestExcerptFrame(draft.sourcePageId, frames, nodes, center);
      const cardId = createId("block");
      const cardBlock = createBlock(cardId, "canvas_card", {
        parent_id: null,
        order: Date.now(),
        frame: { ...frame, z: 12 },
        excerpt: {
          page_id: draft.sourcePageId,
          ...(draft.sourceBlockId ? { block_id: draft.sourceBlockId } : {}),
          source_title: draft.sourceTitle,
          quote: draft.quote,
        },
      });
      const ops: SemanticLocalOpInput[] = [{
        op: { type: "create_block", block: { ...storedBlock(cardBlock), page: pageId } as JsonRecord, parentId: null },
      }];
      if (anchorNodeId) {
        const edgeId = createId("block");
        const edgeBlock = createBlock(edgeId, "canvas_edge", {
          parent_id: null,
          order: Date.now() + 1,
          content: inlineFromText("摘录"),
          edge: { from: anchorNodeId, to: cardId, from_side: "right", to_side: "left", arrow: "end", style: "dashed" },
        });
        ops.push({ op: { type: "create_block", block: { ...storedBlock(edgeBlock), page: pageId } as JsonRecord, parentId: null } });
      }
      runOps(ops);
      selectIds(new Set([cardId]));
      if (rect && rect.width > 120) {
        const rightEdge = (frame.x + frame.w) * vp.zoom + vp.panX;
        const leftEdge = frame.x * vp.zoom + vp.panX;
        if (rightEdge > rect.width - 24 || leftEdge < 24) {
          setViewport({
            zoom: vp.zoom,
            panX: Math.round(rect.width / 2 - (frame.x + frame.w / 2) * vp.zoom),
            panY: Math.round(rect.height / 2 - (frame.y + frame.h / 2) * vp.zoom),
          });
        }
      }
      show("已摘录到画布，点「看原文」可随时回跳");
    });
  }, [pageId, readOnly, setViewport, stageRef, viewportRef]);

  return { jumpToExcerpt };
}

export interface UseCanvasProjectionParams {
  page: LoadedNotePage;
  pages: Record<string, NotePage>;
  tree: BlockTree;
  rootNodes: readonly Block[];
  allNodeFrames: ReadonlyMap<string, CanvasFrame>;
  readOnly: boolean;
  stageRef: RefObject<HTMLDivElement | null>;
  viewportRef: RefObject<CanvasViewportLike>;
  clampZoom(z: number): number;
  setViewport(next: CanvasViewportLike): void;
  setSelectedIds(next: Set<string>): void;
  updatePage(pageId: string, patch: { canvas?: CanvasConfig }): void;
  applyOps(ops: readonly SemanticLocalOpInput[], record?: boolean): void;
  openPeek(pageId: string): void;
  closePeek(): void;
  peekPageId: string | null;
  toast(message: string): void;
}

export function useCanvasProjection(params: UseCanvasProjectionParams) {
  const {
    page, pages, tree, rootNodes, allNodeFrames, readOnly, stageRef, viewportRef,
    clampZoom, setViewport, setSelectedIds, updatePage, applyOps, openPeek, closePeek, peekPageId, toast,
  } = params;
  const [pickerOpen, setPickerOpen] = useState(false);
  const [annotationDraft, setAnnotationDraft] = useState<{ leafPageId: string; text: string } | null>(null);
  const [localCollapsed, setLocalCollapsed] = useState<string[] | null>(null);
  const projection = page.canvas?.projection;
  const effectiveProjection = useMemo(
    () => (projection && readOnly && localCollapsed !== null ? { ...projection, collapsed_ids: localCollapsed } : projection),
    [localCollapsed, projection, readOnly],
  );

  const projectedGraph: ProjectedGraph | null = useMemo(
    () => buildProjectedGraph(pages, effectiveProjection, page.id),
    [effectiveProjection, page.id, pages],
  );

  const mergedFrames = useMemo(() => {
    const map = new Map<string, CanvasFrame>(allNodeFrames);
    if (projectedGraph) for (const [id, frame] of projectedGraph.frameMap) map.set(id, frame);
    return map;
  }, [allNodeFrames, projectedGraph]);

  const patchProjection = useCallback((nextProj: CanvasProjection | undefined) => {
    if (readOnly) return;
    const base: CanvasConfig = { ...(page.canvas ?? { background: "dot" }) };
    if (nextProj) base.projection = nextProj;
    else delete base.projection;
    updatePage(page.id, { canvas: base });
  }, [page.canvas, page.id, readOnly, updatePage]);

  const focusFrameInStage = useCallback((bounds: CanvasFrame, maxZoom = 1.05) => {
    const rect = stageRef.current?.getBoundingClientRect();
    const viewW = rect?.width || 1000;
    const viewH = rect?.height || 700;
    const scale = clampZoom(Math.min(maxZoom, (viewW - 176) / Math.max(120, bounds.w), (viewH - 192) / Math.max(80, bounds.h)));
    setViewport({
      zoom: scale,
      panX: Math.round(viewW / 2 - (bounds.x + bounds.w / 2) * scale),
      panY: Math.round((viewH - 32) / 2 - (bounds.y + bounds.h / 2) * scale),
    });
  }, [clampZoom, setViewport, stageRef]);

  const setProjectionRoot = useCallback((rootPageId: string) => {
    const next: CanvasProjection = { root_page_id: rootPageId, origin_x: 260, origin_y: 260 };
    patchProjection(next);
    const preview = buildProjectedGraph(pages, next, page.id);
    const bounds = preview ? boundsOfFrames(preview.frameMap.values()) : null;
    if (bounds) requestAnimationFrame(() => focusFrameInStage(bounds, 1));
    toast(`已将「${pageName(pages[rootPageId]) || "未命名"}」投影为活导图`);
  }, [focusFrameInStage, page.id, pages, patchProjection, toast]);

  const clearProjection = useCallback(() => {
    patchProjection(undefined);
    toast("已解除活导图投影");
  }, [patchProjection, toast]);

  const toggleBranchCollapse = useCallback((branchPageId: string) => {
    if (!projection) return;
    if (readOnly) {
      setLocalCollapsed((prev) => toggleInList(prev ?? projection.collapsed_ids, branchPageId));
      return;
    }
    patchProjection({ ...projection, collapsed_ids: toggleInList(projection.collapsed_ids, branchPageId) });
  }, [patchProjection, projection, readOnly]);

  const toggleBranchTimeline = useCallback((branchPageId: string) => {
    if (!projection) return;
    const collapsed = (projection.collapsed_ids ?? []).filter((id) => id !== branchPageId);
    const nextTl = toggleInList(projection.timeline_ids, branchPageId);
    patchProjection({ ...projection, collapsed_ids: collapsed, timeline_ids: nextTl });
    toast(nextTl.includes(branchPageId) ? "已切换为竖向时间线" : "已切回水平导图分支");
  }, [patchProjection, projection, toast]);

  const openAnnotationEditor = useCallback((leafPageId: string) => {
    if (readOnly || !projection) return;
    const raw = (projection.annotations as Record<string, unknown> | undefined)?.[leafPageId];
    setAnnotationDraft({ leafPageId, text: typeof raw === "string" ? raw : "" });
  }, [projection, readOnly]);

  const saveAnnotation = useCallback((leafPageId: string, text: string) => {
    if (readOnly || !projection) return;
    const prev = { ...(projection.annotations as Record<string, string> | undefined) };
    const cleaned = text.trim().slice(0, 300);
    if (cleaned) prev[leafPageId] = cleaned;
    else delete prev[leafPageId];
    patchProjection({ ...projection, annotations: Object.keys(prev).length ? prev : undefined });
    setAnnotationDraft(null);
  }, [patchProjection, projection, readOnly]);

  const fitAllToView = useCallback(() => {
    const bounds = boundsOfFrames(mergedFrames.values());
    if (bounds) {
      focusFrameInStage(bounds, 1);
      return;
    }
    const rect = stageRef.current?.getBoundingClientRect();
    setViewport({ panX: (rect?.width || 1000) / 2 - 360, panY: (rect?.height || 700) / 2 - 240, zoom: 1 });
  }, [focusFrameInStage, mergedFrames, setViewport, stageRef]);

  const onEnterPresent = useCallback(() => { setPickerOpen(false); setSelectedIds(new Set()); closePeek(); }, [closePeek, setSelectedIds]);
  const present = useCanvasPresent(tree, projectedGraph, mergedFrames, focusFrameInStage, onEnterPresent, toast);
  const { jumpToExcerpt } = useCanvasExcerptHost({
    pageId: page.id, readOnly, pages, mergedFrames, rootNodes, stageRef, viewportRef, applyOps, setSelectedIds, setViewport, openPeek, toast,
  });

  const trySpacebarPeek = useCallback((selectedIds: ReadonlySet<string>): boolean => {
    if (selectedIds.size !== 1) return false;
    const onlyId = [...selectedIds][0];
    const projPid = projectedPageId(onlyId);
    if (projPid) { if (peekPageId === projPid) closePeek(); else openPeek(projPid); return true; }
    const blk = tree.by_id[onlyId];
    if (blk?.kind === "canvas_card" && blk.excerpt?.page_id) {
      if (peekPageId === blk.excerpt.page_id) closePeek(); else jumpToExcerpt(blk.excerpt);
      return true;
    }
    return false;
  }, [closePeek, jumpToExcerpt, openPeek, peekPageId, tree.by_id]);

  const findProjectedNode = useCallback(
    (nodeId: string): ProjectedNode | null => projectedGraph?.nodes.find((n) => n.id === nodeId) ?? null,
    [projectedGraph],
  );

  return {
    projectedGraph, mergedFrames, pickerOpen, setPickerOpen, annotationDraft, setAnnotationDraft,
    setProjectionRoot, clearProjection, toggleBranchCollapse, toggleBranchTimeline,
    openAnnotationEditor, saveAnnotation, jumpToExcerpt, trySpacebarPeek, findProjectedNode, fitAllToView,
    ...present,
  };
}
