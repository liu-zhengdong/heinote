import { useCallback, useMemo, useState } from "react";
import type { TodoNavTarget } from "../core/todos";
import type { SharedPayload } from "../platform/pwa";
import type { MemoJumpTarget, MemoQuickFilter, TodoJumpTarget } from "../workspace/ui-context";

/** Orthogonal memo & todo navigation/jump state used by UiProvider. */
export function useMemoTodoUi(onNavigateSurface: () => void) {
  const [memoQuickFilter, setMemoQuickFilter] = useState<MemoQuickFilter>("all");
  const [memoTagFilter, setMemoTagFilter] = useState<string | null>(null);
  const [memoTarget, setMemoTarget] = useState<MemoJumpTarget | null>(null);
  const [memoRefreshNonce, setMemoRefreshNonce] = useState(0);
  const [memoFocusNonce, setMemoFocusNonce] = useState(0);
  const [todoNav, setTodoNav] = useState<TodoNavTarget>({ kind: "active" });
  const [todoTarget, setTodoTarget] = useState<TodoJumpTarget | null>(null);
  const [todoRefreshNonce, setTodoRefreshNonce] = useState(0);
  const [todoFocusNonce, setTodoFocusNonce] = useState(0);
  const [pendingMemoShare, setPendingMemoShare] = useState<SharedPayload | null>(null);

  const openMemo = useCallback((memoId?: string, commentId?: string) => {
    onNavigateSurface();
    if (memoId) {
      setMemoQuickFilter("all");
      setMemoTagFilter(null);
      setMemoTarget((prev) => ({ memoId, ...(commentId ? { commentId } : {}), nonce: (prev?.nonce ?? 0) + 1 }));
    }
  }, [onNavigateSurface]);

  const bumpMemoRefresh = useCallback(() => {
    setMemoRefreshNonce((value) => value + 1);
  }, []);

  const focusMemoComposer = useCallback(() => {
    setMemoFocusNonce((value) => value + 1);
  }, []);

  const openTodo = useCallback((id: string, completed?: boolean) => {
    onNavigateSurface();
    setTodoTarget({ id, ...(completed !== undefined ? { completed } : {}), nonce: Date.now() + Math.random() });
  }, [onNavigateSurface]);

  const bumpTodoRefresh = useCallback(() => {
    setTodoRefreshNonce((value) => value + 1);
  }, []);

  const focusTodoComposer = useCallback(() => {
    setTodoFocusNonce((value) => value + 1);
  }, []);

  return useMemo(() => ({
    memoQuickFilter,
    setMemoQuickFilter,
    memoTagFilter,
    setMemoTagFilter,
    memoTarget,
    openMemo,
    memoRefreshNonce,
    bumpMemoRefresh,
    memoFocusNonce,
    focusMemoComposer,
    todoNav,
    setTodoNav,
    todoTarget,
    openTodo,
    todoRefreshNonce,
    bumpTodoRefresh,
    todoFocusNonce,
    focusTodoComposer,
    pendingMemoShare,
    setPendingMemoShare,
  }), [
    bumpMemoRefresh,
    bumpTodoRefresh,
    focusMemoComposer,
    focusTodoComposer,
    memoFocusNonce,
    memoQuickFilter,
    memoRefreshNonce,
    memoTagFilter,
    memoTarget,
    openMemo,
    openTodo,
    pendingMemoShare,
    todoFocusNonce,
    todoNav,
    todoRefreshNonce,
    todoTarget,
  ]);
}
