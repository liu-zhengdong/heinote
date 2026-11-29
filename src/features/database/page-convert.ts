import { BLOCK_ORDER_STEP, isLoadedPage, lineLink, newPage } from "../../core/block-tree";
import { inlinePlainText } from "../../core/inline-content";
import {
  canConvertDatabaseToDocument,
  canConvertDocumentToDatabase,
  descendantPageIds,
  inTrash,
  isPurging,
  isShelved,
  normalizeMovedPageIds,
  spaceOfPage,
} from "../../core/page-tree";
import type { Block, BlockTree, KnowledgeBase, NotePage } from "../../core/types";
import type { WorkspaceMutation } from "../../platform/workspace-document";
import { reidentify } from "../editor/editor-commands";
import { comparePages, SIDEBAR_ORDER_STEP } from "../sidebar/tree";
import { databaseRows, newDatabaseConfig } from "./database-model";

type PermissionSpace = { role?: string; knowledgeBase?: Pick<KnowledgeBase, "homePageId" | "archived"> };

export interface PageConvertIds {
  database(): string;
  page(): string;
  block(): string;
  view(): string;
  property(): string;
}

export interface PageConvertStamp {
  now: string;
  author: string;
}

export interface GroupIntoDatabasePartition {
  eligible: string[];
  skipped: string[];
  eligibleAffected: number;
  destParentId: string | null;
  localIds: string[];
  crossingIds: string[];
}

function editableSpace(spaces: Record<string, PermissionSpace>, spaceId: string | undefined): boolean {
  if (!spaceId) return true;
  const space = spaces[spaceId];
  return Boolean(space && space.role !== "viewer" && !space.knowledgeBase?.archived);
}

function activeDescendantsAffected(pages: Record<string, NotePage>, roots: readonly string[]): number {
  const affected = new Set<string>();
  for (const rootId of roots) {
    if (!pages[rootId]) continue;
    affected.add(rootId);
    for (const descId of descendantPageIds(pages, rootId)) {
      if (!inTrash(pages, descId) && !isPurging(pages, descId)) {
        affected.add(descId);
      }
    }
  }
  return affected.size;
}

/** Filters `orderedIds` to ordinary `document` pages eligible to be grouped
 *  into a new database, normalizes ancestor+descendant selections, resolves the
 *  destination parent above any existing database, and partitions same-space vs
 *  cross-space transfers. */
export function partitionGroupIntoDatabase(
  pages: Record<string, NotePage>,
  spaces: Record<string, PermissionSpace>,
  orderedIds: readonly string[],
): GroupIntoDatabasePartition {
  const eligibleRaw: string[] = [];
  const skippedRaw: string[] = [];

  for (const id of orderedIds) {
    const page = pages[id];
    if (!page?.id) continue;
    const spaceId = spaceOfPage(pages, id);
    const isKbHome = Boolean(spaceId && spaces[spaceId]?.knowledgeBase?.homePageId === id);
    const eligible = (
      page.kind === "document"
      && editableSpace(spaces, spaceId)
      && !inTrash(pages, id)
      && !isPurging(pages, id)
      && !isShelved(pages, id)
      && !page.share_space_id
      && !isKbHome
    );
    if (eligible) eligibleRaw.push(id);
    else skippedRaw.push(id);
  }

  const normalizedEligible = normalizeMovedPageIds(pages, eligibleRaw);
  const skippedIds = [...skippedRaw];

  if (!normalizedEligible.length) {
    return {
      eligible: [],
      skipped: normalizeMovedPageIds(pages, skippedIds),
      eligibleAffected: 0,
      destParentId: null,
      localIds: [],
      crossingIds: [],
    };
  }

  let destParentId: string | null = pages[normalizedEligible[0]].parent_id ?? null;
  while (destParentId && pages[destParentId]?.kind === "database") {
    destParentId = pages[destParentId].parent_id ?? null;
  }

  const destSpace = destParentId ? spaceOfPage(pages, destParentId) : undefined;
  if (!editableSpace(spaces, destSpace)) {
    return {
      eligible: [],
      skipped: normalizeMovedPageIds(pages, [...orderedIds]),
      eligibleAffected: 0,
      destParentId: null,
      localIds: [],
      crossingIds: [],
    };
  }

  const destCanReceiveCrossSpace = !destSpace || (!spaces[destSpace]?.knowledgeBase && spaces[destSpace]?.role === "owner");
  const localIds: string[] = [];
  const crossingIds: string[] = [];

  for (const id of normalizedEligible) {
    const fromSpace = spaceOfPage(pages, id);
    if (fromSpace === destSpace) {
      localIds.push(id);
      continue;
    }
    const sourceCanLeaveCrossSpace = !fromSpace || (!spaces[fromSpace]?.knowledgeBase && spaces[fromSpace]?.role === "owner");
    if (sourceCanLeaveCrossSpace && destCanReceiveCrossSpace) {
      crossingIds.push(id);
    } else {
      skippedIds.push(id);
    }
  }

  const eligible = [...localIds, ...crossingIds];
  const skipped = normalizeMovedPageIds(pages, skippedIds);
  return {
    eligible,
    skipped,
    eligibleAffected: activeDescendantsAffected(pages, eligible),
    destParentId,
    localIds,
    crossingIds,
  };
}

