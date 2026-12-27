import { useMemo } from "react";
import { resolveEdgeAnchor, type CanvasPoint } from "../../core/canvas";
import { inlinePlainText } from "../../core/inline-content";
import type { Block, CanvasFrame, InlineContent } from "../../core/types";
import { NAME_GRAMMAR, RichField } from "../editor/RichField";

export interface EdgeDraftPreview {
  fromPoint: CanvasPoint;
  toPoint: CanvasPoint;
}

export function CanvasEdgeLayer({
  pageId,
  edges,
  nodeFrames,
  selectedIds,
  editingLabelId,
  readOnly,
  draft,
  presentFocusIds,
  onSelectEdge,
  onStartEditLabel,
  onChangeLabel,
  onFinishEditLabel,
}: {
  pageId: string;
  edges: readonly Block[];
  nodeFrames: ReadonlyMap<string, CanvasFrame>;
  selectedIds: ReadonlySet<string>;
  editingLabelId: string | null;
  readOnly: boolean;
  draft: EdgeDraftPreview | null;
  presentFocusIds?: ReadonlySet<string> | null;
  onSelectEdge(edgeId: string, additive: boolean): void;
  onStartEditLabel(edgeId: string): void;
  onChangeLabel(edgeId: string, next: InlineContent): void;
  onFinishEditLabel(): void;
}) {
  const resolved = useMemo(() => {
    const out: Array<{
      block: Block;
      arrow: "end" | "both" | "none";
      style: "solid" | "dashed";
      geometry: ReturnType<typeof resolveEdgeAnchor>;
    }> = [];
    for (const block of edges) {
      const edge = block.edge;
      if (!edge) continue;
      const fromFrame = nodeFrames.get(edge.from);
      const toFrame = nodeFrames.get(edge.to);
      if (!fromFrame || !toFrame) continue;
      out.push({
        block,
        arrow: edge.arrow ?? "end",
        style: edge.style ?? "solid",
        geometry: resolveEdgeAnchor(fromFrame, toFrame, edge.from_side, edge.to_side),
      });
    }
    return out;
  }, [edges, nodeFrames]);

  return (
    <>
      <svg className="canvas-edges-svg" aria-hidden="true">
        <defs>
          <marker id={`canvas-arrow-end-${pageId}`} viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">
            <path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="context-stroke" />
          </marker>
          <marker id={`canvas-arrow-start-${pageId}`} viewBox="0 0 10 10" refX="2" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto">
            <path d="M 9 1.5 L 1 5 L 9 8.5 z" fill="context-stroke" />
          </marker>
        </defs>
        {resolved.map(({ block, arrow, style, geometry }) => {
          const isSelected = selectedIds.has(block.id);
          const edgeFocused = Boolean(
            presentFocusIds && (
              presentFocusIds.has(block.id) ||
              (block.edge && presentFocusIds.has(block.edge.from) && presentFocusIds.has(block.edge.to))
            ),
          );
          const edgeDimmed = Boolean(presentFocusIds && !edgeFocused);
          const markerEnd = arrow === "end" || arrow === "both" ? `url(#canvas-arrow-end-${pageId})` : undefined;
          const markerStart = arrow === "both" ? `url(#canvas-arrow-start-${pageId})` : undefined;
          return (
            <g
              key={block.id}
              data-canvas-edge-id={block.id}
              className={[
                "canvas-edge",
                style === "dashed" ? "canvas-edge--dashed" : "",
                isSelected ? "is-selected" : "",
                edgeFocused ? "is-present-focus" : "",
                edgeDimmed ? "is-present-dimmed" : "",
              ].filter(Boolean).join(" ")}
            >
              <path
                className="canvas-edge__hit"
                d={geometry.path}
                onPointerDown={(event) => {
                  event.stopPropagation();
                  onSelectEdge(block.id, event.shiftKey || event.metaKey || event.ctrlKey);
                }}
                onDoubleClick={(event) => {
                  event.stopPropagation();
                  if (!readOnly) onStartEditLabel(block.id);
                }}
              />
              <path
                className="canvas-edge__path"
                d={geometry.path}
                markerEnd={markerEnd}
                markerStart={markerStart}
              />
            </g>
          );
        })}
        {draft ? (
          <path
            className="canvas-edge__preview"
            d={`M ${draft.fromPoint.x} ${draft.fromPoint.y} L ${draft.toPoint.x} ${draft.toPoint.y}`}
            markerEnd={`url(#canvas-arrow-end-${pageId})`}
          />
        ) : null}
      </svg>

      <div className="canvas-edge__labels">
        {resolved.map(({ block, geometry }) => {
          const text = inlinePlainText(block.content).trim();
          const isSelected = selectedIds.has(block.id);
          const isEditing = !readOnly && editingLabelId === block.id;
          const labelDimmed = Boolean(
            presentFocusIds &&
            !presentFocusIds.has(block.id) &&
            !(block.edge && presentFocusIds.has(block.edge.from) && presentFocusIds.has(block.edge.to)),
          );
          if (!text && !isEditing) return null;
          return (
            <div
              key={`lbl-${block.id}`}
              className={`canvas-edge__label ${isSelected ? "is-selected" : ""} ${labelDimmed ? "is-present-dimmed" : ""}`}
              style={{ left: `${geometry.mid.x}px`, top: `${geometry.mid.y}px` }}
              onPointerDown={(event) => {
                event.stopPropagation();
                onSelectEdge(block.id, event.shiftKey || event.metaKey || event.ctrlKey);
              }}
              onDoubleClick={(event) => {
                event.stopPropagation();
                if (!readOnly) onStartEditLabel(block.id);
              }}
            >
              {isEditing ? (
                <RichField
                  grammar={NAME_GRAMMAR}
                  content={block.content}
                  className="canvas-edge__label-field"
                  label="连线标签"
                  placeholder="标签"
                  focusOnMount="end"
                  onChange={(next) => onChangeLabel(block.id, next)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === "Escape") {
                      event.preventDefault();
                      event.stopPropagation();
                      onFinishEditLabel();
                    }
                  }}
                  onBlur={onFinishEditLabel}
                />
              ) : (
                <span>{text}</span>
              )}
            </div>
          );
        })}
      </div>
    </>
  );
}
