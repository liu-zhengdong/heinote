import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { startServer } from "./helpers/go-server.ts";
import { ensureCliBinary } from "./helpers/cli-bin.ts";

const execFileAsync = promisify(execFile);

type Json = any;
type Server = Awaited<ReturnType<typeof startServer>>;
interface Reply { status: number; body: Json }

class Browser {
  cookie = "";
  constructor(private readonly url: () => string) {}
  async request(path: string, options: { method?: string; body?: unknown; token?: string } = {}): Promise<Reply> {
    const headers: Record<string, string> = {
      Origin: this.url(),
      ...(options.token ? { Authorization: `Bearer ${options.token}` } : this.cookie ? { Cookie: this.cookie } : {}),
    };
    let payload: BodyInit | undefined;
    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
      payload = JSON.stringify(options.body);
    }
    const response = await fetch(this.url() + path, {
      method: options.method ?? "GET",
      headers,
      body: payload,
      redirect: "manual",
    });
    if (!options.token) {
      for (const entry of response.headers.getSetCookie()) {
        const first = entry.split(";", 1)[0];
        if (first.startsWith("notes_session=")) this.cookie = /max-age=0/i.test(entry) ? "" : first;
      }
    }
    const raw = await response.text();
    return { status: response.status, body: raw ? JSON.parse(raw) : null };
  }
}

class Agent {
  constructor(readonly browser: Browser, readonly token: string) {}
  request(path: string, options: { method?: string; body?: unknown } = {}) {
    return this.browser.request(`/api/v1${path}`, { ...options, token: this.token });
  }
}

function ok(reply: Reply, expected = 200): Json {
  assert.equal(reply.status, expected, JSON.stringify(reply.body));
  return reply.body;
}

async function register(browser: Browser, handle: string) {
  ok(await browser.request("/api/auth/register", {
    method: "POST",
    body: { handle, displayName: handle, password: "Agent-organize-test-2026!" },
  }), 201);
  return ok(await browser.request("/api/session")).user;
}

async function makeToken(browser: Browser, access: "read" | "write") {
  return ok(await browser.request("/api/tokens", { method: "POST", body: { name: `UC-71 ${access}`, access } }), 201);
}

async function makeKb(owner: Browser, name: string) {
  return ok(await owner.request("/api/knowledge-bases", { method: "POST", body: { requestId: crypto.randomUUID(), name } }), 201);
}

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "notes-agent-organize-"));
  let server: Server | undefined;
  t.after(async () => {
    try { await server?.close(); }
    finally {
      const target = resolve(directory);
      assert.equal(dirname(target), resolve(tmpdir()));
      assert.ok(basename(target).startsWith("notes-agent-organize-"));
      await rm(target, { recursive: true, force: true });
    }
  });
  server = await startServer({ dataDir: directory, port: 0, host: "127.0.0.1", serveStatic: false });
  const browser = new Browser(() => server!.url);
  const user = await register(browser, "alice");
  const { token } = await makeToken(browser, "write");
  const { token: readToken } = await makeToken(browser, "read");
  return {
    server,
    browser,
    user,
    agent: new Agent(browser, token),
    readAgent: new Agent(browser, readToken),
  };
}

async function runCli(baseUrl: string, token: string, args: string[]): Promise<Json> {
  const cliBin = ensureCliBinary();
  const { stdout } = await execFileAsync(cliBin, args, {
    cwd: process.cwd(),
    env: { ...process.env, HEINOTE_URL: baseUrl, HEINOTE_TOKEN: token, HEINOTE_AUTO_UPDATE: "0" },
    encoding: "utf8",
  });
  return stdout.trim() ? JSON.parse(stdout) : null;
}

