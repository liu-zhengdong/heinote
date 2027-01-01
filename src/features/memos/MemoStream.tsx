import {
  useCallback,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { ReadingWidthHandles } from "../../components/ReadingWidthHandles";
import { inTrash, isPurging, isShelved } from "../../core/page-tree";
import { pagesInSpace } from "../../core/space-navigation";
import type { StoredFile } from "../../core/types";
import { useFold } from "../../hooks/useFold";
import { useActiveEditSurface } from "../../workspace/edit-surface";
import { useUi } from "../../workspace/ui-context";
import { useWorkspace } from "../../workspace/workspace-context";
import { useWorkspaceState } from "../../workspace/workspace-store";
import { useSession } from "../account/AuthGate";
import type { MemoDto } from "./memo-api";
import type { ActiveRecorderTarget } from "./memo-helpers";
import { MemoCard } from "./MemoCard";
import { MemoComposer, type MemoComposerHandle } from "./MemoComposer";
import { MemoFilterToolbar, MemoImageLightbox, MemoPromoteModal, MemoTopBar } from "./MemoModals";
import { useMemoComments } from "./useMemoComments";
import { useMemoFeed, useMemoTargetFlash } from "./useMemoFeed";
import { useMemoMutations } from "./useMemoMutations";
import "./memos.css";

export function MemoStream() {
  const { selectPage, setPreference, openLocatedPage, spaces, createPage, applyBlockMutations } = useWorkspace();
  const { offlineSession } = useSession();
  const mobile = useFold();
  const activeSurface = useActiveEditSurface();
  const {
    memoQuickFilter,
    setMemoQuickFilter,
    memoTagFilter,
    setMemoTagFilter,
    memoTarget,
    memoRefreshNonce,
    bumpMemoRefresh,
    memoFocusNonce,
    pendingMemoShare,
    setPendingMemoShare,
    toast,
  } = useUi();

  const allPages = useWorkspaceState((state) => state.pages);
  const allPagesRef = useRef(allPages);
  allPagesRef.current = allPages;
  const personalPages = useMemo(() => {
    const scoped = pagesInSpace(allPages, spaces, "personal");
    return Object.values(scoped)
      .filter((page) => page.kind !== "memo" && page.kind !== "todo" && !inTrash(allPages, page.id) && !isPurging(allPages, page.id) && !isShelved(allPages, page.id))
      .toSorted((left, right) => (right.updated_at ?? "").localeCompare(left.updated_at ?? ""));
  }, [allPages, spaces]);

  const [expandedComments, setExpandedComments] = useState<Record<string, boolean>>({});
  const [expandedLong, setExpandedLong] = useState<Record<string, boolean>>({});
  const [activeRecorder, setActiveRecorder] = useState<ActiveRecorderTarget | null>(null);
  const [uploadingAudio, setUploadingAudio] = useState(false);
  const [promoteTarget, setPromoteTarget] = useState<MemoDto | null>(null);
  const [previewFile, setPreviewFile] = useState<StoredFile | null>(null);

  const composerHandleRef = useRef<MemoComposerHandle | null>(null);
  const hadSelectionOnPointerDownRef = useRef(false);
  const pointerDownPosRef = useRef<{ x: number; y: number } | null>(null);
  const surfaceRef = useRef<HTMLElement | null>(null);

  const feed = useMemoFeed({
    memoQuickFilter, memoTagFilter, memoTarget, memoRefreshNonce, bumpMemoRefresh, offlineSession, toast,
  });

  const expandCommentsForMemo = useCallback((memoId: string) => {
    setExpandedComments((prev) => ({ ...prev, [memoId]: true }));
  }, []);
  const { flashTarget, setFlashTarget, flashCard } = useMemoTargetFlash(memoTarget, feed.memos.length, expandCommentsForMemo);

  const comments = useMemoComments(useMemo(() => ({
    memosRef: feed.memosRef,
    allPagesRef,
    clientKeysRef: feed.clientKeysRef,
    pendingCreatesRef: feed.pendingCreatesRef,
    resolvedIdsRef: feed.resolvedIdsRef,
    keyOf: feed.keyOf,
    resolveServerId: feed.resolveServerId,
    setMemos: feed.setMemos,
    setCounts: feed.setCounts,
    setExpandedComments,
    setActiveRecorder,
    setUploadingAudio,
    notifyExternalMemoRefresh: feed.notifyExternalMemoRefresh,
    toast,
  }), [feed.clientKeysRef, feed.keyOf, feed.memosRef, feed.notifyExternalMemoRefresh, feed.pendingCreatesRef, feed.resolveServerId, feed.resolvedIdsRef, feed.setCounts, feed.setMemos, toast]));

  const mutations = useMemoMutations({
    memoQuickFilter,
    memoTagFilter,
    debouncedQuery: feed.debouncedQuery,
    allPagesRef,
    memosRef: feed.memosRef,
    composerHandleRef,
    clientKeysRef: feed.clientKeysRef,
    pendingCreatesRef: feed.pendingCreatesRef,
    resolvedIdsRef: feed.resolvedIdsRef,
    keyOf: feed.keyOf,
    resolveServerId: feed.resolveServerId,
    setMemos: feed.setMemos,
    setCounts: feed.setCounts,
    setAllTagPaths: feed.setAllTagPaths,
    setExpandedComments,
    setExpandedLong,
    setActiveRecorder,
    setUploadingAudio,
    setPromoteTarget,
    setFlashTarget,
    flashCard,
    notifyExternalMemoRefresh: feed.notifyExternalMemoRefresh,
    createPage,
    applyBlockMutations,
    openLocatedPage,
    setPreference,
    toast,
  });

  const handleFollowLink = useCallback((pageId: string) => {
    if (!pageId || !allPages[pageId]) return;
    selectPage(pageId);
    setPreference("sidebar_view", "files");
  }, [allPages, selectPage, setPreference]);

  const handleToggleTag = useCallback((tag: string) => {
    setMemoTagFilter(memoTagFilter === tag ? null : tag);
    setMemoQuickFilter("all");
  }, [memoTagFilter, setMemoQuickFilter, setMemoTagFilter]);

  const scrollSurfaceTop = useCallback(() => {
    surfaceRef.current?.scrollTo({ top: 0, behavior: "smooth" });
  }, []);

  const handleBodyPointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const sel = window.getSelection();
    const container = event.currentTarget;
    hadSelectionOnPointerDownRef.current = Boolean(
      sel && !sel.isCollapsed && ((sel.anchorNode && container.contains(sel.anchorNode)) || (sel.focusNode && container.contains(sel.focusNode))),
    );
    pointerDownPosRef.current = { x: event.clientX, y: event.clientY };
  }, []);

  const shouldIgnoreBodyClick = useCallback((event: ReactMouseEvent<HTMLDivElement>): boolean => {
    const hadSel = hadSelectionOnPointerDownRef.current;
    hadSelectionOnPointerDownRef.current = false;
    const down = pointerDownPosRef.current;
    pointerDownPosRef.current = null;
    if (hadSel) return true;
    const sel = window.getSelection();
    const container = event.currentTarget;
    if (sel && (!sel.isCollapsed || sel.toString()) && ((sel.anchorNode && container.contains(sel.anchorNode)) || (sel.focusNode && container.contains(sel.focusNode)))) return true;
    if (down && Math.hypot(event.clientX - down.x, event.clientY - down.y) > 8) return true;
    if ((event.target as HTMLElement).closest("button, [role='button'], a, input, audio, .audio-player")) return true;
    return false;
  }, []);

  return (
    <div className="memo-stream-shell">
      <MemoTopBar
        mobile={mobile}
        activeSurface={activeSurface}
        memoTagFilter={memoTagFilter}
        onResetFilters={() => { setMemoTagFilter(null); setMemoQuickFilter("all"); }}
        onClearTag={() => setMemoTagFilter(null)}
      />

      <main ref={surfaceRef} className="page-surface scroller memo-page-surface" aria-label="闪念卡片流">
        <div className="memo-col">
          <div className="memo-head">
            <h1 className="memo-head__title">{memoTagFilter ? `#${memoTagFilter}` : "闪念"}</h1>
            {memoTagFilter || memoQuickFilter !== "all" || feed.streamQuery.trim() ? (
              <span className="memo-head__count">共 {feed.memos.length} 条</span>
            ) : feed.counts.all > 0 ? (
              <span className="memo-head__count">{feed.counts.all} 条</span>
            ) : null}
          </div>

          <MemoComposer
            mobile={mobile}
            offlineSession={offlineSession}
            focusNonce={memoFocusNonce}
            pendingMemoShare={pendingMemoShare}
            allTagPaths={feed.allTagPaths}
            personalPages={personalPages}
            activeRecorder={activeRecorder}
            uploadingAudio={uploadingAudio}
            handleRef={composerHandleRef}
            onConsumePendingShare={() => setPendingMemoShare(null)}
            onSetActiveRecorder={setActiveRecorder}
            onSetUploadingAudio={setUploadingAudio}
            onSubmitTree={mutations.handleSubmitComposerTree}
            onSaveOfflineNote={mutations.handleSaveOfflineNote}
            onFollowLink={handleFollowLink}
            onScrollTop={scrollSurfaceTop}
            toast={toast}
            readingHandles={<ReadingWidthHandles scopeRef={surfaceRef} anchor="memo-composer" disabled={mobile} />}
          />

          <MemoFilterToolbar
            counts={feed.counts}
            memoQuickFilter={memoQuickFilter}
            memoTagFilter={memoTagFilter}
            streamQuery={feed.streamQuery}
            allTagPaths={feed.allTagPaths}
            onSelectQuickFilter={setMemoQuickFilter}
            onChangeQuery={feed.setStreamQuery}
            onSelectTagFilter={setMemoTagFilter}
          />

          {feed.paging.loading ? (
            <div className="page-loading" aria-busy="true">
              <span className="page-loading__line" />
              <span className="page-loading__line" />
              <span className="page-loading__line" />
            </div>
          ) : feed.memos.length ? (
            <div className="memo-feed">
              {feed.memos.map((memo) => {
                const memoClientKey = feed.keyOf(memo.id);
                return (
                  <MemoCard
                    key={memoClientKey}
                    memo={memo}
                    memoClientKey={memoClientKey}
                    mobile={mobile}
                    allPages={allPages}
                    isEditing={mutations.editingMemo?.sessionKey === memoClientKey}
                    editingMemoPage={mutations.editingMemoPage}
                    editingComment={comments.editingComment}
                    editingCommentPage={comments.editingCommentPage}
                    failedEntry={mutations.failedMemos[memo.id]}
                    isLongExpanded={Boolean(expandedLong[memo.id])}
                    isCommentsOpen={Boolean(expandedComments[memo.id])}
                    isFlashing={flashTarget?.memoId === memo.id}
                    flashCommentId={flashTarget?.commentId ?? null}
                    activeRecorder={activeRecorder}
                    uploadingAudio={uploadingAudio}
                    keyOf={feed.keyOf}
                    onOpenComments={() => setExpandedComments((prev) => ({ ...prev, [memo.id]: true }))}
                    onCloseComments={() => setExpandedComments((prev) => ({ ...prev, [memo.id]: false }))}
                    onFocusCommentInput={() => {
                      setExpandedComments((prev) => ({ ...prev, [memo.id]: true }));
                      requestAnimationFrame(() => document.getElementById(`memo-comment-input-${memo.id}`)?.focus());
                    }}
                    onTogglePin={() => void mutations.togglePinMemo(memo)}
                    onStartEditMemo={() => mutations.startEditMemo(memo)}
                    onChangeEditingMemoTree={(nextTree) => mutations.changeEditingMemoTree(memoClientKey, nextTree)}
                    onCommitEditMemo={mutations.commitEditMemo}
                    onCancelEditMemo={() => mutations.setEditingMemo(null)}
                    onEditMemoShortcut={mutations.handleEditMemoShortcut}
                    onEditMemoVoiceComplete={(res) => mutations.handleEditMemoVoiceComplete(memo.id, res)}
                    onPromote={() => setPromoteTarget(memo)}
                    onTrash={() => void mutations.handleTrashMemo(memo)}
                    onRetryFailed={() => mutations.retryFailedMemo(memo.id)}
                    onDiscardFailed={() => mutations.discardFailedMemo(memo.id)}
                    onToggleLongExpanded={() => setExpandedLong((prev) => ({ ...prev, [memo.id]: !prev[memo.id] }))}
                    onExpandLong={() => setExpandedLong((prev) => ({ ...prev, [memo.id]: true }))}
                    onToggleTodoBlock={(blockId, checked) => void mutations.toggleTodoBlock(memo, blockId, checked)}
                    onStartEditComment={comments.startEditComment}
                    onChangeEditingCommentTree={comments.changeEditingCommentTree}
                    onCommitEditComment={comments.commitEditComment}
                    onCancelEditComment={comments.cancelEditComment}
                    onEditCommentShortcut={comments.handleEditCommentShortcut}
                    onEditCommentVoiceComplete={comments.handleEditCommentVoiceComplete}
                    onRemoveComment={comments.removeComment}
                    onSubmitComment={comments.submitComment}
                    onSetActiveRecorder={setActiveRecorder}
                    onSetUploadingAudio={setUploadingAudio}
                    onBodyPointerDown={handleBodyPointerDown}
                    shouldIgnoreBodyClick={shouldIgnoreBodyClick}
                    onToggleTag={handleToggleTag}
                    onFollowLink={handleFollowLink}
                    onPreviewImage={setPreviewFile}
                    toast={toast}
                  />
                );
              })}

              {feed.paging.hasMore ? (
                <div className="memo-load-more">
                  <button type="button" className="btn btn--outline" disabled={feed.paging.loadingMore} onClick={() => void feed.loadMore()}>
                    {feed.paging.loadingMore ? "正在加载…" : "加载更早的闪念"}
                  </button>
                </div>
              ) : null}
            </div>
          ) : (
            <div className="memo-empty">
              <p>当前筛选下还没有闪念</p>
              <p style={{ fontSize: 12.5 }}>在上方直接写下想法发出，或清除标签筛选</p>
            </div>
          )}
        </div>
      </main>

      <MemoPromoteModal target={promoteTarget} onClose={() => setPromoteTarget(null)} onConfirm={mutations.confirmPromote} />
      <MemoImageLightbox file={previewFile} onClose={() => setPreviewFile(null)} />
    </div>
  );
}
