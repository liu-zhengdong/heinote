import { ListTodo, RotateCcw, Trash2, X, Zap } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Modal } from "../../components/Modal";
import { Tooltip } from "../../components/Tooltip";
import { imeComposing } from "../../core/keyboard";
import { pageName } from "../../core/block-tree";
import { descendantCount, inTrash, isPurging, pageAncestry } from "../../core/page-tree";
import type { NotePage } from "../../core/types";
import { useWorkspace } from "../../workspace/workspace-context";
import { useUi } from "../../workspace/ui-context";
import { pageGlyph } from "../editor/block-registry";
import { listMemos, purgeMemo, restoreMemo, type MemoDto } from "../memos/memo-api";
import { listTodos, purgeTodo, restoreTodo, type TodoDto } from "../todos/todo-api";
import {
  isEditableTarget,
  partitionBatchRoots,
  selectRange,
  stepTreeSelection,
  toggleItemSelection,
} from "./selection";

function when(value: string | undefined): string {
  if (!value) return "";
  const date = new Date(value);
  const days = Math.round((Date.now() - date.getTime()) / 86_400_000);
  if (days < 1) return new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(date);
  if (days < 7) return new Intl.RelativeTimeFormat(undefined, { numeric: "auto" }).format(-days, "day");
  return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(date);
}

const pageKey = (id: string) => `page:${id}`;
const memoKey = (id: string) => `memo:${id}`;
const todoKey = (id: string) => `todo:${id}`;

/** The trash tab's whole list area: search, then the trashed pages newest
 *  first, each row carrying where it lived and when it went — and, under the
 *  pointer, Restore and Delete permanently. Supports multi-select batch restore
 *  and batch permanent deletion with confirmation. */
