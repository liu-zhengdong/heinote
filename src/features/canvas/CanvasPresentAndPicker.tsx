import {
  Check,
  ChevronLeft,
  ChevronRight,
  Database,
  FileText,
  GitBranch,
  Search,
  Unlink,
  X,
} from "lucide-react";
import { useMemo, useState, type RefObject } from "react";
import { pageName } from "../../core/block-tree";
import type { CanvasPresentStep } from "../../core/canvas-projection";
import { inTrash, isPurging, isShelved, spaceOfPage } from "../../core/page-tree";
import type { LoadedNotePage, NotePage } from "../../core/types";
import { CanvasProjContextBar } from "./CanvasChrome";
import type { CanvasViewportLike, useCanvasProjection } from "./useCanvasProjection";

export function CanvasProjectionPicker({
  pages,
  canvasPageId,
  currentRootId,
  onSelectRoot,
  onClear,
  onClose,
}: {
  pages: Record<string, NotePage>;
  canvasPageId: string;
  currentRootId?: string;
  onSelectRoot(rootPageId: string): void;
  onClear(): void;
  onClose(): void;
}) {
  const [query, setQuery] = useState("");
  const currentSpace = spaceOfPage(pages, canvasPageId);

  const candidates = useMemo(() => {
    const childCounts = new Map<string, number>();
    for (const p of Object.values(pages)) {
      if (!p.parent_id || p.id === canvasPageId) continue;
      if (p.kind === "memo" || p.kind === "todo") continue;
      if (inTrash(pages, p.id) || isPurging(pages, p.id) || isShelved(pages, p.id)) continue;
      if (spaceOfPage(pages, p.id) !== currentSpace) continue;
      childCounts.set(p.parent_id, (childCounts.get(p.parent_id) ?? 0) + 1);
    }

    const q = query.trim().toLowerCase();
    return Object.values(pages)
      .filter((p) => {
        if (p.id === canvasPageId) return false;
        if (p.kind === "memo" || p.kind === "todo") return false;
        if (inTrash(pages, p.id) || isPurging(pages, p.id) || isShelved(pages, p.id)) return false;
        if (spaceOfPage(pages, p.id) !== currentSpace) return false;
        if (q && !(pageName(p) || "").toLowerCase().includes(q)) return false;
        return true;
      })
      .map((p) => ({ page: p, count: childCounts.get(p.id) ?? 0 }))
      .sort((a, b) => {
        if (a.page.id === currentRootId) return -1;
        if (b.page.id === currentRootId) return 1;
        return b.count - a.count || b.page.updated_at.localeCompare(a.page.updated_at);
      })
      .slice(0, 40);
  }, [canvasPageId, currentRootId, currentSpace, pages, query]);

  return (
    <div
      className="canvas-proj-picker"
      role="dialog"
      aria-label="选择活导图投影源"
      onPointerDown={(e) => e.stopPropagation()}
    >
      <div className="canvas-proj-picker__head">
        <span className="canvas-proj-picker__title">
          <GitBranch size={14} />
          活导图投影源
        </span>
        <button type="button" className="canvas-hud__btn" aria-label="关闭" onClick={onClose}>
          <X size={14} />
        </button>
      </div>
      <div className="canvas-proj-picker__search">
        <Search size={13} />
        <input
          type="text"
          value={query}
          placeholder="搜索同空间页面或数据库…"
          aria-label="搜索投影源"
          autoFocus
          onChange={(e) => setQuery(e.target.value)}
        />
      </div>
      <div className="canvas-proj-picker__list">
        {candidates.length ? (
          candidates.map(({ page, count }) => {
            const active = page.id === currentRootId;
            return (
              <button
                key={page.id}
                type="button"
                className={`canvas-proj-picker__item ${active ? "is-active" : ""}`}
                onClick={() => {
                  onSelectRoot(page.id);
                  onClose();
                }}
              >
                <span className="canvas-proj-picker__icon">
                  {page.kind === "database" ? <Database size={13} /> : <FileText size={13} />}
                </span>
                <span className="canvas-proj-picker__name">{pageName(page) || "未命名"}</span>
                <span className="canvas-proj-picker__meta">
                  {count > 0 ? `${count} 子项` : (page.kind === "database" ? "数据库" : "单页")}
                </span>
                {active ? <Check size={13} className="canvas-proj-picker__check" /> : null}
              </button>
            );
          })
        ) : (
          <div className="canvas-proj-picker__empty">未找到可投影的页面或数据库</div>
        )}
      </div>
      {currentRootId ? (
        <div className="canvas-proj-picker__foot">
          <button
            type="button"
            className="canvas-proj-picker__clear"
            onClick={() => {
              onClear();
              onClose();
            }}
          >
            <Unlink size={13} />
            解除活投影（保留自由卡片与摘录）
          </button>
        </div>
      ) : null}
    </div>
  );
}

