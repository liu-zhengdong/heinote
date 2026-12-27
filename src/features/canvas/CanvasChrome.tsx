import {
  ArrowDownToLine,
  ArrowUpRight,
  ArrowUpToLine,
  Ban,
  Check,
  ChevronDown,
  ChevronRight,
  Circle,
  Clock,
  Copy,
  Diamond,
  Eraser,
  ExternalLink,
  Eye,
  Frame,
  GitBranch,
  Grid3x3,
  Grip,
  Hand,
  Image as ImageIcon,
  Link2,
  Lock,
  Maximize2,
  MessageSquarePlus,
  Minus,
  MousePointer2,
  Paperclip,
  Pencil,
  PenTool,
  Play,
  Plus,
  Shapes,
  Square,
  SquarePen,
  StickyNote,
  Trash2,
} from "lucide-react";
import { useState } from "react";
import { CONTENT_COLORS } from "../../../schema";
import type { ProjectedNode } from "../../core/canvas-projection";
import type { Block, CanvasBackground, CanvasEdgeArrow, CanvasEdgeStyle, CanvasShapeKind, ContentColor } from "../../core/types";

export type CanvasTool =
  | "select"
  | "hand"
  | "card"
  | "shape"
  | "group"
  | "connect"
  | "pen"
  | "eraser";

export const CANVAS_PALETTE: Array<{ id: ContentColor | ""; label: string; bg: string }> = [
  { id: "", label: "默认", bg: "var(--paper)" },
  ...CONTENT_COLORS
    .filter((color): color is Extract<ContentColor, `${string}_background`> => color.endsWith("_background"))
    .map((color) => {
      const base = color.replace(/_background$/, "");
      return { id: color, label: base, bg: `var(--bg-${base})` };
    }),
];

export const PEN_COLORS = ["#111110", "#2383e2", "#eb5757", "#0f7b6c", "#d9730d", "#9065b0"] as const;
export const PEN_WIDTHS = [2, 3.5, 6] as const;