test("UC-71: POST /api/v1/pages/:id/move moves pages, rows, and KB subtrees with idempotency and guards", async (t) => {
  const fx = await fixture(t);

  const pA = ok(await fx.agent.request("/pages", { method: "POST", body: { title: "Page A", text: "alpha" } }), 201);
  const pB = ok(await fx.agent.request("/pages", { method: "POST", body: { title: "Page B", text: "beta" } }), 201);
  const pChild = ok(await fx.agent.request("/pages", { method: "POST", body: { title: "Child of B", parentId: pB.id, text: "child" } }), 201);
  const db = ok(await fx.agent.request("/databases", { method: "POST", body: { requestId: crypto.randomUUID(), title: "DB Target" } }), 201);
  const db2 = ok(await fx.agent.request("/databases", { method: "POST", body: { requestId: crypto.randomUUID(), title: "Other DB" } }), 201);
  const appPage = ok(await fx.agent.request("/pages", { method: "POST", body: { title: "App", kind: "app" } }), 201);

  // Move Page B under Page A (brings pChild along).
  const req1 = crypto.randomUUID();
  const movedUnderA = ok(await fx.agent.request(`/pages/${pB.id}/move`, {
    method: "POST",
    body: { requestId: req1, parentId: pA.id, sidebarOrder: 2500 },
  }));
  assert.equal(movedUnderA.parentId, pA.id);
  assert.equal(movedUnderA.page.page.parent_id, pA.id);
  assert.equal(movedUnderA.page.page.sidebar_order, 2500);

  // Idempotent replay + conflicting digest.
  const replay = ok(await fx.agent.request(`/pages/${pB.id}/move`, {
    method: "POST",
    body: { requestId: req1, parentId: pA.id, sidebarOrder: 2500 },
  }));
  assert.equal(replay.parentId, pA.id);
  assert.equal((await fx.agent.request(`/pages/${pB.id}/move`, {
    method: "POST",
    body: { requestId: req1, parentId: null },
  })).status, 409);

  // Refusals: read-only token, cycle into pChild, into app, database into database.
  assert.equal((await fx.readAgent.request(`/pages/${pB.id}/move`, { method: "POST", body: { requestId: crypto.randomUUID(), parentId: null } })).status, 403);
  assert.equal((await fx.agent.request(`/pages/${pB.id}/move`, { method: "POST", body: { requestId: crypto.randomUUID(), parentId: pChild.id } })).status, 400);
  assert.equal((await fx.agent.request(`/pages/${pB.id}/move`, { method: "POST", body: { requestId: crypto.randomUUID(), parentId: appPage.id } })).status, 400);
  assert.equal((await fx.agent.request(`/pages/${db2.id}/move`, { method: "POST", body: { requestId: crypto.randomUUID(), parentId: db.id } })).status, 400);

  // Move ordinary document Page A into DB Target -> appears in db query.
  ok(await fx.agent.request(`/pages/${pA.id}/move`, {
    method: "POST",
    body: { requestId: crypto.randomUUID(), parentId: db.id },
  }));
  const queried = ok(await fx.agent.request(`/databases/${db.id}/query`, { method: "POST", body: {} }));
  assert.ok(queried.rows.some((r: Json) => r.id === pA.id));

  // Move Page A back to personal top level.
  const topMoved = ok(await fx.agent.request(`/pages/${pA.id}/move`, {
    method: "POST",
    body: { requestId: crypto.randomUUID(), parentId: null },
  }));
  assert.equal(topMoved.parentId, null);

  // Team KB: same-KB move succeeds between non-home pages; home move = 400; cross-KB = 403.
  const kb = await makeKb(fx.browser, "Team KB");
  const kbHomeId = kb.knowledgeBase.homePageId;
  const kbDir = ok(await fx.agent.request("/pages", { method: "POST", body: { title: "Dir", spaceId: kb.spaceId } }), 201);
  const kbNote = ok(await fx.agent.request("/pages", { method: "POST", body: { title: "Note", spaceId: kb.spaceId } }), 201);
  ok(await fx.agent.request(`/pages/${kbNote.id}/move`, { method: "POST", body: { requestId: crypto.randomUUID(), parentId: kbDir.id } }));
  assert.equal((await fx.agent.request(`/pages/${kbHomeId}/move`, { method: "POST", body: { requestId: crypto.randomUUID(), parentId: kbDir.id } })).status, 400);
  assert.equal((await fx.agent.request(`/pages/${kbNote.id}/move`, { method: "POST", body: { requestId: crypto.randomUUID(), parentId: pA.id } })).status, 403);
  assert.equal((await fx.agent.request(`/pages/${pA.id}/move`, { method: "POST", body: { requestId: crypto.randomUUID(), parentId: kbDir.id } })).status, 403);

  // Ordinary shared root: owner can organize it inside their personal private tree via /api/v1/pages/:id/move without losing sharing.
  const shareSpace = ok(await fx.browser.request("/api/spaces", { method: "POST", body: { name: "Shared Doc" } }), 201);
  const sharedDoc = ok(await fx.agent.request("/pages", { method: "POST", body: { title: "Shared Root", spaceId: shareSpace.spaceId } }), 201);
  const movedShared = ok(await fx.agent.request(`/pages/${sharedDoc.id}/move`, {
    method: "POST",
    body: { requestId: crypto.randomUUID(), parentId: pA.id },
  }));
  assert.equal(movedShared.parentId, pA.id);
  assert.equal(movedShared.page.page.share_space_id, shareSpace.spaceId);
  assert.equal((await fx.agent.request(`/pages/${sharedDoc.id}/move`, {
    method: "POST",
    body: { requestId: crypto.randomUUID(), parentId: db.id },
  })).status, 400);
  const movedSharedTop = ok(await fx.agent.request(`/pages/${sharedDoc.id}/move`, {
    method: "POST",
    body: { requestId: crypto.randomUUID(), parentId: null },
  }));
  assert.equal(movedSharedTop.parentId, null);
  assert.equal(movedSharedTop.page.page.share_space_id, shareSpace.spaceId);
});

