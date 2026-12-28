import type { Express, Request } from "express";
import { z } from "zod";
import { BLOCK_ORDER_STEP, lineLink, newPage } from "../src/core/block-tree.ts";
import { inlinePlainText } from "../src/core/inline-content.ts";
import { inTrash, isPurging, normalizeMovedPageIds } from "../src/core/page-tree.ts";
import type { Block, BlockTree, LoadedNotePage, NotePage } from "../src/core/types.ts";
import { databaseRows, newDatabaseConfig } from "../src/features/database/database-model.ts";
import { activePage, externalScope, mutation, type Reply } from "./mutation.ts";
import { fail, id, type Actor, type Row, type Store } from "./store.ts";
import { recordTokenEvent } from "./token-identity.ts";
import { transferPageTree } from "./tree-transfer.ts";
import {
  appendPersonalRoots,
  executeArchivePages,
  executeTrashPages,
  executeUntrashPages,
  resolveLifecycleTargets,
  verifyLifecycleReplay,
} from "./agent-organize-lifecycle.ts";

const SIDEBAR_ORDER_STEP = 1000;
const pageIdParam = z.string().min(1).max(256);

const moveSchema = z.object({
  requestId: z.string().min(1).max(256),
  parentId: z.string().min(1).max(256).nullable(),
  sidebarOrder: z.number().finite().optional(),
}).strict();

const convertSchema = z.object({
  requestId: z.string().min(1).max(256),
  targetKind: z.enum(["database", "document"]),
}).strict();

const fromPagesSchema = z.object({
  requestId: z.string().min(1).max(256),
  pageIds: z.array(z.string().min(1).max(256)).min(1).max(200),
  title: z.string().max(500).optional(),
  parentId: z.string().min(1).max(256).nullable().optional(),
}).strict();

const lifecycleSchema = z.object({
  requestId: z.string().min(1).max(256),
  pageIds: z.array(z.string().min(1).max(256)).min(1).max(200),
}).strict();

const archiveSchema = z.object({
  requestId: z.string().min(1).max(256),
  pageIds: z.array(z.string().min(1).max(256)).min(1).max(200),
  shelved: z.boolean().default(true),
}).strict();

type MoveInput = z.infer<typeof moveSchema>;
type FromPagesInput = z.infer<typeof fromPagesSchema>;

function bad(message: string): never {
  fail(400, message, "bad_request");
}

function listScopePages(store: Store, scope: string): Record<string, NotePage> {
  const rows = store.all("SELECT id, value FROM records WHERE scope=? AND collection='pages'", scope);
  const pages: Record<string, NotePage> = {};
  for (const row of rows) {
    const pid = String(row.id);
    const raw = JSON.parse(String(row.value)) as Row & Partial<NotePage>;
    const titleContent = Array.isArray(raw.title_content) ? raw.title_content : undefined;
    const title = typeof raw.title === "string"
      ? raw.title
      : (titleContent ? inlinePlainText(titleContent) : "");
    pages[pid] = {
      ...(raw as NotePage),
      id: pid,
      title,
      parent_id: typeof raw.parent_id === "string" && raw.parent_id ? raw.parent_id : null,
    };
  }
  return pages;
}

function compareManualOrder(left: NotePage, right: NotePage): number {
  const aFinite = Number.isFinite(left.sidebar_order);
  const bFinite = Number.isFinite(right.sidebar_order);
  if (aFinite && bFinite && left.sidebar_order !== right.sidebar_order) {
    return (left.sidebar_order as number) - (right.sidebar_order as number);
  }
  if (aFinite !== bFinite) return aFinite ? -1 : 1;
  if (left.created_at !== right.created_at) return left.created_at.localeCompare(right.created_at);
  return left.id.localeCompare(right.id);
}

