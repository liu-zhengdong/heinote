import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { startServer } from "../server/index.ts";
import { Store } from "../server/store.ts";

type Json = any;
type Server = Awaited<ReturnType<typeof startServer>>;
interface Reply { status: number; body: Json }
interface Options { method?: string; body?: unknown; token?: string; raw?: Uint8Array | string; contentType?: string }

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

class Browser {
  cookie = "";
  constructor(private readonly url: () => string) {}
  async request(path: string, options: Options = {}): Promise<Reply> {
    const response = await fetch(this.url() + path, {
      method: options.method ?? "GET",
      headers: {
        Origin: this.url(),
        ...(options.token ? { Authorization: `Bearer ${options.token}` } : this.cookie ? { Cookie: this.cookie } : {}),
        ...(options.body !== undefined
          ? { "Content-Type": "application/json" }
          : options.raw !== undefined
            ? { "Content-Type": options.contentType ?? "application/octet-stream" }
            : {}),
      },
      body: options.body !== undefined
        ? JSON.stringify(options.body)
        : options.raw !== undefined
          ? (typeof options.raw === "string" ? options.raw : new Uint8Array(options.raw))
          : undefined,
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

function ok(reply: Reply, expected = 200): Json {
  assert.equal(reply.status, expected, JSON.stringify(reply.body));
  return reply.body;
}

async function setupFixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "notes-canvas-http-"));
  let server: Server | undefined;
  t.after(async () => {
    try { await server?.close(); }
    finally {
      const target = resolve(directory);
      assert.equal(dirname(target), resolve(tmpdir()));
      assert.ok(basename(target).startsWith("notes-canvas-http-"));
      await rm(target, { recursive: true, force: true });
    }
  });
  server = await startServer({ dataDir: directory, port: 0, host: "127.0.0.1", serveClient: false });
  const browser = () => new Browser(() => server!.url);
  const owner = browser();
  ok(await owner.request("/api/auth/register", {
    method: "POST",
    body: { handle: "canvasowner", displayName: "canvasowner", password: "canvas-password-2026" },
  }), 201);
  const { token } = ok(await owner.request("/api/tokens", {
    method: "POST",
    body: { name: "canvas-agent", access: "write" },
  }), 201);
  return { directory, url: () => server!.url, owner, browser, token };
}

test("canvas page API, 5 primitives, partial update, cascading delete, search, GC, copy, export, share & MCP", async (t) => {
  const f = await setupFixture(t);
  const agent = f.browser();
  const api = (path: string, options: Omit<Options, "token"> = {}) =>
    agent.request(`/api/v1${path}`, { ...options, token: f.token });

  // 1. Reject text/markdown when creating canvas; create empty canvas cleanly with default dot background
  ok(await api("/pages", {
    method: "POST",
    body: { kind: "canvas", title: "Bad", text: "nope" },
  }), 400);

  const created = ok(await api("/pages", {
    method: "POST",
    body: { kind: "canvas", title: "系统架构画板", canvas: { background: "grid" } },
  }), 201);
  assert.equal(created.page.kind, "canvas");
  assert.deepEqual(created.page.canvas, { background: "grid" });
  assert.deepEqual(Object.keys(created.page.block_tree.by_id), []);

  // Reject overwriting canvas with text/markdown on PATCH; allow canvas config update
  ok(await api(`/pages/${created.id}`, {
    method: "PATCH",
    body: { baseRevision: created.revision, markdown: "# overwrite" },
  }), 400);

  const patched = ok(await api(`/pages/${created.id}`, {
    method: "PATCH",
    body: { baseRevision: created.revision, canvas: { background: "dot", locked: false } },
  }), 200);
  assert.deepEqual(patched.page.canvas, { background: "dot", locked: false });

  // Upload a tiny image & attachment file to reference on the canvas
  const uploadedImg = ok(await api("/files/personal?path=files%2Fcanvas-pic.png&name=diagram.png", {
    method: "PUT",
    raw: TINY_PNG,
    contentType: "image/png",
  }), 201);
  const uploadedDoc = ok(await api("/files/personal?path=files%2Fspec.txt&name=spec.txt", {
    method: "PUT",
    raw: Buffer.from("Spec attachment bytes", "utf8"),
    contentType: "text/plain",
  }), 201);

  // 2. Single-batch /operations creating all 5 primitives + card child blocks
  const batchRes = ok(await api(`/pages/${created.id}/operations`, {
    method: "POST",
    body: {
      requestId: randomUUID(),
      epoch: patched.collaboration.epoch,
      baseRevision: patched.revision,
      operations: [
        {
          type: "insert_block",
          id: "grp_main",
          kind: "canvas_group",
          text: "实验设计区",
          frame: { x: 0, y: 0, w: 720, h: 480, z: -10 },
        },
        {
          type: "insert_block",
          id: "card_1",
          kind: "canvas_card",
          text: "方案卡片",
          color: "blue_background",
          frame: { x: 40, y: 60, w: 320, h: 220, z: 10 },
        },
        {
          type: "insert_block",
          id: "card_1_child",
          parentId: "card_1",
          kind: "todo",
          text: "内部独特搜索词QuantumCanvas",
        },
        {
          type: "insert_block",
          id: "shape_1",
          kind: "canvas_shape",
          text: "DiamondMilestone",
          shape: { kind: "diamond" },
          frame: { x: 420, y: 90, w: 200, h: 120, z: 10 },
        },
        {
          type: "insert_block",
          id: "file_1",
          kind: "file",
          file: uploadedDoc,
          text: "设计说明文档",
          frame: { x: 60, y: 320, w: 280, h: 80, z: 10 },
        },
        {
          type: "insert_block",
          id: "edge_1",
          kind: "canvas_edge",
          text: "推导到",
          edge: { from: "card_1", to: "shape_1", arrow: "end", style: "dashed" },
        },
        {
          type: "insert_block",
          id: "ink_1",
          kind: "canvas_ink",
          text: "",
          frame: { x: 420, y: 260, w: 160, h: 120, z: 20 },
          ink: {
            strokes: [{ id: "st_1", points: [[0.1, 0.2], [0.9, 0.8]], width: 3, color: "#2383e2" }],
          },
        },
      ],
    },
  }), 200);
  const byId = batchRes.page.block_tree.by_id;
  assert.equal(byId.grp_main.kind, "canvas_group");
  assert.equal(byId.card_1.kind, "canvas_card");
  assert.equal(byId.card_1_child.parent_id, "card_1");
  assert.equal(byId.shape_1.shape.kind, "diamond");
  assert.equal(byId.file_1.file.path, uploadedDoc.path);
  assert.equal(byId.edge_1.edge.from, "card_1");
  assert.equal(byId.ink_1.ink.strokes.length, 1);

  // Reject insert_blocks at canvas root; allow inserting markdown subtree into canvas_card!
  ok(await api(`/pages/${created.id}/operations`, {
    method: "POST",
    body: {
      requestId: randomUUID(),
      epoch: batchRes.collaboration.epoch,
      baseRevision: batchRes.revision,
      operations: [{ type: "insert_blocks", markdown: "Top level fail" }],
    },
  }), 400);

  const afterInsertMd = ok(await api(`/pages/${created.id}/operations`, {
    method: "POST",
    body: {
      requestId: randomUUID(),
      epoch: batchRes.collaboration.epoch,
      baseRevision: batchRes.revision,
      operations: [{
        type: "insert_blocks",
        parentId: "card_1",
        markdown: "补充段落\n\n![img](/api/v1/files/personal?path=" + encodeURIComponent(uploadedImg.path) + ")",
      }],
    },
  }), 200);

  // Reject oversized >64KB canvas_ink payload
  const hugePoints = Array.from({ length: 490 }, (_, i) => [Math.min(1, i / 500), 0.5]);
  const hugeStrokes = Array.from({ length: 20 }, (_, i) => ({
    id: `huge_${i}_${"x".repeat(40)}`,
    points: hugePoints,
    width: 2,
    color: "#111111",
  }));
  ok(await api(`/pages/${created.id}/operations`, {
    method: "POST",
    body: {
      requestId: randomUUID(),
      epoch: afterInsertMd.collaboration.epoch,
      baseRevision: afterInsertMd.revision,
      operations: [{
        type: "insert_block",
        kind: "canvas_ink",
        frame: { x: 0, y: 0, w: 100, h: 100 },
        ink: { strokes: hugeStrokes },
      }],
    },
  }), 400);

  // 3. Partial frame update preserves w/h/z
  const movedRes = ok(await api(`/pages/${created.id}/operations`, {
    method: "POST",
    body: {
      requestId: randomUUID(),
      epoch: afterInsertMd.collaboration.epoch,
      baseRevision: afterInsertMd.revision,
      operations: [{
        type: "update_block",
        blockId: "card_1",
        frame: { x: 80, y: 95 },
      }],
    },
  }), 200);
  assert.deepEqual(movedRes.page.block_tree.by_id.card_1.frame, { x: 80, y: 95, w: 320, h: 220, z: 10 });

  // 4. Full-text search hits child blocks inside canvas_card and canvas_shape labels
  const cardHit = ok(await api("/search?q=QuantumCanvas"));
  assert.equal(cardHit.hits.length, 1);
  assert.equal(cardHit.hits[0].id, created.id);
  assert.equal(cardHit.hits[0].kind, "canvas");

  const shapeHit = ok(await api("/search?q=DiamondMilestone"));
  assert.equal(shapeHit.hits.length, 1);
  assert.equal(shapeHit.hits[0].id, created.id);

  // 5. Attachment GC sweep protects files inside canvas nodes & card children
  const directStore = new Store(f.directory);
  try {
    const sweep = directStore.maintenance.sweepFiles({ graceMs: 0 });
    assert.equal(sweep.removedRows, 0);
  } finally {
    directStore.maintenance.stop();
    directStore.purge.stop();
    directStore.db.close();
  }

  // 6. Linearized Markdown export
  const mdRes = ok(await api(`/pages/${created.id}/markdown`));
  assert.match(mdRes.markdown, /## 实验设计区/);
  assert.match(mdRes.markdown, /### 方案卡片/);
  assert.match(mdRes.markdown, /QuantumCanvas/);
  assert.match(mdRes.markdown, /DiamondMilestone/);
  assert.match(mdRes.markdown, /手写墨迹：1 笔/);
  assert.match(mdRes.markdown, /方案卡片 → DiamondMilestone（推导到）/);

  // 7. Cross-space copy remaps parent_id and edge.from/edge.to + clones files; move blocks canvas parent
  const targetSpace = ok(await f.owner.request("/api/spaces", {
    method: "POST",
    body: { name: "目标空间" },
  }), 201);
  const copied = ok(await api(`/pages/${created.id}/copy`, {
    method: "POST",
    body: { requestId: randomUUID(), spaceId: targetSpace.spaceId },
  }), 201);
  assert.equal(copied.page.kind, "canvas");
  const copiedBlocks = Object.values(copied.page.block_tree.by_id) as Json[];
  const copiedCard = copiedBlocks.find((b) => b.kind === "canvas_card");
  const copiedShape = copiedBlocks.find((b) => b.kind === "canvas_shape");
  const copiedEdge = copiedBlocks.find((b) => b.kind === "canvas_edge");
  const copiedChild = copiedBlocks.find((b) => b.kind === "todo");
  assert.ok(copiedCard && copiedShape && copiedEdge && copiedChild);
  assert.notEqual(copiedCard.id, "card_1");
  assert.equal(copiedChild.parent_id, copiedCard.id);
  assert.equal(copiedEdge.edge.from, copiedCard.id);
  assert.equal(copiedEdge.edge.to, copiedShape.id);

  // Moving a document into a canvas is blocked
  const childDoc = ok(await api("/pages", {
    method: "POST",
    body: { title: "独立页", text: "hi" },
  }), 201);
  ok(await api(`/pages/${childDoc.id}/move`, {
    method: "POST",
    body: { requestId: randomUUID(), parentId: created.id },
  }), 400);

  // 8. Public share serves canvas page & blocks
  const shareRes = ok(await f.owner.request("/api/shares", {
    method: "POST",
    body: { pageId: created.id },
  }), 201);
  const shareToken = shareRes.token ?? String(shareRes.url).replace("/s/", "");
  const guestDoc = ok(await f.browser().request(`/api/public/${shareToken}`));
  const sharedCanvas = (guestDoc.pages as Json[]).find((p) => p.id === created.id);
  assert.equal(sharedCanvas.kind, "canvas");
  assert.ok(sharedCanvas.block_tree.by_id.card_1);

  // 9. Cascading delete of canvas_card cleans up descendants & dangling canvas_edge
  const afterDel = ok(await api(`/pages/${created.id}/operations`, {
    method: "POST",
    body: {
      requestId: randomUUID(),
      epoch: movedRes.collaboration.epoch,
      baseRevision: movedRes.revision,
      operations: [{ type: "delete_block", blockId: "card_1" }],
    },
  }), 200);
  assert.equal(afterDel.page.block_tree.by_id.card_1, undefined);
  assert.equal(afterDel.page.block_tree.by_id.card_1_child, undefined);
  assert.equal(afterDel.page.block_tree.by_id.edge_1, undefined);

  // 10. MCP create_page(canvas), read_page(canvas), and edit_page(replace) guard
  const mcpCreate = ok(await f.owner.request("/mcp", {
    method: "POST",
    token: f.token,
    body: {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "create_page", arguments: { title: "MCP Canvas", kind: "canvas" } },
    },
  }), 200);
  const mcpCreatedData = JSON.parse(mcpCreate.result.content[0].text);
  assert.equal(mcpCreatedData.kind, "canvas");

  const mcpRead = ok(await f.owner.request("/mcp", {
    method: "POST",
    token: f.token,
    body: {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "read_page", arguments: { pageId: created.id } },
    },
  }), 200);
  const mcpReadData = JSON.parse(mcpRead.result.content[0].text);
  assert.equal(mcpReadData.kind, "canvas");
  assert.ok(Array.isArray(mcpReadData.blocks));
  assert.match(mcpReadData.markdown, /DiamondMilestone/);

  const mcpBadEdit = ok(await f.owner.request("/mcp", {
    method: "POST",
    token: f.token,
    body: {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "edit_page", arguments: { pageId: created.id, action: "replace", markdown: "bad" } },
    },
  }), 200);
  assert.equal(mcpBadEdit.result.isError, true);
});