export function CanvasDock({
  tool,
  shapeKind,
  penColor,
  penWidth,
  onSelectTool,
  onSelectShapeKind,
  onSetPenColor,
  onSetPenWidth,
  onPickMedia,
  onOpenEmbedDialog,
  hasProjection,
  projectionPickerOpen,
  onToggleProjectionPicker,
}: {
  tool: CanvasTool;
  shapeKind: CanvasShapeKind;
  penColor: string;
  penWidth: number;
  onSelectTool(tool: CanvasTool): void;
  onSelectShapeKind(kind: CanvasShapeKind): void;
  onSetPenColor(color: string): void;
  onSetPenWidth(width: number): void;
  onPickMedia(accept: "image" | "file"): void;
  onOpenEmbedDialog(): void;
  hasProjection?: boolean;
  projectionPickerOpen?: boolean;
  onToggleProjectionPicker?(): void;
}) {
  const [openMenu, setOpenMenu] = useState<"media" | "shape" | "pen" | null>(null);

  return (
    <nav className="canvas-dock" aria-label="画布工具栏" onPointerDown={(e) => e.stopPropagation()}>
      <button
        type="button"
        className={`canvas-dock__btn ${tool === "select" ? "is-active" : ""}`}
        aria-label="选择 (V)"
        title="选择 (V)"
        onClick={() => { setOpenMenu(null); onSelectTool("select"); }}
      >
        <MousePointer2 size={16} />
      </button>
      <button
        type="button"
        className={`canvas-dock__btn ${tool === "hand" ? "is-active" : ""}`}
        aria-label="抓手平移 (H)"
        title="抓手平移 (H)"
        onClick={() => { setOpenMenu(null); onSelectTool("hand"); }}
      >
        <Hand size={16} />
      </button>

      <span className="canvas-dock__sep" aria-hidden="true" />

      <button
        type="button"
        className={`canvas-dock__btn ${tool === "card" ? "is-active" : ""}`}
        aria-label="新建卡片 (C)"
        title="新建卡片 (C)"
        onClick={() => { setOpenMenu(null); onSelectTool("card"); }}
      >
        <SquarePen size={16} />
      </button>

      <div style={{ position: "relative" }}>
        <button
          type="button"
          className={`canvas-dock__btn ${openMenu === "media" ? "is-active" : ""}`}
          aria-label="添加媒体"
          title="添加图片、文件或网页嵌入"
          onClick={() => setOpenMenu((m) => (m === "media" ? null : "media"))}
        >
          <ImageIcon size={16} />
        </button>
        {openMenu === "media" ? (
          <div className="canvas-dock__pop" role="menu">
            <button type="button" className="canvas-dock__pop-item" onClick={() => { setOpenMenu(null); onPickMedia("image"); }}>
              <ImageIcon size={14} />上传图片
            </button>
            <button type="button" className="canvas-dock__pop-item" onClick={() => { setOpenMenu(null); onPickMedia("file"); }}>
              <Paperclip size={14} />上传附件
            </button>
            <button type="button" className="canvas-dock__pop-item" onClick={() => { setOpenMenu(null); onOpenEmbedDialog(); }}>
              <Link2 size={14} />嵌入 YouTube / X
            </button>
          </div>
        ) : null}
      </div>

      <div style={{ position: "relative" }}>
        <button
          type="button"
          className={`canvas-dock__btn ${tool === "shape" || openMenu === "shape" ? "is-active" : ""}`}
          aria-label="添加形状 (S)"
          title="添加形状 (S)"
          onClick={() => {
            onSelectTool("shape");
            setOpenMenu((m) => (m === "shape" ? null : "shape"));
          }}
        >
          <Shapes size={16} />
        </button>
        {openMenu === "shape" ? (
          <div className="canvas-dock__pop" role="menu">
            <button type="button" className={`canvas-dock__pop-item ${shapeKind === "rect" ? "is-active" : ""}`} onClick={() => { onSelectShapeKind("rect"); onSelectTool("shape"); setOpenMenu(null); }}>
              <Square size={14} />矩形
            </button>
            <button type="button" className={`canvas-dock__pop-item ${shapeKind === "ellipse" ? "is-active" : ""}`} onClick={() => { onSelectShapeKind("ellipse"); onSelectTool("shape"); setOpenMenu(null); }}>
              <Circle size={14} />椭圆
            </button>
            <button type="button" className={`canvas-dock__pop-item ${shapeKind === "diamond" ? "is-active" : ""}`} onClick={() => { onSelectShapeKind("diamond"); onSelectTool("shape"); setOpenMenu(null); }}>
              <Diamond size={14} />菱形
            </button>
            <button type="button" className={`canvas-dock__pop-item ${shapeKind === "sticky" ? "is-active" : ""}`} onClick={() => { onSelectShapeKind("sticky"); onSelectTool("shape"); setOpenMenu(null); }}>
              <StickyNote size={14} />便签
            </button>
          </div>
        ) : null}
      </div>

      <button
        type="button"
        className={`canvas-dock__btn ${tool === "group" ? "is-active" : ""}`}
        aria-label="分组框 (G)"
        title="分组框 (G)"
        onClick={() => { setOpenMenu(null); onSelectTool("group"); }}
      >
        <Frame size={16} />
      </button>

      <button
        type="button"
        className={`canvas-dock__btn ${tool === "connect" ? "is-active" : ""}`}
        aria-label="连线 (L)"
        title="连线 (L)"
        onClick={() => { setOpenMenu(null); onSelectTool("connect"); }}
      >
        <ArrowUpRight size={16} />
      </button>

      <span className="canvas-dock__sep" aria-hidden="true" />

      <div style={{ position: "relative" }}>
        <button
          type="button"
          className={`canvas-dock__btn ${tool === "pen" ? "is-active" : ""}`}
          aria-label="画笔 (P)"
          title="画笔 (P)"
          onClick={() => {
            if (tool === "pen") setOpenMenu((m) => (m === "pen" ? null : "pen"));
            else {
              onSelectTool("pen");
              setOpenMenu("pen");
            }
          }}
        >
          <PenTool size={16} />
        </button>
        {openMenu === "pen" ? (
          <div className="canvas-dock__pop">
            <div className="canvas-dock__pen-row" aria-label="画笔颜色">
              {PEN_COLORS.map((color) => (
                <button
                  key={color}
                  type="button"
                  className={`canvas-dock__pen-swatch ${penColor === color ? "is-active" : ""}`}
                  style={{ background: color }}
                  aria-label={`画笔颜色 ${color}`}
                  onClick={() => onSetPenColor(color)}
                />
              ))}
            </div>
            <div className="canvas-dock__pen-row" aria-label="线宽">
              {PEN_WIDTHS.map((w) => (
                <button
                  key={w}
                  type="button"
                  className={`canvas-hud__btn ${penWidth === w ? "is-active" : ""}`}
                  onClick={() => { onSetPenWidth(w); setOpenMenu(null); }}
                >
                  {w}px
                </button>
              ))}
            </div>
          </div>
        ) : null}
      </div>

      <button
        type="button"
        className={`canvas-dock__btn ${tool === "eraser" ? "is-active" : ""}`}
        aria-label="橡皮擦 (E)"
        title="橡皮擦 (E)"
        onClick={() => { setOpenMenu(null); onSelectTool("eraser"); }}
      >
        <Eraser size={16} />
      </button>

      {onToggleProjectionPicker ? (
        <>
          <span className="canvas-dock__sep" aria-hidden="true" />
          <button
            type="button"
            className={`canvas-dock__btn ${hasProjection || projectionPickerOpen ? "is-active" : ""}`}
            aria-label="活导图投影"
            title={hasProjection ? "切换或管理活导图投影" : "将页面树或数据库投影为活导图"}
            onClick={() => { setOpenMenu(null); onToggleProjectionPicker(); }}
          >
            <GitBranch size={16} />
          </button>
        </>
      ) : null}
    </nav>
  );
}

