import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SpaceSummary } from "../core/types";
import type { PlatformClient } from "./client";
import { blockRecordId, parseBlockRecordId } from "../core/record-ids";
import { Plane } from "./plane";
import { WorkspaceDocument } from "./workspace-document";

const hooks = vi.hoisted(() => ({ account: "workspace-account", publishRecovery: vi.fn(), getRecovery: vi.fn(() => []) }));
vi.mock("../collaboration/client", () => ({
  acknowledgePageBatch: vi.fn().mockResolvedValue(undefined),
  activeSessionPageIds: () => [],
  activeSessionRecords: () => null,
  applyAcceptedRawRecord: () => {},
  awaitCollaborativeBasis: async () => {},
  bindPendingRequest: vi.fn(),
  closeCollaborativePage: vi.fn(),
  coalescePageOps: (ops: unknown[]) => ops,
  collaborationAccount: () => hooks.account,
  collaborationVersion: () => 0,
  failPageBatch: vi.fn(),
  hasEditableSession: () => false,
  installCollaborationHost: () => {},
  installPendingWriteChecker: () => {},
  installRecordReader: vi.fn(),
  installRecordRefresh: vi.fn(),
  installSnapshotConsumer: vi.fn(),
  installUndoSubmitter: vi.fn(),
  isCollaborationConnected: () => false,
  onScopeChange: () => () => {},
  openCollaborativePage: async () => {},
  openWhenDocument: async () => {},
  pageBasis: () => null,
  preparePendingSubmissions: () => null,
  rebasePendingPageBatch: vi.fn().mockResolvedValue(null),
  recordLocalSemanticOps: () => null,
  recordLocalTextEdit: () => null,
  refreshCollaborativePage: async () => {},
  restoreJournalPageBatches: async () => new Map(),
  restoreJournalPageOps: () => null,
  subscribeSpaceDelta: () => () => {},
  syncRemotePageMetadata: () => {},
  withStructureText: (action: () => void) => action(),
}));
vi.mock("../collaboration/binding", () => ({ observedText: () => null }));
vi.mock("../collaboration/recovery", () => ({ publishRecovery: hooks.publishRecovery, getRecovery: hooks.getRecovery, navigationClosing: () => false }));

type Value = Record<string, unknown>;
type Row = { id: string; value: Value };
type Write = { scope: string; collection: string; id: string; action: string; value?: Value; patch?: Value };
type Batch = { requestId: string; writes: Write[] };
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
const json = (value: unknown) => new Response(JSON.stringify(value), { headers: { "Content-Type": "application/json" } });
const stamp = "2026-11-10T12:00:00.000Z";
const kb = (archived = false, role: SpaceSummary["role"] = "editor"): SpaceSummary => ({
  spaceId: "knowledge", name: "Knowledge", role,
  canInvite: false, canManageRoles: false, canRemoveMembers: false, canLeave: role !== "owner",
  knowledgeBase: { homePageId: "home", description: "", archived, sort: "name", revision: 1, createdAt: stamp },
});
let account = 0;
let remote: Map<string, Map<string, Value>>;
let sent: Batch[];
let documents: WorkspaceDocument[];
let work: Promise<unknown>[];
let cleanupReads: Array<() => void>;
let heldReads: Map<string, Array<{ started(): void; response: Promise<Response> }>>;
const key = (scope: string, collection: string) => JSON.stringify([scope, collection]);
function records(scope: string, collection: string): Map<string, Value> {
  const address = key(scope, collection);
  let result = remote.get(address);
  if (!result) { result = new Map(); remote.set(address, result); }
  return result;
}
const rows = (scope: string, collection: string): Row[] => [...records(scope, collection)].map(([id, value]) => ({ id, value }));
/** Miniature of the server-side record changelog (ISS-12): writes bump a
 *  per-collection watermark; reads with ?after=N return only what changed. */