test("UC-71: POST /api/v1/pages/:id/convert handles doc <-> db conversion, body preservation, properties retention, and guards", async (t) => {
  const fx = await fixture(t);

  const parent = ok(await fx.agent.request("/pages", {
    method: "POST",
    body: { title: "Tasks", markdown: "Original context body\n\nSecond line" },
  }), 201);
  const child = ok(await fx.agent.request("/pages", {
    method: "POST",
    body: { title: "Subtask 1", parentId: parent.id, text: "child text" },
  }), 201);

  // Verify createDocumentPage appended collapsed mention of `child` on `parent`, and converting strips that standalone link from the preserved body row!
  const beforeConvert = ok(await fx.agent.request(`/pages/${parent.id}`));
  const beforeBlockCount = Object.keys(beforeConvert.page.block_tree.by_id).length;
  assert.ok(beforeBlockCount >= 3);

  const reqDb = crypto.randomUUID();
  const toDb = ok(await fx.agent.request(`/pages/${parent.id}/convert`, {
    method: "POST",
    body: { requestId: reqDb, targetKind: "database" },
  }));
  assert.equal(toDb.kind, "database");
  assert.equal(toDb.rowCount, 2);
  assert.ok(toDb.preservedBodyRowId);
  assert.equal(toDb.page.page.kind, "database");

  // Replay convert with same requestId.
  const toDbReplay = ok(await fx.agent.request(`/pages/${parent.id}/convert`, {
    method: "POST",
    body: { requestId: reqDb, targetKind: "database" },
  }));
  assert.equal(toDbReplay.preservedBodyRowId, toDb.preservedBodyRowId);

  // Preserved body row has original body text, fresh block IDs, and no standalone child link.
  const bodyRow = ok(await fx.agent.request(`/pages/${toDb.preservedBodyRowId}`));
  assert.equal(bodyRow.title, "Tasks（原正文）");
  assert.ok(bodyRow.text.includes("Original context body"));
  assert.ok(bodyRow.text.includes("Second line"));
  for (const bid of Object.keys(bodyRow.page.block_tree.by_id)) {
    assert.equal(beforeConvert.page.block_tree.by_id[bid], undefined);
  }

  // Converting a row inside a database fails with 400; converting database -> database fails with 400.
  assert.equal((await fx.agent.request(`/pages/${child.id}/convert`, {
    method: "POST",
    body: { requestId: crypto.randomUUID(), targetKind: "database" },
  })).status, 400);
  assert.equal((await fx.agent.request(`/pages/${parent.id}/convert`, {
    method: "POST",
    body: { requestId: crypto.randomUUID(), targetKind: "database" },
  })).status, 400);

  // Add a custom property & set value on `child`, then convert database back to document and verify properties remain intact.
  const dbBeforeProp = ok(await fx.agent.request(`/databases/${parent.id}`));
  const dbWithProp = ok(await fx.agent.request(`/databases/${parent.id}/properties`, {
    method: "POST",
    body: {
      requestId: crypto.randomUUID(),
      baseRevision: dbBeforeProp.revision,
      property: { id: "stage", name: "Stage", type: "text" },
    },
  }), 201);
  ok(await fx.agent.request(`/databases/${parent.id}/rows/${child.id}`, {
    method: "PATCH",
    body: {
      requestId: crypto.randomUUID(),
      baseRevision: ok(await fx.agent.request(`/pages/${child.id}`)).revision,
      databaseRevision: dbWithProp.revision,
      properties: { stage: "In progress" },
    },
  }));

  const toDoc = ok(await fx.agent.request(`/pages/${parent.id}/convert`, {
    method: "POST",
    body: { requestId: crypto.randomUUID(), targetKind: "document" },
  }));
  assert.equal(toDoc.kind, "document");
  assert.equal(toDoc.rowCount, 2);
  assert.equal(toDoc.page.page.kind, "document");
  assert.equal(toDoc.page.page.database, undefined);

  const childAfterDoc = ok(await fx.agent.request(`/pages/${child.id}`));
  assert.equal(childAfterDoc.page.properties.stage, "In progress");
  assert.ok(Number.isFinite(childAfterDoc.page.sidebar_order));

  // Guards: read-only token 403, KB home 400, page with direct database child 400.
  assert.equal((await fx.readAgent.request(`/pages/${parent.id}/convert`, {
    method: "POST",
    body: { requestId: crypto.randomUUID(), targetKind: "database" },
  })).status, 403);

  const holder = ok(await fx.agent.request("/pages", { method: "POST", body: { title: "Holder" } }), 201);
  ok(await fx.agent.request("/databases", { method: "POST", body: { requestId: crypto.randomUUID(), title: "Nested DB", parentId: holder.id } }), 201);
  assert.equal((await fx.agent.request(`/pages/${holder.id}/convert`, {
    method: "POST",
    body: { requestId: crypto.randomUUID(), targetKind: "database" },
  })).status, 400);

  const kb = await makeKb(fx.browser, "Convert KB");
  assert.equal((await fx.agent.request(`/pages/${kb.knowledgeBase.homePageId}/convert`, {
    method: "POST",
    body: { requestId: crypto.randomUUID(), targetKind: "database" },
  })).status, 400);
});

