import {
  useCallback,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type KeyboardEvent as ReactKeyboardEvent,
  type MutableRefObject,
  type SetStateAction,
} from "react";
import type { MemoQuickFilter } from "../../workspace/ui-context";
import { BLOCK_ORDER_STEP, orderedBlocks } from "../../core/block-tree";
import { createId } from "../../core/ids";
import { extractTagsFromBlockTree, memoSummaryTitle } from "../../core/memos";
import type { BlockMutation, BlockTree, NotePage, WorkspacePreferences } from "../../core/types";
import {
  createMemo,
  promoteMemo,
  trashMemo,
  updateMemo,
  uploadMemoFile,
  type MemoCommentDto,
  type MemoCounts,
  type MemoDto,
} from "./memo-api";
import {
  appendAudioBlockToTree,
  attachmentsOfMemoTree,
  buildOptimisticMemo,
  hasTreeContent,
  insertMemoInOrder,
  makeStandalonePage,
  memoMatchesActiveView,
  mentionsOfMemoTree,
  mergeTagPaths,
  plainTextOfMemoTree,
  treeSignature,
  type ActiveRecorderTarget,
  type EditingMemoState,
} from "./memo-helpers";
import type { MemoComposerHandle } from "./MemoComposer";
import type { VoiceRecordingResult } from "./useVoiceRecorder";

export interface MemoMutationDeps {
  memoQuickFilter: MemoQuickFilter;
  memoTagFilter: string | null;
  debouncedQuery: string;
  allPagesRef: MutableRefObject<Record<string, NotePage>>;
  memosRef: MutableRefObject<MemoDto[]>;
  composerHandleRef: MutableRefObject<MemoComposerHandle | null>;
  clientKeysRef: MutableRefObject<Map<string, string>>;
  pendingCreatesRef: MutableRefObject<Map<string, Promise<MemoDto | MemoCommentDto>>>;
  resolvedIdsRef: MutableRefObject<Map<string, string>>;
  keyOf(id: string): string;
  resolveServerId(id: string): Promise<string | null>;
  setMemos: Dispatch<SetStateAction<MemoDto[]>>;
  setCounts: Dispatch<SetStateAction<MemoCounts>>;
  setAllTagPaths: Dispatch<SetStateAction<string[]>>;
  setExpandedComments: Dispatch<SetStateAction<Record<string, boolean>>>;
  setExpandedLong: Dispatch<SetStateAction<Record<string, boolean>>>;
  setActiveRecorder: Dispatch<SetStateAction<ActiveRecorderTarget | null>>;
  setUploadingAudio: Dispatch<SetStateAction<boolean>>;
  setPromoteTarget: Dispatch<SetStateAction<MemoDto | null>>;
  setFlashTarget: Dispatch<SetStateAction<{ memoId: string; commentId: string | null } | null>>;
  flashCard(id: string): void;
  notifyExternalMemoRefresh(options?: { refreshTags?: boolean }): void;
  createPage(parentId?: string | null, kind?: NotePage["kind"], options?: { title?: string }): string | null;
  applyBlockMutations(pageId: string, mutations: BlockMutation[]): void;
  openLocatedPage(wanted: string): Promise<boolean>;
  setPreference<K extends keyof WorkspacePreferences>(key: K, value: WorkspacePreferences[K]): void;
  toast(message: string, tone?: "info" | "success" | "error"): void;
}

