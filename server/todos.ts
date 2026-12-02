import type { Express, Request } from "express";
import { z } from "zod";
import { createBlock, newPage, normalizePage } from "../src/core/block-tree.ts";
import { localDateKey, normalizeLinkedPageIds } from "../src/core/todos.ts";
import type { BlockTree, LoadedNotePage } from "../src/core/types.ts";
import { asAuthor, fail, id, type Actor, type Row, type Store } from "./store.ts";
import { recordTokenEvent } from "./token-identity.ts";

export interface TodoLinkedPageDto {
  pageId: string;
  title: string;
  icon: string;
  status: "active" | "trashed" | "deleted";
}

export interface TodoDto {
  id: string;
  title: string;
  note: string;
  pinned: boolean;
  order: number;
  linkedPageIds: string[];
  linkedPages: TodoLinkedPageDto[];
  completed: boolean;
  completedAt: string | null;
  archived: boolean;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface TodoDaySummary {
  date: string;
  count: number;
}

export interface TodoCounts {
  active: number;
  completed: number;
  trashed: number;
}

export interface TodoListResponse {
  todos: TodoDto[];
  counts: TodoCounts;
  days: TodoDaySummary[];
}

export interface ListPersonalTodosOptions {
  space?: string;
  status?: "active" | "completed" | "all" | "trashed";
  date?: string;
  from?: string;
  to?: string;
  pageId?: string;
  q?: string;
  tzOffset?: number;
  limit?: number;
}

const currentTime = () => new Date().toISOString();
const fold = (text: string) => text.normalize("NFKC").toLowerCase();
const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

function requirePersonalScope(store: Store, who: Actor, write: boolean, requestedSpace?: string): string {
  if (requestedSpace !== undefined && requestedSpace !== "personal") {
    fail(400, "待办仅支持个人空间。", "bad_request");
  }
  return store.scope(who, "personal", write);
}

function parseIsoTimestamp(raw: string): string {
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) fail(400, "时间格式无效，请提供合法的 ISO 时间。", "bad_request");
  return new Date(ms).toISOString();
}

function titleOfRow(row: Row): string {
  const runs = Array.isArray(row.title_content) ? (row.title_content as Array<{ text?: unknown }>) : [];
  const text = runs.map((run) => (typeof run.text === "string" ? run.text : "")).join("");
  return text || (typeof row.title === "string" ? row.title : "");
}

function findAccessiblePage(store: Store, who: Actor, pageId: string): { scope: string; record: Row } | undefined {
  const personalScope = `user:${who.user.id}`;
  const own = store.record(personalScope, "pages", pageId);
  if (own) return { scope: personalScope, record: own };
  for (const member of store.all("SELECT space_id FROM members WHERE user_id=?", who.user.id)) {
    const scope = String(member.space_id);
    const found = store.record(scope, "pages", pageId);
    if (found) return { scope, record: found };
  }
  return undefined;
}

function validateLinkedPageIds(
  store: Store,
  who: Actor,
  rawIds: readonly string[],
  allowedExistingIds?: ReadonlySet<string>,
): string[] {
  const uniqueIds = normalizeLinkedPageIds(rawIds);
  if (uniqueIds.length > 30) fail(400, "单条待办最多关联 30 篇页面。", "bad_request");
  for (const pageId of uniqueIds) {
    if (allowedExistingIds?.has(pageId)) continue;
    const found = findAccessiblePage(store, who, pageId);
    if (!found || found.record.kind === "memo" || found.record.kind === "todo" || found.record.purging) {
      fail(400, "关联页面不存在或不可引用。", "bad_request");
    }
    const trash = store.pageTrashState(found.scope, pageId);
    if (trash.purging) fail(400, "关联页面正在清理，无法引用。", "bad_request");
  }
  return uniqueIds;
}

