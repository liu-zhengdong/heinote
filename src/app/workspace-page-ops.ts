import { useCallback, useEffect, useRef, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import { createId, uuid } from "../core/ids";
import { BLOCK_ORDER_STEP, isLoadedPage, linesFor, newPage, orderedBlocks, pageLine, pageName, relinkContent } from "../core/block-tree";
import { databaseRows, newDatabaseConfig, rowKey, rowOrderAfter } from "../features/database/database-model";
import { planDatabaseToDocument, planDocumentToDatabase, planGroupIntoDatabase } from "../features/database/page-convert";
import { markFresh } from "../features/database/fresh";
import { reidentify } from "../features/editor/editor-commands";
import type { BlockMutation, BlockTree, DatabaseConfig, NotePage, PageVersion, SpaceSummary } from "../core/types";
import { canDeletePage as canDeletePageIn, canMovePage as canMovePageIn, canOrderPage as canOrderPageIn, canRestorePage as canRestorePageIn, canShelvePage as canShelvePageIn, canTrashPage as canTrashPageIn, descendantPageIds, inTrash, isOwnedOrdinarySharedRoot, isPurging, normalizeMovedPageIds, pageAncestry, shelvedRoot, spaceOfPage } from "../core/page-tree";
import { comparePages, nextSidebarOrder, planSidebarReorder, SIDEBAR_ORDER_STEP } from "../features/sidebar/tree";
import { firstPageInSpace, navigationSpaceOf } from "../core/space-navigation";
import { renamedTitle } from "../core/title";
import { pageBasis } from "../collaboration/client";
import { publishRecovery } from "../collaboration/recovery";
import type { PlatformClient } from "../platform/client";
import { ApiError } from "../platform/http";
import { isMountScope, requestForScope, wireScopeOf } from "../platform/remote-mounts";
import type { WorkspaceDocument, WorkspaceMutation } from "../platform/workspace-document";
import type { OpenPageMode, PaneId } from "../core/tab-layout";
import { bodyPath, linkIntoParent, trashWrites } from "./page-rows";

/** The fields of a page a caller may change directly; its body is the
 *  editor's, written block by block. */
export type PagePatch = Partial<Omit<NotePage, "id" | "block_tree" | "created_at" | "created_by" | "updated_at" | "updated_by">>;

export interface CreatePageOptions {
  /** Open the page once it exists. On by default: creating a page is usually
   *  the start of writing in it. An inline database is the exception — it is
   *  made to be drawn where you already are, not to take you somewhere else. */
  select?: boolean;
  /** A database's starting shape, in place of the blank one-table default. */
  database?: DatabaseConfig;
  /** Leave the page's block at the end of its parent's body, as Notion does
   *  for a page made from the sidebar. The editor, which leaves its own block
   *  where the caret is, does not ask. */
  block?: boolean;
  /** Its name from the start — a page made from a mention is named by what
   *  was typed after the `@`. */
  title?: string;
  /** Pre-parsed body blocks (e.g. from importing a single Markdown file). */
  blockTree?: BlockTree;
  pane?: PaneId;
  openMode?: OpenPageMode;
}

export interface MovePageOptions {
  /** Target manual sidebar order for the moved/reordered page. */
  sidebarOrder?: number;
  /** Optional sibling re-spacing map produced by `planSidebarReorder`. */
  rewriteOrders?: Record<string, number>;
}

export interface MovePagesOptions {
  /** Target manual sidebar order per moved/reordered page. */
  sidebarOrders?: Record<string, number>;
  /** Optional sibling re-spacing map produced by `planSidebarBatchReorder`. */
  rewriteOrders?: Record<string, number>;
}

/** Active siblings under `parentId` (null: top level of personal navigation). */
function siblingsUnder(pages: Record<string, NotePage>, parentId: string | null): NotePage[] {
  return Object.values(pages).filter((page) => page?.id && !inTrash(pages, page.id) && (page.parent_id ?? null) === parentId);
}

/** A copied page's body: every paragraph under a fresh id — so the copy and
 *  the original can be drawn side by side, a block beside its copy — and its
 *  links to the pages copied with it pointing at their copies. */
function remapPageBlocks(tree: BlockTree, copies: ReadonlyMap<string, string>): BlockTree {
  const fresh = reidentify(tree, () => createId("block"));
  return {
    by_id: Object.fromEntries(Object.values(fresh.by_id).map((block) => [block.id, { ...block, content: relinkContent(block.content, copies) }])),
  };
}

function blankPage(id: string, kind: NotePage["kind"], parentId: string | null, author: string): NotePage {
  return {
    ...newPage(id, kind, parentId, { now: new Date().toISOString(), author }, createId("block")),
    // A database starts as Notion's blank one: a table, and every row's name.
    ...(kind === "database" ? { database: newDatabaseConfig("table", createId("view"), () => createId("property")) } : {}),
    // An app starts unconfigured: no source, no bindings.
    ...(kind === "app" ? { app: {} } : {}),
    // A canvas starts with dotted background preference.
    ...(kind === "canvas" ? { canvas: { background: "dot" as const } } : {}),
  };
}

export interface PageOpsDeps {
  document: WorkspaceDocument | null;
  platform: PlatformClient | null;
  activeSpaceId: string;
  selectedPageId: string;
  selectedRef: MutableRefObject<string>;
  spaces: Record<string, SpaceSummary>;
  spacesRef: MutableRefObject<Record<string, SpaceSummary>>;
  commit(mutations: WorkspaceMutation[], record?: boolean): void;
  selectPage(pageId: string, options?: { pane?: PaneId; mode?: OpenPageMode }): void;
  setSelectedPageId: Dispatch<SetStateAction<string>>;
  setEmptySpaceId: Dispatch<SetStateAction<string>>;
}

export function useWorkspacePageOps({
  document,
  platform,
  activeSpaceId,
  selectedPageId,
  selectedRef,
  spaces,
  spacesRef,
  commit,
  selectPage,
  setSelectedPageId,
  setEmptySpaceId,
}: PageOpsDeps) {
  /* Leaving a page checkpoints it. Without this, page history only ever holds
     renames, and the panel has nothing worth restoring. `checkpointPage`
     discards a snapshot identical to the last one, so simply walking the tree
     records nothing. */
  const previousPageId = useRef("");

  const createPage = useCallback((
    parentId: string | null = null,
    kind: NotePage["kind"] = "document",
    options: CreatePageOptions = {},
  ) => {
    if (!document || !platform) return null;
    parentId ??= spacesRef.current[activeSpaceId]?.knowledgeBase?.homePageId ?? null;
    if (parentId && (!document.state.pages[parentId] || inTrash(document.state.pages, parentId))) return null;
    const scope = parentId ? spaceOfPage(document.state.pages, parentId) : undefined;
    const targetSpace = scope ? spacesRef.current[scope] : undefined;
    if (scope && (!targetSpace || targetSpace.knowledgeBase?.archived || !["owner", "admin", "editor"].includes(targetSpace.role))) return null;
    const id = createId(kind === "database" ? "database" : "page");
    const blank = blankPage(id, kind, parentId, platform.bootstrap.user.displayName);
    const siblings = siblingsUnder(document.state.pages, parentId);
    const ordered: NotePage = { ...blank, sidebar_order: nextSidebarOrder(siblings, Date.now()) };
    const named = options.title ? { ...ordered, title: options.title } : ordered;
    const withBody = kind === "document" && options.blockTree ? { ...named, block_tree: options.blockTree } : named;
    const page = kind === "database" && options.database ? { ...withBody, database: options.database } : withBody;
    const mutations: WorkspaceMutation[] = [{ type: "set", path: ["pages", id], value: page }];
    const parent = parentId ? document.state.pages[parentId] : null;
    if (!parentId) mutations.push({ type: "set", path: ["roots"], value: [...document.state.roots, id] });
    if (options.block) {
      const link = linkIntoParent(parent, pageLine(createId("block"), id));
      if (link.length) mutations.push(...link);
      /* A parent whose body is not pulled in (UC-48) gets its link late:
         the body is pulled, then the line lands among its rows — the page
         is never left out of where it was made. */
      else if (parent && !isLoadedPage(parent)) {
        void document.loadPages([parent.id]).then(() => {
          const fresh = document.state.pages[parent.id];
          if (fresh?.kind === "document") commit(linkIntoParent(fresh, pageLine(createId("block"), id)));
        }).catch(() => undefined);
      }
    }
    commit(mutations);
    if (options.select !== false) {
      markFresh(id);
      selectPage(id, options.pane || options.openMode ? { pane: options.pane, mode: options.openMode } : undefined);
    }
    return id;
  }, [commit, document, platform, activeSpaceId, spacesRef, selectPage]);

  const updatePage = useCallback((pageId: string, patch: PagePatch) => {
    if (!document || !platform) return;
    const current = document.state.pages[pageId];
    if (!current) return;
    // A name renamed as plain words — the page list, "Name…", a database's
    // title — keeps its links on the words the rename did not touch.
    const fields: PagePatch = patch.title !== undefined && !("title_content" in patch)
      ? { ...patch, ...renamedTitle(current, patch.title) }
      : patch;
    /* An emoji icon and a picture icon set one another out. Setting `icon`
     *  to anything — emoji or nothing — drops `icon_image`; setting
     *  `icon_image` empties `icon` (a page record keeps it always: "" is its
     *  empty). */
    if ("icon" in fields && !("icon_image" in fields)) fields.icon_image = undefined;
    else if ("icon_image" in fields && !("icon" in fields)) fields.icon = "";
    const mutations: WorkspaceMutation[] = [];
    for (const [key, value] of Object.entries(fields)) {
      if (JSON.stringify(current[key as keyof NotePage]) === JSON.stringify(value)) continue;
      if (value === undefined) mutations.push({ type: "delete", path: ["pages", pageId, key] });
      else mutations.push({ type: "set", path: ["pages", pageId, key], value });
    }
    if (!mutations.length) return;
    commit([
      ...mutations,
      { type: "set", path: ["pages", pageId, "updated_at"], value: new Date().toISOString() },
      { type: "set", path: ["pages", pageId, "updated_by"], value: platform.bootstrap.user.displayName },
    ]);
  }, [commit, document, platform]);

  const duplicateNow = useCallback((pageId: string, options: { block?: boolean; sameTitle?: boolean; toPersonal?: boolean } = {}) => {
    if (!document || !platform) return null;
    const source = document.state.pages[pageId];
    if (!source) return null;
    const sourceScope = spaceOfPage(document.state.pages, pageId);
    const sourceSpace = sourceScope ? spacesRef.current[sourceScope] : undefined;
    /* Copying out to the member's own space is allowed even for viewers —
       they can already read every word; blocking the copy would be
       ceremonial. The copy is a new page, not a move, so the knowledge-base
       boundary (pages never move in or out) is untouched. */
    if (sourceSpace?.knowledgeBase && !options.toPersonal
        && (sourceSpace.knowledgeBase.homePageId === pageId || sourceSpace.knowledgeBase.archived || sourceSpace.role === "viewer")) return null;
    const now = new Date().toISOString();
    const author = platform.bootstrap.user.displayName;
    const idByOriginal = new Map<string, string>([[pageId, createId(source.kind === "database" ? "database" : "page")]]);
    for (const id of descendantPageIds(document.state.pages, pageId)) idByOriginal.set(id, createId("page"));

    const mutations: WorkspaceMutation[] = [];
    for (const [originalId, copyId] of idByOriginal) {
      const original = document.state.pages[originalId];
      if (!original) continue;
      const title = originalId === pageId && !options.sameTitle ? `${pageName(original)} (copy)` : original.title;
      const copy: NotePage = {
        ...structuredClone(original),
        ...(original.block_tree ? { block_tree: remapPageBlocks(structuredClone(original.block_tree), idByOriginal) } : {}),
        id: copyId,
        // The copy's name keeps the original's links.
        ...renamedTitle(original, title),
        // To the personal space: the copy's root detaches, so its records
        // land in the member's own plane — a fresh private page that can be
        // shared or published like any other.
        parent_id: options.toPersonal && originalId === pageId ? null
          : original.parent_id && idByOriginal.has(original.parent_id)
            ? idByOriginal.get(original.parent_id)!
            : original.parent_id,
        created_at: now,
        updated_at: now,
        created_by: author,
        updated_by: author,
      };
      delete copy.share_space_id;
      if (originalId === pageId) {
        delete copy.shelved;
        delete copy.shelved_at;
      }
      // A row copied with its database keeps its place among the rows; the
      // row copied by itself goes right after the original.
      const database = original.parent_id ? document.state.pages[original.parent_id] : undefined;
      if (database?.kind === "database") {
        copy.row_order = originalId === pageId
          ? rowOrderAfter(databaseRows(document.state.pages, database.id), pageId, Date.now())
          : rowKey(original);
      }
      mutations.push({ type: "set", path: ["pages", copyId], value: copy });
    }

    const rootCopyId = idByOriginal.get(pageId)!;
    const copyParentId = options.toPersonal ? null : (source.parent_id ?? null);
    const copySiblings = siblingsUnder(document.state.pages, copyParentId).sort(comparePages("manual"));
    const copyWrite = mutations.find((item) => item.type === "set" && item.path.length === 2 && item.path[0] === "pages" && item.path[1] === rootCopyId);
    if (copyWrite?.type === "set" && copyWrite.value && typeof copyWrite.value === "object") {
      const copyPage = copyWrite.value as NotePage;
      if (options.toPersonal) {
        copyPage.sidebar_order = nextSidebarOrder(copySiblings, Date.now());
      } else {
        const afterIndex = copySiblings.findIndex((item) => item.id === pageId) + 1;
        const plan = planSidebarReorder(copySiblings, copyPage, afterIndex > 0 ? afterIndex : copySiblings.length, {
          currentSort: "manual",
          now: Date.now(),
          canOrder: (candidateId) => canOrderPageIn(document.state.pages, spacesRef.current, candidateId),
        });
        if (plan) {
          copyPage.sidebar_order = plan.sidebar_order;
          if (plan.rewrite) {
            for (const [siblingId, order] of Object.entries(plan.rewrite)) {
              if (siblingId !== rootCopyId) mutations.push({ type: "set", path: ["pages", siblingId, "sidebar_order"], value: order });
            }
          }
        }
      }
    }
    // The copy's line goes right after the original's, in their parent. A
    // copy bound for the personal space has no parent there — skip the
    // back-reference entirely.
    const holder = !options.toPersonal && source.parent_id ? document.state.pages[source.parent_id] : undefined;
    const home = options.block !== false && holder?.kind === "document" && isLoadedPage(holder) ? linesFor(holder.block_tree, pageId)[0] : undefined;
    if (holder && home && isLoadedPage(holder)) {
      const siblings = orderedBlocks(holder.block_tree, home.parent_id);
      const next = siblings[siblings.findIndex((block) => block.id === home.id) + 1];
      const blockId = createId("block");
      mutations.push({
        type: "set",
        path: bodyPath(holder.id, blockId),
        value: { ...home, id: blockId, content: relinkContent(home.content, new Map([[pageId, rootCopyId]])), order: next ? (home.order + next.order) / 2 : home.order + BLOCK_ORDER_STEP },
      });
    }
    if (!source.parent_id || options.toPersonal) {
      const roots = [...document.state.roots];
      roots.splice(options.toPersonal ? roots.length : roots.indexOf(pageId) + 1, 0, rootCopyId);
      mutations.push({ type: "set", path: ["roots"], value: roots });
    }
    commit(mutations);
    return rootCopyId;
  }, [commit, document, platform, spacesRef]);

  /* Copying needs every body of the tree: an unread page's copy would be
     born empty. The synchronous path runs when it is all in; otherwise the
     bodies are pulled (UC-48) and the copy made then — callers of the slow
     path get `null` now and the page appears on its own. */
  const duplicatePage = useCallback((pageId: string, options: { block?: boolean; sameTitle?: boolean; toPersonal?: boolean } = {}) => {
    if (!document || !platform) return null;
    const needed = [pageId, ...descendantPageIds(document.state.pages, pageId)];
    const missing = needed.filter((id) => !isLoadedPage(document.state.pages[id]));
    if (missing.length) {
      void document.loadPages(missing).then(() => duplicateNow(pageId, options)).catch(() => undefined);
      return null;
    }
    return duplicateNow(pageId, options);
  }, [document, platform, duplicateNow]);

  const copyPageTo = useCallback(async (pageId: string, parentId: string | null): Promise<string | null> => {
    if (!document || !platform) return null;
    const sourceSpace = spaceOfPage(document.state.pages, pageId);
    const targetSpace = parentId ? spaceOfPage(document.state.pages, parentId) : undefined;
    if (isMountScope(sourceSpace) || isMountScope(targetSpace)) {
      if (sourceSpace !== targetSpace) {
        throw new Error("暂不支持跨实例直接复制整棵页面树，请在同一空间内复制。");
      }
    }
    const body: Record<string, string> = { requestId: `copy-${uuid()}` };
    if (parentId) {
      body.parentId = parentId;
      if (targetSpace) body.spaceId = wireScopeOf(targetSpace);
    } else {
      body.spaceId = sourceSpace && isMountScope(sourceSpace) ? wireScopeOf(sourceSpace) : "personal";
    }
    const answer = await requestForScope<{ id: string }>(sourceSpace, `/api/v1/pages/${encodeURIComponent(pageId)}/copy`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    await document.refreshScope(targetSpace ?? sourceSpace ?? "personal");
    void document.loadPages(parentId ? [answer.id, parentId] : [answer.id]).catch(() => undefined);
    return answer.id;
  }, [document, platform]);

  /** Re-parents and/or reorders a batch of pages atomically in the sidebar
   *  tree. Normalizes parent+descendant selections so subtrees stay intact, and
   *  validates every target before writing. */
  const movePages = useCallback((pageIds: readonly string[], parentId: string | null, options: MovePagesOptions = {}) => {
    if (!document || !pageIds.length) return;
    const state = document.state;
    const targets = normalizeMovedPageIds(state.pages, pageIds);
    if (!targets.length) return;

    for (const id of targets) {
      const page = state.pages[id];
      if (!page || id === parentId) return;
      const sameParent = (page.parent_id ?? null) === parentId;
      if (sameParent) {
        if (!canOrderPageIn(state.pages, spacesRef.current, id)) return;
      } else {
        if (!canMovePageIn(state.pages, spacesRef.current, id, parentId)) return;
        if (parentId && descendantPageIds(state.pages, id).includes(parentId)) return;
      }
    }

    const allSameParent = targets.every((id) => (state.pages[id].parent_id ?? null) === parentId);
    if (allSameParent && !options.sidebarOrders && !options.rewriteOrders) return;

    const targetSet = new Set(targets);
    const now = Date.now();
    const baseNextOrder = nextSidebarOrder(
      siblingsUnder(state.pages, parentId).filter((item) => !targetSet.has(item.id)),
      now,
    );
    const targetSpace = parentId ? spaceOfPage(state.pages, parentId) : undefined;
    const crossingIds: string[] = [];
    const localIds: string[] = [];
    for (const id of targets) {
      const page = state.pages[id];
      const reparented = (page.parent_id ?? null) !== parentId;
      // Moving an owner's ordinary shared root within their personal tree
      // updates placement on both the personal pointer and shared root via
      // local workspace mutations without transferring the share space.
      const keepSharedRootLocal = isOwnedOrdinarySharedRoot(state.pages, spacesRef.current, id) && targetSpace === undefined;
      const crossing = reparented && !keepSharedRootLocal && spaceOfPage(state.pages, id) !== targetSpace;
      if (crossing) crossingIds.push(id);
      else localIds.push(id);
    }

    let fallbackIndex = 0;
    const resolveOrder = (id: string, reparented: boolean): number | undefined => {
      const explicit = options.rewriteOrders?.[id] ?? options.sidebarOrders?.[id];
      if (explicit !== undefined) return explicit;
      if (!reparented) return undefined;
      const order = baseNextOrder + fallbackIndex * SIDEBAR_ORDER_STEP;
      fallbackIndex += 1;
      return order;
    };

    const resolvedOrders = new Map<string, number | undefined>();
    for (const id of targets) {
      const reparented = (state.pages[id].parent_id ?? null) !== parentId;
      resolvedOrders.set(id, resolveOrder(id, reparented));
    }

    if (localIds.length) {
      const mutations: WorkspaceMutation[] = [];
      const reparentedLocal = new Set<string>();
      const nextParent = parentId ? state.pages[parentId] : null;
      for (let index = 0; index < localIds.length; index += 1) {
        const id = localIds[index];
        const page = state.pages[id];
        const reparented = (page.parent_id ?? null) !== parentId;
        if (reparented) {
          reparentedLocal.add(id);
          mutations.push({ type: "set", path: ["pages", id, "parent_id"], value: parentId });
          // Into a database, they become the newest rows in selection order.
          if (nextParent?.kind === "database") {
            mutations.push({ type: "set", path: ["pages", id, "row_order"], value: now + index });
          }
        }
        const order = resolvedOrders.get(id);
        if (order !== undefined && page.sidebar_order !== order) {
          mutations.push({ type: "set", path: ["pages", id, "sidebar_order"], value: order });
        }
      }
      if (options.rewriteOrders && !crossingIds.length) {
        for (const [id, order] of Object.entries(options.rewriteOrders)) {
          if (targetSet.has(id)) continue;
          if (canOrderPageIn(state.pages, spacesRef.current, id) && state.pages[id]?.sidebar_order !== order) {
            mutations.push({ type: "set", path: ["pages", id, "sidebar_order"], value: order });
          }
        }
      }
      if (reparentedLocal.size) {
        const roots = state.roots.filter((id) => !reparentedLocal.has(id));
        const orderedReparented = localIds.filter((id) => reparentedLocal.has(id));
        mutations.push({ type: "set", path: ["roots"], value: parentId ? roots : [...roots, ...orderedReparented] });
      }
      if (mutations.length) commit(mutations);
    }

    if (crossingIds.length) {
      const siblingRewrites = options.rewriteOrders
        ? Object.entries(options.rewriteOrders).filter(([id]) => !targetSet.has(id) && canOrderPageIn(state.pages, spacesRef.current, id))
        : [];
      void (async () => {
        for (const id of crossingIds) {
          const order = resolvedOrders.get(id);
          await document.transferPage(id, parentId, order !== undefined ? { sidebarOrder: order } : {});
        }
        if (siblingRewrites.length) {
          const writes: WorkspaceMutation[] = siblingRewrites
            .filter(([id, order]) => document.state.pages[id] && document.state.pages[id].sidebar_order !== order)
            .map(([id, order]) => ({ type: "set", path: ["pages", id, "sidebar_order"], value: order }));
          if (writes.length) commit(writes);
        }
      })().catch((error) => {
        if (platform) publishRecovery(platform.bootstrap.user.id, { message: error instanceof Error ? error.message : "页面移动失败。", writes: [] });
      });
    }
  }, [commit, document, platform, spacesRef]);

  /** Re-parents and/or reorders a page in the sidebar tree. Refuses to drop a
   *  page inside its own subtree, which is the only move that could orphan a
   *  branch. */
  const movePage = useCallback((pageId: string, parentId: string | null, options: MovePageOptions = {}) => {
    movePages([pageId], parentId, {
      ...(options.sidebarOrder !== undefined ? { sidebarOrders: { [pageId]: options.sidebarOrder } } : {}),
      ...(options.rewriteOrders ? { rewriteOrders: options.rewriteOrders } : {}),
    });
  }, [movePages]);

  const applyBlockMutations = useCallback((pageId: string, mutations: BlockMutation[]) => {
    if (!document || !platform || !mutations.length) return;
    const now = new Date().toISOString();
    commit([
      ...mutations.map((mutation) => mutation.action === "put" ? {
        type: "set" as const,
        path: ["pages", pageId, "block_tree", "by_id", mutation.block.id],
        value: mutation.block,
      } : {
        type: "delete" as const,
        path: ["pages", pageId, "block_tree", "by_id", mutation.blockId],
      }),
      { type: "set", path: ["pages", pageId, "updated_at"], value: now },
      { type: "set", path: ["pages", pageId, "updated_by"], value: platform.bootstrap.user.displayName },
    ]);
  }, [commit, document, platform]);

  const checkpointPage = useCallback((pageId: string, summary: string) => {
    if (!document || !platform) return true;
    const page = document.state.pages[pageId];
    if (!page) return true;
    if (globalThis.navigator?.onLine === false) return true;
    // A page this member may only read keeps the history its editors write:
    // a viewer's checkpoint would be turned away by the space.
    const spaceId = spaceOfPage(document.state.pages, pageId);
    if (spaceId && (!spaces[spaceId] || spaces[spaceId].role === "viewer" || spaces[spaceId].knowledgeBase?.archived)) return true;
    void document.afterWrites(
      () => requestForScope(spaceId, `/api/v1/pages/${encodeURIComponent(pageId)}/checkpoint`, { method: "POST", body: JSON.stringify({ summary }) }),
      { trackRefusal: false },
    ).catch((error) => {
      if (!(error instanceof ApiError)) return;
      if (error.status >= 500 || error.status === 404 || error.status === 409) return;
      publishRecovery(platform.bootstrap.user.id, { message: error.message || "版本未保存。", writes: [], dedupe: `checkpoint:${pageId}` });
    });
    return true;
  }, [document, platform, spaces]);

  useEffect(() => {
    const leaving = previousPageId.current;
    previousPageId.current = selectedPageId;
    if (leaving && leaving !== selectedPageId) checkpointPage(leaving, "Edited page");
  }, [checkpointPage, selectedPageId]);

  const setPagesShelved = useCallback((pageIds: readonly string[], shelved: boolean): { roots: string[]; totalAffected: number; skipped: number } => {
    if (!document || !platform || !pageIds.length) return { roots: [], totalAffected: 0, skipped: 0 };
    const state = document.state;
    const rawCandidates = shelved
      ? [...new Set(pageIds)].filter((id) => Boolean(state.pages[id]))
      : [...new Set(pageIds.map((id) => shelvedRoot(state.pages, id)?.id ?? id))].filter((id) => Boolean(state.pages[id]));
    const allowedRaw: string[] = [];
    const skippedRaw: string[] = [];
    for (const id of rawCandidates) {
      if (canShelvePageIn(state.pages, spacesRef.current, id)) allowedRaw.push(id);
      else skippedRaw.push(id);
    }
    const normalizedAllowed = shelved ? normalizeMovedPageIds(state.pages, allowedRaw) : allowedRaw;
    const skipped = normalizeMovedPageIds(state.pages, skippedRaw).length;
    const eligible = normalizedAllowed.filter((id) => Boolean(state.pages[id]?.shelved) !== shelved);
    if (!eligible.length) return { roots: [], totalAffected: 0, skipped };
    const now = new Date().toISOString();
    const mutations: WorkspaceMutation[] = eligible.flatMap<WorkspaceMutation>((id) => (
      shelved
        ? [
            { type: "set" as const, path: ["pages", id, "shelved"], value: true },
            { type: "set" as const, path: ["pages", id, "shelved_at"], value: now },
          ]
        : [
            { type: "delete" as const, path: ["pages", id, "shelved"] },
            { type: "delete" as const, path: ["pages", id, "shelved_at"] },
          ]
    ));
    commit(mutations);
    const affected = new Set<string>();
    for (const id of eligible) {
      affected.add(id);
      for (const descId of descendantPageIds(state.pages, id)) {
        if (!inTrash(state.pages, descId)) affected.add(descId);
      }
    }
    return { roots: eligible, totalAffected: affected.size, skipped };
  }, [commit, document, platform, spacesRef]);

  const setPageShelved = useCallback((pageId: string, shelved: boolean) => {
    setPagesShelved([pageId], shelved);
  }, [setPagesShelved]);

  const archivePages = useCallback((pageIds: readonly string[]): { roots: string[]; totalAffected: number; skipped: number } => {
    if (!document || !pageIds.length) return { roots: [], totalAffected: 0, skipped: 0 };
    const state = document.state;
    const allowedRaw: string[] = [];
    const skippedRaw: string[] = [];
    for (const id of new Set(pageIds)) {
      if (!state.pages[id]) continue;
      if (canTrashPageIn(state.pages, spacesRef.current, id)) allowedRaw.push(id);
      else skippedRaw.push(id);
    }
    const eligible = normalizeMovedPageIds(state.pages, allowedRaw);
    const skipped = normalizeMovedPageIds(state.pages, skippedRaw).length;
    if (!eligible.length) return { roots: [], totalAffected: 0, skipped };

    const affected = new Set<string>();
    for (const id of eligible) {
      affected.add(id);
      for (const descId of descendantPageIds(state.pages, id)) {
        if (!inTrash(state.pages, descId)) affected.add(descId);
      }
    }
    const currentSelected = selectedRef.current;
    const spaceId = affected.has(currentSelected)
      ? navigationSpaceOf(state.pages, spacesRef.current, currentSelected)
      : navigationSpaceOf(state.pages, spacesRef.current, eligible[0]);
    const fallbackAncestor = affected.has(currentSelected)
      ? pageAncestry(state.pages, currentSelected)
          .slice(0, -1)
          .findLast((ancestor) => !affected.has(ancestor.id) && !inTrash(state.pages, ancestor.id))
          ?.id
      : undefined;

    // Links stay in place and identify the pages as being in the trash.
    commit(eligible.flatMap((id) => trashWrites(id)));
    if (affected.has(currentSelected)) {
      setEmptySpaceId(spaceId);
      setSelectedPageId(fallbackAncestor ?? firstPageInSpace(document.state, spacesRef.current, spaceId));
    }
    return { roots: eligible, totalAffected: affected.size, skipped };
  }, [commit, document, selectedRef, spacesRef, setEmptySpaceId, setSelectedPageId]);

  const archivePage = useCallback((pageId: string) => {
    archivePages([pageId]);
  }, [archivePages]);

  const restorePages = useCallback((pageIds: readonly string[], options: { select?: boolean } = {}): { restored: string[]; skipped: number } => {
    if (!document || !pageIds.length) return { restored: [], skipped: 0 };
    const state = document.state;
    const unique = [...new Set(pageIds)].filter((id) => Boolean(state.pages[id]));
    const selectedSet = new Set(unique);
    const canRestoreIgnoringTrashedParent = (id: string): boolean => {
      const page = state.pages[id];
      if (!page || !page.archived || isPurging(state.pages, id)) return false;
      const scope = spaceOfPage(state.pages, id);
      if (!scope) return true;
      const space = spacesRef.current[scope];
      if (!space || space.role === "viewer" || space.knowledgeBase?.archived) return false;
      if (!space.knowledgeBase && page.share_space_id) return space.role === "owner";
      return true;
    };
    const restored: string[] = [];
    let skipped = 0;
    for (const id of unique) {
      if (!canRestoreIgnoringTrashedParent(id)) {
        skipped += 1;
        continue;
      }
      const trashedAncestors = pageAncestry(state.pages, state.pages[id]?.parent_id).filter((ancestor) => inTrash(state.pages, ancestor.id));
      const allAncestorsRestorable = trashedAncestors.every((ancestor) => selectedSet.has(ancestor.id) && canRestoreIgnoringTrashedParent(ancestor.id));
      if (!allAncestorsRestorable) {
        skipped += 1;
        continue;
      }
      restored.push(id);
    }
    if (!restored.length) return { restored: [], skipped };

    const mutations: WorkspaceMutation[] = [];
    let roots = [...state.roots];
    let rootsChanged = false;
    for (const id of restored) {
      const page = state.pages[id];
      if (!page) continue;
      const scope = spaceOfPage(state.pages, id);
      const space = scope ? spacesRef.current[scope] : undefined;
      mutations.push(
        { type: "delete", path: ["pages", id, "archived"] },
        { type: "delete", path: ["pages", id, "archived_at"] },
      );
      const parent = page.parent_id ? state.pages[page.parent_id] : undefined;
      if (page.parent_id && !parent) {
        const home = space?.knowledgeBase?.homePageId ?? null;
        mutations.push({ type: "set", path: ["pages", id, "parent_id"], value: home });
        if (!home) {
          roots = [...roots.filter((rootId) => rootId !== id), id];
          rootsChanged = true;
        }
      }
    }
    if (rootsChanged) mutations.push({ type: "set", path: ["roots"], value: roots });
    commit(mutations);
    if (options.select) selectPage(restored[0]);
    return { restored, skipped };
  }, [commit, document, selectPage, spacesRef]);

  const restorePage = useCallback((pageId: string, options: { select?: boolean } = {}) => {
    if (!document) return;
    if (!canRestorePageIn(document.state.pages, spacesRef.current, pageId)) return;
    const result = restorePages([pageId], { select: false });
    if (result.restored.length && options.select !== false) selectPage(pageId);
  }, [document, restorePages, selectPage, spacesRef]);

  /** Permanent removal of one or more trashed subtrees: normalizes parent+child
   *  selections, purges each root sequentially, and refreshes scopes once. */
  const deletePages = useCallback(async (pageIds: readonly string[]): Promise<{ deletedRoots: string[]; totalAffected: number; failed: number; skipped: number }> => {
    if (!document || !pageIds.length) return { deletedRoots: [], totalAffected: 0, failed: 0, skipped: 0 };
    const state = document.state;
    const allowedRaw: string[] = [];
    const skippedRaw: string[] = [];
    for (const id of new Set(pageIds)) {
      if (!state.pages[id]) continue;
      if (canDeletePageIn(state.pages, spacesRef.current, id)) allowedRaw.push(id);
      else skippedRaw.push(id);
    }
    const eligible = normalizeMovedPageIds(state.pages, allowedRaw);
    const skipped = normalizeMovedPageIds(state.pages, skippedRaw).length;
    if (!eligible.length) return { deletedRoots: [], totalAffected: 0, failed: 0, skipped };

    const scopes = new Set<string>();
    const removedIds = new Set<string>();
    const deletedRoots: string[] = [];
    let failed = 0;
    const navSpace = selectedRef.current
      ? navigationSpaceOf(state.pages, spacesRef.current, selectedRef.current)
      : navigationSpaceOf(state.pages, spacesRef.current, eligible[0]);

    await document.flush();
    for (const id of eligible) {
      const scopeName = spaceOfPage(state.pages, id) ?? "personal";
      try {
        await requestForScope(scopeName, `/api/pages/${encodeURIComponent(id)}/purge`, {
          method: "POST",
          body: JSON.stringify({ scope: wireScopeOf(scopeName) }),
        });
        deletedRoots.push(id);
        scopes.add(scopeName);
        removedIds.add(id);
        for (const descId of descendantPageIds(state.pages, id)) {
          if (!isPurging(state.pages, descId)) removedIds.add(descId);
        }
      } catch {
        failed += 1;
      }
    }
    if (scopes.size) {
      if (scopes.size > 0 && ![...scopes].includes("personal") && [...scopes].some((scope) => scope !== "personal")) {
        scopes.add("personal");
      }
      for (const scope of scopes) {
        await document.refreshScope(scope);
      }
    }
    if (removedIds.has(selectedRef.current)) setEmptySpaceId(navSpace);
    setSelectedPageId((current) => (removedIds.has(current) ? "" : current));
    return { deletedRoots, totalAffected: removedIds.size, failed, skipped };
  }, [document, selectedRef, spacesRef, setEmptySpaceId, setSelectedPageId]);

  /** Permanent removal from the trash: queues background bottom-up purge on
   *  the server and syncs the immediate `purging` marker back to this window. */
  const deletePage = useCallback(async (pageId: string) => {
    if (!document) return;
    const page = document.state.pages[pageId];
    if (!page) return;
    if (!canDeletePageIn(document.state.pages, spacesRef.current, pageId)) throw new ApiError("当前角色不能永久删除此页面。", 403, "forbidden");
    const scopeName = spaceOfPage(document.state.pages, pageId) ?? "personal";
    const navigationSpace = navigationSpaceOf(document.state.pages, spacesRef.current, pageId);
    const removed = new Set([pageId, ...descendantPageIds(document.state.pages, pageId)]);
    await document.flush();
    await requestForScope(scopeName, `/api/pages/${encodeURIComponent(pageId)}/purge`, {
      method: "POST",
      body: JSON.stringify({ scope: wireScopeOf(scopeName) }),
    });
    await document.refreshScope(scopeName);
    if (scopeName !== "personal" && !isMountScope(scopeName)) await document.refreshScope("personal");
    if (removed.has(selectedRef.current)) setEmptySpaceId(navigationSpace);
    setSelectedPageId((current) => (removed.has(current) ? "" : current));
  }, [document, selectedRef, spacesRef, setEmptySpaceId, setSelectedPageId]);

  const restoreVersion = useCallback((pageId: string, version: PageVersion) => {
    if (!document || !platform) return;
    void document.afterWrites(async () => {
      const scope = spaceOfPage(document.state.pages, pageId) ?? "personal";
      const basis = pageBasis(scope, pageId);
      await requestForScope(scope, `/api/v1/pages/${encodeURIComponent(pageId)}/restore`, { method: "POST", body: JSON.stringify({ versionId: version.id, baseRevision: basis?.revision }) });
    }).catch((error) => publishRecovery(platform.bootstrap.user.id, { message: error instanceof Error ? error.message : "版本未恢复。", writes: [] }));
  }, [document, platform]);

  const savePinnedVersion = useCallback(async (pageId: string, summary?: string): Promise<PageVersion> => {
    if (!document || !platform) throw new Error("工作区尚未就绪");
    const spaceId = spaceOfPage(document.state.pages, pageId);
    const created = await document.afterWrites(
      () => requestForScope<PageVersion>(spaceId, `/api/v1/pages/${encodeURIComponent(pageId)}/checkpoint`, {
        method: "POST",
        body: JSON.stringify({ summary: summary?.trim() ?? "", pinned: true }),
      }),
      { trackRefusal: false },
    );
    await document.refreshHistory([pageId]);
    return created;
  }, [document, platform]);

  const deleteVersion = useCallback(async (pageId: string, versionId: string): Promise<void> => {
    if (!document || !platform) throw new Error("工作区尚未就绪");
    const spaceId = spaceOfPage(document.state.pages, pageId);
    await requestForScope(spaceId, `/api/v1/pages/${encodeURIComponent(pageId)}/versions/${encodeURIComponent(versionId)}`, {
      method: "DELETE",
    });
    await document.refreshHistory([pageId]);
  }, [document, platform]);

  const canDeleteVersion = useCallback((pageId: string, version: PageVersion): boolean => {
    if (!document || !platform || !version.pinned) return false;
    const spaceId = spaceOfPage(document.state.pages, pageId);
    if (!spaceId) return true;
    const space = spaces[spaceId];
    if (!space || space.knowledgeBase?.archived) return false;
    if (space.role === "owner" || space.role === "admin") return true;
    if (space.role === "editor") return version.author_id === platform.bootstrap.user.id;
    return false;
  }, [document, platform, spaces]);

  const groupPagesIntoDatabase = useCallback(async (pageIds: readonly string[]) => {
    if (!document || !platform) return { refusal: "工作区尚未就绪" };
    const now = new Date().toISOString();
    const nowMs = Date.now();
    const author = platform.bootstrap.user.displayName;
    const plan = planGroupIntoDatabase(
      document.state.pages,
      spacesRef.current,
      document.state.roots,
      pageIds,
      {
        database: () => createId("database"),
        page: () => createId("page"),
        block: () => createId("block"),
        view: () => createId("view"),
        property: () => createId("property"),
      },
      { now, author },
      nowMs,
    );
    if ("refusal" in plan) return plan;

    commit(plan.mutations);
    let transferred = 0;
    let skipped = plan.skipped;
    for (const id of plan.crossingIds) {
      try {
        await document.transferPage(id, plan.databaseId);
        transferred += 1;
      } catch {
        skipped += 1;
      }
    }
    selectPage(plan.databaseId);
    return {
      databaseId: plan.databaseId,
      movedCount: plan.localCount + transferred,
      skipped,
      atomic: plan.crossingIds.length === 0,
    };
  }, [commit, document, platform, selectPage, spacesRef]);

  const convertDocumentToDatabase = useCallback(async (pageId: string) => {
    if (!document || !platform) return { refusal: "工作区尚未就绪" };
    if (document.state.pages[pageId]?.block_tree === undefined) {
      await document.loadPages([pageId]);
    }
    const plan = planDocumentToDatabase(
      document.state.pages,
      spacesRef.current,
      pageId,
      {
        page: () => createId("page"),
        block: () => createId("block"),
        view: () => createId("view"),
        property: () => createId("property"),
      },
      { now: new Date().toISOString(), author: platform.bootstrap.user.displayName },
      Date.now(),
    );
    if ("refusal" in plan) return plan;
    commit(plan.mutations);
    return { rowCount: plan.rowCount, preservedBodyRowId: plan.preservedBodyRowId };
  }, [commit, document, platform, spacesRef]);

  const convertDatabaseToDocument = useCallback((databaseId: string) => {
    if (!document || !platform) return { refusal: "工作区尚未就绪" };
    const plan = planDatabaseToDocument(
      document.state.pages,
      spacesRef.current,
      databaseId,
      { block: () => createId("block") },
      { now: new Date().toISOString(), author: platform.bootstrap.user.displayName },
      Date.now(),
    );
    if ("refusal" in plan) return plan;
    commit(plan.mutations);
    return { rowCount: plan.rowCount };
  }, [commit, document, platform, spacesRef]);

  return {
    createPage,
    updatePage,
    duplicatePage,
    copyPageTo,
    movePage,
    movePages,
    groupPagesIntoDatabase,
    convertDocumentToDatabase,
    convertDatabaseToDocument,
    applyBlockMutations,
    checkpointPage,
    setPageShelved,
    setPagesShelved,
    archivePage,
    archivePages,
    restorePage,
    restorePages,
    deletePage,
    deletePages,
    restoreVersion,
    savePinnedVersion,
    deleteVersion,
    canDeleteVersion,
  };
}