/** Plans creating a new database at `destParentId` and grouping the eligible
 *  `document` pages under it as ordered rows. Same-space moves commit atomically
 *  in `mutations`; cross-space roots are returned in `crossingIds`. */
export function planGroupIntoDatabase(
  pages: Record<string, NotePage>,
  spaces: Record<string, PermissionSpace>,
  roots: readonly string[],
  orderedIds: readonly string[],
  ids: PageConvertIds,
  stamp: PageConvertStamp,
  nowMs = Date.now(),
): {
  databaseId: string;
  mutations: WorkspaceMutation[];
  localCount: number;
  crossingIds: string[];
  skipped: number;
} | { refusal: string } {
  const part = partitionGroupIntoDatabase(pages, spaces, orderedIds);
  if (!part.eligible.length) {
    return { refusal: "仅支持将普通页面转为数据库" };
  }

  const anchor = pages[part.localIds[0] ?? part.crossingIds[0]];
  const sameParentAsAnchor = (anchor?.parent_id ?? null) === part.destParentId;
  const sidebarOrder = (sameParentAsAnchor ? anchor?.sidebar_order : undefined) ?? nowMs;

  const database: NotePage = {
    ...newPage(ids.database(), "database", part.destParentId, stamp, ids.block()),
    title: "",
    sidebar_order: sidebarOrder,
    database: newDatabaseConfig("table", ids.view(), ids.property),
  };

  const mutations: WorkspaceMutation[] = [
    { type: "set", path: ["pages", database.id], value: database },
  ];

  part.localIds.forEach((id, index) => {
    mutations.push(
      { type: "set", path: ["pages", id, "parent_id"], value: database.id },
      { type: "set", path: ["pages", id, "row_order"], value: nowMs + index },
    );
  });

  const movedLocalSet = new Set(part.localIds);
  const touchesRoots = part.destParentId === null || part.localIds.some((id) => roots.includes(id));
  if (touchesRoots) {
    const nextRoots: string[] = [];
    let inserted = false;
    for (const rootId of roots) {
      if (movedLocalSet.has(rootId)) {
        if (part.destParentId === null && !inserted) {
          nextRoots.push(database.id);
          inserted = true;
        }
        continue;
      }
      nextRoots.push(rootId);
    }
    if (part.destParentId === null && !inserted) {
      nextRoots.push(database.id);
    }
    mutations.push({ type: "set", path: ["roots"], value: nextRoots });
  }

  return {
    databaseId: database.id,
    mutations,
    localCount: part.localIds.length,
    crossingIds: part.crossingIds,
    skipped: part.skipped.length,
  };
}

/** Plans converting an ordinary `document` page into a `database` in place.
 *  If the page holds body content beyond standalone links to its direct child
 *  pages, that body is preserved as the first row of the new database. */
