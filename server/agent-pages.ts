import { z } from "zod";
import { APP_SOURCE_BUDGET_BYTES, normalizeBindings } from "../src/core/artifact.ts";
import { newPage } from "../src/core/block-tree.ts";
import { blockTreeToMarkdown, readableDescriber } from "../src/core/export-markdown.ts";
import { markdownToBlockTree } from "../src/core/markdown-blocks.ts";
import type { StoredFile } from "../src/core/types.ts";
import { externalScope } from "./mutation.ts";
import { asAuthor, fail, id, type Actor, type Store } from "./store.ts";
import { recordTokenEvent } from "./token-identity.ts";

const currentTime = () => new Date().toISOString();

export const createPageInputSchema = z.object({
  title: z.string().max(500).default(""),
  text: z.string().max(100000).optional(),
  markdown: z.string().max(100000).optional(),
  kind: z.enum(["document", "app"]).default("document"),
  parentId: z.string().min(1).max(256).optional(),
  spaceId: z.string().min(1).max(256).optional(),
  scope: z.string().min(1).max(256).optional(),
}).strict();

export const patchPageInputSchema = z.object({
  title: z.string().max(500).optional(),
  text: z.string().max(100000).optional(),
  markdown: z.string().max(100000).optional(),
  baseRevision: z.string(),
  app: z.object({
    draft: z.string().max(APP_SOURCE_BUDGET_BYTES).optional(),
    databases: z.array(z.object({ id: z.string().min(1).max(256), read: z.boolean(), write: z.boolean() }).strict()).max(50).optional(),
  }).strict().optional(),
}).strict();

export function createDocumentPage(store: Store, who: Actor, rawInput: unknown) {
  const input = createPageInputSchema.parse(rawInput);
  if (input.kind === "app" && (input.text || input.markdown)) fail(400, "应用页面没有正文。", "bad_request");
  if (input.text !== undefined && input.markdown !== undefined) fail(400, "text 与 markdown 只能提供一个。", "bad_request");
  const pageId = store.transaction(() => {
    const parent = input.parentId ? store.page(who, input.parentId) : undefined;
    const requested = input.scope ?? input.spaceId;
    const explicitScope = requested ? store.scope(who, requested, true) : undefined;
    if (input.scope && input.spaceId && store.scope(who, input.spaceId, true) !== explicitScope) fail(400, "指定空间不一致。", "bad_request");
    if (parent && explicitScope && parent.scope !== explicitScope) fail(400, "父页面与指定空间不一致。", "bad_request");
    if (parent) {
      const parentTrash = store.pageTrashState(parent.scope, parent.page.id);
      if (parentTrash.purging) fail(404, "父页面不存在。", "not_found");
      if (parentTrash.archived) fail(409, "父页面在回收站中。", "archived");
      if (parent.page.kind === "database") fail(400, "数据库行请通过数据库接口创建。", "bad_request");
    }
    const scope = parent?.scope ?? explicitScope ?? store.scope(who, "personal", true);
    store.scope(who, scope.startsWith("user:") ? "personal" : scope, true);
    const knowledgeBase = store.knowledgeBases.get(scope);
    if (!parent && !scope.startsWith("user:") && !knowledgeBase && !store.ownsScope(who, scope)) {
      fail(403, "只有所有者可以在共享空间顶层创建页面。", "owner_required");
    }
    const page = newPage(id(), input.kind, input.parentId ?? knowledgeBase?.homePageId ?? null, { author: who.user.id, now: currentTime() }, id());
    page.title = input.title;
    if (input.markdown !== undefined) {
      page.block_tree = markdownToBlockTree(input.markdown, id);
      if (!Object.keys(page.block_tree.by_id).length) {
        const blockId = id(); page.block_tree = { by_id: { [blockId]: { id: blockId, kind: "text", parent_id: null, order: 1024, content: [] } } };
      }
    } else {
      const block = Object.values(page.block_tree.by_id)[0]; block.content = [{ text: input.text ?? "" }];
    }
    if (!parent && !scope.startsWith("user:") && !knowledgeBase) page.share_space_id = scope;
    store.savePage(scope, page, who, "创建了页面");
    // Mirrors the window's create_page: a child page also appears as an
    // expanded link at the end of its parent's words, when the parent has
    // a body to carry it (documents do; apps and databases don't).
    if (parent && parent.page.kind === "document") {
      const blockId = id();
      store.collaboration.appendServerOps(who, externalScope(scope), parent.page.id, [{
        type: "create_block",
        block: {
          id: blockId,
          page: parent.page.id,
          kind: "text",
          content: [{ embed: { mention: { kind: "page", page_id: page.id, expanded: true } } }],
        },
        parentId: null,
      }]);
    }
    recordTokenEvent(store.db, who.tokenId, { action: "create", pageId: page.id, pageTitle: page.title });
    return page.id;
  });
  return store.pageDto(who, pageId);
}

