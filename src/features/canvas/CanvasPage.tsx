import { GitBranch } from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { blockFieldKey } from "../../collaboration/ot/page";
import type { SemanticLocalOpInput } from "../../collaboration/client";
import type { JsonRecord } from "../../collaboration/protocol";
import { createBlock, descendantsOf, orderedBlocks } from "../../core/block-tree";
import {
  CANVAS_DEFAULT_FRAME,
  defaultZForKind,
  isCanvasRootNode,
  sortCanvasNodes,
  type CanvasPoint,
} from "../../core/canvas";
import { embedFromUrl } from "../../core/embeds";
import { downloadFileName } from "../../core/files";
import { createId } from "../../core/ids";
import { readCanvasToolPrefs, writeCanvasToolPrefs } from "../../core/local-prefs";
import { storedRuns } from "../../core/stored-runs";
import type {
  Block,
  CanvasBackground,
  CanvasEdgeSide,
  CanvasFrame,
  CanvasShapeKind,
  InlineContent,
  LoadedNotePage,
} from "../../core/types";
import { downloadHrefFile } from "../../platform/download";
import { storedBlock } from "../../platform/records";
import { useUi } from "../../workspace/ui-context";
import { useWorkspace } from "../../workspace/workspace-context";
import { usePages } from "../../workspace/workspace-store";
import { FilePreviewModal } from "../editor/FilePreviewModal";
import { ImageViewer } from "../editor/ImageViewer";
import { CanvasContextBar, CanvasDock, CanvasEditBar, CanvasHud, type CanvasTool } from "./CanvasChrome";
import { CanvasEdgeLayer } from "./CanvasEdgeLayer";
import { CanvasInkNodes, CanvasLiveInkOverlay } from "./CanvasInkLayer";
import { CanvasNode } from "./CanvasNodes";
import { CanvasProjectionOverlays } from "./CanvasPresentAndPicker";
import { CanvasProjectionLayer } from "./CanvasProjectionLayer";
import { useCanvasInteractions } from "./useCanvasInteractions";
import { useCanvasMedia } from "./useCanvasMedia";
import { startCanvasEdgeConnect, useCanvasProjection } from "./useCanvasProjection";
import { clampCanvasZoom, useCanvasViewport } from "./useCanvasViewport";
import "./canvas.css";

const VIEWPORT_CULL_THRESHOLD = 40;
const VIEWPORT_CULL_MARGIN = 320;
const EMPTY_BLOCK_TREE: LoadedNotePage["block_tree"] = { by_id: {} };

