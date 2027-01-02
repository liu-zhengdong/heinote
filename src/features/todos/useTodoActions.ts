import { useCallback, type Dispatch, type RefObject, type SetStateAction } from "react";
import { copyText } from "../../core/clipboard";
import { formatTodosDayMarkdown, normalizeLinkedPageIds } from "../../core/todos";
import type { BlockTree, ColorName, InlineContent, StoredFile } from "../../core/types";
import { refuseFiles } from "../editor/file-store";
import {
  restoreTodo,
  trashTodo,
  updateTodo,
  updateTodoColorLabels,
  uploadTodoFile,
  type TodoDto,
} from "./todo-api";
import { appendFilesToTodoTree } from "./todo-helpers";

type UpdateTodoPatch = Parameters<typeof updateTodo>[1];
type PatchTodoFn = (todoId: string, payload: UpdateTodoPatch, errMsg: string, successMsg?: string) => Promise<TodoDto | null>;

interface TodoActionsOptions {
  todos: TodoDto[];
  activeTodos: TodoDto[];
  colorLabels: Partial<Record<ColorName, string>>;
  tzOffset: number;
  todoNav: { kind: "active" } | { kind: "all-done" } | { kind: "day"; date: string };
  draggingIdRef: RefObject<string | null>;
  setTodos: Dispatch<SetStateAction<TodoDto[]>>;
  setColorLabels: Dispatch<SetStateAction<Partial<Record<ColorName, string>>>>;
  createDocumentAndSave(title: string): Promise<string | null>;
  openPeek(pageId: string): void;
  bumpTodoRefresh(): void;
  toast(message: string, tone?: "info" | "success" | "error", opts?: { action?: { label: string; onClick(): void } }): void;
}

function computeDropOrder(activeTodos: TodoDto[], draggedId: string, targetTodoId: string, position: "before" | "after"): number | null {
  const dragged = activeTodos.find((t) => t.id === draggedId);
  const target = activeTodos.find((t) => t.id === targetTodoId);
  if (!dragged || !target || dragged.pinned !== target.pinned) return null;
  const sameGroup = activeTodos.filter((t) => t.pinned === dragged.pinned && t.id !== dragged.id);
  const targetIdx = sameGroup.findIndex((t) => t.id === target.id);
  if (targetIdx < 0) return null;
  const insertIdx = position === "before" ? targetIdx : targetIdx + 1;
  const prev = insertIdx > 0 ? sameGroup[insertIdx - 1] : null;
  const next = insertIdx < sameGroup.length ? sameGroup[insertIdx] : null;
  if (prev && next) return (prev.order + next.order) / 2;
  if (prev) return prev.order + 1024;
  if (next) return next.order - 1024;
  return 0;
}

function useTodoLinkAndMediaActions(opts: TodoActionsOptions, patchTodo: PatchTodoFn) {
  const { createDocumentAndSave, openPeek, toast } = opts;

  const handleLinkPageToTodo = useCallback(async (todo: TodoDto, pageId: string): Promise<void> => {
    const nextIds = normalizeLinkedPageIds([...todo.linkedPageIds, pageId]);
    if (nextIds.length === todo.linkedPageIds.length) return;
    await patchTodo(todo.id, { linkedPageIds: nextIds }, "关联页面失败");
  }, [patchTodo]);

  const handleCreateLinkedPageForTodo = useCallback(async (todo: TodoDto, customTitle?: string, shouldOpenPeek = true): Promise<void> => {
    const title = (customTitle ?? todo.title).trim() || "Untitled";
    try {
      const newId = await createDocumentAndSave(title);
      if (!newId) { toast("无法新建关联页面", "error"); return; }
      const nextIds = normalizeLinkedPageIds([...todo.linkedPageIds, newId]);
      const updated = await patchTodo(todo.id, { linkedPageIds: nextIds }, "新建关联页面失败");
      if (updated && shouldOpenPeek) openPeek(newId);
    } catch (error) {
      toast(error instanceof Error ? error.message : "新建关联页面失败", "error");
    }
  }, [createDocumentAndSave, openPeek, patchTodo, toast]);

  const handleAttachFilesToTodo = useCallback(async (todo: TodoDto, files: File[], baseTree?: BlockTree): Promise<void> => {
    if (!files.length) return;
    const refusal = refuseFiles(files);
    if (refusal) { toast(refusal, "error"); return; }
    try {
      const uploaded: StoredFile[] = [];
      for (const file of files) uploaded.push(await uploadTodoFile(file));
      await patchTodo(todo.id, { blockTree: appendFilesToTodoTree(baseTree ?? todo.blockTree, uploaded) }, "上传附件失败");
    } catch (error) {
      toast(error instanceof Error ? error.message : "上传附件失败", "error");
    }
  }, [patchTodo, toast]);

  const handleUnlinkPage = async (todo: TodoDto, pageId: string): Promise<void> => {
    await patchTodo(todo.id, { linkedPageIds: todo.linkedPageIds.filter((id) => id !== pageId) }, "取消关联失败");
  };

  return { handleLinkPageToTodo, handleCreateLinkedPageForTodo, handleAttachFilesToTodo, handleUnlinkPage };
}