function useMemoInlineEditing(deps: MemoMutationDeps) {
  const {
    allPagesRef, memosRef, keyOf, resolveServerId, setMemos, setCounts,
    setAllTagPaths, setExpandedLong, setActiveRecorder, setUploadingAudio,
    notifyExternalMemoRefresh, toast,
  } = deps;
  const [editingMemo, setEditingMemo] = useState<EditingMemoState | null>(null);
  const editingMemoRef = useRef(editingMemo);
  editingMemoRef.current = editingMemo;
  const savingMemoIdRef = useRef<string | null>(null);

  const startEditMemo = useCallback((memo: MemoDto) => {
    setExpandedLong((prev) => (prev[memo.id] ? prev : { ...prev, [memo.id]: true }));
    const cloned = structuredClone(memo.blockTree);
    setEditingMemo({ sessionKey: keyOf(memo.id), memo, tree: cloned, baseSig: treeSignature(cloned) });
  }, [keyOf, setExpandedLong]);

  const changeEditingMemoTree = useCallback((memoClientKey: string, nextTree: BlockTree) => {
    setEditingMemo((prev) => {
      if (!prev || prev.sessionKey !== memoClientKey) return prev;
      const updated = { ...prev, tree: nextTree };
      editingMemoRef.current = updated;
      return updated;
    });
  }, []);

  const commitEditMemo = useCallback(async () => {
    const current = editingMemoRef.current;
    if (!current || savingMemoIdRef.current === current.sessionKey) return;
    if (treeSignature(current.tree) === current.baseSig) {
      setEditingMemo((curr) => (curr?.sessionKey === current.sessionKey ? null : curr));
      return;
    }
    if (!hasTreeContent(current.tree)) {
      setEditingMemo((curr) => (curr?.sessionKey === current.sessionKey ? null : curr));
      toast("闪念内容不能为空。", "error");
      return;
    }
    savingMemoIdRef.current = current.sessionKey;
    setEditingMemo((curr) => (curr?.sessionKey === current.sessionKey ? null : curr));

    const prevMemo = memosRef.current.find((item) => item.id === current.memo.id) ?? current.memo;
    const nextTree = structuredClone(current.tree);
    const nextText = plainTextOfMemoTree(nextTree, allPagesRef.current);
    const nextTags = extractTagsFromBlockTree(nextTree);
    const untaggedDelta = (nextTags.length === 0 ? 1 : 0) - (prevMemo.tags.length === 0 ? 1 : 0);
    const optimisticUpdated: MemoDto = {
      ...prevMemo, blockTree: nextTree, text: nextText, markdown: nextText,
      summary: memoSummaryTitle(nextText), tags: nextTags,
      attachments: attachmentsOfMemoTree(nextTree), mentions: mentionsOfMemoTree(nextTree, allPagesRef.current),
      updatedAt: new Date().toISOString(),
    };
    setMemos((prev) => prev.map((item) => (item.id === current.memo.id ? optimisticUpdated : item)));
    if (untaggedDelta !== 0) setCounts((prev) => ({ ...prev, untagged: Math.max(0, prev.untagged + untaggedDelta) }));
    if (nextTags.length) setAllTagPaths((prev) => mergeTagPaths(prev, nextTags));

    try {
      const serverId = await resolveServerId(current.memo.id);
      if (!serverId) throw new Error("闪念尚未完成保存，请稍后重试。");
      const updated = await updateMemo(serverId, { blockTree: nextTree }) as MemoDto;
      setMemos((prev) => prev.map((item) => (item.id === serverId || item.id === current.memo.id ? updated : item)));
      notifyExternalMemoRefresh({ refreshTags: prevMemo.tags.join(",") !== updated.tags.join(",") });
    } catch (reason) {
      setMemos((prev) => prev.map((item) => (item.id === current.memo.id ? prevMemo : item)));
      if (untaggedDelta !== 0) setCounts((prev) => ({ ...prev, untagged: Math.max(0, prev.untagged - untaggedDelta) }));
      toast(reason instanceof Error ? reason.message : "保存修改失败。", "error");
    } finally {
      if (savingMemoIdRef.current === current.sessionKey) savingMemoIdRef.current = null;
    }
  }, [allPagesRef, memosRef, notifyExternalMemoRefresh, resolveServerId, setAllTagPaths, setCounts, setMemos, toast]);

  const handleEditMemoShortcut = useCallback((event: ReactKeyboardEvent) => {
    if (event.key === "Escape") { setEditingMemo(null); return true; }
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") { void commitEditMemo(); return true; }
    return false;
  }, [commitEditMemo]);

  const handleEditMemoVoiceComplete = useCallback(async (memoId: string, result: VoiceRecordingResult) => {
    setUploadingAudio(true);
    try {
      const stored = await uploadMemoFile(result.file, { duration: result.duration });
      setEditingMemo((prev) => (prev && prev.memo.id === memoId ? { ...prev, tree: appendAudioBlockToTree(prev.tree, stored).tree } : prev));
      setActiveRecorder(null);
    } catch (reason) {
      toast(reason instanceof Error ? reason.message : "上传录音失败。", "error");
    } finally {
      setUploadingAudio(false);
    }
  }, [setActiveRecorder, setUploadingAudio, toast]);

  const editingMemoPage = useMemo(
    () => (editingMemo ? makeStandalonePage(`memo-edit-${editingMemo.sessionKey}`, editingMemo.tree) : null),
    [editingMemo],
  );

  return {
    editingMemo, setEditingMemo, editingMemoPage,
    startEditMemo, changeEditingMemoTree, commitEditMemo,
    handleEditMemoShortcut, handleEditMemoVoiceComplete,
  };
}