let changes = new Map<string, Map<string, { seq: number; deleted: boolean }>>();
let watermarks = new Map<string, number>();
const keyOf = (scope: string, collection: string) => `${scope}${collection}`;
function bump(scope: string, collection: string, id: string, deleted: boolean) {
  const key = keyOf(scope, collection);
  const seq = (watermarks.get(key) ?? 0) + 1; watermarks.set(key, seq);
  const log = changes.get(key) ?? new Map(); log.set(id, { seq, deleted }); changes.set(key, log);
}
function delta(scope: string, collection: string, after: number) {
  const key = keyOf(scope, collection);
  const latest = watermarks.get(key) ?? 0;
  if (after <= 0) return { latest, rows: rows(scope, collection), deleted: [] };
  const log = changes.get(key) ?? new Map();
  const changedRows: Row[] = []; const deleted: string[] = [];
  for (const [id, entry] of log) {
    if (entry.seq <= after) continue;
    const value = records(scope, collection).get(id);
    if (entry.deleted || value === undefined) deleted.push(id);
    else changedRows.push({ id, value });
  }
  return { latest, rows: changedRows, deleted };
}
function seedPage(scope: string, id: string, extra: Value = {}): void {
  records(scope, "pages").set(id, {
    id, kind: "document", icon: "", title_content: [{ text: id }],
    created_at: stamp, updated_at: stamp, created_by: "author", updated_by: "author", ...extra,
  });
  const blockId = `body-${id}`;
  records(scope, "blocks").set(blockRecordId(id, blockId), {
    id: blockId, page: id, kind: "text", order: 1024, content: [{ text: `Body ${id}` }],
  });
}
function holdPages(scope: string) {
  const started = deferred<void>(); const response = deferred<Response>();
  const path = `/api/records/${scope}/pages`;
  const list = heldReads.get(path) ?? [];
  list.push({ started: () => started.resolve(), response: response.promise }); heldReads.set(path, list);
  const release = (value = rows(scope, "pages")) => response.resolve(json({ latest: watermarks.get(keyOf(scope, "pages")) ?? 0, rows: value, deleted: [] }));
  cleanupReads.push(() => release());
  return { started: started.promise, release };
}
function merge(before: Value, patch: Value): Value {
  const next = { ...before };
  for (const [field, value] of Object.entries(patch)) {
    if (value === null) delete next[field];
    else next[field] = value;
  }
  return next;
}
function platform(initial: SpaceSummary[] = []): PlatformClient {
  return {
    bootstrap: { appId: "notes", appName: "HeiNote", user: { id: hooks.account, handle: "author", displayName: "Author", avatarUrl: null } },
    presence: { set: vi.fn(), watch: vi.fn(), release: vi.fn().mockResolvedValue(undefined) },
    users: { search: vi.fn() }, files: { write: vi.fn(), read: vi.fn(), url: vi.fn() },
    spaces: {
      create: vi.fn(), installations: vi.fn().mockResolvedValue(initial), watchInstallations: vi.fn(),
      members: vi.fn(), watchRoster: vi.fn(), invite: vi.fn(), updateRole: vi.fn(), removeMember: vi.fn(),
      revokeInvitation: vi.fn(), leave: vi.fn(),
    },
    knowledgeBases: { create: vi.fn(), update: vi.fn(), archive: vi.fn(), transfer: vi.fn(), operation: vi.fn() },
    close: vi.fn(),
  };
}
async function open(
  client = platform(),
  known?: readonly SpaceSummary[],
  options: { activeSpaceId?: string; seedPageId?: string } = {},
): Promise<WorkspaceDocument> {
  const document = await WorkspaceDocument.open(client, known, options); documents.push(document); return document;
}
function track<T>(promise: Promise<T>): Promise<T> { work.push(promise); return promise; }
async function drain(): Promise<void> { for (let index = 0; index < 30; index += 1) await Promise.resolve(); }