export function useTodoActions(opts: TodoActionsOptions) {
  const { todos, activeTodos, colorLabels, tzOffset, todoNav, draggingIdRef, setTodos, setColorLabels, bumpTodoRefresh, toast } = opts;

  const patchTodo: PatchTodoFn = useCallback(async (todoId, payload, errMsg, successMsg) => {
    try {
      const updated = await updateTodo(todoId, payload);
      setTodos((cur) => cur.map((item) => (item.id === todoId ? updated : item)));
      bumpTodoRefresh();
      if (successMsg) toast(successMsg, "success");
      return updated;
    } catch (error) {
      toast(error instanceof Error ? error.message : errMsg, "error");
      return null;
    }
  }, [bumpTodoRefresh, setTodos, toast]);

  const linkActions = useTodoLinkAndMediaActions(opts, patchTodo);

  const handleToggleComplete = async (todo: TodoDto): Promise<void> => {
    const wasCompleted = todo.completed;
    const prevCompletedAt = todo.completedAt;
    const updated = await patchTodo(todo.id, wasCompleted ? { completed: false, completedAt: null } : { completed: true }, "更新状态失败");
    if (!updated) return;
    toast(wasCompleted ? "已撤回为未完成" : "已完成，已归档至完成日志", "success", {
      action: {
        label: "撤销",
        onClick: () => {
          void updateTodo(todo.id, wasCompleted ? { completed: true, completedAt: prevCompletedAt } : { completed: false, completedAt: null })
            .then((reverted) => {
              setTodos((cur) => cur.map((item) => (item.id === todo.id ? reverted : item)));
              bumpTodoRefresh();
            })
            .catch(() => undefined);
        },
      },
    });
  };

  const handleSaveTitle = async (todo: TodoDto, nextTitleContent: InlineContent): Promise<void> => {
    await patchTodo(todo.id, { titleContent: nextTitleContent }, "保存标题失败");
  };

  const handleSaveDetail = useCallback(async (todo: TodoDto, nextTree: BlockTree): Promise<void> => {
    await patchTodo(todo.id, { blockTree: nextTree }, "保存备注失败");
  }, [patchTodo]);

  const handleTogglePin = async (todo: TodoDto): Promise<void> => {
    await patchTodo(todo.id, { pinned: !todo.pinned }, "置顶操作失败");
  };

  const handleSetTodoColor = async (todo: TodoDto, nextColor: ColorName | null): Promise<void> => {
    await patchTodo(todo.id, { color: nextColor }, "设置颜色失败");
  };

  const handleSaveColorLabel = async (color: ColorName, rawLabel: string): Promise<void> => {
    const trimmed = rawLabel.trim();
    const prev = colorLabels;
    const optimistic = { ...prev };
    if (trimmed) optimistic[color] = trimmed; else delete optimistic[color];
    setColorLabels(optimistic);
    try {
      const res = await updateTodoColorLabels({ [color]: trimmed || null });
      setColorLabels(res.colorLabels ?? {});
    } catch (error) {
      setColorLabels(prev);
      toast(error instanceof Error ? error.message : "更新颜色名称失败", "error");
    }
  };

  const handleTrash = async (todo: TodoDto): Promise<void> => {
    try {
      await trashTodo(todo.id);
      setTodos((cur) => cur.filter((item) => item.id !== todo.id));
      bumpTodoRefresh();
      toast("已移入回收站", "success", {
        action: { label: "撤销", onClick: () => { void restoreTodo(todo.id).then(() => bumpTodoRefresh()).catch(() => undefined); } },
      });
    } catch (error) {
      toast(error instanceof Error ? error.message : "删除待办失败", "error");
    }
  };

  const handleSaveBackfill = async (todoId: string, completedAtIso: string): Promise<void> => {
    await patchTodo(todoId, { completed: true, completedAt: completedAtIso }, "更新时间失败", "已更新完成时间");
  };

  const handleUncompleteFromPopover = async (todoId: string): Promise<void> => {
    await patchTodo(todoId, { completed: false, completedAt: null }, "操作失败", "已移回待办清单");
  };

  const handleDropOnRow = async (targetTodoId: string, position: "before" | "after"): Promise<void> => {
    const draggedId = draggingIdRef.current;
    draggingIdRef.current = null;
    if (!draggedId || draggedId === targetTodoId) return;
    const nextOrder = computeDropOrder(activeTodos, draggedId, targetTodoId, position);
    if (nextOrder === null) return;
    try {
      const updated = await updateTodo(draggedId, { order: nextOrder });
      setTodos((cur) => cur.map((item) => (item.id === draggedId ? updated : item)));
      bumpTodoRefresh();
    } catch { /* Preserve server state on order error. */ }
  };

  const handleCopyDayMarkdown = async (): Promise<void> => {
    if (todoNav.kind !== "day") return;
    const md = formatTodosDayMarkdown(
      todoNav.date,
      todos.map((item) => ({
        title: item.title, titleContent: item.titleContent, createdAt: item.createdAt,
        completedAt: item.completedAt ?? item.createdAt, linkedPages: item.linkedPages,
        note: item.note, noteMarkdown: item.noteMarkdown,
      })),
      new Date(),
      tzOffset,
    );
    try { await copyText(md); toast("已复制日报 Markdown", "success"); }
    catch { toast("复制失败，请手动选中复制", "error"); }
  };

  return {
    patchTodo, ...linkActions, handleToggleComplete, handleSaveTitle, handleSaveDetail,
    handleTogglePin, handleSetTodoColor, handleSaveColorLabel, handleTrash,
    handleSaveBackfill, handleUncompleteFromPopover, handleDropOnRow, handleCopyDayMarkdown,
  };
}
