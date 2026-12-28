import {
  descendantPageIds,
  inTrash,
  normalizeMovedPageIds,
  pageAncestry,
  shelvedRoot,
} from "../src/core/page-tree.ts";
import type { LoadedNotePage, NotePage } from "../src/core/types.ts";
import { externalScope, type Reply } from "./mutation.ts";
import { asAuthor, fail, type Actor, type Row, type Store, type Write } from "./store.ts";
import { recordTokenEvent } from "./token-identity.ts";

export interface LifecycleTargets {
  uniqueIds: string[];
  loaded: Map<string, { page: LoadedNotePage; scope: string }>;
  allPages: Record<string, NotePage>;
}

export function appendPersonalRoots(store: Store, personalScope: string, addIds: readonly string[]): void {
  const rootsRecord = store.record(personalScope, "workspace_settings", "roots");
  const current = Array.isArray(rootsRecord?.roots) ? (rootsRecord.roots as string[]) : [];
  const next = [...current];
  for (const addId of addIds) {
    if (!next.includes(addId)) next.push(addId);
  }
  store.put(personalScope, "workspace_settings", "roots", { ...rootsRecord, roots: next });
}

function loadWritableLifecyclePage(store: Store, who: Actor, pageId: string): { page: LoadedNotePage; scope: string } {
  const entry = store.page(who, pageId);
  if (entry.page.kind === "memo" || entry.page.kind === "todo" || store.pageTrashState(entry.scope, pageId).purging) {
    fail(404, "页面不存在。", "not_found");
  }
  store.scope(who, externalScope(entry.scope), true);
  return entry;
}

export function resolveLifecycleTargets(store: Store, who: Actor, pageIds: readonly string[]): LifecycleTargets {
  const uniqueIds = [...new Set(pageIds)];
  const loaded = new Map<string, { page: LoadedNotePage; scope: string }>();
  for (const pid of uniqueIds) {
    loaded.set(pid, loadWritableLifecyclePage(store, who, pid));
  }
  return { uniqueIds, loaded, allPages: store.pagesState(who) };
}

export function verifyLifecycleReplay(store: Store, who: Actor, cached: Reply): void {
  for (const pid of cached.pageIds) {
    const current = store.page(who, pid);
    store.scope(who, externalScope(current.scope), true);
    if (store.pageTrashState(current.scope, pid).purging) {
      fail(404, "页面不存在。", "not_found");
    }
  }
}

function assertLifecycleWritable(
  store: Store,
  who: Actor,
  entry: { page: LoadedNotePage; scope: string },
  options: { allowKbHome: boolean; forbidSharedRootError?: string },
): void {
  const kb = store.knowledgeBases.get(entry.scope);
  if (!options.allowKbHome && kb?.homePageId === entry.page.id) {
    fail(400, "团队知识库首页不能移入回收站或单独归档。", "bad_request");
  }
  if (
    !entry.scope.startsWith("user:")
    && !kb
    && entry.page.share_space_id === entry.scope
    && !store.ownsScope(who, entry.scope)
  ) {
    fail(403, options.forbidSharedRootError ?? "只有所有者可以移入、归档或恢复共享根页面。", "owner_required");
  }
}

function applyLifecyclePatchBatch(
  store: Store,
  who: Actor,
  params: {
    eligible: readonly string[];
    loaded: Map<string, { page: LoadedNotePage; scope: string }>;
    allPages: Record<string, NotePage>;
    action: "trash" | "archive" | "unarchive";
    patchFields: Row;
    now: string;
  },
): number {
  const { eligible, loaded, allPages, action, patchFields, now } = params;
  const author = asAuthor(who);
  const writes: Write[] = [];
  const affected = new Set<string>();

  for (const pid of eligible) {
    const entry = loaded.get(pid)!;
    const base = store.record(entry.scope, "pages", pid);
    if (!base) fail(404, "页面不存在。", "not_found");
    writes.push({
      scope: externalScope(entry.scope),
      collection: "pages",
      id: pid,
      action: "patch",
      base,
      patch: { ...patchFields, updated_at: now, updated_by: author },
    });
    affected.add(pid);
    for (const descId of descendantPageIds(allPages, pid)) {
      if (!inTrash(allPages, descId)) affected.add(descId);
    }
  }

  if (writes.length) store.apply(who, writes);
  for (const pid of eligible) {
    recordTokenEvent(store.db, who.tokenId, {
      action,
      pageId: pid,
      pageTitle: loaded.get(pid)!.page.title ?? "",
    });
  }
  return affected.size;
}

