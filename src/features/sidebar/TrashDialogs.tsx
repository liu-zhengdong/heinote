import { RotateCcw, Trash2, X } from "lucide-react";
import type { KeyboardEvent, MouseEvent, ReactNode } from "react";
import { Modal } from "../../components/Modal";
import { Tooltip } from "../../components/Tooltip";

/** Shared list row for trashed pages, memos, and todos. */
export function TrashListRow({
  trashKey,
  pageId,
  active,
  multiSelected,
  selectMode,
  pending,
  icon,
  title,
  crumb,
  extraCrumb,
  restoreLabel,
  restoreTitle,
  restoreDisabled,
  deleteLabel,
  showDelete = true,
  onActivate,
  onSelect,
  onKeyDown,
  onRestore,
  onDelete,
}: {
  trashKey: string;
  pageId?: string;
  active: boolean;
  multiSelected: boolean;
  selectMode: boolean;
  pending: boolean;
  icon: ReactNode;
  title: string;
  crumb: string;
  extraCrumb?: string;
  restoreLabel: string;
  restoreTitle: string;
  restoreDisabled: boolean;
  deleteLabel: string;
  showDelete?: boolean;
  onActivate(): void;
  onSelect(event: MouseEvent<HTMLElement>): void;
  onKeyDown(event: KeyboardEvent<HTMLElement>): void;
  onRestore(): void;
  onDelete(): void;
}) {
  return (
    <div
      role="option"
      tabIndex={active ? 0 : -1}
      data-trash-key={trashKey}
      data-page-id={pageId}
      data-multi-selected={multiSelected ? "true" : undefined}
      aria-selected={multiSelected || active}
      className={`move-to__item trash__item ${active ? "is-active" : ""} ${multiSelected ? "is-multi-selected" : ""}`}
      onPointerMove={onActivate}
      onMouseDown={(event) => {
        if (event.shiftKey || event.metaKey || event.ctrlKey) event.preventDefault();
      }}
      onClick={onSelect}
      onKeyDown={onKeyDown}
    >
      {selectMode ? (
        <span className={`tree-row__check trash__check ${multiSelected ? "is-checked" : ""}`} aria-hidden="true" />
      ) : null}
      <span className="move-to__icon" aria-hidden="true">{icon}</span>
      <span className="move-to__copy">
        <span className="move-to__title">{title}</span>
        <span className="move-to__crumb">{crumb}</span>
        {extraCrumb ? <span className="move-to__crumb">{extraCrumb}</span> : null}
      </span>
      {!selectMode ? (
        <span className="trash__actions">
          <button
            type="button"
            className="icon-btn icon-btn--sm"
            aria-label={restoreLabel}
            disabled={restoreDisabled}
            title={restoreTitle}
            onClick={(event) => {
              event.stopPropagation();
              if (!restoreDisabled) onRestore();
            }}
          >
            <RotateCcw size={14} />
          </button>
          {showDelete ? (
            <button
              type="button"
              className="icon-btn icon-btn--sm"
              aria-label={deleteLabel}
              disabled={pending}
              aria-busy={pending}
              onClick={(event) => {
                event.stopPropagation();
                onDelete();
              }}
            >
              <X size={14} />
            </button>
          ) : null}
        </span>
      ) : null}
    </div>
  );
}

/** Bottom batch action bar for trash multi-selection. */
export function TrashSelectionBar({
  selectedCount,
  selectMode,
  allVisibleSelected,
  canRestoreAny,
  canDeleteAny,
  onToggleSelectAll,
  onBatchRestore,
  onBatchDelete,
  onClear,
}: {
  selectedCount: number;
  selectMode: boolean;
  allVisibleSelected: boolean;
  canRestoreAny: boolean;
  canDeleteAny: boolean;
  onToggleSelectAll(): void;
  onBatchRestore(): void;
  onBatchDelete(): void;
  onClear(): void;
}) {
  return (
    <div className="sidebar__selection-bar sidebar__selection-bar--trash" role="region" aria-label="回收站批量操作">
      <span className="sidebar__selection-count">已选 {selectedCount} 项</span>
      {selectMode ? (
        <button type="button" className="sidebar__selection-action" onClick={onToggleSelectAll}>
          <span>{allVisibleSelected ? "全不选" : "全选"}</span>
        </button>
      ) : null}
      <Tooltip label={canRestoreAny ? "恢复所选条目" : "所选条目不可恢复（请先恢复父页面或确认权限）"}>
        <button
          type="button"
          className="sidebar__selection-action"
          aria-label="恢复所选"
          disabled={!selectedCount || !canRestoreAny}
          onClick={onBatchRestore}
        >
          <RotateCcw size={12} aria-hidden="true" />
          <span className="sidebar__selection-label">恢复</span>
        </button>
      </Tooltip>
      <Tooltip label={canDeleteAny ? "永久删除所选条目" : "当前角色不能永久删除所选条目"}>
        <button
          type="button"
          className="sidebar__selection-action sidebar__selection-action--danger"
          aria-label="永久删除所选"
          disabled={!selectedCount || !canDeleteAny}
          onClick={onBatchDelete}
        >
          <Trash2 size={12} aria-hidden="true" />
          <span className="sidebar__selection-label">永久删除</span>
        </button>
      </Tooltip>
      <button
        type="button"
        className="icon-btn sidebar__selection-clear"
        aria-label="取消多选"
        onClick={onClear}
      >
        <X size={12} />
      </button>
    </div>
  );
}