export function CanvasHud({
  zoom,
  background,
  readOnly,
  canPresent,
  onStartPresent,
  onZoomStep,
  onResetZoom,
  onFitView,
  onChangeBackground,
}: {
  zoom: number;
  background: CanvasBackground;
  readOnly: boolean;
  canPresent?: boolean;
  onStartPresent?(): void;
  onZoomStep(deltaFactor: number): void;
  onResetZoom(): void;
  onFitView(): void;
  onChangeBackground(next: CanvasBackground): void;
}) {
  return (
    <div className="canvas-hud" onPointerDown={(e) => e.stopPropagation()}>
      {readOnly ? (
        <>
          <span className="canvas-hud__badge"><Lock size={12} />只读视图</span>
          <span className="canvas-dock__sep" aria-hidden="true" />
        </>
      ) : null}
      <button type="button" className="canvas-hud__btn" aria-label="缩小" title="缩小 (-)" onClick={() => onZoomStep(1 / 1.2)}>
        <Minus size={14} />
      </button>
      <button type="button" className="canvas-hud__btn" aria-label="重置缩放 100%" title="重置缩放 100%" onClick={onResetZoom}>
        {Math.round(zoom * 100)}%
      </button>
      <button type="button" className="canvas-hud__btn" aria-label="放大" title="放大 (+)" onClick={() => onZoomStep(1.2)}>
        <Plus size={14} />
      </button>
      <button type="button" className="canvas-hud__btn" aria-label="适应屏幕 (0)" title="适应屏幕 (0)" onClick={onFitView}>
        <Maximize2 size={13} />
      </button>
      {!readOnly ? (
        <span className="canvas-hud__bg-group">
          <span className="canvas-dock__sep" aria-hidden="true" />
          <button
            type="button"
            className={`canvas-hud__btn ${background === "dot" ? "is-active" : ""}`}
            aria-label="点阵背景"
            title="点阵背景"
            onClick={() => onChangeBackground("dot")}
          >
            <Grip size={13} />
          </button>
          <button
            type="button"
            className={`canvas-hud__btn ${background === "grid" ? "is-active" : ""}`}
            aria-label="网格背景"
            title="网格背景"
            onClick={() => onChangeBackground("grid")}
          >
            <Grid3x3 size={13} />
          </button>
          <button
            type="button"
            className={`canvas-hud__btn ${background === "blank" ? "is-active" : ""}`}
            aria-label="纯白背景"
            title="纯白背景"
            onClick={() => onChangeBackground("blank")}
          >
            <Ban size={13} />
          </button>
        </span>
      ) : null}
      {canPresent && onStartPresent ? (
        <>
          <span className="canvas-dock__sep" aria-hidden="true" />
          <button
            type="button"
            className="canvas-hud__btn canvas-hud__btn--present"
            aria-label="分步聚焦演示"
            title="分步聚焦演示"
            onClick={onStartPresent}
          >
            <Play size={12} />
            <span>演示</span>
          </button>
        </>
      ) : null}
    </div>
  );
}