function reidentifyTree(tree: BlockTree): BlockTree {
  const oldToNew = new Map<string, string>();
  for (const block of Object.values(tree.by_id)) {
    oldToNew.set(block.id, id());
  }
  const by_id: Record<string, Block> = {};
  for (const block of Object.values(tree.by_id)) {
    const nextId = oldToNew.get(block.id)!;
    const nextParent = block.parent_id ? (oldToNew.get(block.parent_id) ?? null) : null;
    by_id[nextId] = {
      ...structuredClone(block),
      id: nextId,
      parent_id: nextParent,
    };
  }
  return { by_id };
}

function createBlankBlockTree(): BlockTree {
  const blankId = id();
  return {
    by_id: {
      [blankId]: { id: blankId, kind: "text", parent_id: null, order: BLOCK_ORDER_STEP, content: [] },
    },
  };
}

function setPageOrderField(store: Store, scope: string, pageId: string, field: "row_order" | "sidebar_order", value: number): void {
  const record = store.record(scope, "pages", pageId);
  if (!record) fail(404, "页面不存在。", "not_found");
  store.put(scope, "pages", pageId, { ...record, [field]: value });
}

function executeMovePage(store: Store, who: Actor, pageId: string, input: MoveInput): Reply {
  const result = transferPageTree(store, who, pageId, {
    action: "move",
    targetParentId: input.parentId,
    ...(input.sidebarOrder !== undefined ? { sidebarOrder: input.sidebarOrder } : {}),
  });
  const moved = store.page(who, pageId);
  recordTokenEvent(store.db, who.tokenId, {
    action: "move",
    pageId,
    pageTitle: moved.page.title,
  });
  return {
    status: 200,
    body: {
      ok: true,
      id: pageId,
      parentId: moved.page.parent_id ?? null,
      sourceScope: result.sourceScope,
      targetScope: result.targetScope,
      movedPages: result.movedPages,
      page: store.pageDto(who, pageId),
    },
    // Idempotent replay verifies `pageIds` against this post-move internal scope.
    scope: moved.scope,
    pageIds: [pageId],
  };
}

function extractPreservedBodyTree(page: LoadedNotePage, directChildIds: Set<string>): BlockTree | null {
  const allBlocks = Object.values(page.block_tree.by_id);
  const parentBlocks = new Set<string>();
  for (const block of allBlocks) {
    if (block.parent_id) parentBlocks.add(block.parent_id);
  }
  const strippedIds = new Set<string>();
  for (const block of allBlocks) {
    if (block.parent_id !== null || parentBlocks.has(block.id)) continue;
    const link = lineLink(block);
    if (link && directChildIds.has(link.page_id)) strippedIds.add(block.id);
  }

  const keptBlocks = allBlocks.filter((block) => !strippedIds.has(block.id));
  const hasMeaningfulBody = keptBlocks.some(
    (block) => block.kind !== "text" || Boolean(inlinePlainText(block.content)),
  );
  if (!hasMeaningfulBody) return null;

  return reidentifyTree({
    by_id: Object.fromEntries(keptBlocks.map((block) => [block.id, block])),
  });
}