export function executeTrashPages(store: Store, who: Actor, targets: LifecycleTargets): Reply {
  const { uniqueIds, loaded, allPages } = targets;
  const allowedRaw: string[] = [];
  const skippedRaw: string[] = [];
  for (const pid of uniqueIds) {
    const entry = loaded.get(pid)!;
    assertLifecycleWritable(store, who, entry, { allowKbHome: false });
    if (inTrash(allPages, pid)) skippedRaw.push(pid);
    else allowedRaw.push(pid);
  }
  const eligible = normalizeMovedPageIds(allPages, allowedRaw);
  const skipped = normalizeMovedPageIds(allPages, skippedRaw).length;
  const now = new Date().toISOString();
  const totalAffected = applyLifecyclePatchBatch(store, who, {
    eligible,
    loaded,
    allPages,
    action: "trash",
    patchFields: { archived: true, archived_at: now },
    now,
  });
  const firstScope = loaded.get(eligible[0] ?? uniqueIds[0])!.scope;
  return {
    status: 200,
    body: { ok: true, trashedIds: eligible, totalAffected, skipped },
    scope: firstScope,
    pageIds: eligible,
  };
}

export function executeUntrashPages(store: Store, who: Actor, targets: LifecycleTargets): Reply {
  const { uniqueIds, loaded, allPages } = targets;
  const selectedSet = new Set(uniqueIds);
  const personalScope = `user:${who.user.id}`;
  const restoredIds: string[] = [];
  const affected = new Set<string>();
  const writes: Write[] = [];
  const rootAdds: string[] = [];
  const now = new Date().toISOString();
  const author = asAuthor(who);

  for (const pid of uniqueIds) {
    const entry = loaded.get(pid)!;
    assertLifecycleWritable(store, who, entry, { allowKbHome: true });
    if (!entry.page.archived && !inTrash(allPages, pid)) fail(409, "页面不在回收站中。", "conflict");
    const trashedAncestors = pageAncestry(allPages, entry.page.parent_id).filter((anc) => inTrash(allPages, anc.id));
    if (trashedAncestors.some((anc) => !selectedSet.has(anc.id))) {
      fail(409, "父页面仍在回收站中，请先恢复父页面或一并恢复。", "conflict");
    }
    if (!entry.page.archived) continue;

    const base = store.record(entry.scope, "pages", pid);
    if (!base) fail(404, "页面不存在。", "not_found");
    const patch: Row = { archived: null, archived_at: null, updated_at: now, updated_by: author };
    if (entry.page.parent_id && !store.record(entry.scope, "pages", entry.page.parent_id)) {
      const kb = store.knowledgeBases.get(entry.scope);
      const home = kb?.homePageId ?? null;
      patch.parent_id = home;
      if (!home && entry.scope === personalScope) rootAdds.push(pid);
    }
    writes.push({
      scope: externalScope(entry.scope),
      collection: "pages",
      id: pid,
      action: "patch",
      base,
      patch,
    });
    restoredIds.push(pid);
  }

  if (writes.length) store.apply(who, writes);
  if (rootAdds.length) appendPersonalRoots(store, personalScope, rootAdds);

  for (const pid of restoredIds) {
    affected.add(pid);
    for (const descId of descendantPageIds(allPages, pid)) {
      if (inTrash(allPages, descId) && !allPages[descId]?.archived) affected.add(descId);
    }
    recordTokenEvent(store.db, who.tokenId, {
      action: "untrash",
      pageId: pid,
      pageTitle: loaded.get(pid)!.page.title ?? "",
    });
  }
  const firstScope = loaded.get(restoredIds[0] ?? uniqueIds[0])!.scope;
  return {
    status: 200,
    body: { ok: true, restoredIds, totalAffected: affected.size },
    scope: firstScope,
    pageIds: restoredIds,
  };
}

export function executeArchivePages(store: Store, who: Actor, targets: LifecycleTargets, shelved: boolean): Reply {
  const { uniqueIds, loaded, allPages } = targets;
  for (const pid of uniqueIds) {
    const entry = loaded.get(pid)!;
    if (inTrash(allPages, pid)) fail(409, "回收站中的页面无法调整归档状态。", "conflict");
    assertLifecycleWritable(store, who, entry, { allowKbHome: false });
  }
  const rawCandidates = shelved
    ? uniqueIds
    : [...new Set(uniqueIds.map((pid) => shelvedRoot(allPages, pid)?.id ?? pid))];
  for (const pid of rawCandidates) {
    if (!loaded.has(pid)) {
      const entry = loadWritableLifecyclePage(store, who, pid);
      assertLifecycleWritable(store, who, entry, { allowKbHome: false });
      loaded.set(pid, entry);
    }
  }
  const normalized = shelved ? normalizeMovedPageIds(allPages, rawCandidates) : rawCandidates;
  const eligible = normalized.filter((pid) => Boolean(allPages[pid]?.shelved) !== shelved);
  const skipped = normalized.length - eligible.length;
  const now = new Date().toISOString();
  const totalAffected = applyLifecyclePatchBatch(store, who, {
    eligible,
    loaded,
    allPages,
    action: shelved ? "archive" : "unarchive",
    patchFields: shelved ? { shelved: true, shelved_at: now } : { shelved: null, shelved_at: null },
    now,
  });
  const firstScope = loaded.get(eligible[0] ?? uniqueIds[0])!.scope;
  return {
    status: 200,
    body: { ok: true, shelved, pageIds: eligible, totalAffected, skipped },
    scope: firstScope,
    pageIds: eligible,
  };
}
