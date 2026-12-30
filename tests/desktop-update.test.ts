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

test("desktop update bridge: gates visibility & actions to admin, merges staged changelog, and relays apply", async (t) => {
  const secret = "fedcba9876543210fedcba9876543210";
  let applyCount = 0;
  let checkCount = 0;

  const desktop = {
    managed: true, currentVersion: "0.1.97", launcherVersion: "0.1.97", state: "ready",
    available: true, latestVersion: "0.1.98", mode: "hot_update", staged: true, error: undefined as string | undefined,
  };
  const mockControl = createServer((req, res) => {
    if (req.headers["x-desktop-secret"] !== secret) {
      res.writeHead(403).end("forbidden");
      return;
    }
    res.setHeader("content-type", "application/json");
    if (req.method === "GET" && req.url === "/desktop/update/status") {
      res.writeHead(200).end(JSON.stringify(desktop));
      return;
    }
    if (req.method === "GET" && req.url === "/desktop/update/changelog") {
      res.writeHead(200).end(JSON.stringify({
        releases: [
          {
            version: "0.1.98",
            date: "2026-12-10",
            items: [{ category: "feature", text: "桌面端支持静默预下载与应用内一键更新。" }],
          },
        ],
      }));
      return;
    }
    if (req.method === "POST" && req.url === "/desktop/update/check") {
      checkCount += 1;
      res.writeHead(202).end(JSON.stringify({ managed: true, state: "checking", available: false, staged: false }));
      return;
    }
    if (req.method === "POST" && req.url === "/desktop/update/apply") {
      applyCount += 1;
      desktop.state = "applying";
      res.writeHead(202).end(JSON.stringify(desktop));
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise<void>((resolve) => mockControl.listen(0, "127.0.0.1", resolve));
  const ctrlAddr = mockControl.address();
  assert.ok(ctrlAddr && typeof ctrlAddr === "object");
  const controlUrl = `http://127.0.0.1:${ctrlAddr.port}`;
  t.after(() => new Promise<void>((resolve) => {
    mockControl.closeAllConnections();
    mockControl.close(() => resolve());
  }));

  const dataDir = await mkdtemp(join(tmpdir(), "heinote-desktop-update-"));
  const started = await startServer({
    dataDir,
    port: 0,
    serveStatic: false,
    registrationOpen: true,
    appVersion: "0.1.97",
    desktopSecret: secret,
    desktopControlUrl: controlUrl,
  });
  t.after(async () => {
    await started.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${started.port}`;
  const adminCookie = await registerAndCookie(baseUrl, "owner", "Desktop Owner");
  const userCookie = await registerAndCookie(baseUrl, "guest", "LAN Colleague");

  // 1. Anonymous & non-admin callers must NOT see desktopUpdate in /api/version.
  const anonVer = await (await fetch(`${baseUrl}/api/version`)).json() as Record<string, unknown>;
  assert.equal("desktopUpdate" in anonVer, false);

  const userVer = await (await fetch(`${baseUrl}/api/version`, { headers: { cookie: userCookie } })).json() as Record<string, unknown>;
  assert.equal("desktopUpdate" in userVer, false);

  // 2. Non-admin callers cannot trigger desktop update.
  const userApply = await fetch(`${baseUrl}/api/admin/desktop-update/apply`, {
    method: "POST",
    headers: { cookie: userCookie },
  });
  assert.equal(userApply.status, 403);
  assert.equal(applyCount, 0);

  // 3. Admin sees staged desktopUpdate in /api/version.
  const adminVer = await (await fetch(`${baseUrl}/api/version`, { headers: { cookie: adminCookie } })).json() as {
    version: string;
    desktopUpdate?: { available: boolean; latestVersion: string; staged: boolean; mode: string };
  };
  assert.equal(adminVer.version, "0.1.97");
  assert.deepEqual(adminVer.desktopUpdate, {
    managed: true,
    currentVersion: "0.1.97",
    launcherVersion: "0.1.97",
    state: "ready",
    available: true,
    latestVersion: "0.1.98",
    mode: "hot_update",
    staged: true,
  });

  // 4. /api/changelog merges staged v0.1.98 release notes before restart.
  const changelog = await (await fetch(`${baseUrl}/api/changelog?from=0.1.97&to=0.1.98`, {
    headers: { cookie: adminCookie },
  })).json() as { releases: Array<{ version: string; items: Array<{ text: string }> }> };
  assert.equal(changelog.releases.length, 1);
  assert.equal(changelog.releases[0].version, "0.1.98");
  assert.match(changelog.releases[0].items[0].text, /静默预下载/);

  // 5. Admin can trigger check & apply cleanly.
  const checkRes = await fetch(`${baseUrl}/api/admin/desktop-update/check`, {
    method: "POST",
    headers: { cookie: adminCookie },
  });
  assert.equal(checkRes.status, 202);
  assert.equal(checkCount, 1);

  const request = (path: string, method = "GET") => fetch(`${baseUrl}/api/admin/${path}`, {
    method, headers: { cookie: adminCookie },
  });
  const progress = async () => (await request("update-status")).json();
  assert.deepEqual(await progress(), { status: "idle", version: "v0.1.97" });
  const applyRes = await request("desktop-update/apply", "POST");
  assert.equal(applyRes.status, 202);
  assert.equal(applyCount, 1);
  for (const staged of [true, false]) {
    desktop.staged = staged;
    const { startedAt, ...initial } = await (await request("update-apply", "POST")).json();
    assert.ok(startedAt);
    const expected = { status: "running", version: "v0.1.98", step: staged ? "switch" : "download" };
    assert.deepEqual(initial, expected);
    assert.deepEqual(await progress(), expected);
  }
  desktop.state = "error";
  desktop.error = "已自动回滚";
  assert.deepEqual(await progress(), { status: "failed", error: desktop.error });
});