function convertDocumentToDatabase(
  store: Store,
  who: Actor,
  found: { page: LoadedNotePage; scope: string },
  scopePages: Record<string, NotePage>,
  now: string,
  nowMs: number,
): Reply {
  const { page, scope } = found;
  const pageId = page.id;
  const kb = store.knowledgeBases.get(scope);
  if (page.kind !== "document") bad("只有普通页面可以转为数据库。");
  if (kb?.homePageId === pageId) bad("团队知识库首页不能转为数据库。");
  if (page.parent_id && scopePages[page.parent_id]?.kind === "database") {
    bad("数据库行页面不能直接转为数据库，请先移出数据库。");
  }

  const activeDirectChildren = Object.values(scopePages).filter(
    (child) => child.parent_id === pageId && !inTrash(scopePages, child.id) && !isPurging(scopePages, child.id),
  );
  if (activeDirectChildren.some((child) => child.kind !== "document")) {
    bad("请先将子数据库、应用或画布页面移出后再转为数据库。");
  }

  const directChildren = activeDirectChildren
    .filter((child) => child.kind === "document")
    .sort(compareManualOrder);
  const preservedTree = extractPreservedBodyTree(page, new Set(directChildren.map((child) => child.id)));

  let bodyRow: LoadedNotePage | undefined;
  if (preservedTree) {
    const bodyTitle = directChildren.length > 0
      ? (page.title ? `${page.title}（原正文）` : "原正文")
      : page.title;
    bodyRow = {
      ...newPage(id(), "document", pageId, { now, author: who.user.id }, id()),
      title: bodyTitle,
      block_tree: preservedTree,
      row_order: nowMs,
      sidebar_order: nowMs,
    };
    store.savePage(scope, bodyRow, who, "将原正文保留为数据库行");
  }

  directChildren.forEach((child, index) => {
    setPageOrderField(store, scope, child.id, "row_order", nowMs + (bodyRow ? index + 1 : index));
  });

  const converted: LoadedNotePage = {
    ...page,
    kind: "database",
    database: newDatabaseConfig("table", id(), () => id()),
    block_tree: createBlankBlockTree(),
    updated_at: now,
    updated_by: who.user.id,
  };
  store.savePage(scope, converted, who, "将页面转为数据库");
  recordTokenEvent(store.db, who.tokenId, { action: "convert", pageId, pageTitle: converted.title });
  return {
    status: 200,
    body: {
      ok: true,
      id: pageId,
      kind: "database",
      rowCount: directChildren.length + (bodyRow ? 1 : 0),
      ...(bodyRow ? { preservedBodyRowId: bodyRow.id } : {}),
      page: store.pageDto(who, pageId),
    },
    scope,
    pageIds: [pageId, ...(bodyRow ? [bodyRow.id] : [])],
  };
}

function convertDatabaseToDocument(
  store: Store,
  who: Actor,
  found: { page: LoadedNotePage; scope: string },
  scopePages: Record<string, NotePage>,
  now: string,
  nowMs: number,
): Reply {
  const { page, scope } = found;
  const pageId = page.id;
  if (page.kind !== "database") bad("只有数据库可以转为普通页面。");
  const rows = databaseRows(scopePages, pageId);
  rows.forEach((row, index) => {
    setPageOrderField(store, scope, row.id, "sidebar_order", nowMs + index * SIDEBAR_ORDER_STEP);
  });

  const converted: LoadedNotePage = {
    ...page,
    kind: "document",
    block_tree: Object.keys(page.block_tree.by_id).length > 0 ? page.block_tree : createBlankBlockTree(),
    updated_at: now,
    updated_by: who.user.id,
  };
  delete converted.database;
  store.savePage(scope, converted, who, "将数据库转为普通页面");
  recordTokenEvent(store.db, who.tokenId, { action: "convert", pageId, pageTitle: converted.title });
  return {
    status: 200,
    body: {
      ok: true,
      id: pageId,
      kind: "document",
      rowCount: rows.length,
      page: store.pageDto(who, pageId),
    },
    scope,
    pageIds: [pageId],
  };
}

function executeConvertPage(
  store: Store,
  who: Actor,
  found: { page: LoadedNotePage; scope: string },
  targetKind: "database" | "document",
): Reply {
  const scopePages = listScopePages(store, found.scope);
  const now = new Date().toISOString();
  const nowMs = Date.now();
  return targetKind === "database"
    ? convertDocumentToDatabase(store, who, found, scopePages, now, nowMs)
    : convertDatabaseToDocument(store, who, found, scopePages, now, nowMs);
}

function authorizeFromPages(store: Store, who: Actor, input: FromPagesInput): { uniqueIds: string[] } {
  const uniqueIds: string[] = [];
  const seen = new Set<string>();
  for (const pid of input.pageIds) {
    if (seen.has(pid)) continue;
    seen.add(pid);
    activePage(store, who, pid, true);
    uniqueIds.push(pid);
  }
  if (input.parentId !== undefined && input.parentId !== null) {
    activePage(store, who, input.parentId, true);
  }
  return { uniqueIds };
}