export function CanvasPage({
  page: pageProp,
  readOnly = false,
  shareToken,
}: {
  page: LoadedNotePage;
  readOnly?: boolean;
  shareToken?: string;
}) {
  const { platform, commitPageOps, commitWrites, updatePage, undo, redo, canUndo, canRedo, selectPage } = useWorkspace();
  const { toast, openPeek, closePeek, peekPageId } = useUi();
  const pages = usePages();
  const page = (pages[pageProp.id] as LoadedNotePage | undefined) ?? pageProp;
  const tree = page.block_tree ?? EMPTY_BLOCK_TREE;
  const background: CanvasBackground = page.canvas?.background ?? "dot";

  const stageRef = useRef<HTMLDivElement | null>(null);
  const suppressStageMouseFocusRef = useRef(false);

  const initialTools = useMemo(() => readCanvasToolPrefs(), []);
  const [tool, setTool] = useState<CanvasTool>(readOnly ? "hand" : "select");
  const [shapeKind, setShapeKind] = useState<CanvasShapeKind>(initialTools.shapeKind);
  const [penColor, setPenColor] = useState(initialTools.penColor);
  const [penWidth, setPenWidth] = useState(initialTools.penWidth);
  useEffect(() => { writeCanvasToolPrefs({ shapeKind, penColor, penWidth }); }, [penColor, penWidth, shapeKind]);

  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [editingCardId, setEditingCardId] = useState<string | null>(null);
  const [editingLabelId, setEditingLabelId] = useState<string | null>(null);

  const vp = useCanvasViewport(stageRef, background);

  const rootNodes = useMemo(
    () => sortCanvasNodes(Object.values(tree.by_id).filter((b) => b.kind !== "canvas_edge" && b.kind !== "canvas_ink" && isCanvasRootNode(b))),
    [tree],
  );
  const inkBlocks = useMemo(
    () => sortCanvasNodes(Object.values(tree.by_id).filter((b) => b.parent_id === null && b.kind === "canvas_ink" && b.frame && b.ink)),
    [tree],
  );
  const edgeBlocks = useMemo(
    () => Object.values(tree.by_id).filter((b) => b.parent_id === null && b.kind === "canvas_edge" && b.edge),
    [tree],
  );

  useEffect(() => {
    if (editingCardId && !tree.by_id[editingCardId]) setEditingCardId(null);
    if (editingLabelId && !tree.by_id[editingLabelId]) setEditingLabelId(null);
    setSelectedIds((prev) => {
      if (!prev.size) return prev;
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (tree.by_id[id]) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [editingCardId, editingLabelId, tree]);

  useEffect(() => {
    if (readOnly) {
      setTool("hand");
      setEditingCardId(null);
      setEditingLabelId(null);
    } else if (tool === "hand") {
      setTool("select");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [readOnly]);

  const applyOps = useCallback((ops: readonly SemanticLocalOpInput[], record = true) => {
    if (!ops.length || readOnly) return;
    if (commitPageOps(page.id, ops, { record })) return;
    const nextTree = { ...tree.by_id };
    for (const item of ops) {
      if (!("op" in item) || !item.op) continue;
      const op = item.op;
      if (op.type === "create_block") {
        const b = op.block as unknown as Block;
        nextTree[b.id] = createBlock(b.id, b.kind, { ...b, parent_id: op.parentId ?? null });
      } else if (op.type === "set_block_fields") {
        const cur = nextTree[op.blockId];
        if (cur) {
          const patch = op.patch as Partial<Block> & Record<string, unknown>;
          const mergedFrame = patch.frame && typeof patch.frame === "object"
            ? { ...cur.frame, ...(patch.frame as Record<string, unknown>) }
            : patch.frame === null ? undefined : cur.frame;
          nextTree[op.blockId] = { ...cur, ...patch, ...(mergedFrame !== undefined ? { frame: mergedFrame as CanvasFrame } : {}) };
        }
      } else if (op.type === "delete_blocks") {
        for (const id of op.blockIds) delete nextTree[id];
      }
    }
    commitWrites([{ type: "set", path: ["pages", page.id, "block_tree", "by_id"], value: nextTree }], record);
  }, [commitPageOps, commitWrites, page.id, readOnly, tree.by_id]);

  const enterCardEdit = useCallback((card: Block) => {
    if (readOnly) return;
    setSelectedIds(new Set([card.id]));
    setEditingLabelId(null);
    if (!orderedBlocks(tree, card.id).length) {
      const child = createBlock(createId("block"), "text", { parent_id: card.id, order: 1024 });
      applyOps([{ op: { type: "create_block", block: { ...storedBlock(child), page: page.id } as JsonRecord, parentId: card.id } }]);
    }
    setEditingCardId(card.id);
  }, [applyOps, page.id, readOnly, tree]);

  const createCanvasNodeAt = useCallback((
    kind: "canvas_card" | "canvas_shape" | "canvas_group",
    worldCenter: CanvasPoint,
    customShapeKind?: CanvasShapeKind,
  ) => {
    if (readOnly) return;
    const def = CANVAS_DEFAULT_FRAME[kind];
    const shapeToUse = kind === "canvas_shape" ? (customShapeKind ?? shapeKind) : undefined;
    const w = shapeToUse === "sticky" ? 210 : def.w;
    const h = shapeToUse === "sticky" ? 170 : def.h;
    const frame: CanvasFrame = { x: Math.round(worldCenter.x - w / 2), y: Math.round(worldCenter.y - h / 2), w, h, z: defaultZForKind(kind) };
    const nodeId = createId("block");
    const nodeBlock = createBlock(nodeId, kind, {
      parent_id: null, order: Date.now(), frame,
      ...(shapeToUse ? { shape: { kind: shapeToUse } } : {}),
      ...(kind === "canvas_group" ? { content: [{ text: "新分组" }] } : {}),
    });
    const ops: SemanticLocalOpInput[] = [{ op: { type: "create_block", block: { ...storedBlock(nodeBlock), page: page.id } as JsonRecord, parentId: null } }];
    if (kind === "canvas_card") {
      const child = createBlock(createId("block"), "text", { parent_id: nodeId, order: 1024 });
      ops.push({ op: { type: "create_block", block: { ...storedBlock(child), page: page.id } as JsonRecord, parentId: nodeId } });
    }
    applyOps(ops);
    setSelectedIds(new Set([nodeId]));
    setTool("select");
    if (kind === "canvas_card") setEditingCardId(nodeId);
    else setEditingLabelId(nodeId);
  }, [applyOps, page.id, readOnly, shapeKind]);

  const deleteSelected = useCallback(() => {
    if (readOnly || !selectedIds.size) return;
    const remove = new Set<string>();
    for (const id of selectedIds) {
      if (!tree.by_id[id]) continue;
      remove.add(id);
      for (const desc of descendantsOf(tree, id)) remove.add(desc.id);
    }
    if (!remove.size) return;
    for (const edgeBlock of edgeBlocks) {
      if (edgeBlock.edge && (remove.has(edgeBlock.edge.from) || remove.has(edgeBlock.edge.to))) remove.add(edgeBlock.id);
    }
    applyOps([{ op: { type: "delete_blocks", blockIds: [...remove] } }]);
    setSelectedIds(new Set());
    if (editingCardId && remove.has(editingCardId)) setEditingCardId(null);
    if (editingLabelId && remove.has(editingLabelId)) setEditingLabelId(null);
  }, [applyOps, edgeBlocks, editingCardId, editingLabelId, readOnly, selectedIds, tree]);

  const duplicateSelected = useCallback(() => {
    if (readOnly || !selectedIds.size) return;
    const idMap = new Map<string, string>();
    const toCopyBlocks: Block[] = [];
    for (const rootId of selectedIds) {
      const block = tree.by_id[rootId];
      if (!block || block.kind === "canvas_edge") continue;
      idMap.set(block.id, createId("block"));
      toCopyBlocks.push(block);
      for (const desc of descendantsOf(tree, rootId)) { idMap.set(desc.id, createId("block")); toCopyBlocks.push(desc); }
    }
    if (!toCopyBlocks.length) return;
    const ops: SemanticLocalOpInput[] = [];
    const newRoots: string[] = [];
    for (const orig of toCopyBlocks) {
      const copyId = idMap.get(orig.id)!;
      const parentId = orig.parent_id ? idMap.get(orig.parent_id) ?? null : null;
      if (parentId === null) newRoots.push(copyId);
      const nextFrame = orig.frame ? { ...orig.frame, x: orig.frame.x + 36, y: orig.frame.y + 36 } : undefined;
      const clone = createBlock(copyId, orig.kind, { ...orig, parent_id: parentId, ...(nextFrame ? { frame: nextFrame } : {}) });
      ops.push({ op: { type: "create_block", block: { ...storedBlock(clone), page: page.id } as JsonRecord, parentId } });
    }
    for (const edgeBlock of edgeBlocks) {
      if (!edgeBlock.edge) continue;
      const mappedFrom = idMap.get(edgeBlock.edge.from);
      const mappedTo = idMap.get(edgeBlock.edge.to);
      if (mappedFrom && mappedTo) {
        const clone = createBlock(createId("block"), "canvas_edge", { ...edgeBlock, edge: { ...edgeBlock.edge, from: mappedFrom, to: mappedTo } });
        ops.push({ op: { type: "create_block", block: { ...storedBlock(clone), page: page.id } as JsonRecord, parentId: null } });
      }
    }
    applyOps(ops);
    setSelectedIds(new Set(newRoots));
  }, [applyOps, edgeBlocks, page.id, readOnly, selectedIds, tree]);

  const media = useCanvasMedia({
    page, pages, rootNodes, readOnly, shareToken, platform, stageRef,
    screenToWorld: vp.screenToWorld, applyOps, commitPageOps, setSelectedIds, toast,
  });

  // Break frameOverrides <-> proj/interactions circular reference via a single ref-synced state inside interactions.
  const baseNodeFrames = useMemo(() => {
    const map = new Map<string, CanvasFrame>();
    for (const block of rootNodes) if (block.frame) map.set(block.id, block.frame);
    for (const block of inkBlocks) if (block.frame) map.set(block.id, block.frame);
    return map;
  }, [inkBlocks, rootNodes]);

  const fitAllRef = useRef<() => void>(() => {});
  const presentIndexRef = useRef<number | null>(null);
  const trySpacebarPeekRef = useRef<(selected: ReadonlySet<string>) => void>(() => {});

  const interactions = useCanvasInteractions({
    pageId: page.id, tree, rootNodes, inkBlocks, allNodeFrames: baseNodeFrames, readOnly,
    tool, setTool, selectedIds, setSelectedIds, editingCardId, setEditingCardId,
    editingLabelId, setEditingLabelId, stageRef, suppressStageMouseFocusRef,
    viewportRef: vp.viewportRef, setViewport: vp.setViewport, spacePressed: vp.spacePressed,
    setSpacePressed: vp.setSpacePressed, spaceDraggedRef: vp.spaceDraggedRef,
    touchPointersRef: vp.touchPointersRef, pinchStateRef: vp.pinchStateRef,
    screenToWorld: vp.screenToWorld, startPan: vp.startPan, applyOps, createCanvasNodeAt,
    enterCardEdit, duplicateSelected, deleteSelected, canUndo, canRedo, undo, redo,
    fitAllToView: useCallback(() => fitAllRef.current(), []),
    presentIndexRef,
    trySpacebarPeek: useCallback((sel: ReadonlySet<string>) => trySpacebarPeekRef.current(sel), []),
  });

  const allNodeFrames = useMemo(() => {
    if (!interactions.frameOverrides.size) return baseNodeFrames;
    const map = new Map(baseNodeFrames);
    for (const [id, frame] of interactions.frameOverrides) map.set(id, frame);
    return map;
  }, [baseNodeFrames, interactions.frameOverrides]);

  const proj = useCanvasProjection({
    page, pages, tree, rootNodes, allNodeFrames, readOnly, stageRef, viewportRef: vp.viewportRef,
    clampZoom: clampCanvasZoom, setViewport: vp.setViewport, setSelectedIds, updatePage,
    applyOps, openPeek, closePeek, peekPageId, toast,
  });
  fitAllRef.current = proj.fitAllToView;
  presentIndexRef.current = proj.presentIndex;
  trySpacebarPeekRef.current = proj.trySpacebarPeek;

  const { fitAllToView } = proj;
  useEffect(() => {
    if (vp.fittedPageIdRef.current === page.id) return;
    vp.fittedPageIdRef.current = page.id;
    setSelectedIds(new Set());
    setEditingCardId(null);
    setEditingLabelId(null);
    requestAnimationFrame(() => fitAllToView());
  }, [fitAllToView, page.id, vp.fittedPageIdRef]);

  const startConnectFromId = useCallback((
    _event: ReactPointerEvent<HTMLElement>,
    sourceId: string,
    fromSide: Exclude<CanvasEdgeSide, "auto">,
  ) => {
    if (!readOnly) {
      startCanvasEdgeConnect({
        sourceId, fromSide, frames: proj.mergedFrames, pageId: page.id,
        screenToWorld: vp.screenToWorld, setEdgeDraft: interactions.setEdgeDraft, applyOps, setSelectedIds,
      });
    }
  }, [applyOps, interactions.setEdgeDraft, page.id, proj.mergedFrames, readOnly, vp.screenToWorld]);

  const handleStartConnect = useCallback(
    (event: ReactPointerEvent<HTMLElement>, sourceBlock: Block, fromSide: Exclude<CanvasEdgeSide, "auto">) =>
      startConnectFromId(event, sourceBlock.id, fromSide),
    [startConnectFromId],
  );

  const visibleRootNodes = useMemo(() => {
    if (rootNodes.length <= VIEWPORT_CULL_THRESHOLD) return rootNodes;
    const rect = stageRef.current?.getBoundingClientRect();
    const w = rect?.width || 1440;
    const h = rect?.height || 900;
    const minX = -vp.viewport.panX / vp.viewport.zoom - VIEWPORT_CULL_MARGIN;
    const minY = -vp.viewport.panY / vp.viewport.zoom - VIEWPORT_CULL_MARGIN;
    const maxX = (w - vp.viewport.panX) / vp.viewport.zoom + VIEWPORT_CULL_MARGIN;
    const maxY = (h - vp.viewport.panY) / vp.viewport.zoom + VIEWPORT_CULL_MARGIN;
    return rootNodes.filter((block) => {
      if (selectedIds.has(block.id) || editingCardId === block.id || editingLabelId === block.id) return true;
      const f = allNodeFrames.get(block.id);
      return !f || (f.x + f.w >= minX && f.x <= maxX && f.y + f.h >= minY && f.y <= maxY);
    });
  }, [allNodeFrames, editingCardId, editingLabelId, rootNodes, selectedIds, vp.viewport]);

  const selectedBlocksList = useMemo(
    () => [...selectedIds].map((id) => tree.by_id[id]).filter((b): b is Block => Boolean(b)),
    [selectedIds, tree.by_id],
  );

  const contextAnchor = useMemo(() => {
    if (readOnly || !selectedBlocksList.length || editingCardId || editingLabelId) return null;
    const rect = stageRef.current?.getBoundingClientRect();
    if (!rect || rect.width < 120) return null;
    const framed = selectedBlocksList.filter((b) => allNodeFrames.has(b.id));
    if (!framed.length) return { x: rect.width / 2, y: 18 };
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    for (const b of framed) {
      const f = allNodeFrames.get(b.id)!;
      minX = Math.min(minX, f.x);
      maxX = Math.max(maxX, f.x + f.w);
      minY = Math.min(minY, f.y);
    }
    const localX = vp.viewport.panX + ((minX + maxX) / 2) * vp.viewport.zoom;
    const localY = vp.viewport.panY + minY * vp.viewport.zoom - 46;
    if (localX < -60 || localX > rect.width + 60 || localY < -60 || localY > rect.height) return null;
    return { x: Math.max(160, Math.min(rect.width - 160, localX)), y: Math.max(12, localY) };
  }, [allNodeFrames, editingCardId, editingLabelId, readOnly, selectedBlocksList, vp.viewport]);

  const handleLabelChange = useCallback((blockId: string, next: InlineContent) => {
    if (readOnly) return;
    if (commitPageOps(page.id, [{ textTarget: { field: blockFieldKey(page.id, blockId), content: storedRuns(next) } }])) return;
    const existing = tree.by_id[blockId];
    if (existing) commitWrites([{ type: "set", path: ["pages", page.id, "block_tree", "by_id", blockId], value: { ...existing, content: next } }]);
  }, [commitPageOps, commitWrites, page.id, readOnly, tree.by_id]);

  const toggleSelect = useCallback((id: string, additive: boolean) => {
    setEditingCardId(null);
    setEditingLabelId(null);
    setSelectedIds((prev) => {
      if (!additive) return new Set([id]);
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  return (
    <div
      ref={stageRef}
      tabIndex={0}
      role="region"
      aria-label={page.title || "无限画布"}
      data-page-id={page.id}
      className={[
        "canvas-stage",
        `canvas-stage--bg-${background}`,
        `canvas-stage--tool-${vp.spacePressed ? "hand" : tool}`,
        vp.panning ? "canvas-stage--panning" : "",
      ].filter(Boolean).join(" ")}
      style={vp.backgroundStyle}
      onPointerDown={interactions.handleStagePointerDown}
      onMouseDown={(event) => {
        if (suppressStageMouseFocusRef.current) { event.preventDefault(); suppressStageMouseFocusRef.current = false; }
      }}
      onDragOver={(event: DragEvent<HTMLDivElement>) => {
        if (!readOnly && event.dataTransfer.types.includes("Files")) event.preventDefault();
      }}
      onDrop={(event: DragEvent<HTMLDivElement>) => {
        if (readOnly) return;
        const files = [...event.dataTransfer.files];
        if (files.length) { event.preventDefault(); void media.placeCanvasFiles(files, vp.screenToWorld(event.clientX, event.clientY)); }
      }}
      onPaste={(event) => {
        if (readOnly || editingCardId || editingLabelId) return;
        const files = [...event.clipboardData.files];
        if (files.length) { event.preventDefault(); void media.placeCanvasFiles(files); return; }
        const text = event.clipboardData.getData("text/plain")?.trim();
        if (text && embedFromUrl(text)) { event.preventDefault(); media.addEmbedNode(text); }
      }}
    >
      <div className="canvas-world" style={{ transform: `translate3d(${vp.viewport.panX}px, ${vp.viewport.panY}px, 0) scale(${vp.viewport.zoom})` }}>
        <CanvasEdgeLayer
          pageId={page.id} edges={edgeBlocks} nodeFrames={proj.mergedFrames}
          selectedIds={selectedIds} editingLabelId={editingLabelId} readOnly={readOnly}
          draft={interactions.edgeDraft} presentFocusIds={proj.presentFocusIds}
          onSelectEdge={toggleSelect}
          onStartEditLabel={(edgeId) => { setSelectedIds(new Set([edgeId])); setEditingLabelId(edgeId); }}
          onChangeLabel={handleLabelChange}
          onFinishEditLabel={() => setEditingLabelId(null)}
        />

        {proj.projectedGraph ? (
          <CanvasProjectionLayer
            graph={proj.projectedGraph} selectedIds={selectedIds} readOnly={readOnly} presentFocusIds={proj.presentFocusIds}
            onSelectNode={(node, additive) => toggleSelect(node.id, additive)}
            onDoubleClickNode={(node) => { if (node.pageId) openPeek(node.pageId); }}
            onToggleCollapse={proj.toggleBranchCollapse} onToggleTimeline={proj.toggleBranchTimeline}
            onStartConnect={startConnectFromId} onEditAnnotation={proj.openAnnotationEditor}
          />
        ) : null}

        {visibleRootNodes.map((block) => (
          <CanvasNode
            key={block.id} page={page} block={block} frame={allNodeFrames.get(block.id) ?? block.frame!}
            isSelected={selectedIds.has(block.id)}
            isEditingCard={!readOnly && editingCardId === block.id}
            isEditingLabel={!readOnly && editingLabelId === block.id}
            readOnly={readOnly} shareToken={shareToken}
            readerContext={media.readerContext} mediaActions={media.mediaActions}
            upload={media.uploads[block.id]} progress={media.uploadProgress[block.id]}
            presentState={proj.presentFocusIds ? (proj.presentFocusIds.has(block.id) ? "focused" : "dimmed") : undefined}
            onPointerDownNode={interactions.handlePointerDownNode}
            onDoubleClickNode={(b) => {
              if (readOnly) return;
              if (b.kind === "canvas_card") enterCardEdit(b);
              else if (b.kind === "canvas_group" || b.kind === "canvas_shape") setEditingLabelId(b.id);
            }}
            onStartResize={interactions.handleStartResize} onStartConnect={handleStartConnect}
            onExitCardEdit={() => setEditingCardId(null)} onChangeLabel={handleLabelChange}
            onFinishLabelEdit={() => setEditingLabelId(null)} onPreviewImage={media.setPreviewImage}
            onJumpToExcerpt={proj.jumpToExcerpt}
          />
        ))}

        <CanvasInkNodes
          inkBlocks={inkBlocks} interactive={!readOnly && tool === "select" && !vp.spacePressed}
          selectedIds={selectedIds} frameOverrides={interactions.frameOverrides}
          hiddenStrokesByBlock={interactions.hiddenStrokes}
          onSelectBlock={toggleSelect}
        />
      </div>

      <CanvasLiveInkOverlay
        active={!readOnly && tool === "pen" && !editingCardId && !editingLabelId}
        panX={vp.viewport.panX} panY={vp.viewport.panY} zoom={vp.viewport.zoom}
        penColor={penColor} penWidth={penWidth}
        screenToWorld={vp.screenToWorld} onCommitStroke={interactions.handleCommitInkStroke}
      />

      {!rootNodes.length && !inkBlocks.length && !proj.projectedGraph && !readOnly ? (
        <div className="canvas-empty-hint">
          <span className="canvas-empty-hint__title">空白画布</span>
          <span className="canvas-empty-hint__tips"><kbd>C</kbd> 卡片 · <kbd>S</kbd> 形状 · <kbd>P</kbd> 手写 · 或直接拖入图片</span>
          <button
            type="button" className="canvas-empty-hint__action"
            onPointerDown={(e) => { vp.spaceDraggedRef.current = false; if (e.pointerType !== "touch") e.stopPropagation(); }}
            onClick={() => { if (!vp.spaceDraggedRef.current) proj.setPickerOpen(true); }}
          >
            <GitBranch size={13} />投影已有页面树或数据库
          </button>
        </div>
      ) : null}

      {interactions.marqueeRect ? <div className="canvas-marquee" style={interactions.marqueeRect} aria-hidden="true" /> : null}
      {editingCardId ? <CanvasEditBar onDone={() => setEditingCardId(null)} /> : null}

      {proj.presentIndex === null && contextAnchor && selectedBlocksList.length ? (
        <CanvasContextBar
          anchorScreenX={contextAnchor.x} anchorScreenY={contextAnchor.y} selectedBlocks={selectedBlocksList}
          onJumpToExcerpt={selectedBlocksList.length === 1 && selectedBlocksList[0].excerpt ? () => proj.jumpToExcerpt(selectedBlocksList[0].excerpt!) : undefined}
          onEditSelected={() => {
            const first = selectedBlocksList[0];
            if (!first) return;
            if (first.kind === "canvas_card") enterCardEdit(first);
            else if (first.kind === "canvas_group" || first.kind === "canvas_shape" || first.kind === "canvas_edge") setEditingLabelId(first.id);
          }}
          onSetColor={(color) => applyOps(selectedBlocksList.map((b) => ({ op: { type: "set_block_fields", blockId: b.id, patch: { color } } })))}
          onSetEdgeProps={(patch) => {
            const edgeBlock = selectedBlocksList[0];
            if (edgeBlock?.kind !== "canvas_edge" || !edgeBlock.edge) return;
            applyOps([{ op: { type: "set_block_fields", blockId: edgeBlock.id, patch: { edge: { ...edgeBlock.edge, ...patch } as unknown as JsonRecord } } }]);
          }}
          onReorderZ={(dir) => {
            const allZ = [...allNodeFrames.values()].map((f) => f.z ?? 10);
            const targetZ = dir === "front" ? Math.max(10, ...allZ) + 1 : Math.min(-10, ...allZ) - 1;
            applyOps(selectedBlocksList.filter((b) => b.frame).map((b) => ({ op: { type: "set_block_fields", blockId: b.id, patch: { frame: { z: targetZ } } } })));
          }}
          onDuplicate={duplicateSelected} onDelete={deleteSelected}
        />
      ) : null}

      <CanvasProjectionOverlays
        page={page} pages={pages} proj={proj} selectedIds={selectedIds}
        hasBlockSelection={selectedBlocksList.length > 0} readOnly={readOnly}
        stageRef={stageRef} viewport={vp.viewport} onOpenPeek={openPeek} onOpenPage={selectPage}
      />

      {proj.presentIndex === null ? (
        <CanvasHud
          zoom={vp.viewport.zoom} background={background} readOnly={readOnly}
          canPresent={proj.presentSteps.length > 0} onStartPresent={proj.startPresent}
          onZoomStep={vp.zoomStep} onResetZoom={vp.resetZoom} onFitView={proj.fitAllToView}
          onChangeBackground={(next) => updatePage(page.id, { canvas: { ...page.canvas, background: next } })}
        />
      ) : null}

      {proj.presentIndex === null && !readOnly ? (
        <CanvasDock
          tool={tool} shapeKind={shapeKind} penColor={penColor} penWidth={penWidth}
          hasProjection={Boolean(proj.projectedGraph)} projectionPickerOpen={proj.pickerOpen}
          onToggleProjectionPicker={() => proj.setPickerOpen((o) => !o)}
          onSelectTool={setTool} onSelectShapeKind={setShapeKind} onSetPenColor={setPenColor} onSetPenWidth={setPenWidth}
          onPickMedia={media.pickMedia} onOpenEmbedDialog={() => media.setEmbedDialogOpen(true)}
        />
      ) : null}

      <input
        ref={media.filePickerRef} type="file" multiple hidden
        onChange={(event) => {
          const files = [...(event.currentTarget.files ?? [])];
          event.currentTarget.value = "";
          if (files.length) void media.placeCanvasFiles(files);
        }}
      />

      {media.embedDialogOpen ? (
        <form className="canvas-embed-dialog" onPointerDown={(e) => e.stopPropagation()} onSubmit={(e) => { e.preventDefault(); media.addEmbedNode(media.embedUrlInput); }}>
          <span className="canvas-embed-dialog__title">嵌入 YouTube 视频或 X 帖文</span>
          <input type="url" className="canvas-embed-dialog__input" placeholder="https://www.youtube.com/watch?v=... 或 https://x.com/..." value={media.embedUrlInput} onChange={(e) => media.setEmbedUrlInput(e.target.value)} autoFocus />
          <div className="canvas-embed-dialog__actions">
            <button type="button" className="btn" onClick={() => media.setEmbedDialogOpen(false)}>取消</button>
            <button type="submit" className="btn btn--primary">添加到画布</button>
          </div>
        </form>
      ) : null}

      {media.previewImage ? (
        <ImageViewer
          file={media.previewImage} actions={media.mediaActions}
          onDownload={() => {
            const url = media.mediaActions.fileStreamUrl?.(media.previewImage!, { download: true });
            if (url) void downloadHrefFile(url, downloadFileName(media.previewImage!), shareToken ? undefined : { scope: media.previewImage!.space, path: media.previewImage!.path }).catch(() => undefined);
          }}
          onClose={() => media.setPreviewImage(null)}
        />
      ) : null}

      {media.previewFile ? (
        <FilePreviewModal
          file={media.previewFile} streamUrl={media.mediaActions.fileStreamUrl?.(media.previewFile) ?? ""}
          downloadUrl={media.mediaActions.fileStreamUrl?.(media.previewFile, { download: true }) ?? undefined}
          readBlob={platform ? () => platform.files.read(media.previewFile!.path, { spaceId: media.previewFile!.space }) : undefined}
          onClose={() => media.setPreviewFile(null)}
        />
      ) : null}
    </div>
  );
}