export function TrashView({
  pages,
  selectMode = false,
  onExitSelectMode,
  onOpenPage,
}: {
  pages: Record<string, NotePage>;
  selectMode?: boolean;
  onExitSelectMode?(): void;
  onOpenPage(pageId: string): void;
}) {
  const { activeSpaceId, restorePage, restorePages, deletePage, deletePages, canEdit, canRestorePage, canDeletePage } = useWorkspace();
  const { toast, memoRefreshNonce, bumpMemoRefresh, todoRefreshNonce, bumpTodoRefresh } = useUi();
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [confirmingMemo, setConfirmingMemo] = useState<MemoDto | null>(null);
  const [confirmingTodo, setConfirmingTodo] = useState<TodoDto | null>(null);
  const [batchDeleteOpen, setBatchDeleteOpen] = useState(false);
  const [trashedMemos, setTrashedMemos] = useState<MemoDto[]>([]);
  const [trashedTodos, setTrashedTodos] = useState<TodoDto[]>([]);
  const [pendingIds, setPendingIds] = useState<ReadonlySet<string>>(new Set());
  const [multiSelectedKeys, setMultiSelectedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const anchorKeyRef = useRef<string | null>(null);
  const deleting = useRef(new Set<string>());
  const rootRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (activeSpaceId !== "personal") {
      setTrashedMemos([]);
      setTrashedTodos([]);
      return;
    }
    const controller = new AbortController();
    void listMemos({ filter: "trashed", limit: 50, signal: controller.signal })
      .then((res) => {
        if (!controller.signal.aborted) setTrashedMemos(res.memos);
      })
      .catch(() => undefined);
    void listTodos({ status: "trashed", limit: 50, signal: controller.signal })
      .then((res) => {
        if (!controller.signal.aborted) setTrashedTodos(res.todos);
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [activeSpaceId, memoRefreshNonce, todoRefreshNonce]);

  useEffect(() => {
    setMultiSelectedKeys(new Set());
    anchorKeyRef.current = null;
  }, [activeSpaceId]);

  const needle = query.trim().toLowerCase();
  const hits = useMemo(() => Object.values(pages)
    .filter((page) => page.archived && !isPurging(pages, page.id))
    .map((page) => ({
      page,
      crumb: pageAncestry(pages, page.id).slice(0, -1).map((item) => pageName(item) || "Untitled").join(" / "),
      childCount: descendantCount(pages, page.id),
    }))
    .filter(({ page, crumb }) => !needle || pageName(page).toLowerCase().includes(needle) || crumb.toLowerCase().includes(needle))
    .toSorted((left, right) => (right.page.archived_at ?? "").localeCompare(left.page.archived_at ?? "")), [needle, pages]);

  const memoHits = useMemo(() => trashedMemos.filter((memo) => (
    !needle
    || memo.summary.toLowerCase().includes(needle)
    || memo.text.toLowerCase().includes(needle)
    || memo.tags.some((tag) => tag.toLowerCase().includes(needle))
  )), [needle, trashedMemos]);

  const todoHits = useMemo(() => trashedTodos.filter((todo) => (
    !needle
    || todo.title.toLowerCase().includes(needle)
    || todo.note.toLowerCase().includes(needle)
    || todo.linkedPages.some((ref) => ref.title.toLowerCase().includes(needle))
  )), [needle, trashedTodos]);

  const visibleKeys = useMemo(
    () => [
      ...hits.map((hit) => pageKey(hit.page.id)),
      ...memoHits.map((memo) => memoKey(memo.id)),
      ...todoHits.map((todo) => todoKey(todo.id)),
    ],
    [hits, memoHits, todoHits],
  );

  const activeSelected = useMemo(() => {
    if (!multiSelectedKeys.size) return multiSelectedKeys;
    const validPages = new Set(Object.values(pages).filter((p) => p.archived && !isPurging(pages, p.id)).map((p) => pageKey(p.id)));
    const validMemos = new Set(trashedMemos.map((m) => memoKey(m.id)));
    const validTodos = new Set(trashedTodos.map((t) => todoKey(t.id)));
    const next = new Set<string>();
    for (const key of multiSelectedKeys) {
      if (validPages.has(key) || validMemos.has(key) || validTodos.has(key)) next.add(key);
    }
    return next.size === multiSelectedKeys.size ? multiSelectedKeys : next;
  }, [multiSelectedKeys, pages, trashedMemos, trashedTodos]);

  const selectedPageIds = useMemo(() => {
    const out = new Set<string>();
    for (const key of activeSelected) {
      if (key.startsWith("page:")) out.add(key.slice(5));
    }
    return out;
  }, [activeSelected]);

  const selectedMemoIds = useMemo(() => {
    const out: string[] = [];
    for (const key of activeSelected) {
      if (key.startsWith("memo:")) out.push(key.slice(5));
    }
    return out;
  }, [activeSelected]);

  const selectedTodoIds = useMemo(() => {
    const out: string[] = [];
    for (const key of activeSelected) {
      if (key.startsWith("todo:")) out.push(key.slice(5));
    }
    return out;
  }, [activeSelected]);

  const pageOrder = useMemo(() => hits.map((hit) => hit.page.id), [hits]);
  const orderedSelectedPageIds = useMemo(() => {
    const ordered = pageOrder.filter((id) => selectedPageIds.has(id));
    for (const id of selectedPageIds) {
      if (!ordered.includes(id)) ordered.push(id);
    }
    return ordered;
  }, [pageOrder, selectedPageIds]);
  const deletableBatchPages = useMemo(
    () => partitionBatchRoots(pages, orderedSelectedPageIds, canDeletePage, { includeTrashed: true }),
    [canDeletePage, orderedSelectedPageIds, pages],
  );
  const canRestoreAny = useMemo(() => {
    if (selectedMemoIds.length > 0 || selectedTodoIds.length > 0) return true;
    const selectedSet = selectedPageIds;
    for (const id of selectedSet) {
      const page = pages[id];
      if (!page || !page.archived || isPurging(pages, id)) continue;
      if (canRestorePage(id)) return true;
      if (page.parent_id && inTrash(pages, page.parent_id)) {
        const trashedAncestors = pageAncestry(pages, page.parent_id).filter((anc) => inTrash(pages, anc.id));
        if (trashedAncestors.every((anc) => selectedSet.has(anc.id) && (canRestorePage(anc.id) || !anc.parent_id || !inTrash(pages, anc.parent_id)))) {
          return true;
        }
      }
    }
    return false;
  }, [canRestorePage, pages, selectedMemoIds.length, selectedPageIds, selectedTodoIds.length]);

  const clearSelection = useCallback((exitSelect = false) => {
    setMultiSelectedKeys(new Set());
    if (exitSelect) onExitSelectMode?.();
  }, [onExitSelectMode]);

  useEffect(() => {
    if (!selectMode) setMultiSelectedKeys((current) => (current.size ? current : current));
  }, [selectMode]);

  const batchDeleteRootCount = deletableBatchPages.eligible.length;
  const batchDeleteTotalPages = deletableBatchPages.eligibleAffected;
  const batchDeleteDescendantCount = Math.max(0, batchDeleteTotalPages - batchDeleteRootCount);
  const canDeleteAny = batchDeleteRootCount > 0 || selectedMemoIds.length > 0 || selectedTodoIds.length > 0;

  const removePermanently = async (pageId: string) => {
    setConfirming(null);
    if (deleting.current.has(pageId) || !canDeletePage(pageId)) return;
    deleting.current.add(pageId);
    setPendingIds(new Set(deleting.current));
    try {
      await deletePage(pageId);
      toast("Deleted permanently", "success");
    } catch (reason) {
      toast(reason instanceof Error ? reason.message : "无法永久删除页面，请重试。", "error");
    } finally {
      deleting.current.delete(pageId);
      setPendingIds(new Set(deleting.current));
    }
  };

  const restoreTrashedMemo = async (memo: MemoDto) => {
    if (deleting.current.has(memo.id)) return;
    deleting.current.add(memo.id);
    setPendingIds(new Set(deleting.current));
    try {
      await restoreMemo(memo.id);
      setTrashedMemos((current) => current.filter((item) => item.id !== memo.id));
      bumpMemoRefresh();
      toast("已恢复闪念", "success");
    } catch (reason) {
      toast(reason instanceof Error ? reason.message : "无法恢复闪念，请重试。", "error");
    } finally {
      deleting.current.delete(memo.id);
      setPendingIds(new Set(deleting.current));
    }
  };

  const removeMemoPermanently = async (memoId: string) => {
    setConfirmingMemo(null);
    if (deleting.current.has(memoId)) return;
    deleting.current.add(memoId);
    setPendingIds(new Set(deleting.current));
    try {
      await purgeMemo(memoId);
      setTrashedMemos((current) => current.filter((item) => item.id !== memoId));
      bumpMemoRefresh();
      toast("Deleted permanently", "success");
    } catch (reason) {
      toast(reason instanceof Error ? reason.message : "无法永久删除闪念，请重试。", "error");
    } finally {
      deleting.current.delete(memoId);
      setPendingIds(new Set(deleting.current));
    }
  };

  const restoreTrashedTodo = async (todo: TodoDto) => {
    if (deleting.current.has(todo.id)) return;
    deleting.current.add(todo.id);
    setPendingIds(new Set(deleting.current));
    try {
      await restoreTodo(todo.id);
      setTrashedTodos((current) => current.filter((item) => item.id !== todo.id));
      bumpTodoRefresh();
      toast("已恢复待办", "success");
    } catch (reason) {
      toast(reason instanceof Error ? reason.message : "无法恢复待办，请重试。", "error");
    } finally {
      deleting.current.delete(todo.id);
      setPendingIds(new Set(deleting.current));
    }
  };

  const removeTodoPermanently = async (todoId: string) => {
    setConfirmingTodo(null);
    if (deleting.current.has(todoId)) return;
    deleting.current.add(todoId);
    setPendingIds(new Set(deleting.current));
    try {
      await purgeTodo(todoId);
      setTrashedTodos((current) => current.filter((item) => item.id !== todoId));
      bumpTodoRefresh();
      toast("Deleted permanently", "success");
    } catch (reason) {
      toast(reason instanceof Error ? reason.message : "无法永久删除待办，请重试。", "error");
    } finally {
      deleting.current.delete(todoId);
      setPendingIds(new Set(deleting.current));
    }
  };

  const executeBatchRestore = useCallback(async () => {
    if (!activeSelected.size) return;
    const orderedPageIds = pageOrder.filter((id) => selectedPageIds.has(id));
    for (const id of selectedPageIds) {
      if (!orderedPageIds.includes(id)) orderedPageIds.push(id);
    }
    const pageResult = restorePages(orderedPageIds, { select: false });
    let restoredMemos = 0;
    let failedMemos = 0;
    for (const memoId of selectedMemoIds) {
      try {
        await restoreMemo(memoId);
        restoredMemos += 1;
        setTrashedMemos((current) => current.filter((item) => item.id !== memoId));
      } catch {
        failedMemos += 1;
      }
    }
    if (restoredMemos > 0) bumpMemoRefresh();
    let restoredTodos = 0;
    let failedTodos = 0;
    for (const todoId of selectedTodoIds) {
      try {
        await restoreTodo(todoId);
        restoredTodos += 1;
        setTrashedTodos((current) => current.filter((item) => item.id !== todoId));
      } catch {
        failedTodos += 1;
      }
    }
    if (restoredTodos > 0) bumpTodoRefresh();
    clearSelection(true);
    const restoredTotal = pageResult.restored.length + restoredMemos + restoredTodos;
    const skippedTotal = pageResult.skipped + failedMemos + failedTodos;
    if (restoredTotal === 0) {
      toast(skippedTotal > 0 ? "所选条目不可恢复（请先恢复父页面或确认权限）" : "没有可恢复的条目", "info");
      return;
    }
    toast(
      skippedTotal > 0 ? `已恢复 ${restoredTotal} 项，跳过 ${skippedTotal} 项` : `已恢复 ${restoredTotal} 项`,
      "success",
    );
  }, [activeSelected.size, bumpMemoRefresh, bumpTodoRefresh, clearSelection, pageOrder, restorePages, selectedMemoIds, selectedPageIds, selectedTodoIds, toast]);

  const executeBatchPermanentDelete = useCallback(async () => {
    setBatchDeleteOpen(false);
    const pageTargets = deletableBatchPages.eligible;
    const memoTargets = [...selectedMemoIds];
    const todoTargets = [...selectedTodoIds];
    if (!pageTargets.length && !memoTargets.length && !todoTargets.length) return;
    for (const id of [...pageTargets, ...memoTargets, ...todoTargets]) deleting.current.add(id);
    setPendingIds(new Set(deleting.current));
    try {
      const pageResult = pageTargets.length
        ? await deletePages(pageTargets)
        : { deletedRoots: [], totalAffected: 0, failed: 0, skipped: 0 };
      let deletedMemos = 0;
      let failedMemos = 0;
      for (const memoId of memoTargets) {
        try {
          await purgeMemo(memoId);
          deletedMemos += 1;
          setTrashedMemos((current) => current.filter((item) => item.id !== memoId));
        } catch {
          failedMemos += 1;
        }
      }
      if (deletedMemos > 0) bumpMemoRefresh();
      let deletedTodos = 0;
      let failedTodos = 0;
      for (const todoId of todoTargets) {
        try {
          await purgeTodo(todoId);
          deletedTodos += 1;
          setTrashedTodos((current) => current.filter((item) => item.id !== todoId));
        } catch {
          failedTodos += 1;
        }
      }
      if (deletedTodos > 0) bumpTodoRefresh();
      clearSelection(true);
      const totalDeleted = pageResult.totalAffected + deletedMemos + deletedTodos;
      const totalFailed = pageResult.failed + failedMemos + failedTodos;
      if (totalDeleted > 0) {
        toast(totalFailed > 0 ? `已永久删除 ${totalDeleted} 项，${totalFailed} 项失败` : `已永久删除 ${totalDeleted} 项`, totalFailed > 0 ? "info" : "success");
      } else if (totalFailed > 0) {
        toast("无法永久删除所选条目，请重试。", "error");
      }
    } finally {
      for (const id of [...pageTargets, ...memoTargets, ...todoTargets]) deleting.current.delete(id);
      setPendingIds(new Set(deleting.current));
    }
  }, [bumpMemoRefresh, bumpTodoRefresh, clearSelection, deletableBatchPages.eligible, deletePages, selectedMemoIds, selectedTodoIds, toast]);

  useEffect(() => {
    if (confirming || confirmingMemo || confirmingTodo || batchDeleteOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (imeComposing(event)) return;
      if (event.key === "Escape" && (activeSelected.size > 0 || selectMode)) {
        clearSelection(true);
        return;
      }
      if (isEditableTarget(event.target) || isEditableTarget(globalThis.document.activeElement)) return;
      if ((event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "a") {
        if (!rootRef.current?.contains(globalThis.document.activeElement) || !visibleKeys.length) return;
        event.preventDefault();
        setMultiSelectedKeys(new Set(visibleKeys));
        anchorKeyRef.current = visibleKeys[0];
        return;
      }
      if (activeSelected.size > 0 && (event.key === "Delete" || (event.key === "Backspace" && (event.metaKey || event.ctrlKey)))) {
        if (!canDeleteAny) return;
        event.preventDefault();
        setBatchDeleteOpen(true);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeSelected.size, batchDeleteOpen, canDeleteAny, clearSelection, confirming, confirmingMemo, confirmingTodo, selectMode, visibleKeys]);

  const handleRowSelect = (
    key: string,
    index: number,
    event: React.MouseEvent<HTMLElement>,
    defaultAction?: () => void,
  ) => {
    setActive(index);
    if (selectMode) {
      event.preventDefault();
      const next = toggleItemSelection(activeSelected, key);
      setMultiSelectedKeys(next.selection);
      anchorKeyRef.current = next.anchor;
      return;
    }
    if (event.shiftKey) {
      event.preventDefault();
      const baseAnchor = anchorKeyRef.current && visibleKeys.includes(anchorKeyRef.current) ? anchorKeyRef.current : key;
      const next = selectRange(visibleKeys, baseAnchor, key, activeSelected, event.metaKey || event.ctrlKey);
      setMultiSelectedKeys(next.selection);
      anchorKeyRef.current = next.anchor;
      return;
    }
    if (event.metaKey || event.ctrlKey) {
      event.preventDefault();
      const next = toggleItemSelection(activeSelected, key);
      setMultiSelectedKeys(next.selection);
      anchorKeyRef.current = next.anchor;
      return;
    }
    if (activeSelected.size) clearSelection();
    anchorKeyRef.current = key;
    defaultAction?.();
  };

  const handleItemKeyDown = (key: string, event: React.KeyboardEvent<HTMLElement>, onEnter?: () => void) => {
    if (imeComposing(event)) return;
    if (event.key === "Enter") {
      event.preventDefault();
      if (selectMode) {
        const next = toggleItemSelection(activeSelected, key);
        setMultiSelectedKeys(next.selection);
        anchorKeyRef.current = next.anchor;
      } else {
        onEnter?.();
      }
      return;
    }
    if ((event.key === "ArrowDown" || event.key === "ArrowUp") && !event.altKey && !event.metaKey && !event.ctrlKey) {
      event.preventDefault();
      const delta: -1 | 1 = event.key === "ArrowDown" ? 1 : -1;
      const next = stepTreeSelection(visibleKeys, key, anchorKeyRef.current, delta, event.shiftKey, activeSelected);
      if (!next) return;
      const nextIdx = visibleKeys.indexOf(next.focusId);
      if (nextIdx >= 0) setActive(nextIdx);
      if (event.shiftKey) {
        setMultiSelectedKeys(next.selection);
        anchorKeyRef.current = next.anchor;
      } else {
        anchorKeyRef.current = next.focusId;
      }
      const el = listRef.current?.querySelector<HTMLElement>(`[data-trash-key="${CSS.escape(next.focusId)}"]`);
      el?.focus();
      el?.scrollIntoView({ block: "nearest" });
    }
  };

  const confirmingPage = confirming ? pages[confirming] : undefined;
  const showSelectionBar = activeSelected.size > 0 || selectMode;
  const allVisibleSelected = visibleKeys.length > 0 && visibleKeys.every((key) => activeSelected.has(key));

  return (
    <div className="trash-view" ref={rootRef}>
      <div className="trash-view__search">
        <input
          className="move-to__search"
          value={query}
          placeholder="Search the trash"
          aria-label="Search the trash"
          onChange={(event) => { setQuery(event.target.value); setActive(0); }}
          onKeyDown={(event) => {
            if (imeComposing(event)) return;
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              const delta = event.key === "ArrowDown" ? 1 : -1;
              setActive((index) => (index + delta + Math.max(1, hits.length)) % Math.max(1, hits.length));
              listRef.current?.querySelector(".is-active")?.scrollIntoView({ block: "nearest" });
            } else if (event.key === "Enter" && hits.length) {
              event.preventDefault();
              onOpenPage(hits[Math.min(active, hits.length - 1)].page.id);
            }
          }}
        />
      </div>
      <div
        className={`move-to__list trash-view__list ${showSelectionBar ? "has-selection-bar" : ""}`}
        ref={listRef}
        role="listbox"
        aria-label="Pages in the trash"
        aria-multiselectable="true"
        onClick={(event) => {
          if (activeSelected.size && !(event.target as Element | null)?.closest(".trash__item")) {
            clearSelection();
          }
        }}
      >
        {hits.length ? hits.map(({ page, crumb, childCount }, index) => {
          const key = pageKey(page.id);
          const parentTrashed = Boolean(page.parent_id && inTrash(pages, page.parent_id));
          const pending = pendingIds.has(page.id);
          const multiSelected = activeSelected.has(key);
          return <div
            key={page.id}
            role="option"
            tabIndex={index === active ? 0 : -1}
            data-trash-key={key}
            data-page-id={page.id}
            data-multi-selected={multiSelected ? "true" : undefined}
            aria-selected={multiSelected || index === active}
            className={`move-to__item trash__item ${index === active ? "is-active" : ""} ${multiSelected ? "is-multi-selected" : ""}`}
            onPointerMove={() => setActive(index)}
            onMouseDown={(event) => {
              if (event.shiftKey || event.metaKey || event.ctrlKey) event.preventDefault();
            }}
            onClick={(event) => handleRowSelect(key, index, event, () => onOpenPage(page.id))}
            onKeyDown={(event) => handleItemKeyDown(key, event, () => onOpenPage(page.id))}
          >
            {selectMode ? (
              <span className={`tree-row__check trash__check ${multiSelected ? "is-checked" : ""}`} aria-hidden="true" />
            ) : null}
            <span className="move-to__icon" aria-hidden="true">{pageGlyph(page, 15)}</span>
            <span className="move-to__copy">
              <span className="move-to__title">{pageName(page) || "Untitled"}</span>
              <span className="move-to__crumb">
                {[crumb, childCount > 0 ? `含 ${childCount} 个子页面` : "", when(page.archived_at)].filter(Boolean).join(" · ")}
              </span>
              {parentTrashed ? <span className="move-to__crumb">先恢复父页面</span> : null}
            </span>
            {!selectMode ? (
              <span className="trash__actions">
                <button
                  type="button"
                  className="icon-btn icon-btn--sm"
                  aria-label={`Restore ${pageName(page)}`}
                  disabled={pending || !canRestorePage(page.id)}
                  title={parentTrashed ? "先恢复父页面" : !canEdit(page.id) ? "当前空间只读" : !canRestorePage(page.id) ? "只有所有者可以恢复共享根页面" : "Restore"}
                  onClick={(event) => { event.stopPropagation(); if (canRestorePage(page.id) && !pending) restorePage(page.id); }}
                >
                  <RotateCcw size={14} />
                </button>
                {canDeletePage(page.id) ? (
                  <button
                    type="button"
                    className="icon-btn icon-btn--sm"
                    aria-label={`Delete ${pageName(page)} permanently`}
                    disabled={pending}
                    aria-busy={pending}
                    onClick={(event) => { event.stopPropagation(); setConfirming(page.id); }}
                  >
                    <X size={14} />
                  </button>
                ) : null}
              </span>
            ) : null}
          </div>;
        }) : null}
        {memoHits.map((memo, memoIdx) => {
          const index = hits.length + memoIdx;
          const key = memoKey(memo.id);
          const pending = pendingIds.has(memo.id);
          const title = memo.summary || "无标题闪念";
          const multiSelected = activeSelected.has(key);
          return (
            <div
              key={memo.id}
              role="option"
              tabIndex={index === active ? 0 : -1}
              data-trash-key={key}
              data-multi-selected={multiSelected ? "true" : undefined}
              aria-selected={multiSelected || index === active}
              className={`move-to__item trash__item ${index === active ? "is-active" : ""} ${multiSelected ? "is-multi-selected" : ""}`}
              onPointerMove={() => setActive(index)}
              onMouseDown={(event) => {
                if (event.shiftKey || event.metaKey || event.ctrlKey) event.preventDefault();
              }}
              onClick={(event) => handleRowSelect(key, index, event)}
              onKeyDown={(event) => handleItemKeyDown(key, event)}
            >
              {selectMode ? (
                <span className={`tree-row__check trash__check ${multiSelected ? "is-checked" : ""}`} aria-hidden="true" />
              ) : null}
              <span className="move-to__icon" aria-hidden="true"><Zap size={15} /></span>
              <span className="move-to__copy">
                <span className="move-to__title">{title}</span>
                <span className="move-to__crumb">
                  {["闪念", memo.commentCount > 0 ? `含 ${memo.commentCount} 条批注` : "", when(memo.archivedAt ?? undefined)].filter(Boolean).join(" · ")}
                </span>
              </span>
              {!selectMode ? (
                <span className="trash__actions">
                  <button
                    type="button"
                    className="icon-btn icon-btn--sm"
                    aria-label={`恢复闪念 ${title}`}
                    disabled={pending}
                    title="恢复闪念"
                    onClick={(event) => { event.stopPropagation(); void restoreTrashedMemo(memo); }}
                  >
                    <RotateCcw size={14} />
                  </button>
                  <button
                    type="button"
                    className="icon-btn icon-btn--sm"
                    aria-label={`永久删除闪念 ${title}`}
                    disabled={pending}
                    aria-busy={pending}
                    onClick={(event) => { event.stopPropagation(); setConfirmingMemo(memo); }}
                  >
                    <X size={14} />
                  </button>
                </span>
              ) : null}
            </div>
          );
        })}
        {todoHits.map((todo, todoIdx) => {
          const index = hits.length + memoHits.length + todoIdx;
          const key = todoKey(todo.id);
          const pending = pendingIds.has(todo.id);
          const title = todo.title || "无标题待办";
          const multiSelected = activeSelected.has(key);
          return (
            <div
              key={todo.id}
              role="option"
              tabIndex={index === active ? 0 : -1}
              data-trash-key={key}
              data-multi-selected={multiSelected ? "true" : undefined}
              aria-selected={multiSelected || index === active}
              className={`move-to__item trash__item ${index === active ? "is-active" : ""} ${multiSelected ? "is-multi-selected" : ""}`}
              onPointerMove={() => setActive(index)}
              onMouseDown={(event) => {
                if (event.shiftKey || event.metaKey || event.ctrlKey) event.preventDefault();
              }}
              onClick={(event) => handleRowSelect(key, index, event)}
              onKeyDown={(event) => handleItemKeyDown(key, event)}
            >
              {selectMode ? (
                <span className={`tree-row__check trash__check ${multiSelected ? "is-checked" : ""}`} aria-hidden="true" />
              ) : null}
              <span className="move-to__icon" aria-hidden="true"><ListTodo size={15} /></span>
              <span className="move-to__copy">
                <span className="move-to__title">{title}</span>
                <span className="move-to__crumb">
                  {["待办", todo.completed ? "已完成" : "", when(todo.archivedAt ?? undefined)].filter(Boolean).join(" · ")}
                </span>
              </span>
              {!selectMode ? (
                <span className="trash__actions">
                  <button
                    type="button"
                    className="icon-btn icon-btn--sm"
                    aria-label={`恢复待办 ${title}`}
                    disabled={pending}
                    title="恢复待办"
                    onClick={(event) => { event.stopPropagation(); void restoreTrashedTodo(todo); }}
                  >
                    <RotateCcw size={14} />
                  </button>
                  <button
                    type="button"
                    className="icon-btn icon-btn--sm"
                    aria-label={`永久删除待办 ${title}`}
                    disabled={pending}
                    aria-busy={pending}
                    onClick={(event) => { event.stopPropagation(); setConfirmingTodo(todo); }}
                  >
                    <X size={14} />
                  </button>
                </span>
              ) : null}
            </div>
          );
        })}
        {!hits.length && !memoHits.length && !todoHits.length ? <p className="move-to__empty">{needle ? "No pages match" : "Trash is empty"}</p> : null}
      </div>

      {showSelectionBar ? (
        <div className="sidebar__selection-bar sidebar__selection-bar--trash" role="region" aria-label="回收站批量操作">
          <span className="sidebar__selection-count">已选 {activeSelected.size} 项</span>
          {selectMode ? (
            <button
              type="button"
              className="sidebar__selection-action"
              onClick={() => {
                if (allVisibleSelected) setMultiSelectedKeys(new Set());
                else {
                  setMultiSelectedKeys(new Set(visibleKeys));
                  anchorKeyRef.current = visibleKeys[0] ?? null;
                }
              }}
            >
              <span>{allVisibleSelected ? "全不选" : "全选"}</span>
            </button>
          ) : null}
          <Tooltip label={canRestoreAny ? "恢复所选条目" : "所选条目不可恢复（请先恢复父页面或确认权限）"}>
            <button
              type="button"
              className="sidebar__selection-action"
              aria-label="恢复所选"
              disabled={!activeSelected.size || !canRestoreAny}
              onClick={() => void executeBatchRestore()}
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
              disabled={!activeSelected.size || !canDeleteAny}
              onClick={() => setBatchDeleteOpen(true)}
            >
              <Trash2 size={12} aria-hidden="true" />
              <span className="sidebar__selection-label">永久删除</span>
            </button>
          </Tooltip>
          <button
            type="button"
            className="icon-btn sidebar__selection-clear"
            aria-label="取消多选"
            onClick={() => clearSelection(true)}
          >
            <X size={12} />
          </button>
        </div>
      ) : null}

      <DeletePageConfirm
        open={Boolean(confirmingPage || confirmingMemo || confirmingTodo)}
        title={
          confirmingPage
            ? pageName(confirmingPage) || "Untitled"
            : confirmingMemo
              ? (confirmingMemo.summary || "无标题闪念")
              : (confirmingTodo?.title || "无标题待办")
        }
        childCount={confirmingPage ? descendantCount(pages, confirmingPage.id) : (confirmingMemo?.commentCount ?? 0)}
        onCancel={() => { setConfirming(null); setConfirmingMemo(null); setConfirmingTodo(null); }}
        onConfirm={() => {
          if (confirmingPage) void removePermanently(confirmingPage.id);
          else if (confirmingMemo) void removeMemoPermanently(confirmingMemo.id);
          else if (confirmingTodo) void removeTodoPermanently(confirmingTodo.id);
        }}
      />

      <BatchDeleteConfirm
        open={batchDeleteOpen}
        pageRootCount={batchDeleteRootCount}
        pageDescendantCount={batchDeleteDescendantCount}
        memoCount={selectedMemoIds.length}
        todoCount={selectedTodoIds.length}
        onCancel={() => setBatchDeleteOpen(false)}
        onConfirm={() => void executeBatchPermanentDelete()}
      />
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