beforeEach(() => {
  vi.clearAllMocks(); hooks.account = `workspace-account-${++account}`;
  remote = new Map(); sent = []; documents = []; work = []; cleanupReads = []; heldReads = new Map(); changes = new Map(); watermarks = new Map();
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (name: string) => storage.get(name) ?? null, setItem: (name: string, value: string) => storage.set(name, value) });
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    if (path === "/api/records/batch") {
      const batch = JSON.parse(String(init?.body)) as Batch; sent.push(batch);
      const result = batch.writes.map((write) => {
        const collection = records(write.scope, write.collection);
        if (write.action === "delete") { collection.delete(write.id); bump(write.scope, write.collection, write.id, true); return null; }
        const value = write.action === "put" ? write.value! : merge(collection.get(write.id) ?? {}, write.patch!);
        collection.set(write.id, value); bump(write.scope, write.collection, write.id, false); return value;
      });
      return json(result);
    }
    const transferMatch = /^\/api\/pages\/([^/]+)\/transfer$/.exec(path);
    if (transferMatch && init?.method === "POST") {
      const rootId = decodeURIComponent(transferMatch[1]);
      const body = JSON.parse(String(init.body)) as { action: "share" | "stop-share" | "move"; spaceId?: string };
      const moveTree = (fromScope: string, toScope: string, share: boolean) => {
        const srcPages = records(fromScope, "pages");
        const dstPages = records(toScope, "pages");
        const ids = [rootId];
        for (let i = 0; i < ids.length; i += 1) {
          for (const [id, value] of srcPages) if (value.parent_id === ids[i] && !ids.includes(id)) ids.push(id);
        }
        for (const id of ids) {
          const val = { ...srcPages.get(id)! };
          if (id === rootId) {
            if (share) val.share_space_id = toScope;
            else delete val.share_space_id;
          }
          dstPages.set(id, val); bump(toScope, "pages", id, false);
          if (id === rootId && share) { srcPages.set(id, val); bump(fromScope, "pages", id, false); }
          else { srcPages.delete(id); bump(fromScope, "pages", id, true); }
        }
        const srcBlocks = records(fromScope, "blocks"); const dstBlocks = records(toScope, "blocks");
        for (const [id, val] of [...srcBlocks]) {
          if (!ids.includes(String(val.page))) continue;
          dstBlocks.set(id, val); bump(toScope, "blocks", id, false);
          srcBlocks.delete(id); bump(fromScope, "blocks", id, true);
        }
      };
      if (body.action === "share" && body.spaceId) moveTree("personal", body.spaceId, true);
      if (body.action === "stop-share") {
        const spaceId = String(records("personal", "pages").get(rootId)?.share_space_id ?? "ordinary");
        moveTree(spaceId, "personal", false);
      }
      return json({ ok: true, pageId: rootId });
    }
    const held = heldReads.get(path.split("?")[0])?.shift();
    if (held) { held.started(); return held.response; }
    const match = /^\/api\/records\/([^/]+)\/([^/?]+)\??(.*)$/.exec(path);
    if (match) {
      const scope = decodeURIComponent(match[1]); const collection = match[2]; const query = new URLSearchParams(match[3]);
      const ids = query.get("ids");
      if (ids !== null) return json(ids.split(",").flatMap((id) => { const value = records(scope, collection).get(id); return value === undefined ? [] : [{ id, value }]; }));
      const pages = query.get("pages");
      if (pages !== null) {
        // UC-48: each `pageId:seq` spec is that page's own watermark.
        const rowsOut: Row[] = []; const deletedOut: string[] = []; let latest = 0;
        for (const spec of pages.split(",")) {
          const [pageId, since = "0"] = spec.split(":", 2);
          const part = delta(scope, collection, Number(since));
          latest = Math.max(latest, part.latest);
          const inPage = (id: string, value: Value | null) => value && typeof value.page === "string" ? value.page === pageId : parseBlockRecordId(id)?.pageId === pageId;
          for (const row of part.rows) if (inPage(row.id, row.value)) rowsOut.push(row);
          for (const id of part.deleted) if (inPage(id, records(scope, collection).get(id) ?? null)) deletedOut.push(id);
        }
        return json({ latest, rows: rowsOut, deleted: deletedOut });
      }
      const after = query.get("after");
      if (after !== null) return json(delta(scope, collection, Number(after)));
      return json(rows(scope, collection));
    }
    throw new Error(`Unexpected request: ${path}`);
  }));
});
afterEach(async () => {
  cleanupReads.forEach((release) => release());
  await Promise.allSettled(work);
  await Promise.all(documents.map((document) => document.close()));
  vi.restoreAllMocks(); vi.unstubAllGlobals();
});

