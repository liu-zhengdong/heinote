import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { startServer } from "./helpers/go-server.ts";

const DESKTOP_SECRET = "desktop-local-files-test-secret-0123456789";

async function startMockLocalFilesControlServer(fileId: string, filePath: string, imageBytes: Buffer): Promise<{
  server: Server;
  url: string;
  closedIds: string[];
  revealedIds: string[];
}> {
  let open = true;
  const closedIds: string[] = [];
  const revealedIds: string[] = [];

  const summary = () => {
    let exists = false;
    let size = 0;
    let mtimeMs = 0;
    try {
      const st = statSync(filePath);
      exists = st.isFile();
      size = st.size;
      mtimeMs = Math.trunc(st.mtimeMs);
    } catch {
      exists = false;
    }
    return {
      id: fileId,
      path: filePath,
      name: "spec.md",
      dir: join(filePath, ".."),
      openedAt: "2026-12-24T12:00:00.000Z",
      exists,
      size,
      mtimeMs,
    };
  };

  const hashOf = (buf: Buffer) => createHash("sha256").update(buf).digest("hex");

  const readJson = async (req: import("node:http").IncomingMessage): Promise<Record<string, unknown>> => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const raw = Buffer.concat(chunks).toString("utf8");
    return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  };

  const srv = createServer((req, res) => {
    void (async () => {
    if (req.headers["x-desktop-secret"] !== DESKTOP_SECRET) {
      res.writeHead(403).end("forbidden");
      return;
    }
    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "GET" && u.pathname === "/desktop/local-files") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ files: open ? [summary()] : [] }));
      return;
    }
    if (req.method === "GET" && u.pathname === "/desktop/local-files/read") {
      if (!open || u.searchParams.get("id") !== fileId) {
        res.writeHead(404, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "not found" }));
        return;
      }
      const raw = readFileSync(filePath);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ...summary(), content: raw.toString("utf8"), hash: hashOf(raw) }));
      return;
    }
    if (req.method === "POST" && u.pathname === "/desktop/local-files/save") {
      const body = await readJson(req);
      const raw = readFileSync(filePath);
      const currentHash = hashOf(raw);
      if (!body.force && body.expectedHash && body.expectedHash !== currentHash) {
        res.writeHead(409, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          error: "磁盘上的原文件已被外部修改",
          conflict: true,
          disk: { ...summary(), content: raw.toString("utf8"), hash: currentHash },
        }));
        return;
      }
      const nextContent = String(body.content ?? "");
      writeFileSync(filePath, nextContent, "utf8");
      const nextRaw = Buffer.from(nextContent, "utf8");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ...summary(), content: nextContent, hash: hashOf(nextRaw) }));
      return;
    }
    if (req.method === "POST" && u.pathname === "/desktop/local-files/close") {
      const body = await readJson(req);
      closedIds.push(String(body.id ?? ""));
      open = false;
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ok: true, closed: true }));
      return;
    }
    if (req.method === "POST" && u.pathname === "/desktop/local-files/reveal") {
      const body = await readJson(req);
      revealedIds.push(String(body.id ?? ""));
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === "GET" && u.pathname === "/desktop/local-files/asset") {
      const ref = u.searchParams.get("ref") ?? "";
      if (ref.includes("..")) {
        res.writeHead(403, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "forbidden" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "image/png" }).end(imageBytes);
      return;
    }
    if (req.method === "POST" && u.pathname === "/desktop/local-files/import-payload") {
      const body = await readJson(req);
      const markdown = typeof body.markdown === "string" ? body.markdown : readFileSync(filePath, "utf8");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        fileName: "spec.md",
        markdown,
        attachments: [{ ref: "./assets/demo.png", name: "demo.png", type: "image/png", dataBase64: imageBytes.toString("base64") }],
      }));
      return;
    }
    res.writeHead(404).end();
    })();
  });

  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
  const addr = srv.address();
  assert.ok(addr && typeof addr !== "string");
  return { server: srv, url: `http://127.0.0.1:${addr.port}`, closedIds, revealedIds };
}

let dataDir = "";
let workDir = "";
let mdFilePath = "";
let mockCtrl: Awaited<ReturnType<typeof startMockLocalFilesControlServer>>;
let appServer: Awaited<ReturnType<typeof startServer>>;
let baseUrl = "";
const FILE_ID = "lf_0123456789abcdef";
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "heinote-lf-data-"));
  workDir = mkdtempSync(join(tmpdir(), "heinote-lf-work-"));
  mkdirSync(join(workDir, "assets"), { recursive: true });
  mdFilePath = join(workDir, "spec.md");
  writeFileSync(mdFilePath, "# 本地规格\n\n![图](./assets/demo.png)\n", "utf8");

  mockCtrl = await startMockLocalFilesControlServer(FILE_ID, mdFilePath, PNG_BYTES);
  appServer = await startServer({
    port: 0,
    host: "127.0.0.1",
    dataDir,
    desktopSecret: DESKTOP_SECRET,
    desktopControlUrl: mockCtrl.url,
    registrationOpen: true,
  });
  baseUrl = appServer.url;
});

after(async () => {
  await appServer?.close();
  await new Promise<void>((resolve) => mockCtrl?.server.close(() => resolve()));
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(workDir, { recursive: true, force: true });
});

async function registerCookie(handle: string, password: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ handle, password, displayName: handle }),
  });
  assert.equal(res.status, 201);
  const cookies = res.headers.getSetCookie();
  const session = cookies.map((entry) => entry.split(";")[0]).find((pair) => pair.startsWith("notes_session="));
  assert.ok(session, `expected notes_session cookie, got: ${JSON.stringify(cookies)}`);
  return session;
}