export function CanvasEditBar({ onDone }: { onDone(): void }) {
  return (
    <div className="canvas-edit-bar" role="status" onPointerDown={(e) => e.stopPropagation()}>
      <span>正在编辑卡片 · 按 Esc 返回画布</span>
      <button type="button" className="canvas-edit-bar__done" onClick={onDone}>
        <Check size={13} />完成
      </button>
    </div>
  );
}

export function CanvasContextBar({
  anchorScreenX,
  anchorScreenY,
  selectedBlocks,
  onEditSelected,
  onSetColor,
  onSetEdgeProps,
  onReorderZ,
  onDuplicate,
  onDelete,
  onJumpToExcerpt,
}: {
  anchorScreenX: number;
  anchorScreenY: number;
  selectedBlocks: readonly Block[];
  onEditSelected(): void;
  onSetColor(color: ContentColor | null): void;
  onSetEdgeProps(patch: { arrow?: CanvasEdgeArrow; style?: CanvasEdgeStyle }): void;
  onReorderZ(dir: "front" | "back"): void;
  onDuplicate(): void;
  onDelete(): void;
  onJumpToExcerpt?(): void;
}) {
  if (!selectedBlocks.length) return null;
  const single = selectedBlocks.length === 1 ? selectedBlocks[0] : null;
  const isEdge = single?.kind === "canvas_edge";
  const supportsColor = selectedBlocks.some((b) =>
    b.kind === "canvas_card" || b.kind === "canvas_group" || b.kind === "canvas_shape" || b.kind === "file" || b.kind === "embed",
  );
  const canEdit = Boolean(
    single && (single.kind === "canvas_card" || single.kind === "canvas_group" || single.kind === "canvas_shape" || single.kind === "canvas_edge"),
  );

  const clampedX = Math.max(160, anchorScreenX);
  const clampedY = Math.max(12, anchorScreenY);

  return (
    <div
      className="canvas-context-bar"
      style={{ left: `${clampedX}px`, top: `${clampedY}px` }}
      role="toolbar"
      aria-label="选中元素操作栏"
      onPointerDown={(event) => event.stopPropagation()}
    >
      {single?.kind === "canvas_card" && single.excerpt && onJumpToExcerpt ? (
        <button type="button" className="canvas-context-bar__btn is-active" onClick={onJumpToExcerpt}>
          <ArrowUpRight size={13} />看原文
        </button>
      ) : null}

      {canEdit ? (
        <button type="button" className="canvas-context-bar__btn" onClick={onEditSelected}>
          <Pencil size={13} />{single?.kind === "canvas_edge" ? "改标签" : "编辑"}
        </button>
      ) : null}

      {isEdge && single?.edge ? (
        <>
          <button
            type="button"
            className={`canvas-context-bar__btn ${(single.edge.arrow ?? "end") === "end" ? "is-active" : ""}`}
            onClick={() => onSetEdgeProps({ arrow: "end" })}
          >
            单向
          </button>
          <button
            type="button"
            className={`canvas-context-bar__btn ${single.edge.arrow === "both" ? "is-active" : ""}`}
            onClick={() => onSetEdgeProps({ arrow: "both" })}
          >
            双向
          </button>
          <button
            type="button"
            className={`canvas-context-bar__btn ${single.edge.arrow === "none" ? "is-active" : ""}`}
            onClick={() => onSetEdgeProps({ arrow: "none" })}
          >
            无箭头
          </button>
          <button
            type="button"
            className={`canvas-context-bar__btn ${single.edge.style === "dashed" ? "is-active" : ""}`}
            onClick={() => onSetEdgeProps({ style: single.edge?.style === "dashed" ? "solid" : "dashed" })}
          >
            虚线
          </button>
        </>
      ) : null}

      {supportsColor ? (
        <div className="canvas-context-bar__swatches" aria-label="配色">
          {CANVAS_PALETTE.slice(0, 6).map((swatch) => (
            <button
              key={swatch.id || "default"}
              type="button"
              className={`canvas-context-bar__swatch ${(single?.color ?? "") === swatch.id ? "is-active" : ""}`}
              style={{ background: swatch.bg }}
              aria-label={`配色 ${swatch.label}`}
              onClick={() => onSetColor(swatch.id || null)}
            />
          ))}
        </div>
      ) : null}

      {!isEdge ? (
        <>
          <button type="button" className="canvas-context-bar__btn" title="置于顶层" onClick={() => onReorderZ("front")}>
            <ArrowUpToLine size={13} />
          </button>
          <button type="button" className="canvas-context-bar__btn" title="置于底层" onClick={() => onReorderZ("back")}>
            <ArrowDownToLine size={13} />
          </button>
        </>
      ) : null}

      <button type="button" className="canvas-context-bar__btn" title="复制副本 (⌘D)" onClick={onDuplicate}>
        <Copy size={13} />
      </button>
      <button type="button" className="canvas-context-bar__btn is-danger" title="删除 (Delete)" onClick={onDelete}>
        <Trash2 size={13} />
      </button>
    </div>
  );
}