describe("workspace space subscriptions", () => {
  it("uses supplied membership without another lookup and activates KBs lazily on demand", async () => {
    seedPage("personal", "private"); seedPage("knowledge", "home", { share_space_id: "knowledge" });
    const client = platform(); const document = await open(client, [kb()]);
    expect(client.spaces.installations).not.toHaveBeenCalled();
    expect(Object.keys(document.state.pages)).toEqual(["private"]);
    expect(vi.mocked(fetch).mock.calls.some(([path]) => String(path).includes("/api/records/knowledge/"))).toBe(false);
    await document.activateSpace("knowledge");
    await drain();
    expect(Object.keys(document.state.pages).sort()).toEqual(["home", "private"]);
  });

  it("discovers membership when no initial list is supplied and boots directly into active KB", async () => {
    seedPage("personal", "private"); seedPage("knowledge", "home", { share_space_id: "knowledge" });
    const client = platform([kb()]); const document = await open(client, undefined, { activeSpaceId: "knowledge" });
    expect(client.spaces.installations).toHaveBeenCalledTimes(1);
    expect(Object.keys(document.state.pages)).toEqual(["home"]);
    expect(vi.mocked(fetch).mock.calls.some(([path]) => String(path).includes("/api/records/personal/pages"))).toBe(false);
    await document.activateSpace("personal");
    await drain();
    expect(Object.keys(document.state.pages).sort()).toEqual(["home", "private"]);
  });

  it("closes a late initial plane after membership is removed without projecting it", async () => {
    const watch = vi.spyOn(Plane.prototype, "watch"); const close = vi.spyOn(Plane.prototype, "close");
    const document = await open(); seedPage("knowledge", "home", { share_space_id: "knowledge" });
    await document.refreshSpaces([kb()]);
    const held = holdPages("knowledge"); const loading = track(document.activateSpace("knowledge")); await held.started;
    await document.refreshSpaces([]); held.release(); await loading; await drain();
    expect(document.state.pages.home).toBeUndefined();
    expect(watch).toHaveBeenCalledTimes(1); expect(close).toHaveBeenCalledTimes(1);
  });

  it("keeps a replacement opening when a removed opening finishes first", async () => {
    const document = await open(); seedPage("knowledge", "home", { share_space_id: "knowledge" });
    const old = holdPages("knowledge"); const next = holdPages("knowledge");
    await document.refreshSpaces([kb()]);
    const first = track(document.activateSpace("knowledge")); await old.started;
    await document.refreshSpaces([]);
    await document.refreshSpaces([kb()]);
    const replacement = track(document.activateSpace("knowledge")); await drain();
    expect(vi.mocked(fetch).mock.calls.filter(([path]) => String(path).startsWith("/api/records/knowledge/pages?"))).toHaveLength(2);
    old.release([{ ...rows("knowledge", "pages")[0], value: { ...rows("knowledge", "pages")[0].value, title_content: [{ text: "Old" }] } }]);
    await first;
    const follow = track(document.refreshSpaces([kb()])); await drain();
    expect(document.state.pages.home).toBeUndefined();
    expect(vi.mocked(fetch).mock.calls.filter(([path]) => String(path).startsWith("/api/records/knowledge/pages?"))).toHaveLength(2);
    next.release(); await Promise.all([replacement, follow]); await drain();
    expect(document.state.pages.home.title).toBe("home");
  });

  it("does not reopen later spaces from an obsolete multi-space refresh", async () => {
    const ordinary = (spaceId: string): SpaceSummary => {
      const { knowledgeBase: _kb, ...rest } = kb();
      return { ...rest, spaceId, name: spaceId };
    };
    const document = await open(); seedPage("ordinary-1", "shared-1", { share_space_id: "ordinary-1" });
    seedPage("ordinary-2", "shared-2", { share_space_id: "ordinary-2" });
    const held = holdPages("ordinary-1");
    const loading = track(document.refreshSpaces([ordinary("ordinary-1"), ordinary("ordinary-2")])); await held.started;
    await document.refreshSpaces([]); held.release(); await loading; await drain();
    expect(Object.keys(document.state.pages)).toEqual([]);
  });

  it("invalidates a pending plane when the document closes", async () => {
    const watch = vi.spyOn(Plane.prototype, "watch"); const close = vi.spyOn(Plane.prototype, "close");
    const document = await open(); seedPage("knowledge", "home", { share_space_id: "knowledge" });
    await document.refreshSpaces([kb()]);
    const held = holdPages("knowledge"); const loading = track(document.activateSpace("knowledge")); await held.started;
    await document.close(); held.release(); await loading; await drain();
    expect(document.state.pages.home).toBeUndefined();
    expect(watch).toHaveBeenCalledTimes(1); expect(close).toHaveBeenCalledTimes(2);
  });
});