function createLinkedPageResolver(store: Store, who: Actor): (pageIds: readonly string[]) => TodoLinkedPageDto[] {
  const cache = new Map<string, TodoLinkedPageDto>();
  const resolveOne = (pageId: string): TodoLinkedPageDto => {
    const cached = cache.get(pageId);
    if (cached) return cached;
    const found = findAccessiblePage(store, who, pageId);
    let dto: TodoLinkedPageDto;
    if (!found || found.record.kind === "memo" || found.record.kind === "todo" || found.record.purging) {
      dto = { pageId, title: "已删除页面", icon: "", status: "deleted" };
    } else {
      const trash = store.pageTrashState(found.scope, pageId);
      if (trash.purging) {
        dto = { pageId, title: "已删除页面", icon: "", status: "deleted" };
      } else {
        dto = {
          pageId,
          title: titleOfRow(found.record) || "Untitled",
          icon: typeof found.record.icon === "string" ? found.record.icon : "",
          status: trash.archived ? "trashed" : "active",
        };
      }
    }
    cache.set(pageId, dto);
    return dto;
  };
  return (pageIds) => normalizeLinkedPageIds(pageIds).map(resolveOne);
}

function loadNotesByTodoIds(store: Store, scope: string, todoIds: readonly string[]): Map<string, string> {
  const notes = new Map<string, string>();
  const grouped = new Map<string, Array<{ order: number; text: string }>>();
  for (const todoId of todoIds) grouped.set(todoId, []);
  const chunkSize = 400;
  for (let offset = 0; offset < todoIds.length; offset += chunkSize) {
    const slice = todoIds.slice(offset, offset + chunkSize);
    if (!slice.length) continue;
    const marks = slice.map(() => "?").join(",");
    const rows = store.all(
      `SELECT value FROM records WHERE scope=? AND collection='blocks' AND json_extract(value,'$.page') IN (${marks})`,
      scope,
      ...slice,
    );
    for (const row of rows) {
      const value = JSON.parse(String(row.value)) as Row;
      const pageId = typeof value.page === "string" ? value.page : "";
      if (!pageId) continue;
      const content = Array.isArray(value.content) ? (value.content as Array<{ text?: unknown }>) : [];
      const text = content.map((run) => (typeof run.text === "string" ? run.text : "")).join("");
      const order = typeof value.order === "number" ? value.order : 0;
      grouped.get(pageId)?.push({ order, text });
    }
  }
  for (const [todoId, entries] of grouped) {
    entries.sort((a, b) => a.order - b.order);
    notes.set(todoId, entries.map((entry) => entry.text).filter(Boolean).join("\n"));
  }
  return notes;
}

function buildTodoNoteTree(todoId: string, note: string): BlockTree {
  if (!note.trim()) return { by_id: {} };
  const blockId = `block_${todoId}_note`;
  return {
    by_id: {
      [blockId]: createBlock(blockId, "text", {
        order: 1024,
        content: [{ text: note }],
      }),
    },
  };
}

function loadAllPersonalTodoRows(store: Store, scope: string): Row[] {
  const rows = store.all(
    "SELECT value FROM records WHERE scope=? AND collection='pages' AND json_extract(value,'$.kind')='todo'",
    scope,
  );
  const out: Row[] = [];
  for (const row of rows) {
    const value = JSON.parse(String(row.value)) as Row;
    if (value.purging) continue;
    out.push(value);
  }
  return out;
}

function todoOrderOf(row: Row): number {
  return typeof row.todo_order === "number" && Number.isFinite(row.todo_order) ? row.todo_order : 0;
}

function compareActiveTodos(left: Row, right: Row): number {
  const leftPin = left.pinned ? 1 : 0;
  const rightPin = right.pinned ? 1 : 0;
  if (leftPin !== rightPin) return rightPin - leftPin;
  const orderDiff = todoOrderOf(left) - todoOrderOf(right);
  if (orderDiff !== 0) return orderDiff;
  return String(right.created_at).localeCompare(String(left.created_at))
    || String(left.id).localeCompare(String(right.id));
}

function compareCompletedTodos(left: Row, right: Row): number {
  return String(right.completed_at ?? "").localeCompare(String(left.completed_at ?? ""))
    || String(right.created_at).localeCompare(String(left.created_at))
    || String(right.id).localeCompare(String(left.id));
}