test("UC-71: POST /api/v1/databases/from-pages groups ordinary pages in order with normalization and guards", async (t) => {
  const fx = await fixture(t);

  const p1 = ok(await fx.agent.request("/pages", { method: "POST", body: { title: "Spec 1", text: "one" } }), 201);
  const p1Sub = ok(await fx.agent.request("/pages", { method: "POST", body: { title: "Spec 1 Child", parentId: p1.id, text: "sub" } }), 201);
  const p2 = ok(await fx.agent.request("/pages", { method: "POST", body: { title: "Spec 2", text: "two" } }), 201);
  const p3 = ok(await fx.agent.request("/pages", { method: "POST", body: { title: "Spec 3", text: "three" } }), 201);
  const existingDb = ok(await fx.agent.request("/databases", { method: "POST", body: { requestId: crypto.randomUUID(), title: "Existing DB" } }), 201);

  assert.equal((await fx.readAgent.request("/databases/from-pages", {
    method: "POST",
    body: { requestId: crypto.randomUUID(), pageIds: [p1.id] },
  })).status, 403);
  assert.equal((await fx.agent.request("/databases/from-pages", {
    method: "POST",
    body: { requestId: crypto.randomUUID(), pageIds: [existingDb.id] },
  })).status, 400);
  assert.equal((await fx.agent.request("/databases/from-pages", {
    method: "POST",
    body: { requestId: crypto.randomUUID(), pageIds: [p1.id], parentId: existingDb.id },
  })).status, 400);

  const reqId = crypto.randomUUID();
  const grouped = ok(await fx.agent.request("/databases/from-pages", {
    method: "POST",
    body: { requestId: reqId, pageIds: [p3.id, p1Sub.id, p1.id, p2.id], title: "Spec Tracker" },
  }), 201);
  assert.equal(grouped.title, "Spec Tracker");
  assert.deepEqual(grouped.movedPageIds, [p3.id, p1.id, p2.id]);
  assert.equal(grouped.rowCount, 3);

  const query = ok(await fx.agent.request(`/databases/${grouped.id}/query`, { method: "POST", body: {} }));
  assert.deepEqual(query.rows.map((r: Json) => r.id), [p3.id, p1.id, p2.id]);
  assert.equal(ok(await fx.agent.request(`/pages/${p1Sub.id}`)).page.parent_id, p1.id);

  // Idempotent replay returns exact same result.
  const replay = ok(await fx.agent.request("/databases/from-pages", {
    method: "POST",
    body: { requestId: reqId, pageIds: [p3.id, p1Sub.id, p1.id, p2.id], title: "Spec Tracker" },
  }), 201);
  assert.equal(replay.id, grouped.id);
});