describe("background checkpoints and write dependencies", () => {
  it("does not turn thirty failed background checkpoints into refused edits", async () => {
    const document = await open(); const statuses: string[] = [];
    document.onSyncStatus((status) => statuses.push(status));
    const checkpoints = Array.from({ length: 30 }, () => document.afterWrites(
      async () => { throw new TypeError("Failed to fetch"); }, { trackRefusal: false },
    ));
    await Promise.allSettled(checkpoints); await drain();
    await expect(document.afterWrites(async () => "saved")).resolves.toBe("saved");
    expect(statuses).not.toContain("refused");
    expect(hooks.publishRecovery).not.toHaveBeenCalled();
  });

  it("still blocks a dependent operation when a prior content write is refused", async () => {
    const document = await open(); const pending = deferred<void>();
    const refused = pending.promise.then(() => { throw new Error("permission denied"); });
    document.track(refused);
    const operation = vi.fn(async () => "must not execute");
    const result = document.afterWrites(operation, { trackRefusal: false });
    pending.resolve();
    await expect(result).rejects.toThrow("请先处理未保存的草稿。");
    expect(operation).not.toHaveBeenCalled();
  });

  it("keeps dependency refusal ordering when clearing drafts while an operation waits", async () => {
    const events = new EventTarget(); vi.stubGlobal("window", events);
    const document = await open();
    document.track(Promise.reject(new Error("old refusal one")));
    document.track(Promise.reject(new Error("old refusal two"))); await drain();
    const pending = deferred<void>();
    document.track(pending.promise.then(() => { throw new Error("new refusal"); }));
    const operation = vi.fn(async () => "must not execute");
    const result = document.afterWrites(operation, { trackRefusal: false });
    events.dispatchEvent(new CustomEvent("notes:recovery-changed", { detail: { userId: hooks.account } }));
    pending.resolve();
    await expect(result).rejects.toThrow("请先处理未保存的草稿。");
    expect(operation).not.toHaveBeenCalled();
  });

  it("clears the refused sync status once subsequent writes succeed or fallback drafts are handled", async () => {
    const events = new EventTarget(); vi.stubGlobal("window", events);
    const document = await open(); const statuses: string[] = [];
    document.onSyncStatus((status) => statuses.push(status));
    // While an unhandled fallback draft exists, a subsequent successful write keeps refused until drafts clear.
    hooks.getRecovery.mockReturnValue([{ id: "fallback-1", message: "quota" }] as never);
    document.track(Promise.reject(new Error("permanently refused"))); await drain();
    expect(statuses.at(-1)).toBe("refused");
    document.track(Promise.resolve()); await drain();
    expect(statuses.at(-1)).toBe("refused");
    events.dispatchEvent(new CustomEvent("notes:recovery-changed", { detail: { userId: "another-account" } }));
    expect(statuses.at(-1)).toBe("refused");
    hooks.getRecovery.mockReturnValue([]);
    events.dispatchEvent(new CustomEvent("notes:recovery-changed", { detail: { userId: hooks.account } }));
    expect(statuses.at(-1)).toBe("saved");

    // When no fallback draft remains, a later normal save (or clearHandledRefusal after flush) clears sticky refused.
    document.track(Promise.reject(new Error("handled refusal"))); await drain();
    expect(statuses.at(-1)).toBe("refused");
    document.track(Promise.resolve()); await drain();
    expect(statuses.at(-1)).toBe("saved");

    document.track(Promise.reject(new Error("another handled refusal"))); await drain();
    expect(statuses.at(-1)).toBe("refused");
    await document.flush();
    document.clearHandledRefusal();
    expect(statuses.at(-1)).toBe("saved");
  });
});

