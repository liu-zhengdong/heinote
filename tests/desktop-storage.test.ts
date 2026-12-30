import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startServer } from "./helpers/go-server.ts";

async function registerAndCookie(baseUrl: string, handle: string, displayName: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/auth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ handle, displayName, password: "strong-password-123" }),
  });
  assert.equal(res.status, 201, `register ${handle} failed`);
  const setCookie = res.headers.get("set-cookie") ?? "";
  const match = /notes_session=([^;]+)/.exec(setCookie);
  assert.ok(match, "expected session cookie");
  return `notes_session=${match[1]}`;
}

test("desktop storage bridge: admin-only gating, inspect/pick/open/migrate relay, and audit logging", async (t) => {
  const secret = "0123456789abcdef0123456789abcdef";
  let openCount = 0;
  let migrateTarget = "";
  let busy = false;

  const mockControl = createServer((req, res) => {
    if (req.headers["x-desktop-secret"] !== secret) {
      res.writeHead(403).end("forbidden");
      return;
    }
    let raw = "";
    req.on("data", (chunk) => { raw += String(chunk); });
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.method === "GET" && req.url === "/desktop/storage/status") {
        res.writeHead(200).end(JSON.stringify({
          managed: true,
          supported: true,
          currentDir: "C:\\Users\\Alice\\AppData\\Local\\HeiNote\\data",
          defaultDir: "C:\\Users\\Alice\\AppData\\Local\\HeiNote\\data",
          isCustom: false,
          dataBytes: 12345678,
          freeBytes: 4_000_000_000,
          state: busy ? "migrating" : "idle",
        }));
        return;
      }
      if (req.method === "POST" && req.url === "/desktop/storage/inspect") {
        const body = raw ? JSON.parse(raw) as { targetDir?: string } : {};
        if (body.targetDir === "D:\\") {
          res.writeHead(200).end(JSON.stringify({
            valid: false,
            resolvedDir: "D:\\",
            suggestedDir: "D:\\HeiNoteData",
            nonEmpty: true,
            reason: "不能直接使用磁盘根目录",
            freeBytes: 200_000_000_000,
            sourceBytes: 12345678,
            requiredBytes: 30_000_000,
          }));
          return;
        }
        res.writeHead(200).end(JSON.stringify({
          valid: true,
          resolvedDir: body.targetDir || "",
          freeBytes: 200_000_000_000,
          sourceBytes: 12345678,
          requiredBytes: 30_000_000,
        }));
        return;
      }
      if (req.method === "POST" && req.url === "/desktop/storage/pick") {
        res.writeHead(200).end(JSON.stringify({
          cancelled: false,
          path: "D:\\",
          nonEmpty: true,
          suggestedDir: "D:\\HeiNoteData",
        }));
        return;
      }
      if (req.method === "POST" && req.url === "/desktop/storage/open") {
        openCount += 1;
        res.writeHead(200).end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.method === "POST" && req.url === "/desktop/storage/migrate") {
        const body = raw ? JSON.parse(raw) as { targetDir?: string } : {};
        if (busy) {
          res.writeHead(409).end(JSON.stringify({ error: "桌面端正在迁移数据，请稍候。" }));
          return;
        }
        if (body.targetDir === "invalid") {
          res.writeHead(400).end(JSON.stringify({ error: "请输入完整的绝对路径。" }));
          return;
        }
        migrateTarget = body.targetDir || "";
        res.writeHead(202).end(JSON.stringify({
          managed: true,
          supported: true,
          currentDir: "C:\\Users\\Alice\\AppData\\Local\\HeiNote\\data",
          defaultDir: "C:\\Users\\Alice\\AppData\\Local\\HeiNote\\data",
          isCustom: false,
          dataBytes: 12345678,
          freeBytes: 4_000_000_000,
          state: "migrating",
          phase: "stopping",
          targetDir: migrateTarget,
        }));
        return;
      }
      res.writeHead(404).end();
    });
  });

  await new Promise<void>((resolve) => mockControl.listen(0, "127.0.0.1", resolve));
  const ctrlAddr = mockControl.address();
  assert.ok(ctrlAddr && typeof ctrlAddr === "object");
  const controlUrl = `http://127.0.0.1:${ctrlAddr.port}`;
  t.after(() => new Promise<void>((resolve) => {
    mockControl.closeAllConnections();
    mockControl.close(() => resolve());
  }));

  const dataDir = await mkdtemp(join(tmpdir(), "heinote-desktop-storage-"));
  const started = await startServer({
    dataDir,
    port: 0,
    serveStatic: false,
    registrationOpen: true,
    appVersion: "0.1.108",
    desktopSecret: secret,
    desktopControlUrl: controlUrl,
  });
  t.after(async () => {
    await started.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${started.port}`;
  const adminCookie = await registerAndCookie(baseUrl, "owner", "Desktop Owner");
  const userCookie = await registerAndCookie(baseUrl, "guest", "LAN Guest");

  // 1. Anonymous & non-admin callers are rejected.
  assert.equal((await fetch(`${baseUrl}/api/admin/desktop-storage/status`)).status, 401);
  assert.equal((await fetch(`${baseUrl}/api/admin/desktop-storage/status`, { headers: { cookie: userCookie } })).status, 403);
  assert.equal((await fetch(`${baseUrl}/api/admin/desktop-storage/migrate`, {
    method: "POST",
    headers: { cookie: userCookie, "content-type": "application/json" },
    body: JSON.stringify({ targetDir: "D:\\HeiNoteData" }),
  })).status, 403);

  // 2. Admin can read status, inspect, pick, open, and migrate.
  const statusRes = await fetch(`${baseUrl}/api/admin/desktop-storage/status`, { headers: { cookie: adminCookie } });
  assert.equal(statusRes.status, 200);
  const statusBody = await statusRes.json() as { managed: boolean; supported: boolean; currentDir: string };
  assert.equal(statusBody.managed, true);
  assert.equal(statusBody.supported, true);
  assert.equal(statusBody.currentDir, "C:\\Users\\Alice\\AppData\\Local\\HeiNote\\data");

  const inspectBad = await (await fetch(`${baseUrl}/api/admin/desktop-storage/inspect`, {
    method: "POST",
    headers: { cookie: adminCookie, "content-type": "application/json" },
    body: JSON.stringify({ targetDir: "D:\\" }),
  })).json() as { valid: boolean; suggestedDir: string };
  assert.equal(inspectBad.valid, false);
  assert.equal(inspectBad.suggestedDir, "D:\\HeiNoteData");

  const pickRes = await (await fetch(`${baseUrl}/api/admin/desktop-storage/pick`, {
    method: "POST",
    headers: { cookie: adminCookie },
  })).json() as { cancelled: boolean; suggestedDir: string };
  assert.equal(pickRes.cancelled, false);
  assert.equal(pickRes.suggestedDir, "D:\\HeiNoteData");

  const openRes = await fetch(`${baseUrl}/api/admin/desktop-storage/open`, {
    method: "POST",
    headers: { cookie: adminCookie },
  });
  assert.equal(openRes.status, 200);
  assert.equal(openCount, 1);

  // 3. Invalid target returns 400; valid target returns 202 and writes audit log.
  const badMig = await fetch(`${baseUrl}/api/admin/desktop-storage/migrate`, {
    method: "POST",
    headers: { cookie: adminCookie, "content-type": "application/json" },
    body: JSON.stringify({ targetDir: "invalid" }),
  });
  assert.equal(badMig.status, 400);

  const okMig = await fetch(`${baseUrl}/api/admin/desktop-storage/migrate`, {
    method: "POST",
    headers: { cookie: adminCookie, "content-type": "application/json" },
    body: JSON.stringify({ targetDir: "D:\\HeiNoteData" }),
  });
  assert.equal(okMig.status, 202);
  assert.equal(migrateTarget, "D:\\HeiNoteData");

  const auditLogs = await (await fetch(`${baseUrl}/api/admin/audit-logs?action=site.storage`, {
    headers: { cookie: adminCookie },
  })).json() as { action: string; detail: string }[];
  assert.equal(auditLogs.length, 1);
  assert.equal(auditLogs[0]?.action, "site.storage");
  assert.match(auditLogs[0]?.detail ?? "", /D:\\HeiNoteData/);

  // 4. Busy conflict returns 409.
  busy = true;
  const conflictMig = await fetch(`${baseUrl}/api/admin/desktop-storage/migrate`, {
    method: "POST",
    headers: { cookie: adminCookie, "content-type": "application/json" },
    body: JSON.stringify({ targetDir: "D:\\HeiNoteData" }),
  });
  assert.equal(conflictMig.status, 409);
});

test("desktop storage bridge: graceful fallback on non-desktop and older desktop launchers", async (t) => {
  // A. Non-desktop deployment returns managed=false and empty path (no server path leak).
  const dataDirA = await mkdtemp(join(tmpdir(), "heinote-nondesktop-storage-"));
  const serverA = await startServer({ dataDir: dataDirA, port: 0, serveStatic: false, registrationOpen: true });
  t.after(async () => {
    await serverA.close();
    await rm(dataDirA, { recursive: true, force: true });
  });
  const urlA = `http://127.0.0.1:${serverA.port}`;
  const adminA = await registerAndCookie(urlA, "admina", "Admin A");
  const stA = await (await fetch(`${urlA}/api/admin/desktop-storage/status`, { headers: { cookie: adminA } })).json() as {
    managed: boolean;
    supported: boolean;
    currentDir: string;
  };
  assert.equal(stA.managed, false);
  assert.equal(stA.supported, false);
  assert.equal(stA.currentDir, "");

  // B. Older desktop launcher returning 404 on /desktop/storage/* degrades cleanly to supported=false.
  const secret = "abcdef0123456789abcdef0123456789";
  const oldLauncher = createServer((_req, res) => { res.writeHead(404).end(); });
  await new Promise<void>((resolve) => oldLauncher.listen(0, "127.0.0.1", resolve));
  const addr = oldLauncher.address();
  assert.ok(addr && typeof addr === "object");
  t.after(() => new Promise<void>((resolve) => {
    oldLauncher.closeAllConnections();
    oldLauncher.close(() => resolve());
  }));

  const dataDirB = await mkdtemp(join(tmpdir(), "heinote-oldlauncher-storage-"));
  const serverB = await startServer({
    dataDir: dataDirB,
    port: 0,
    serveStatic: false,
    registrationOpen: true,
    desktopSecret: secret,
    desktopControlUrl: `http://127.0.0.1:${addr.port}`,
  });
  t.after(async () => {
    await serverB.close();
    await rm(dataDirB, { recursive: true, force: true });
  });
  const urlB = `http://127.0.0.1:${serverB.port}`;
  const adminB = await registerAndCookie(urlB, "adminb", "Admin B");
  const stB = await (await fetch(`${urlB}/api/admin/desktop-storage/status`, { headers: { cookie: adminB } })).json() as {
    managed: boolean;
    supported: boolean;
    currentDir: string;
  };
  assert.equal(stB.managed, true);
  assert.equal(stB.supported, false);
  assert.ok(stB.currentDir.length > 0);

  const migB = await fetch(`${urlB}/api/admin/desktop-storage/migrate`, {
    method: "POST",
    headers: { cookie: adminB, "content-type": "application/json" },
    body: JSON.stringify({ targetDir: "D:\\HeiNoteData" }),
  });
  assert.equal(migB.status, 501);
});