test("desktop local-files bridge enforces owner boundary, saves back to disk, handles conflicts, imports to personal, and never deletes disk file on close", async () => {
  const ownerCookie = await registerCookie("desktopowner", "password123");
  const guestCookie = await registerCookie("languest", "password123");

  // Non-owner guest cannot see or access desktop local files.
  const guestList = await fetch(`${baseUrl}/api/desktop/local-files`, { headers: { Cookie: guestCookie } });
  assert.equal(guestList.status, 200);
  assert.deepEqual(await guestList.json(), { managed: false, files: [] });

  const guestRead = await fetch(`${baseUrl}/api/desktop/local-files/${FILE_ID}`, { headers: { Cookie: guestCookie } });
  assert.equal(guestRead.status, 403);

  // Desktop owner sees the opened external markdown file with absolute path.
  const ownerList = await fetch(`${baseUrl}/api/desktop/local-files`, { headers: { Cookie: ownerCookie } });
  assert.equal(ownerList.status, 200);
  const listJson = (await ownerList.json()) as { managed: boolean; files: Array<{ id: string; path: string }> };
  assert.equal(listJson.managed, true);
  assert.equal(listJson.files.length, 1);
  assert.equal(listJson.files[0].id, FILE_ID);
  assert.equal(listJson.files[0].path, mdFilePath);

  // Read live file content + hash.
  const readRes = await fetch(`${baseUrl}/api/desktop/local-files/${FILE_ID}`, { headers: { Cookie: ownerCookie } });
  assert.equal(readRes.status, 200);
  const doc = (await readRes.json()) as { content: string; hash: string; path: string };
  assert.equal(doc.path, mdFilePath);
  assert.match(doc.content, /本地规格/);

  // Relative local image asset streams safely; traversal is rejected.
  const assetOk = await fetch(`${baseUrl}/api/desktop/local-files/${FILE_ID}/asset?ref=${encodeURIComponent("./assets/demo.png")}`, {
    headers: { Cookie: ownerCookie },
  });
  assert.equal(assetOk.status, 200);
  assert.equal(assetOk.headers.get("content-type"), "image/png");
  assert.deepEqual(Buffer.from(await assetOk.arrayBuffer()), PNG_BYTES);

  const assetBad = await fetch(`${baseUrl}/api/desktop/local-files/${FILE_ID}/asset?ref=${encodeURIComponent("../secret.png")}`, {
    headers: { Cookie: ownerCookie },
  });
  assert.equal(assetBad.status, 403);

  // Manual save writes directly back to original disk file.
  const updated = "# 本地规格\n\n已手动保存回磁盘\n";
  const saveRes = await fetch(`${baseUrl}/api/desktop/local-files/${FILE_ID}`, {
    method: "PUT",
    headers: { Cookie: ownerCookie, "Content-Type": "application/json" },
    body: JSON.stringify({ content: updated, expectedHash: doc.hash }),
  });
  assert.equal(saveRes.status, 200);
  const savedDoc = (await saveRes.json()) as { hash: string };
  assert.equal(readFileSync(mdFilePath, "utf8"), updated);

  // External disk edit triggers 409 conflict; force=true overrides cleanly.
  writeFileSync(mdFilePath, "# 外部编辑器改动\n", "utf8");
  const conflictRes = await fetch(`${baseUrl}/api/desktop/local-files/${FILE_ID}`, {
    method: "PUT",
    headers: { Cookie: ownerCookie, "Content-Type": "application/json" },
    body: JSON.stringify({ content: "# 覆盖尝试\n", expectedHash: savedDoc.hash }),
  });
  assert.equal(conflictRes.status, 409);
  const conflictPayload = (await conflictRes.json()) as { conflict: boolean; disk: { content: string } };
  assert.equal(conflictPayload.conflict, true);
  assert.equal(conflictPayload.disk.content, "# 外部编辑器改动\n");

  const forceRes = await fetch(`${baseUrl}/api/desktop/local-files/${FILE_ID}`, {
    method: "PUT",
    headers: { Cookie: ownerCookie, "Content-Type": "application/json" },
    body: JSON.stringify({ content: "# 强行覆盖\n", force: true }),
  });
  assert.equal(forceRes.status, 200);
  assert.equal(readFileSync(mdFilePath, "utf8"), "# 强行覆盖\n");

  // Reveal in OS file explorer.
  const revealRes = await fetch(`${baseUrl}/api/desktop/local-files/${FILE_ID}/reveal`, {
    method: "POST",
    headers: { Cookie: ownerCookie },
  });
  assert.equal(revealRes.status, 200);
  assert.deepEqual(mockCtrl.revealedIds, [FILE_ID]);

  // Explicit "存入个人空间" creates a real personal note without polluting before requested.
  const importRes = await fetch(`${baseUrl}/api/desktop/local-files/${FILE_ID}/import`, {
    method: "POST",
    headers: { Cookie: ownerCookie, "Content-Type": "application/json" },
    body: JSON.stringify({ markdown: "# 存入笔记\n\n![图](./assets/demo.png)\n" }),
  });
  assert.equal(importRes.status, 201);
  const imported = (await importRes.json()) as { pageId: string; title: string; path: string };
  assert.ok(imported.pageId);
  assert.match(imported.path, /\?page=/);

  // Close removes from list without deleting the original file on disk.
  const closeRes = await fetch(`${baseUrl}/api/desktop/local-files/${FILE_ID}`, {
    method: "DELETE",
    headers: { Cookie: ownerCookie },
  });
  assert.equal(closeRes.status, 200);
  assert.deepEqual(mockCtrl.closedIds, [FILE_ID]);
  assert.equal(readFileSync(mdFilePath, "utf8"), "# 强行覆盖\n");
});
