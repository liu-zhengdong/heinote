import {
  ChevronDown,
  ChevronRight,
  Clock,
  Database,
  FileText,
  GitBranch,
  LayoutGrid,
  Presentation,
} from "lucide-react";
import type { PointerEvent as ReactPointerEvent } from "react";
import type { ProjectedGraph, ProjectedNode } from "../../core/canvas-projection";
import type { CanvasEdgeSide, ColorName, NotePage } from "../../core/types";

const CONNECT_SIDES: readonly Exclude<CanvasEdgeSide, "auto">[] = ["top", "right", "bottom", "left"];

function PageKindIcon({ kind }: { kind?: NotePage["kind"] }) {
  switch (kind) {
    case "database": return <Database size={13} />;
    case "canvas": return <LayoutGrid size={13} />;
    case "slides": return <Presentation size={13} />;
    default: return <FileText size={13} />;
  }
}

function pillClass(color?: ColorName): string {
  return color ? `canvas-proj-pill canvas-proj-pill--${color}` : "canvas-proj-pill";
}

function dotClass(color?: ColorName): string {
  return color ? `canvas-proj-dot canvas-proj-dot--${color}` : "canvas-proj-dot";
}

export function CanvasProjectionLayer({
  graph,
  selectedIds,
  readOnly,
  presentFocusIds,
  onSelectNode,
  onDoubleClickNode,
  onToggleCollapse,
  onToggleTimeline,
  onStartConnect,
  onEditAnnotation,
}: {
  graph: ProjectedGraph;
  selectedIds: ReadonlySet<string>;
  readOnly: boolean;
  presentFocusIds: ReadonlySet<string> | null;
  onSelectNode(node: ProjectedNode, additive: boolean): void;
  onDoubleClickNode(node: ProjectedNode): void;
  onToggleCollapse(branchPageId: string): void;
  onToggleTimeline(branchPageId: string): void;
  onStartConnect(event: ReactPointerEvent<HTMLElement>, nodeId: string, side: Exclude<CanvasEdgeSide, "auto">): void;
  onEditAnnotation(leafPageId: string): void;
}) {
  return (
    <>
      {/* Vertical timeline tracks */}
      {graph.tracks.map((track) => {
        const trackDim = Boolean(
          presentFocusIds && !track.dots.some((d) => presentFocusIds.has(d.nodeId)),
        );
        return (
          <div key={track.id} className={`canvas-tl ${trackDim ? "is-dimmed" : ""}`} aria-hidden="true">
            <div
              className="canvas-tl__spine"
              style={{ left: `${track.x}px`, top: `${track.y}px`, height: `${track.height}px` }}
            />
            {track.dots.map((dot) => {
              const dotDim = Boolean(presentFocusIds && !presentFocusIds.has(dot.nodeId));
              return (
                <div key={dot.id} className={dotDim ? "is-dimmed" : ""}>
                  <span className="canvas-tl__dot" style={{ left: `${track.x}px`, top: `${dot.y}px` }} />
                  {dot.dateLabel ? (
                    <span className="canvas-tl__date" style={{ left: `${track.x}px`, top: `${dot.y}px` }}>
                      {dot.dateLabel}
                    </span>
                  ) : null}
                </div>
              );
            })}
          </div>
        );
      })}

      {/* Mindmap structural Bezier curves */}
      <svg className="canvas-proj-edges" aria-hidden="true">
        {graph.edges.map((edge) => {
          const isFocused = Boolean(presentFocusIds && presentFocusIds.has(edge.fromId) && presentFocusIds.has(edge.toId));
          const isDimmed = Boolean(presentFocusIds && !isFocused);
          return (
            <path
              key={edge.id}
              d={edge.path}
              className={`canvas-proj-edge ${isFocused ? "is-focused" : ""} ${isDimmed ? "is-dimmed" : ""}`}
            />
          );
        })}
      </svg>

      {/* Projected live cards */}
      {graph.nodes.map((node) => {
        const isSelected = selectedIds.has(node.id);
        const isFocused = Boolean(presentFocusIds && presentFocusIds.has(node.id));
        const isDimmed = Boolean(presentFocusIds && !isFocused);
        const connectable = !readOnly && node.role !== "decision" && node.role !== "info";

        return (
          <div
            key={node.id}
            data-canvas-proj-id={node.id}
            data-canvas-proj-page={node.pageId ?? ""}
            className={[
              "canvas-node",
              "canvas-proj-node",
              `canvas-proj-node--${node.role}`,
              isSelected ? "is-selected" : "",
              isFocused ? "is-present-focus" : "",
              isDimmed ? "is-present-dimmed" : "",
            ].filter(Boolean).join(" ")}
            style={{
              left: `${node.frame.x}px`,
              top: `${node.frame.y}px`,
              width: `${node.frame.w}px`,
              height: `${node.frame.h}px`,
            }}
            onPointerDown={(event) => {
              if (event.button !== 0) return;
              event.stopPropagation();
              onSelectNode(node, event.shiftKey || event.metaKey || event.ctrlKey);
            }}
            onDoubleClick={(event) => {
              event.stopPropagation();
              if (node.role === "decision" && node.pageId && !readOnly) {
                onEditAnnotation(node.pageId);
              } else {
                onDoubleClickNode(node);
              }
            }}
          >
            {node.role === "info" ? (
              <div className="canvas-proj-card canvas-proj-card--info">
                <div className="canvas-proj-row">
                  <span className="canvas-proj-sub canvas-proj-sub--strong">{node.title}</span>
                  {node.badge ? <span className="canvas-proj-pill">{node.badge}</span> : null}
                </div>
                <div className="canvas-proj-kv">
                  {(node.metrics ?? []).map((m) => (
                    <div key={m.label} className="canvas-proj-kv__row">
                      <span className="canvas-proj-kv__k">{m.label}</span>
                      <span className="canvas-proj-kv__v">{m.value}</span>
                    </div>
                  ))}
                </div>
              </div>
            ) : node.role === "decision" ? (
              <div className="canvas-proj-card canvas-proj-card--decision" title={readOnly ? node.title : "双击编辑决策备注"}>
                <span className="canvas-proj-decision-text">{node.title}</span>
              </div>
            ) : (
              <div className={`canvas-proj-card canvas-proj-card--${node.role}`}>
                <div className="canvas-proj-row">
                  {node.role === "branch" ? (
                    <span className={dotClass(node.dotColor)} aria-hidden="true" />
                  ) : (
                    <span className="canvas-proj-icon" aria-hidden="true">
                      <PageKindIcon kind={node.kind} />
                    </span>
                  )}
                  <span className="canvas-proj-title" title={node.title}>{node.title}</span>
                  {node.badge ? <span className={pillClass(node.badgeColor)}>{node.badge}</span> : null}
                  {node.role === "branch" && (node.childCount ?? 0) > 0 && node.pageId ? (
                    <button
                      type="button"
                      className="canvas-proj-fold"
                      aria-label={node.collapsed ? "展开分支" : "收起分支"}
                      title={node.collapsed ? "展开分支" : "收起分支"}
                      onPointerDown={(e) => e.stopPropagation()}
                      onClick={(e) => {
                        e.stopPropagation();
                        onToggleCollapse(node.pageId!);
                      }}
                    >
                      {node.collapsed ? (
                        <>
                          <span>{node.childCount}</span>
                          <ChevronRight size={11} />
                        </>
                      ) : (
                        <ChevronDown size={11} />
                      )}
                    </button>
                  ) : null}
                </div>
                <div className="canvas-proj-foot">
                  <span className="canvas-proj-sub">{node.subtitle}</span>
                  {node.role === "branch" && node.canTimeline && !node.collapsed && node.pageId && !readOnly ? (
                    <button
                      type="button"
                      className={`canvas-proj-mini ${node.timeline ? "is-active" : ""}`}
                      title={node.timeline ? "切换回导图分支" : "切换为竖向时间线"}
                      onPointerDown={(e) => e.stopPropagation()}
                      onClick={(e) => {
                        e.stopPropagation();
                        onToggleTimeline(node.pageId!);
                      }}
                    >
                      {node.timeline ? <GitBranch size={11} /> : <Clock size={11} />}
                      <span>{node.timeline ? "导图" : "时间线"}</span>
                    </button>
                  ) : null}
                </div>
              </div>
            )}

            {connectable
              ? CONNECT_SIDES.map((side) => (
                  <span
                    key={side}
                    className={`canvas-anchor-dot canvas-anchor-dot--${side}`}
                    title="拖拽连线"
                    aria-hidden="true"
                    onPointerDown={(event) => {
                      event.stopPropagation();
                      onStartConnect(event, node.id, side);
                    }}
                  />
                ))
              : null}
          </div>
        );
      })}
    </>
  );
}