describe("workspace read-only metadata", () => {
  it.each(["owner", "editor"] as const)("does not write initially archived knowledge for its %s", async (role) => {
    seedPage("knowledge", "home", { share_space_id: "knowledge" });
    const summary = kb(true, role); const document = await open(platform([summary]), undefined, { activeSpaceId: "knowledge" });
    document.transact([{ type: "set", path: ["pages", "home", "title"], value: "Blocked" }]); await document.flush();
    expect(sent).toEqual([]); expect(summary.role).toBe(role);
  });

  it("stops writes on archive and resumes after restoration without changing role", async () => {
    seedPage("knowledge", "home", { share_space_id: "knowledge" });
    const document = await open(platform([kb()]), undefined, { activeSpaceId: "knowledge" });
    document.transact([{ type: "set", path: ["pages", "home", "title"], value: "Before" }]); await document.flush();
    await document.refreshSpaces([kb(true)]);
    document.transact([{ type: "set", path: ["pages", "home", "title"], value: "Blocked" }]); await document.flush();
    expect(sent).toHaveLength(1);
    expect(records("knowledge", "pages").get("home")!.title_content).toEqual([{ text: "Before" }]);
    await document.refreshSpaces([kb(false)]);
    document.transact([{ type: "set", path: ["pages", "home", "title"], value: "After" }]); await document.flush();
    expect(sent).toHaveLength(2);
    expect(records("knowledge", "pages").get("home")!.title_content).toEqual([{ text: "After" }]);
  });

  it("keeps an ordinary viewer read-only after membership refresh", async () => {
    seedPage("knowledge", "home", { share_space_id: "knowledge" });
    const document = await open(platform([kb()]), undefined, { activeSpaceId: "knowledge" });
    const { knowledgeBase: _metadata, ...ordinary } = kb(false, "viewer");
    await document.refreshSpaces([ordinary]);
    document.transact([{ type: "set", path: ["pages", "home", "title"], value: "Blocked" }]); await document.flush();
    expect(sent).toEqual([]);
  });
});

it("shares and stops an ordinary tree via server-side transfer without batch writes", async () => {
  seedPage("personal", "root"); seedPage("personal", "child", { parent_id: "root" });
  const document = await open();
  await document.sharePageTree("root", "ordinary"); await drain();
  expect(sent).toHaveLength(0);
  expect([...records("ordinary", "pages").keys()].sort()).toEqual(["child", "root"]);
  expect(records("personal", "pages").get("root")!.share_space_id).toBe("ordinary");
  expect(records("personal", "pages").has("child")).toBe(false);
  expect(records("ordinary", "blocks").size).toBe(2); expect(records("personal", "blocks").size).toBe(0);
  await document.stopSharing("root"); await drain();
  expect(sent).toHaveLength(0);
  expect([...records("personal", "pages").keys()].sort()).toEqual(["child", "root"]);
  expect(records("ordinary", "pages").size).toBe(0);
  expect(records("personal", "blocks").size).toBe(2); expect(records("ordinary", "blocks").size).toBe(0);
});

it("mirrors owner placement updates on an ordinary shared root to its personal pointer so reprojection never snaps back", async () => {
  seedPage("personal", "folder");
  seedPage("personal", "subfolder", { parent_id: "folder" });
  seedPage("personal", "root");
  const document = await open();
  await document.sharePageTree("root", "ordinary"); await drain();

  // Move the owned shared root under a nested personal child page.
  document.transact([
    { type: "set", path: ["pages", "root", "parent_id"], value: "subfolder" },
    { type: "set", path: ["roots"], value: ["folder"] },
  ]);
  await document.flush(); await drain();

  // Both the shared space root and the personal pointer keep the new parent_id across flush/reproject.
  expect(records("ordinary", "pages").get("root")!.parent_id).toBe("subfolder");
  expect(records("personal", "pages").get("root")!.parent_id).toBe("subfolder");
  expect(document.state.pages.root.parent_id).toBe("subfolder");

  // Moving back to personal top level clears parent_id on both planes.
  document.transact([
    { type: "set", path: ["pages", "root", "parent_id"], value: null },
    { type: "set", path: ["roots"], value: ["folder", "root"] },
  ]);
  await document.flush(); await drain();

  expect(records("ordinary", "pages").get("root")!.parent_id).toBeUndefined();
  expect(records("personal", "pages").get("root")!.parent_id).toBeUndefined();
  expect(document.state.pages.root.parent_id).toBeNull();
});

it("does not mirror shared-root edits into personal records for non-owner collaborators", async () => {
  seedPage("ordinary", "root", { share_space_id: "ordinary" });
  const document = await open(platform([{ spaceId: "ordinary", name: "Shared", role: "editor", canInvite: false, canManageRoles: false, canRemoveMembers: false, canLeave: true }]));
  await drain();

  document.transact([{ type: "set", path: ["pages", "root", "icon"], value: "✨" }]);
  await document.flush(); await drain();

  expect(records("ordinary", "pages").get("root")!.icon).toBe("✨");
  expect(records("personal", "pages").has("root")).toBe(false);
});