function loadAndValidateFromPages(store: Store, who: Actor, uniqueIds: readonly string[]) {
  const loaded = new Map<string, { page: LoadedNotePage; scope: string }>();
  const combinedPages: Record<string, NotePage> = {};
  const scopeMaps = new Map<string, Record<string, NotePage>>();

  for (const pid of uniqueIds) {
    const entry = store.page(who, pid);
    loaded.set(pid, entry);
    if (!scopeMaps.has(entry.scope)) {
      const map = listScopePages(store, entry.scope);
      scopeMaps.set(entry.scope, map);
      Object.assign(combinedPages, map);
    }
  }

  const normalizedIds = normalizeMovedPageIds(combinedPages, [...uniqueIds]);
  if (!normalizedIds.length) bad("请至少选择一个普通页面。");

  for (const pid of normalizedIds) {
    const entry = loaded.get(pid) ?? store.page(who, pid);
    const kb = store.knowledgeBases.get(entry.scope);
    if (entry.page.kind !== "document") bad("仅支持将普通页面聚合为数据库。");
    if (entry.page.share_space_id) bad("已单独分享的根页面不能直接聚合为数据库。");
    if (kb?.homePageId === pid) bad("团队知识库首页不能聚合为数据库。");
    if (entry.page.shelved) bad("已收纳的页面不能直接聚合为数据库。");
  }
  return { loaded, scopeMaps, normalizedIds };
}

function resolveFromPagesDestination(
  store: Store,
  who: Actor,
  inputParentId: string | null | undefined,
  loaded: Map<string, { page: LoadedNotePage; scope: string }>,
  scopeMaps: Map<string, Record<string, NotePage>>,
  normalizedIds: readonly string[],
  personalScope: string,
): { destParentId: string | null; destScope: string; destParentPage?: LoadedNotePage } {
  let destParentId: string | null = null;
  let destScope = personalScope;
  let destParentPage: LoadedNotePage | undefined;

  if (inputParentId !== undefined) {
    if (inputParentId !== null) {
      const destFound = activePage(store, who, inputParentId, true);
      if (destFound.page.kind !== "document") bad("新数据库只能创建在普通页面或顶层下。");
      destParentId = destFound.page.id;
      destScope = destFound.scope;
      destParentPage = destFound.page;
    }
  } else {
    const first = loaded.get(normalizedIds[0]) ?? store.page(who, normalizedIds[0]);
    const firstScopePages = scopeMaps.get(first.scope) ?? listScopePages(store, first.scope);
    let candidate: string | null = first.page.parent_id ?? null;
    while (candidate && firstScopePages[candidate]?.kind === "database") {
      candidate = firstScopePages[candidate].parent_id ?? null;
    }
    destParentId = candidate;
    destScope = first.scope;
    if (!destScope.startsWith("user:") && destParentId === null) {
      bad("在共享空间或团队知识库中创建数据库时，请指定 parentId。");
    }
    if (destParentId !== null) {
      destParentPage = activePage(store, who, destParentId, true).page;
    }
  }

  store.scope(who, externalScope(destScope), true);
  if (store.knowledgeBases.get(destScope)?.archived) {
    fail(403, "知识库已归档，仅可查看。", "archived");
  }
  return { destParentId, destScope, destParentPage };
}