/** The "gone for good" ask, shared by the trash row, the banner and every
 *  other permanent delete: the page name, then Cancel and the danger verb. */
export function DeletePageConfirm({ open, title, childCount = 0, onCancel, onConfirm }: {
  open: boolean;
  title: string;
  childCount?: number;
  onCancel(): void;
  onConfirm(): void;
}) {
  return (
    <Modal open={open} label="Delete permanently" onClose={onCancel} className="confirm">
      <h2>Delete permanently?</h2>
      <p>
        {childCount > 0
          ? `「${title}」及底下 ${childCount} 个子页面（共 ${childCount + 1} 个页面）将被永久删除，连同其中所有内容和历史。此操作不可撤销。`
          : `「${title}」将被永久删除，连同其中所有内容和历史。此操作不可撤销。`}
      </p>
      <div className="confirm__actions">
        <button type="button" className="btn" onClick={onCancel}>Cancel</button>
        <button type="button" className="btn btn--danger" onClick={onConfirm}>Delete permanently</button>
      </div>
    </Modal>
  );
}

/** Confirmation modal for permanently deleting multiple selected trashed pages/memos/todos. */
export function BatchDeleteConfirm({
  open,
  pageRootCount,
  pageDescendantCount,
  memoCount,
  todoCount = 0,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  pageRootCount: number;
  pageDescendantCount: number;
  memoCount: number;
  todoCount?: number;
  onCancel(): void;
  onConfirm(): void;
}) {
  const totalPages = pageRootCount + pageDescendantCount;
  const parts: string[] = [];
  if (pageRootCount > 0) {
    parts.push(pageDescendantCount > 0
      ? `${pageRootCount} 个主页面及底下 ${pageDescendantCount} 个子页面（共 ${totalPages} 个页面）`
      : `${pageRootCount} 个页面`);
  }
  if (memoCount > 0) parts.push(`${memoCount} 条闪念`);
  if (todoCount > 0) parts.push(`${todoCount} 条待办`);
  const copy = `选中的 ${parts.join("和")}将被永久删除，连同其中所有内容和历史。此操作不可撤销。`;
  return (
    <Modal open={open} label="批量永久删除" onClose={onCancel} className="confirm">
      <h2>永久删除所选条目？</h2>
      <p>{copy}</p>
      <div className="confirm__actions">
        <button type="button" className="btn" onClick={onCancel}>Cancel</button>
        <button type="button" className="btn btn--danger" onClick={onConfirm}>Delete permanently</button>
      </div>
    </Modal>
  );
}

/** The confirm shared by the row X and Empty trash: same copy, one more
 *  sweep on top when the button stands for the whole list. */
export function EmptyTrashConfirm({ open, count, totalCount, onCancel, onConfirm }: {
  open: boolean;
  count: number;
  totalCount?: number;
  onCancel(): void;
  onConfirm(): void;
}) {
  const effectiveTotal = totalCount ?? count;
  return (
    <Modal open={open} label="Empty the trash" onClose={onCancel} className="confirm">
      <h2>Empty the trash?</h2>
      <p>
        {effectiveTotal > count
          ? `回收站中的 ${count} 个页面及底下 ${effectiveTotal - count} 个子页面（共 ${effectiveTotal} 个页面）将被永久删除，连同其中所有内容和历史。此操作不可撤销。`
          : `回收站中的 ${count} 个页面将被永久删除，连同其中所有内容和历史。此操作不可撤销。`}
      </p>
      <div className="confirm__actions">
        <button type="button" className="btn" onClick={onCancel}>Cancel</button>
        <button type="button" className="btn btn--danger" onClick={onConfirm}>Empty trash</button>
      </div>
    </Modal>
  );
}