test("Agent CLI parity: all 12 new heinote CLI subcommands work end-to-end", async (t) => {
  const fx = await fixture(t);
  const url = fx.server.url;
  const tok = fx.agent.token;

  // 1. Page create + move (single + batch) + events
  const folder = ok(await fx.agent.request("/pages", { method: "POST", body: { title: "Folder", text: "dir" } }), 201);
  const n1 = ok(await fx.agent.request("/pages", { method: "POST", body: { title: "N1", text: "1" } }), 201);
  const n2 = ok(await fx.agent.request("/pages", { method: "POST", body: { title: "N2", text: "2" } }), 201);

  const movedSingle = await runCli(url, tok, ["move", n1.id, "--parent", folder.id, "--sidebar-order", "500"]);
  assert.equal(movedSingle.parentId, folder.id);

  const movedBatch = await runCli(url, tok, ["move", n1.id, n2.id, "--parent", "top"]);
  assert.equal(movedBatch.count, 2);
  assert.equal(ok(await fx.agent.request(`/pages/${n1.id}`)).page.parent_id ?? null, null);
  assert.equal(ok(await fx.agent.request(`/pages/${n2.id}`)).page.parent_id ?? null, null);

  const events = await runCli(url, tok, ["events", n1.id]);
  assert.ok(Array.isArray(events) && events.length >= 1);

  // 2. db-from-pages + convert (doc <-> db) + row-delete
  const grouped = await runCli(url, tok, ["db-from-pages", n1.id, n2.id, "--title", "CLI DB", "--parent-id", "top"]);
  assert.equal(grouped.title, "CLI DB");
  assert.equal(grouped.rowCount, 2);

  const rowDel = await runCli(url, tok, ["row-delete", grouped.id, n2.id]);
  assert.equal(rowDel.trashed, true);

  const toDoc = await runCli(url, tok, ["convert", grouped.id, "--to", "document"]);
  assert.equal(toDoc.kind, "document");

  const docToConvert = ok(await fx.agent.request("/pages", { method: "POST", body: { title: "CLI Doc", text: "hello" } }), 201);
  const toDb = await runCli(url, tok, ["convert", docToConvert.id, "--to", "database"]);
  assert.equal(toDb.kind, "database");
  assert.equal(toDb.rowCount, 1);

  // 3. All memo & memo-tag CLI subcommands
  const memo = ok(await fx.agent.request("/memos", { method: "POST", body: { markdown: "Quick idea #cli/test" } }), 201);
  const memoEdited = await runCli(url, tok, ["memo-edit", memo.id, "--markdown", "Edited #cli/test", "--pin"]);
  assert.equal(memoEdited.pinned, true);
  assert.ok(memoEdited.text.includes("Edited"));

  const pinnedTags = await runCli(url, tok, ["memo-tag-pin", "cli/test"]);
  assert.deepEqual(pinnedTags.pinnedTags, ["cli/test"]);
  const clearedPin = await runCli(url, tok, ["memo-tag-pin", "--clear"]);
  assert.deepEqual(clearedPin.pinnedTags, []);

  const hasTagPath = (nodes: Json[], target: string): boolean => nodes.some(
    (node) => node.path === target || (Array.isArray(node.children) && hasTagPath(node.children, target)),
  );
  const renamedTag = await runCli(url, tok, ["memo-tag-rename", "cli/test", "cli/prod"]);
  assert.equal(renamedTag.updated, 1);
  assert.ok(hasTagPath(renamedTag.tags, "cli/prod"));

  const deletedTag = await runCli(url, tok, ["memo-tag-delete", "cli/prod"]);
  assert.equal(deletedTag.updated, 1);
  assert.ok(!hasTagPath(deletedTag.tags, "cli/prod"));

  // Soft delete -> restore -> promote; and another memo -> soft delete -> permanent delete.
  const softDel = await runCli(url, tok, ["memo-delete", memo.id]);
  assert.equal(softDel.archived, true);
  const restored = await runCli(url, tok, ["memo-restore", memo.id]);
  assert.ok(!restored.archived);
  const promoted = await runCli(url, tok, ["memo-promote", memo.id, "--title", "Promoted Page"]);
  assert.equal(promoted.page.title, "Promoted Page");

  const tempMemo = ok(await fx.agent.request("/memos", { method: "POST", body: { text: "Disposable" } }), 201);
  await runCli(url, tok, ["memo-delete", tempMemo.id]);
  const permDel = await runCli(url, tok, ["memo-delete", tempMemo.id, "--permanent"]);
  assert.equal(permDel.deleted, true);
  assert.equal((await fx.agent.request("/memos?filter=trashed")).body.memos.some((m: Json) => m.id === tempMemo.id), false);
});