export function planDocumentToDatabase(
  pages: Record<string, NotePage>,
  spaces: Record<string, PermissionSpace>,
  pageId: string,
  ids: Pick<PageConvertIds, "page" | "block" | "view" | "property">,
  stamp: PageConvertStamp,
  nowMs = Date.now(),
): {
  mutations: WorkspaceMutation[];
  rowCount: number;
  preservedBodyRowId?: string;
} | { refusal: string } {
  const check = canConvertDocumentToDatabase(pages, spaces, pageId);
  if (!check.ok) return { refusal: check.reason };
  const page = pages[pageId];
  if (!page || !isLoadedPage(page)) {
    return { refusal: "页面正文尚未加载完成，请稍后重试" };
  }

  const directChildren = Object.values(pages)
    .filter((child) => (
      child?.id
      && child.parent_id === pageId
      && child.kind === "document"
      && !inTrash(pages, child.id)
      && !isPurging(pages, child.id)
    ))
    .sort(comparePages("manual"));
  const directChildIds = new Set(directChildren.map((child) => child.id));

  const parentBlocks = new Set<string>();
  for (const block of Object.values(page.block_tree.by_id)) {
    if (block.parent_id) parentBlocks.add(block.parent_id);
  }

  const strippedIds = new Set<string>();
  for (const block of Object.values(page.block_tree.by_id)) {
    if (block.parent_id !== null || parentBlocks.has(block.id)) continue;
    const link = lineLink(block);
    if (link && directChildIds.has(link.page_id)) {
      strippedIds.add(block.id);
    }
  }

  const keptBlocks = Object.values(page.block_tree.by_id).filter((block) => !strippedIds.has(block.id));
  const hasMeaningfulBody = keptBlocks.some((block) => block.kind !== "text" || Boolean(inlinePlainText(block.content)));

  let bodyRow: NotePage | undefined;
  if (hasMeaningfulBody) {
    const rawTree: BlockTree = {
      by_id: Object.fromEntries(keptBlocks.map((block) => [block.id, structuredClone(block)])),
    };
    const freshTree = reidentify(rawTree, ids.block);
    const bodyTitle = directChildren.length > 0
      ? (page.title ? `${page.title}（原正文）` : "原正文")
      : page.title;
    bodyRow = {
      ...newPage(ids.page(), "document", pageId, stamp, ids.block()),
      title: bodyTitle,
      block_tree: freshTree,
      row_order: nowMs,
      sidebar_order: nowMs,
    };
  }

  const blankBlock: Block = {
    id: ids.block(),
    kind: "text",
    parent_id: null,
    order: BLOCK_ORDER_STEP,
    content: [],
  };

  const mutations: WorkspaceMutation[] = [
    ...Object.keys(page.block_tree.by_id).map((blockId): WorkspaceMutation => ({
      type: "delete",
      path: ["pages", pageId, "block_tree", "by_id", blockId],
    })),
    { type: "set", path: ["pages", pageId, "block_tree", "by_id", blankBlock.id], value: blankBlock },
    ...(bodyRow ? [{ type: "set" as const, path: ["pages", bodyRow.id], value: bodyRow }] : []),
    ...directChildren.map((child, index): WorkspaceMutation => ({
      type: "set",
      path: ["pages", child.id, "row_order"],
      value: nowMs + (bodyRow ? index + 1 : index),
    })),
    { type: "set", path: ["pages", pageId, "kind"], value: "database" },
    { type: "set", path: ["pages", pageId, "database"], value: newDatabaseConfig("table", ids.view(), ids.property) },
    { type: "set", path: ["pages", pageId, "updated_at"], value: stamp.now },
    { type: "set", path: ["pages", pageId, "updated_by"], value: stamp.author },
  ];

  return {
    mutations,
    rowCount: directChildren.length + (bodyRow ? 1 : 0),
    ...(bodyRow ? { preservedBodyRowId: bodyRow.id } : {}),
  };
}

/** Plans converting a `database` page back into an ordinary `document` page in
 *  place, preserving all existing rows as ordered child pages. Row `properties`
 *  are intentionally retained on each row so a single `Undo` restores schema and
 *  cell values losslessly. */
export function planDatabaseToDocument(
  pages: Record<string, NotePage>,
  spaces: Record<string, PermissionSpace>,
  databaseId: string,
  ids: Pick<PageConvertIds, "block">,
  stamp: PageConvertStamp,
  nowMs = Date.now(),
): {
  mutations: WorkspaceMutation[];
  rowCount: number;
} | { refusal: string } {
  const check = canConvertDatabaseToDocument(pages, spaces, databaseId);
  if (!check.ok) return { refusal: check.reason };
  const database = pages[databaseId];
  const rows = databaseRows(pages, databaseId);

  const mutations: WorkspaceMutation[] = [
    { type: "set", path: ["pages", databaseId, "kind"], value: "document" },
    { type: "delete", path: ["pages", databaseId, "database"] },
    { type: "set", path: ["pages", databaseId, "updated_at"], value: stamp.now },
    { type: "set", path: ["pages", databaseId, "updated_by"], value: stamp.author },
  ];

  if (Object.keys(database.block_tree?.by_id ?? {}).length === 0) {
    const blankBlock: Block = {
      id: ids.block(),
      kind: "text",
      parent_id: null,
      order: BLOCK_ORDER_STEP,
      content: [],
    };
    mutations.push({
      type: "set",
      path: ["pages", databaseId, "block_tree", "by_id", blankBlock.id],
      value: blankBlock,
    });
  }

  rows.forEach((row, index) => {
    mutations.push({
      type: "set",
      path: ["pages", row.id, "sidebar_order"],
      value: nowMs + index * SIDEBAR_ORDER_STEP,
    });
  });

  return {
    mutations,
    rowCount: rows.length,
  };
}