function executeCreateDatabaseFromPages(
  store: Store,
  who: Actor,
  input: FromPagesInput,
  uniqueIds: readonly string[],
): Reply {
  const personalScope = `user:${who.user.id}`;
  const { loaded, scopeMaps, normalizedIds } = loadAndValidateFromPages(store, who, uniqueIds);
  const { destParentId, destScope, destParentPage } = resolveFromPagesDestination(
    store,
    who,
    input.parentId,
    loaded,
    scopeMaps,
    normalizedIds,
    personalScope,
  );

  const now = new Date().toISOString();
  const nowMs = Date.now();
  const dbId = id();
  const title = (input.title ?? "").trim();
  const dbPage: LoadedNotePage = {
    ...newPage(dbId, "database", destParentId, { now, author: who.user.id }, id()),
    title,
    sidebar_order: nowMs,
    database: newDatabaseConfig("table", id(), () => id()),
  };
  store.savePage(destScope, dbPage, who, "从已有页面创建了数据库");

  if (destScope === personalScope && destParentId === null) {
    appendPersonalRoots(store, personalScope, [dbId]);
  }
  if (destParentPage && destParentPage.kind === "document") {
    store.collaboration.appendServerOps(who, externalScope(destScope), destParentPage.id, [{
      type: "create_block",
      block: {
        id: id(),
        page: destParentPage.id,
        kind: "text",
        content: [{ embed: { mention: { kind: "page", page_id: dbId } } }],
      },
      parentId: null,
    }]);
  }

  normalizedIds.forEach((pid, index) => {
    transferPageTree(store, who, pid, { action: "move", targetParentId: dbId });
    setPageOrderField(store, destScope, pid, "row_order", nowMs + index);
  });

  recordTokenEvent(store.db, who.tokenId, { action: "create_database_from_pages", pageId: dbId, pageTitle: title });
  return {
    status: 201,
    body: {
      id: dbId,
      title,
      movedPageIds: normalizedIds,
      rowCount: normalizedIds.length,
      page: store.pageDto(who, dbId),
    },
    scope: destScope,
    pageIds: [dbId, ...normalizedIds],
  };
}

/** Agent-facing endpoints for page lifecycle, organization & type conversion:
 *  - `POST /api/v1/pages/trash`
 *  - `POST /api/v1/pages/untrash`
 *  - `POST /api/v1/pages/archive`
 *  - `POST /api/v1/pages/:id/move`
 *  - `POST /api/v1/pages/:id/convert`
 *  - `POST /api/v1/databases/from-pages` */
export function attachAgentOrganize(
  app: Express,
  deps: { store: Store; actor: (req: Request) => Actor },
): void {
  const { store, actor } = deps;
  const replayGuard = { verifyReplay: (who: Actor, cached: Reply) => verifyLifecycleReplay(store, who, cached) };

  app.post("/api/v1/pages/trash", (req, res) => {
    const input = lifecycleSchema.parse(req.body);
    mutation(
      store, actor, req, res, input,
      (who) => resolveLifecycleTargets(store, who, input.pageIds),
      (who, targets) => executeTrashPages(store, who, targets),
      replayGuard,
    );
  });

  app.post("/api/v1/pages/untrash", (req, res) => {
    const input = lifecycleSchema.parse(req.body);
    mutation(
      store, actor, req, res, input,
      (who) => resolveLifecycleTargets(store, who, input.pageIds),
      (who, targets) => executeUntrashPages(store, who, targets),
      replayGuard,
    );
  });

  app.post("/api/v1/pages/archive", (req, res) => {
    const input = archiveSchema.parse(req.body);
    mutation(
      store, actor, req, res, input,
      (who) => resolveLifecycleTargets(store, who, input.pageIds),
      (who, targets) => executeArchivePages(store, who, targets, input.shelved),
      replayGuard,
    );
  });

  app.post("/api/v1/pages/:id/move", (req, res) => {
    const pageId = pageIdParam.parse(req.params.id);
    const input = moveSchema.parse(req.body);
    mutation(
      store, actor, req, res, input,
      (who) => {
        activePage(store, who, pageId, true);
        if (input.parentId !== null) activePage(store, who, input.parentId, true);
        return { pageId };
      },
      (who) => executeMovePage(store, who, pageId, input),
    );
  });

  app.post("/api/v1/pages/:id/convert", (req, res) => {
    const pageId = pageIdParam.parse(req.params.id);
    const input = convertSchema.parse(req.body);
    mutation(
      store, actor, req, res, input,
      (who) => activePage(store, who, pageId, true),
      (who, found) => executeConvertPage(store, who, found, input.targetKind),
    );
  });

  app.post("/api/v1/databases/from-pages", (req, res) => {
    const input = fromPagesSchema.parse(req.body);
    mutation(
      store, actor, req, res, input,
      (who) => authorizeFromPages(store, who, input),
      (who, { uniqueIds }) => executeCreateDatabaseFromPages(store, who, input, uniqueIds),
    );
  });
}