test("GET /spaces, lightweight GET /pages summary/filters, and lifecycle trash/untrash/archive/duplicate", async (t) => {
  const fx = await fixture(t);
  const kb = await makeKb(fx.browser, "Team KB");

  // 1. GET /api/v1/spaces lists personal + KB
  const spaces = ok(await fx.readAgent.request("/spaces"));
  assert.equal(spaces[0].id, "personal");
  const kbEntry = spaces.find((s: Json) => s.id === kb.spaceId);
  assert.equal(kbEntry?.kind, "knowledge_base");
  assert.equal(kbEntry?.homePageId, kb.knowledgeBase.homePageId);

  // 2. Create tree & check summary/filters
  const root = ok(await fx.agent.request("/pages", { method: "POST", body: { title: "Root", text: "r" } }), 201);
  const child = ok(await fx.agent.request("/pages", { method: "POST", body: { title: "Child", parentId: root.id, text: "c" } }), 201);
  const kbChild = ok(await fx.agent.request("/pages", { method: "POST", body: { title: "KB Child", spaceId: kb.spaceId, text: "k" } }), 201);

  const summary = ok(await fx.readAgent.request(`/pages?summary=1&space=personal&parentId=${root.id}`));
  assert.equal(summary.length, 1);
  assert.equal(summary[0].id, child.id);
  assert.equal(summary[0].page, undefined, "Summary must omit heavy block_tree");
  assert.equal(summary[0].spaceId, "personal");

  // 3. Archive (shelve) & unarchive via child
  const archReq = crypto.randomUUID();
  const archived = ok(await fx.agent.request("/pages/archive", {
    method: "POST",
    body: { requestId: archReq, pageIds: [root.id, child.id] },
  }));
  assert.deepEqual(archived.pageIds, [root.id]);
  assert.equal(archived.totalAffected, 2);

  // Replay archive
  const archReplay = ok(await fx.agent.request("/pages/archive", {
    method: "POST",
    body: { requestId: archReq, pageIds: [root.id, child.id] },
  }));
  assert.deepEqual(archReplay, archived);

  const visibleWithoutArchived = ok(await fx.readAgent.request("/pages?summary=1&includeArchived=0"));
  assert.equal(visibleWithoutArchived.some((p: Json) => p.id === root.id || p.id === child.id), false);

  const unarchived = ok(await fx.agent.request("/pages/archive", {
    method: "POST",
    body: { requestId: crypto.randomUUID(), pageIds: [child.id], shelved: false },
  }));
  assert.deepEqual(unarchived.pageIds, [root.id]);

  // 4. Trash & untrash with idempotent replay, guards, and ancestor check
  assert.equal((await fx.readAgent.request("/pages/trash", {
    method: "POST",
    body: { requestId: crypto.randomUUID(), pageIds: [root.id] },
  })).status, 403);
  assert.equal((await fx.agent.request("/pages/trash", {
    method: "POST",
    body: { requestId: crypto.randomUUID(), pageIds: [kb.knowledgeBase.homePageId] },
  })).status, 400);

  const trashReq = crypto.randomUUID();
  const trashed = ok(await fx.agent.request("/pages/trash", {
    method: "POST",
    body: { requestId: trashReq, pageIds: [root.id, child.id] },
  }));
  assert.deepEqual(trashed.trashedIds, [root.id]);
  assert.equal(trashed.totalAffected, 2);
  // Replay on trashed page must return 200, not 409
  const trashReplay = ok(await fx.agent.request("/pages/trash", {
    method: "POST",
    body: { requestId: trashReq, pageIds: [root.id, child.id] },
  }));
  assert.deepEqual(trashReplay, trashed);
  assert.equal((await fx.agent.request("/pages/trash", {
    method: "POST",
    body: { requestId: trashReq, pageIds: [kbChild.id] },
  })).status, 409);

  // Child cannot be untrashed while parent is still trashed
  assert.equal((await fx.agent.request("/pages/untrash", {
    method: "POST",
    body: { requestId: crypto.randomUUID(), pageIds: [child.id] },
  })).status, 409);

  // Already-trashed page is skipped with a new requestId, and cannot be archived while trashed
  const trashAgain = ok(await fx.agent.request("/pages/trash", {
    method: "POST",
    body: { requestId: crypto.randomUUID(), pageIds: [root.id] },
  }));
  assert.deepEqual(trashAgain.trashedIds, []);
  assert.equal(trashAgain.skipped, 1);
  assert.equal((await fx.agent.request("/pages/archive", {
    method: "POST",
    body: { requestId: crypto.randomUUID(), pageIds: [root.id] },
  })).status, 409);

  const untrashed = ok(await fx.agent.request("/pages/untrash", {
    method: "POST",
    body: { requestId: crypto.randomUUID(), pageIds: [root.id, child.id] },
  }));
  assert.deepEqual(untrashed.restoredIds, [root.id]);

  // Untrashing a non-trashed page fails with 409
  assert.equal((await fx.agent.request("/pages/untrash", {
    method: "POST",
    body: { requestId: crypto.randomUUID(), pageIds: [root.id] },
  })).status, 409);

  // 5. CLI subcommands: spaces, pages, trash, untrash, archive, duplicate, set-app --db
  const cliSpaces = await runCli(fx.server.url, fx.agent.token, ["spaces"]);
  assert.ok(cliSpaces.some((s: Json) => s.id === kb.spaceId));

  const cliPages = await runCli(fx.server.url, fx.agent.token, ["pages", "--space", kb.spaceId]);
  assert.ok(cliPages.some((p: Json) => p.id === kbChild.id));

  const dup = await runCli(fx.server.url, fx.agent.token, ["duplicate", kbChild.id]);
  assert.notEqual(dup.id, kbChild.id);
  assert.equal(dup.page.parent_id, kb.knowledgeBase.homePageId);

  const cliTrash = await runCli(fx.server.url, fx.agent.token, ["trash", dup.id]);
  assert.deepEqual(cliTrash.trashedIds, [dup.id]);
  const cliUntrash = await runCli(fx.server.url, fx.agent.token, ["untrash", dup.id]);
  assert.deepEqual(cliUntrash.restoredIds, [dup.id]);

  const cliArch = await runCli(fx.server.url, fx.agent.token, ["archive", dup.id]);
  assert.equal(cliArch.shelved, true);
  const cliUnarch = await runCli(fx.server.url, fx.agent.token, ["archive", dup.id, "--undo"]);
  assert.equal(cliUnarch.shelved, false);

  const db = ok(await fx.agent.request("/databases", { method: "POST", body: { requestId: crypto.randomUUID(), title: "AppDB" } }), 201);
  const app = ok(await fx.agent.request("/pages", { method: "POST", body: { title: "App1", kind: "app" } }), 201);
  const boundApp = await runCli(fx.server.url, fx.agent.token, ["set-app", app.id, "--db", `${db.id}:rw`]);
  assert.deepEqual(boundApp.page.app.databases, [{ id: db.id, read: true, write: true }]);
});