function useMemoCreateActions(
  deps: MemoMutationDeps,
  setEditingMemo: Dispatch<SetStateAction<EditingMemoState | null>>,
) {
  const {
    memoQuickFilter, memoTagFilter, debouncedQuery, allPagesRef, memosRef,
    composerHandleRef, clientKeysRef, pendingCreatesRef, resolvedIdsRef,
    setMemos, setCounts, setAllTagPaths, setExpandedComments, setExpandedLong,
    setFlashTarget, flashCard, notifyExternalMemoRefresh, createPage,
    applyBlockMutations, setPreference, toast,
  } = deps;
  const [failedMemos, setFailedMemos] = useState<Record<string, { tree: BlockTree; error: string }>>({});

  const persistOptimisticMemo = useCallback((tempId: string, latest: BlockTree, optimistic: MemoDto) => {
    const req = createMemo({ blockTree: latest }) as Promise<MemoDto>;
    pendingCreatesRef.current.set(tempId, req);
    void req
      .then((created) => {
        pendingCreatesRef.current.delete(tempId);
        resolvedIdsRef.current.set(tempId, created.id);
        clientKeysRef.current.set(created.id, clientKeysRef.current.get(tempId) ?? tempId);
        setFailedMemos((prev) => { if (!prev[tempId]) return prev; const next = { ...prev }; delete next[tempId]; return next; });
        setMemos((prev) => prev.map((item) => {
          if (item.id !== tempId) return item;
          const keptLocalEdit = item.blockTree !== optimistic.blockTree;
          return {
            ...created,
            ...(keptLocalEdit ? {
              blockTree: item.blockTree, text: item.text, markdown: item.markdown,
              summary: item.summary, tags: item.tags, attachments: item.attachments, mentions: item.mentions,
            } : {}),
            pinned: item.pinned || created.pinned,
            comments: item.comments.length ? item.comments.map((c) => ({ ...c, parentId: created.id })) : created.comments,
            commentCount: Math.max(created.commentCount, item.commentCount),
          };
        }));
        setEditingMemo((curr) => (curr && curr.memo.id === tempId ? { ...curr, memo: { ...created, blockTree: curr.memo.blockTree } } : curr));
        setExpandedComments((prev) => (prev[tempId] ? { ...prev, [created.id]: true } : prev));
        setExpandedLong((prev) => (prev[tempId] ? { ...prev, [created.id]: true } : prev));
        setFlashTarget((curr) => (curr && curr.memoId === tempId ? { ...curr, memoId: created.id } : curr));
        if (created.tags.length) setAllTagPaths((prev) => mergeTagPaths(prev, created.tags));
        notifyExternalMemoRefresh({ refreshTags: created.tags.length > 0 });
      })
      .catch((reason) => {
        pendingCreatesRef.current.delete(tempId);
        const msg = reason instanceof Error ? reason.message : "发送闪念失败。";
        toast(msg, "error");
        if (composerHandleRef.current?.tryRestoreDraft(latest)) {
          setMemos((prev) => prev.filter((item) => item.id !== tempId));
          setCounts((prev) => ({
            ...prev,
            all: Math.max(0, prev.all - 1),
            untagged: optimistic.tags.length === 0 ? Math.max(0, prev.untagged - 1) : prev.untagged,
          }));
        } else {
          setFailedMemos((prev) => ({ ...prev, [tempId]: { tree: latest, error: msg } }));
        }
      });
  }, [clientKeysRef, composerHandleRef, notifyExternalMemoRefresh, pendingCreatesRef, resolvedIdsRef, setAllTagPaths, setCounts, setEditingMemo, setExpandedComments, setExpandedLong, setFlashTarget, setMemos, toast]);

  const handleSubmitComposerTree = useCallback((latest: BlockTree) => {
    const tempId = `__pending_memo_${createId("memo")}`;
    clientKeysRef.current.set(tempId, tempId);
    const optimistic = buildOptimisticMemo(tempId, latest, allPagesRef.current, new Date().toISOString());
    setCounts((prev) => ({
      ...prev, all: prev.all + 1, untagged: optimistic.tags.length === 0 ? prev.untagged + 1 : prev.untagged,
    }));
    if (optimistic.tags.length) setAllTagPaths((prev) => mergeTagPaths(prev, optimistic.tags));
    if (memoMatchesActiveView(optimistic, memoQuickFilter, memoTagFilter, debouncedQuery)) {
      setMemos((prev) => insertMemoInOrder(prev, optimistic));
      flashCard(tempId);
    } else if (memoTagFilter) {
      toast(`已发送（未含 #${memoTagFilter}，已归入全部闪念）`, "info");
    } else {
      toast("已发送，已归入全部闪念", "info");
    }
    persistOptimisticMemo(tempId, latest, optimistic);
  }, [allPagesRef, clientKeysRef, debouncedQuery, flashCard, memoQuickFilter, memoTagFilter, persistOptimisticMemo, setAllTagPaths, setCounts, setMemos, toast]);

  const handleSaveOfflineNote = useCallback((pageTitle: string, latest: BlockTree) => {
    const pageId = createPage(null, "document", { title: pageTitle });
    if (!pageId) return;
    const blocks = orderedBlocks(latest, null).filter((block) => (
      block.kind === "divider"
      || (block.kind === "file" && Boolean(block.file))
      || block.content.some((run) => Boolean(run.mention) || Boolean(run.text.trim()))
    ));
    if (blocks.length > 0) {
      applyBlockMutations(pageId, blocks.map((block, index) => ({
        action: "put" as const,
        block: { ...block, order: (index + 1) * BLOCK_ORDER_STEP },
      })));
    }
    setPreference("sidebar_view", "files");
    toast("已保存为离线笔记，联网后将自动同步", "info");
  }, [applyBlockMutations, createPage, setPreference, toast]);

  const retryFailedMemo = useCallback((tempId: string) => {
    const failed = failedMemos[tempId];
    const existing = memosRef.current.find((item) => item.id === tempId);
    if (!failed || !existing) return;
    setFailedMemos((prev) => { const next = { ...prev }; delete next[tempId]; return next; });
    persistOptimisticMemo(tempId, failed.tree, existing);
  }, [failedMemos, memosRef, persistOptimisticMemo]);

  const discardFailedMemo = useCallback((tempId: string) => {
    const existing = memosRef.current.find((item) => item.id === tempId);
    setFailedMemos((prev) => { const next = { ...prev }; delete next[tempId]; return next; });
    setMemos((prev) => prev.filter((item) => item.id !== tempId));
    if (existing) {
      setCounts((prev) => ({
        ...prev,
        all: Math.max(0, prev.all - 1),
        untagged: existing.tags.length === 0 ? Math.max(0, prev.untagged - 1) : prev.untagged,
      }));
    }
  }, [memosRef, setCounts, setMemos]);

  return {
    failedMemos, handleSubmitComposerTree, handleSaveOfflineNote,
    retryFailedMemo, discardFailedMemo,
  };
}