export function CanvasProjContextBar({
  anchorScreenX,
  anchorScreenY,
  node,
  readOnly,
  isTimelineLeaf,
  onPeek,
  onOpenPage,
  onToggleCollapse,
  onToggleTimeline,
  onEditAnnotation,
}: {
  anchorScreenX: number;
  anchorScreenY: number;
  node: ProjectedNode;
  readOnly: boolean;
  isTimelineLeaf: boolean;
  onPeek(): void;
  onOpenPage(): void;
  onToggleCollapse?(): void;
  onToggleTimeline?(): void;
  onEditAnnotation?(): void;
}) {
  const clampedX = Math.max(160, anchorScreenX);
  const clampedY = Math.max(12, anchorScreenY);

  return (
    <div
      className="canvas-context-bar"
      style={{ left: `${clampedX}px`, top: `${clampedY}px` }}
      role="toolbar"
      aria-label="活投影节点操作"
      onPointerDown={(event) => event.stopPropagation()}
    >
      {node.pageId ? (
        <>
          <button type="button" className="canvas-context-bar__btn is-active" onClick={onPeek}>
            <Eye size={13} />快览
            <kbd className="canvas-context-bar__kbd">Space</kbd>
          </button>
          <button type="button" className="canvas-context-bar__btn" title="整页打开" onClick={onOpenPage}>
            <ExternalLink size={13} />打开
          </button>
        </>
      ) : null}
      {node.role === "branch" && (node.childCount ?? 0) > 0 && onToggleCollapse ? (
        <button type="button" className="canvas-context-bar__btn" onClick={onToggleCollapse}>
          {node.collapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
          {node.collapsed ? "展开" : "收起"}
        </button>
      ) : null}
      {node.role === "branch" && node.canTimeline && !node.collapsed && !readOnly && onToggleTimeline ? (
        <button type="button" className="canvas-context-bar__btn" onClick={onToggleTimeline}>
          {node.timeline ? <GitBranch size={13} /> : <Clock size={13} />}
          {node.timeline ? "切导图" : "时间线"}
        </button>
      ) : null}
      {isTimelineLeaf && !readOnly && onEditAnnotation ? (
        <button type="button" className="canvas-context-bar__btn" onClick={onEditAnnotation}>
          <MessageSquarePlus size={13} />决策备注
        </button>
      ) : null}
    </div>
  );
}