function serializeTodo(
  row: Row,
  note: string,
  resolveLinked: (pageIds: readonly string[]) => TodoLinkedPageDto[],
): TodoDto {
  const linkedPageIds = normalizeLinkedPageIds(row.linked_page_ids);
  const completedAt = typeof row.completed_at === "string" && row.completed_at ? row.completed_at : null;
  return {
    id: String(row.id),
    title: titleOfRow(row),
    note,
    pinned: Boolean(row.pinned),
    order: todoOrderOf(row),
    linkedPageIds,
    linkedPages: resolveLinked(linkedPageIds),
    completed: Boolean(completedAt),
    completedAt,
    archived: Boolean(row.archived),
    archivedAt: typeof row.archived_at === "string" ? row.archived_at : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

const createTodoSchema = z.object({
  title: z.string().max(500),
  note: z.string().max(50000).optional(),
  pinned: z.boolean().optional(),
  order: z.number().finite().optional(),
  linkedPageIds: z.array(z.string().min(1).max(256)).max(30).optional(),
  completed: z.boolean().optional(),
  completedAt: z.string().min(10).max(64).nullable().optional(),
  spaceId: z.string().min(1).max(256).optional(),
  scope: z.string().min(1).max(256).optional(),
}).strict();

const updateTodoSchema = z.object({
  title: z.string().max(500).optional(),
  note: z.string().max(50000).optional(),
  pinned: z.boolean().optional(),
  order: z.number().finite().optional(),
  linkedPageIds: z.array(z.string().min(1).max(256)).max(30).optional(),
  completed: z.boolean().optional(),
  completedAt: z.string().min(10).max(64).nullable().optional(),
}).strict();

function normalizeTzOffset(raw: unknown): number {
  if (raw === undefined || raw === null || raw === "") return 0;
  const num = Number(raw);
  if (!Number.isInteger(num) || num < -840 || num > 840) {
    fail(400, "tzOffset 参数无效。", "bad_request");
  }
  return num;
}

function checkDateParam(raw: string | undefined, name: string): string | undefined {
  if (raw === undefined || raw === "") return undefined;
  const trimmed = raw.trim();
  if (!DATE_KEY_RE.test(trimmed)) fail(400, `${name} 格式须为 YYYY-MM-DD。`, "bad_request");
  return trimmed;
}

export function listPersonalTodos(store: Store, who: Actor, options: ListPersonalTodosOptions = {}): TodoListResponse {
  const scope = requirePersonalScope(store, who, false, options.space);
  const status = options.status ?? "all";
  const tzOffset = normalizeTzOffset(options.tzOffset);
  const dateFilter = checkDateParam(options.date, "date");
  const fromFilter = checkDateParam(options.from, "from");
  const toFilter = checkDateParam(options.to, "to");
  const pageIdFilter = options.pageId?.trim() || undefined;
  const q = options.q ? fold(options.q.trim()) : "";
  const limit = Math.min(Math.max(Number(options.limit) || 100, 1), 200);

  const allRows = loadAllPersonalTodoRows(store, scope);
  const activeRows: Row[] = [];
  const completedRows: Row[] = [];
  const trashedRows: Row[] = [];
  const dayCounts = new Map<string, number>();

  for (const row of allRows) {
    if (row.archived) {
      trashedRows.push(row);
      continue;
    }
    if (typeof row.completed_at === "string" && row.completed_at) {
      completedRows.push(row);
      const key = localDateKey(row.completed_at, tzOffset);
      if (key) dayCounts.set(key, (dayCounts.get(key) ?? 0) + 1);
    } else {
      activeRows.push(row);
    }
  }

  const counts: TodoCounts = {
    active: activeRows.length,
    completed: completedRows.length,
    trashed: trashedRows.length,
  };

  const days: TodoDaySummary[] = Array.from(dayCounts.entries())
    .sort((left, right) => right[0].localeCompare(left[0]))
    .map(([date, count]) => ({ date, count }));

  let pool: Row[];
  if (status === "trashed") {
    pool = [...trashedRows].sort((left, right) =>
      String(right.archived_at ?? right.created_at).localeCompare(String(left.archived_at ?? left.created_at))
      || String(right.id).localeCompare(String(left.id)));
  } else if (status === "active") {
    pool = [...activeRows].sort(compareActiveTodos);
  } else if (status === "completed" || dateFilter || fromFilter || toFilter) {
    pool = [...completedRows].sort(compareCompletedTodos);
  } else {
    pool = [...activeRows.sort(compareActiveTodos), ...completedRows.sort(compareCompletedTodos)];
  }

  if (dateFilter || fromFilter || toFilter) {
    pool = pool.filter((row) => {
      if (typeof row.completed_at !== "string" || !row.completed_at) return false;
      const key = localDateKey(row.completed_at, tzOffset);
      if (!key) return false;
      if (dateFilter && key !== dateFilter) return false;
      if (fromFilter && key < fromFilter) return false;
      if (toFilter && key > toFilter) return false;
      return true;
    });
  }

  if (pageIdFilter) {
    pool = pool.filter((row) => normalizeLinkedPageIds(row.linked_page_ids).includes(pageIdFilter));
  }

  const resolveLinked = createLinkedPageResolver(store, who);
  const poolIds = pool.map((row) => String(row.id));
  const notesMap = loadNotesByTodoIds(store, scope, poolIds);

  if (q) {
    pool = pool.filter((row) => {
      const rowId = String(row.id);
      if (fold(titleOfRow(row)).includes(q)) return true;
      const note = notesMap.get(rowId) ?? "";
      if (note && fold(note).includes(q)) return true;
      const refs = resolveLinked(normalizeLinkedPageIds(row.linked_page_ids));
      return refs.some((ref) => fold(ref.title).includes(q));
    });
  }

  const sliced = pool.slice(0, limit);
  const todos = sliced.map((row) => serializeTodo(row, notesMap.get(String(row.id)) ?? "", resolveLinked));
  return { todos, counts, days };
}

export function readPersonalTodo(store: Store, who: Actor, todoId: string): TodoDto {
  const scope = requirePersonalScope(store, who, false);
  const existing = store.record(scope, "pages", todoId);
  if (!existing || existing.kind !== "todo" || existing.purging) fail(404, "待办不存在。", "not_found");
  const notes = loadNotesByTodoIds(store, scope, [todoId]);
  const resolveLinked = createLinkedPageResolver(store, who);
  return serializeTodo(existing, notes.get(todoId) ?? "", resolveLinked);
}

export function createPersonalTodo(store: Store, who: Actor, rawInput: unknown): TodoDto {
  const input = createTodoSchema.parse(rawInput ?? {});
  if (input.scope && input.spaceId && input.scope !== input.spaceId) {
    fail(400, "指定空间不一致。", "bad_request");
  }
  const scope = requirePersonalScope(store, who, true, input.scope ?? input.spaceId);
  const title = input.title.trim();
  if (!title) fail(400, "请输入待办内容。", "bad_request");
  if (input.completed === false && input.completedAt !== undefined && input.completedAt !== null) {
    fail(400, "未完成待办不能同时指定完成时间。", "bad_request");
  }

  const note = (input.note ?? "").trimEnd();
  const resolveLinked = createLinkedPageResolver(store, who);

  return store.transaction(() => {
    const linkedPageIds = input.linkedPageIds?.length ? validateLinkedPageIds(store, who, input.linkedPageIds) : [];
    const nowIso = currentTime();
    let completedAt: string | undefined;
    if (typeof input.completedAt === "string") completedAt = parseIsoTimestamp(input.completedAt);
    else if (input.completed === true) completedAt = nowIso;

    let order = input.order;
    if (order === undefined) {
      const activeOrders = loadAllPersonalTodoRows(store, scope)
        .filter((row) => !row.archived && !row.completed_at)
        .map(todoOrderOf);
      const minOrder = activeOrders.length ? Math.min(...activeOrders) : 1024;
      order = minOrder - 1024;
    }

    const todoId = id();
    const page = newPage(todoId, "todo", null, { author: asAuthor(who), now: nowIso }, id());
    page.title = title;
    page.title_content = [{ text: title }];
    page.block_tree = buildTodoNoteTree(todoId, note);
    page.todo_order = order;
    if (input.pinned) page.pinned = true;
    if (linkedPageIds.length) page.linked_page_ids = linkedPageIds;
    if (completedAt) page.completed_at = completedAt;

    store.savePage(scope, page, who, "创建了待办");
    const savedRow = store.record(scope, "pages", todoId)!;
    recordTokenEvent(store.db, who.tokenId, { action: "create", pageId: todoId, pageTitle: title });
    return serializeTodo(savedRow, note, resolveLinked);
  });
}

export function updatePersonalTodo(store: Store, who: Actor, todoId: string, rawInput: unknown): TodoDto {
  const scope = requirePersonalScope(store, who, true);
  const input = updateTodoSchema.parse(rawInput ?? {});
  if (
    input.title === undefined
    && input.note === undefined
    && input.pinned === undefined
    && input.order === undefined
    && input.linkedPageIds === undefined
    && input.completed === undefined
    && input.completedAt === undefined
  ) {
    fail(400, "没有要修改的内容。", "bad_request");
  }
  if (input.completed === false && input.completedAt !== undefined && input.completedAt !== null) {
    fail(400, "未完成待办不能同时指定完成时间。", "bad_request");
  }

  const resolveLinked = createLinkedPageResolver(store, who);
  return store.transaction(() => {
    const existing = store.record(scope, "pages", todoId);
    if (!existing || existing.kind !== "todo" || existing.purging) fail(404, "待办不存在。", "not_found");
    if (existing.archived) fail(409, "回收站中的待办不能修改，请先恢复。", "archived");

    const notes = loadNotesByTodoIds(store, scope, [todoId]);
    const nextTitle = input.title !== undefined ? input.title.trim() : titleOfRow(existing);
    if (!nextTitle) fail(400, "待办内容不能为空。", "bad_request");
    const nextNote = input.note !== undefined ? input.note.trimEnd() : (notes.get(todoId) ?? "");
    const nextLinked = input.linkedPageIds !== undefined
      ? validateLinkedPageIds(store, who, input.linkedPageIds, new Set(normalizeLinkedPageIds(existing.linked_page_ids)))
      : normalizeLinkedPageIds(existing.linked_page_ids);

    const nowIso = currentTime();
    let nextCompletedAt: string | undefined = typeof existing.completed_at === "string" && existing.completed_at
      ? existing.completed_at
      : undefined;
    if (input.completed === false || input.completedAt === null) {
      nextCompletedAt = undefined;
    } else if (typeof input.completedAt === "string") {
      nextCompletedAt = parseIsoTimestamp(input.completedAt);
    } else if (input.completed === true && !nextCompletedAt) {
      nextCompletedAt = nowIso;
    }

    const page = normalizePage({
      ...existing,
      id: todoId,
      parent_id: null,
      title: nextTitle,
      title_content: [{ text: nextTitle }],
      block_tree: buildTodoNoteTree(todoId, nextNote),
    }) as LoadedNotePage;

    page.title = nextTitle;
    page.title_content = [{ text: nextTitle }];
    page.block_tree = buildTodoNoteTree(todoId, nextNote);
    page.todo_order = input.order !== undefined ? input.order : todoOrderOf(existing);

    if (input.pinned !== undefined) {
      if (input.pinned) page.pinned = true;
      else delete page.pinned;
    }
    if (nextLinked.length) page.linked_page_ids = nextLinked;
    else delete page.linked_page_ids;

    if (nextCompletedAt) page.completed_at = nextCompletedAt;
    else delete page.completed_at;

    page.updated_at = nowIso;
    page.updated_by = asAuthor(who);

    store.savePage(scope, page, who, "更新了待办");
    const savedRow = store.record(scope, "pages", todoId)!;
    recordTokenEvent(store.db, who.tokenId, { action: "edit", pageId: todoId, pageTitle: nextTitle });
    return serializeTodo(savedRow, nextNote, resolveLinked);
  });
}

export function trashPersonalTodo(
  store: Store,
  who: Actor,
  todoId: string,
  permanent = false,
): { ok: true; id: string; archived?: boolean; deleted?: boolean } {
  const scope = requirePersonalScope(store, who, true);
  return store.transaction(() => {
    const existing = store.record(scope, "pages", todoId);
    if (!existing || existing.kind !== "todo" || existing.purging) fail(404, "待办不存在。", "not_found");
    if (permanent) {
      if (!existing.archived) fail(400, "请先移入回收站再彻底删除。", "bad_request");
      store.applyBatch(who, [{
        action: "delete",
        scope: "personal",
        collection: "pages",
        id: todoId,
        base: existing,
      }]);
      return { ok: true, id: todoId, deleted: true };
    }
    if (!existing.archived) {
      store.put(scope, "pages", todoId, { ...existing, archived: true, archived_at: currentTime() });
      recordTokenEvent(store.db, who.tokenId, { action: "edit", pageId: todoId, pageTitle: titleOfRow(existing) || "待办移入回收站" });
    }
    return { ok: true, id: todoId, archived: true };
  });
}

export function restorePersonalTodo(store: Store, who: Actor, todoId: string): TodoDto {
  const scope = requirePersonalScope(store, who, true);
  const resolveLinked = createLinkedPageResolver(store, who);
  return store.transaction(() => {
    const existing = store.record(scope, "pages", todoId);
    if (!existing || existing.kind !== "todo" || existing.purging) fail(404, "待办不存在。", "not_found");
    if (!existing.archived) fail(409, "该待办不在回收站中。", "conflict");

    const nextRow = { ...existing };
    delete nextRow.archived;
    delete nextRow.archived_at;
    store.put(scope, "pages", todoId, nextRow);

    const notes = loadNotesByTodoIds(store, scope, [todoId]);
    recordTokenEvent(store.db, who.tokenId, { action: "restore", pageId: todoId, pageTitle: titleOfRow(nextRow) || "恢复待办" });
    return serializeTodo(nextRow, notes.get(todoId) ?? "", resolveLinked);
  });
}

export function attachTodos(app: Express, store: Store, actor: (req: Request) => Actor): void {
  app.get("/api/v1/todos", (req, res) => {
    const who = actor(req);
    const space = typeof req.query.space === "string" ? req.query.space : typeof req.query.scope === "string" ? req.query.scope : undefined;
    const rawStatus = typeof req.query.status === "string" ? req.query.status : "all";
    const status = (["active", "completed", "all", "trashed"].includes(rawStatus) ? rawStatus : "all") as ListPersonalTodosOptions["status"];
    const date = typeof req.query.date === "string" ? req.query.date : undefined;
    const from = typeof req.query.from === "string" ? req.query.from : undefined;
    const to = typeof req.query.to === "string" ? req.query.to : undefined;
    const pageId = typeof req.query.pageId === "string" ? req.query.pageId : undefined;
    const q = typeof req.query.q === "string" ? req.query.q : undefined;
    const tzOffset = req.query.tzOffset !== undefined ? Number(req.query.tzOffset) : undefined;
    const limit = req.query.limit !== undefined ? Number(req.query.limit) : undefined;
    res.json(listPersonalTodos(store, who, { space, status, date, from, to, pageId, q, tzOffset, limit }));
  });

  app.post("/api/v1/todos", (req, res) => {
    res.status(201).json(createPersonalTodo(store, actor(req), req.body));
  });

  app.patch("/api/v1/todos/:id", (req, res) => {
    res.json(updatePersonalTodo(store, actor(req), String(req.params.id), req.body));
  });

  app.delete("/api/v1/todos/:id", (req, res) => {
    const permanent = req.query.permanent === "true" || req.query.permanent === "1";
    res.json(trashPersonalTodo(store, actor(req), String(req.params.id), permanent));
  });

  app.post("/api/v1/todos/:id/restore", (req, res) => {
    res.json(restorePersonalTodo(store, actor(req), String(req.params.id)));
  });
}