export function CanvasPresentBar({
  steps,
  stepIndex,
  onStep,
  onExit,
}: {
  steps: readonly CanvasPresentStep[];
  stepIndex: number;
  onStep(delta: -1 | 1): void;
  onExit(): void;
}) {
  const current = steps[stepIndex];
  if (!current) return null;
  const isFirst = stepIndex <= 0;
  const isLast = stepIndex >= steps.length - 1;

  return (
    <div
      className="canvas-present-bar"
      role="region"
      aria-label="画布分步聚焦演示"
      onPointerDown={(e) => e.stopPropagation()}
    >
      <span className="canvas-present-bar__count">
        {stepIndex + 1} / {steps.length}
      </span>
      <div className="canvas-present-bar__copy">
        <span className="canvas-present-bar__title">{current.title}</span>
        <span className="canvas-present-bar__desc">{current.description}</span>
      </div>
      <div className="canvas-present-bar__nav">
        <button
          type="button"
          className="canvas-present-bar__btn"
          aria-label="上一步"
          disabled={isFirst}
          onClick={() => onStep(-1)}
        >
          <ChevronLeft size={14} />
        </button>
        <button
          type="button"
          className="canvas-present-bar__btn canvas-present-bar__btn--primary"
          onClick={() => (isLast ? onExit() : onStep(1))}
        >
          <span>{isLast ? "完成" : "下一步"}</span>
          {!isLast ? <ChevronRight size={14} /> : null}
        </button>
        <button
          type="button"
          className="canvas-present-bar__btn"
          aria-label="退出演示"
          title="退出演示 (Esc)"
          onClick={onExit}
        >
          <X size={14} />
        </button>
      </div>
    </div>
  );
}


export function CanvasAnnotationDialog({
  draft,
  onChange,
  onSave,
  onClose,
}: {
  draft: { leafPageId: string; text: string };
  onChange(text: string): void;
  onSave(): void;
  onClose(): void;
}) {
  return (
    <form
      className="canvas-embed-dialog"
      onPointerDown={(e) => e.stopPropagation()}
      onSubmit={(e) => {
        e.preventDefault();
        onSave();
      }}
    >
      <span className="canvas-embed-dialog__title">时间线决策备注</span>
      <input
        type="text"
        className="canvas-embed-dialog__input"
        placeholder="记录这次调整的原因或评审结论（留空清除）…"
        value={draft.text}
        maxLength={300}
        autoFocus
        onChange={(e) => onChange(e.target.value)}
      />
      <div className="canvas-embed-dialog__actions">
        <button type="button" className="btn" onClick={onClose}>取消</button>
        <button type="submit" className="btn btn--primary">保存</button>
      </div>
    </form>
  );
}

export function CanvasProjectionOverlays({
  page,
  pages,
  proj,
  selectedIds,
  hasBlockSelection,
  readOnly,
  stageRef,
  viewport,
  onOpenPeek,
  onOpenPage,
}: {
  page: LoadedNotePage;
  pages: Record<string, NotePage>;
  proj: ReturnType<typeof useCanvasProjection>;
  selectedIds: ReadonlySet<string>;
  hasBlockSelection: boolean;
  readOnly: boolean;
  stageRef: RefObject<HTMLDivElement | null>;
  viewport: CanvasViewportLike;
  onOpenPeek(pageId: string): void;
  onOpenPage(pageId: string): void;
}) {
  const singleProjNode = proj.presentIndex === null && !hasBlockSelection && selectedIds.size === 1
    ? proj.findProjectedNode([...selectedIds][0])
    : null;
  const stageRect = singleProjNode ? stageRef.current?.getBoundingClientRect() : null;
  const isTlLeaf = Boolean(
    singleProjNode?.role === "leaf" &&
    singleProjNode.branchId &&
    page.canvas?.projection?.timeline_ids?.includes(singleProjNode.branchId),
  );

  const localProjX = singleProjNode && stageRect
    ? viewport.panX + (singleProjNode.frame.x + singleProjNode.frame.w / 2) * viewport.zoom
    : -9999;
  const localProjY = singleProjNode && stageRect
    ? viewport.panY + singleProjNode.frame.y * viewport.zoom - 46
    : -9999;
  const projBarVisible = Boolean(
    singleProjNode && stageRect &&
    localProjX >= -60 && localProjX <= stageRect.width + 60 &&
    localProjY >= -60 && localProjY <= stageRect.height,
  );

  return (
    <>
      {projBarVisible && singleProjNode && stageRect ? (
        <CanvasProjContextBar
          anchorScreenX={Math.max(150, Math.min(stageRect.width - 150, localProjX))}
          anchorScreenY={Math.max(12, localProjY)}
          node={singleProjNode}
          readOnly={readOnly}
          isTimelineLeaf={isTlLeaf}
          onPeek={() => { if (singleProjNode.pageId) onOpenPeek(singleProjNode.pageId); }}
          onOpenPage={() => { if (singleProjNode.pageId) onOpenPage(singleProjNode.pageId); }}
          onToggleCollapse={singleProjNode.pageId ? () => proj.toggleBranchCollapse(singleProjNode.pageId!) : undefined}
          onToggleTimeline={singleProjNode.pageId ? () => proj.toggleBranchTimeline(singleProjNode.pageId!) : undefined}
          onEditAnnotation={singleProjNode.pageId ? () => proj.openAnnotationEditor(singleProjNode.pageId!) : undefined}
        />
      ) : null}

      {proj.presentIndex !== null ? (
        <CanvasPresentBar
          steps={proj.presentSteps}
          stepIndex={proj.presentIndex}
          onStep={proj.stepPresent}
          onExit={proj.exitPresent}
        />
      ) : null}

      {proj.pickerOpen && !readOnly ? (
        <CanvasProjectionPicker
          pages={pages}
          canvasPageId={page.id}
          currentRootId={page.canvas?.projection?.root_page_id}
          onSelectRoot={proj.setProjectionRoot}
          onClear={proj.clearProjection}
          onClose={() => proj.setPickerOpen(false)}
        />
      ) : null}

      {proj.annotationDraft ? (
        <CanvasAnnotationDialog
          draft={proj.annotationDraft}
          onChange={(text) => proj.setAnnotationDraft((d) => (d ? { ...d, text } : null))}
          onSave={() => proj.saveAnnotation(proj.annotationDraft!.leafPageId, proj.annotationDraft!.text)}
          onClose={() => proj.setAnnotationDraft(null)}
        />
      ) : null}
    </>
  );
}