test("canvas 2.0: live projection config, excerpt card with source metadata, projected edge & markdown export", async (t) => {
  const f = await setupFixture(t);
  const agent = f.browser();
  const api = (path: string, options: Omit<Options, "token"> = {}) =>
    agent.request(`/api/v1${path}`, { ...options, token: f.token });

  const rootDoc = ok(await api("/pages", { method: "POST", body: { title: "v0.2 架构总览", text: "核心架构结论" } }), 201);
  const childDoc = ok(await api("/pages", { method: "POST", body: { title: "ADR-004 规范", parentId: rootDoc.id, text: "单 SQLite 唯一事实源" } }), 201);
  const canvas = ok(await api("/pages", {
    method: "POST",
    body: {
      kind: "canvas",
      title: "架构活导图",
      canvas: {
        background: "dot",
        projection: {
          root_page_id: rootDoc.id,
          collapsed_ids: [],
          timeline_ids: [childDoc.id],
          annotations: { [childDoc.id]: "拍板采用语义 OT" },
        },
      },
    },
  }), 201);
  assert.equal(canvas.page.canvas.projection.root_page_id, rootDoc.id);
  assert.deepEqual(canvas.page.canvas.projection.timeline_ids, [childDoc.id]);
  assert.equal(canvas.page.canvas.projection.annotations[childDoc.id], "拍板采用语义 OT");

  // Insert an excerpt card linked to the projected node `proj:<childDoc.id>`
  const blockId = Object.keys(childDoc.page.block_tree.by_id)[0];
  const opsRes = ok(await api(`/pages/${canvas.id}/operations`, {
    method: "POST",
    body: {
      requestId: randomUUID(),
      epoch: canvas.collaboration.epoch,
      baseRevision: canvas.revision,
      operations: [
        {
          type: "insert_block",
          id: "ex_card_1",
          kind: "canvas_card",
          frame: { x: 960, y: 120, w: 264, h: 136, z: 12 },
          excerpt: { page_id: childDoc.id, block_id: blockId, source_title: "ADR-004 规范", quote: "单 SQLite 唯一事实源" },
        },
        {
          type: "insert_block",
          id: "ex_edge_1",
          kind: "canvas_edge",
          text: "摘录",
          edge: { from: `proj:${childDoc.id}`, to: "ex_card_1", style: "dashed", arrow: "end" },
        },
      ],
    },
  }), 200);
  assert.equal(opsRes.page.block_tree.by_id.ex_card_1.excerpt.page_id, childDoc.id);

  // Markdown export includes excerpt quote, source attribution & projected-endpoint edge
  const mdRes = ok(await api(`/pages/${canvas.id}/markdown`), 200);
  assert.match(mdRes.markdown, /单 SQLite 唯一事实源/);
  assert.match(mdRes.markdown, /摘录自：ADR-004 规范/);
  assert.match(mdRes.markdown, /ADR-004 规范 → .*（摘录）/);

  // Standalone public share of canvas redacts out-of-share projection & private excerpt ids while keeping display quote
  const shareRes = ok(await f.owner.request("/api/shares", { method: "POST", body: { pageId: canvas.id } }), 201);
  const shareToken = shareRes.token ?? String(shareRes.url).replace("/s/", "");
  const guestDoc = ok(await f.browser().request(`/api/public/${shareToken}`));
  const sharedCanvas = (guestDoc.pages as Json[]).find((p) => p.id === canvas.id);
  assert.equal(sharedCanvas.canvas.projection, undefined);
  assert.equal(sharedCanvas.block_tree.by_id.ex_card_1.excerpt.page_id, "");
  assert.equal(sharedCanvas.block_tree.by_id.ex_card_1.excerpt.block_id, undefined);
  assert.equal(sharedCanvas.block_tree.by_id.ex_card_1.excerpt.quote, "单 SQLite 唯一事实源");

  // Cross-space projection rejected at write boundary
  const kb = ok(await f.owner.request("/api/knowledge-bases", { method: "POST", body: { name: "团队库", requestId: randomUUID() } }), 201);
  const teamSpaceId = kb.spaceId ?? kb.id;
  ok(await api("/pages", {
    method: "POST",
    body: { kind: "canvas", title: "跨空间画布", spaceId: teamSpaceId, canvas: { projection: { root_page_id: rootDoc.id } } },
  }), 400);

  // Clearing projection via null preserves free cards
  const cleared = ok(await api(`/pages/${canvas.id}`, {
    method: "PATCH",
    body: { baseRevision: opsRes.revision, canvas: { projection: null } },
  }), 200);
  assert.equal(cleared.page.canvas.projection, undefined);
  assert.ok(cleared.page.block_tree.by_id.ex_card_1);
});