export function useMemoMutations(deps: MemoMutationDeps) {
  const editing = useMemoInlineEditing(deps);
  const creation = useMemoCreateActions(deps, editing.setEditingMemo);
  const {
    memoQuickFilter, resolveServerId, setMemos, setCounts, setPromoteTarget,
    notifyExternalMemoRefresh, openLocatedPage, setPreference, toast,
  } = deps;

  const togglePinMemo = useCallback(async (memo: MemoDto) => {
    const nextPinned = !memo.pinned;
    const optimistic: MemoDto = { ...memo, pinned: nextPinned };
    setCounts((prev) => ({ ...prev, pinned: Math.max(0, prev.pinned + (nextPinned ? 1 : -1)) }));
    setMemos((prev) => (memoQuickFilter === "pinned" && !nextPinned ? prev.filter((item) => item.id !== memo.id) : insertMemoInOrder(prev, optimistic)));
    try {
      const serverId = await resolveServerId(memo.id);
      if (!serverId) throw new Error("闪念尚未完成保存，请稍后重试。");
      const updated = await updateMemo(serverId, { pinned: nextPinned }) as MemoDto;
      setMemos((prev) => (memoQuickFilter === "pinned" && !updated.pinned
        ? prev.filter((item) => item.id !== serverId && item.id !== memo.id)
        : insertMemoInOrder(prev.filter((item) => item.id !== memo.id), updated)));
      notifyExternalMemoRefresh();
    } catch (reason) {
      setCounts((prev) => ({ ...prev, pinned: Math.max(0, prev.pinned + (nextPinned ? -1 : 1)) }));
      setMemos((prev) => insertMemoInOrder(prev, memo));
      toast(reason instanceof Error ? reason.message : "更新置顶状态失败。", "error");
    }
  }, [memoQuickFilter, notifyExternalMemoRefresh, resolveServerId, setCounts, setMemos, toast]);

  const toggleTodoBlock = useCallback(async (memo: MemoDto, blockId: string, nextChecked: boolean) => {
    const existingBlock = memo.blockTree.by_id[blockId];
    if (!existingBlock || existingBlock.kind !== "todo") return;
    const nextTree: BlockTree = { by_id: { ...memo.blockTree.by_id, [blockId]: { ...existingBlock, checked: nextChecked } } };
    const prevTree = memo.blockTree;
    setMemos((prev) => prev.map((item) => (item.id === memo.id ? { ...item, blockTree: nextTree } : item)));
    try {
      const serverId = await resolveServerId(memo.id);
      if (!serverId) throw new Error("闪念尚未完成保存，请稍后重试。");
      const updated = await updateMemo(serverId, { blockTree: nextTree }) as MemoDto;
      setMemos((prev) => prev.map((item) => (item.id === serverId || item.id === memo.id ? updated : item)));
    } catch (reason) {
      setMemos((prev) => prev.map((item) => (item.id === memo.id ? { ...item, blockTree: prevTree } : item)));
      toast(reason instanceof Error ? reason.message : "更新待办状态失败。", "error");
    }
  }, [resolveServerId, setMemos, toast]);

  const handleTrashMemo = useCallback(async (memo: MemoDto) => {
    if (creation.failedMemos[memo.id]) { creation.discardFailedMemo(memo.id); return; }
    setMemos((prev) => prev.filter((item) => item.id !== memo.id));
    setCounts((prev) => ({
      all: Math.max(0, prev.all - 1),
      pinned: memo.pinned ? Math.max(0, prev.pinned - 1) : prev.pinned,
      commented: memo.commentCount > 0 ? Math.max(0, prev.commented - 1) : prev.commented,
      untagged: memo.tags.length === 0 ? Math.max(0, prev.untagged - 1) : prev.untagged,
      trashed: prev.trashed + 1,
    }));
    toast("已移入回收站", "info");
    try {
      const serverId = await resolveServerId(memo.id);
      if (!serverId) throw new Error("闪念尚未完成保存，请稍后重试。");
      await trashMemo(serverId);
      notifyExternalMemoRefresh({ refreshTags: memo.tags.length > 0 });
    } catch (reason) {
      setMemos((prev) => insertMemoInOrder(prev, memo));
      setCounts((prev) => ({
        all: prev.all + 1,
        pinned: memo.pinned ? prev.pinned + 1 : prev.pinned,
        commented: memo.commentCount > 0 ? prev.commented + 1 : prev.commented,
        untagged: memo.tags.length === 0 ? prev.untagged + 1 : prev.untagged,
        trashed: Math.max(0, prev.trashed - 1),
      }));
      toast(reason instanceof Error ? reason.message : "移入回收站失败。", "error");
    }
  }, [creation, notifyExternalMemoRefresh, resolveServerId, setCounts, setMemos, toast]);

  const confirmPromote = useCallback(async (target: MemoDto, title: string) => {
    try {
      const serverId = await resolveServerId(target.id);
      if (!serverId) throw new Error("闪念尚未完成保存，请稍后重试。");
      const res = await promoteMemo(serverId, title || undefined);
      setPromoteTarget(null);
      notifyExternalMemoRefresh({ refreshTags: target.tags.length > 0 });
      await openLocatedPage(res.page.id);
      setPreference("sidebar_view", "files");
      toast(`已转为正式页面「${res.page.title}」`, "success");
    } catch (reason) {
      toast(reason instanceof Error ? reason.message : "转为正式页面失败。", "error");
    }
  }, [notifyExternalMemoRefresh, openLocatedPage, resolveServerId, setPreference, setPromoteTarget, toast]);

  return {
    ...editing,
    ...creation,
    togglePinMemo,
    toggleTodoBlock,
    handleTrashMemo,
    confirmPromote,
  };
}