export function exportPageMarkdown(store: Store, who: Actor, pageId: string) {
  const { page, scope } = store.page(who, pageId);
  if (page.kind !== "document") fail(400, "只有文档页面导出正文 Markdown。", "bad_request");
  // Page mentions read as their titles; look each referenced page up by
  // record (the projection only holds this page's ancestors).
  const titles = new Map<string, string>([[page.id, page.title]]);
  for (const block of Object.values(page.block_tree.by_id)) {
    for (const run of block.content) {
      const pageRef = run.mention?.kind === "page" ? run.mention.page_id : undefined;
      if (!pageRef || titles.has(pageRef)) continue;
      const record = store.pageRecord(who, pageRef);
      const content = record?.title_content as Array<{ text?: string }> | undefined;
      titles.set(pageRef, Array.isArray(content) ? content.map((run) => run.text ?? "").join("") : "");
    }
  }
  const titleOf = (id: string) => titles.get(id) ?? "";
  const fileScope = scope.startsWith("user:") ? "personal" : scope;
  const markdown = blockTreeToMarkdown(page.block_tree, titleOf,
    (file: StoredFile) => `/api/v1/files/${fileScope}?path=${encodeURIComponent(file.path)}`,
    readableDescriber(titleOf));
  return { id: page.id, title: page.title, revision: store.revision(scope, pageId), scope, markdown };
}

export function patchDocumentPage(store: Store, who: Actor, pageId: string, rawInput: unknown) {
  store.page(who, pageId);
  const input = patchPageInputSchema.parse(rawInput);
  store.transaction(() => {
    const { page, scope } = store.page(who, pageId); store.scope(who, scope.startsWith("user:") ? "personal" : scope, true);
    if (input.baseRevision !== store.revision(scope, pageId)) fail(409, "页面已被修改。请重新读取。", "conflict");
    if (input.text !== undefined && input.markdown !== undefined) fail(400, "text 与 markdown 只能提供一个。", "bad_request");
    if (input.app && page.kind !== "app") fail(400, "只有应用页面接受 app 字段。", "bad_request");
    if (input.app?.draft !== undefined && Buffer.byteLength(input.app.draft, "utf8") > APP_SOURCE_BUDGET_BYTES) fail(400, "源码超过 2MB 上限。", "bad_request");
    const bindings = input.app?.databases ? normalizeBindings(input.app.databases) : undefined;
    if (bindings) {
      if (bindings.length !== input.app!.databases!.length) fail(400, "数据源绑定重复或无效。", "bad_request");
      for (const binding of bindings) {
        let target;
        try { target = store.page(who, binding.id); } catch { fail(400, "数据源不存在或不可访问。", "bad_request"); }
        if (target!.page.kind !== "database") fail(400, "数据源必须是 Database 页面。", "bad_request");
        if (target!.scope !== scope) fail(400, "数据源必须与应用处于同一权限范围。", "bad_request");
      }
    }
    store.checkpoint(who, pageId, "Agent 修改前");
    const next = { ...page, updated_at: currentTime(), updated_by: asAuthor(who) };
    if (input.title !== undefined) { next.title = input.title; delete next.title_content; }
    if (input.text !== undefined) {
      const blockId = id(); next.block_tree = { by_id: { [blockId]: { id: blockId, kind: "text", parent_id: null, order: 1024, content: [{ text: input.text }] } } };
    }
    if (input.markdown !== undefined) {
      next.block_tree = markdownToBlockTree(input.markdown, id);
      if (!Object.keys(next.block_tree.by_id).length) {
        const blockId = id(); next.block_tree = { by_id: { [blockId]: { id: blockId, kind: "text", parent_id: null, order: 1024, content: [] } } };
      }
    }
    if (input.app) {
      next.app = {
        ...(next.app ?? {}),
        ...(input.app.draft !== undefined ? (input.app.draft ? { draft: input.app.draft } : {}) : {}),
        ...(bindings !== undefined ? { databases: bindings } : {}),
      };
      if (input.app.draft === "") delete next.app.draft;
    }
    store.savePage(scope, next, who, input.title !== undefined ? "修改了标题" : "修改了页面属性");
    recordTokenEvent(store.db, who.tokenId, { action: "edit", pageId, pageTitle: next.title });
  });
  return store.pageDto(who, pageId);
}
