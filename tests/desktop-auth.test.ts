import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import WebSocket from "ws";
import { startServer } from "../server/index.ts";
import { isLocalMachineAddress } from "../server/collaboration-socket.ts";
import { deriveDesktopHandle, isLoopbackAddress } from "../server/desktop-auth.ts";

class CookieClient {
  private readonly cookies = new Map<string, string>();
  private readonly baseUrl: () => string;
  constructor(baseUrl: () => string) {
    this.baseUrl = baseUrl;
  }

  clear(): void {
    this.cookies.clear();
  }

  has(name: string): boolean {
    return this.cookies.has(name);
  }

  private cookieHeader(): string {
    return Array.from(this.cookies.entries()).map(([k, v]) => `${k}=${v}`).join("; ");
  }

  rawCookieHeader(): string {
    return this.cookieHeader();
  }

  private absorb(response: Response): void {
    const headers = response.headers as Headers & { getSetCookie?: () => string[] };
    const lines = typeof headers.getSetCookie === "function"
      ? headers.getSetCookie()
      : (response.headers.get("set-cookie") ? [response.headers.get("set-cookie")!] : []);
    for (const line of lines) {
      const [pair, ...attrs] = line.split(";");
      const eq = pair.indexOf("=");
      if (eq <= 0) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      const expired = attrs.some((attr) => {
        const lower = attr.trim().toLowerCase();
        return lower === "max-age=0" || lower.startsWith("expires=thu, 01 jan 1970");
      });
      if (!value || expired) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }

  async request(path: string, init: RequestInit = {}): Promise<{ status: number; location: string | null; body: any }> {
    const headers = new Headers(init.headers);
    const cookie = this.cookieHeader();
    if (cookie) headers.set("cookie", cookie);
    if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json");
    const response = await fetch(`${this.baseUrl()}${path}`, {
      ...init,
      headers,
      redirect: "manual",
    });
    this.absorb(response);
    const text = await response.text();
    let body: any = null;
    try { body = text ? JSON.parse(text) : null; } catch { body = text; }
    return { status: response.status, location: response.headers.get("location"), body };
  }
}

async function bootServer(t: TestContext, options: Parameters<typeof startServer>[0] = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), "heinote-desktop-auth-"));
  const server = await startServer({
    dataDir,
    port: 0,
    host: "127.0.0.1",
    serveStatic: false,
    registrationOpen: false,
    ...options,
  });
  t.after(async () => {
    await server.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  return { server, dataDir };
}

test("deriveDesktopHandle and isLoopbackAddress cover edge inputs", () => {
  assert.equal(deriveDesktopHandle("张三"), "owner");
  assert.equal(deriveDesktopHandle("  Alice Chen  "), "alice-chen");
  assert.equal(deriveDesktopHandle("A"), "owner");
  assert.equal(deriveDesktopHandle("---"), "owner");
  assert.equal(deriveDesktopHandle("Bob_2026.dev"), "bob_2026.dev");
  assert.equal(deriveDesktopHandle("a".repeat(60)).length, 40);

  assert.equal(isLoopbackAddress("127.0.0.1"), true);
  assert.equal(isLoopbackAddress("::1"), true);
  assert.equal(isLoopbackAddress("::ffff:127.0.0.1"), true);
  assert.equal(isLoopbackAddress("10.0.0.8"), false);
  assert.equal(isLoopbackAddress("192.168.1.20"), false);
  assert.equal(isLoopbackAddress(undefined), false);
});

test("desktop auth endpoints are disabled when desktopSecret is absent", async (t) => {
  const { server } = await bootServer(t, { desktopSecret: "" });
  const client = new CookieClient(() => server.url);
  const reply = await client.request("/api/auth/desktop/ticket", { method: "POST" });
  assert.equal(reply.status, 404);
});

test("desktop first-run onboarding creates passwordless admin, supports ticket re-entry, and allows setting/rotating password", async (t) => {
  const desktopSecret = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4";
  const { server } = await bootServer(t, { desktopSecret });
  const launcher = new CookieClient(() => server.url);
  const browser = new CookieClient(() => server.url);
  const otherDevice = new CookieClient(() => server.url);

  // Wrong or missing secret is rejected.
  const missing = await launcher.request("/api/auth/desktop/ticket", { method: "POST" });
  assert.equal(missing.status, 403);
  const wrong = await launcher.request("/api/auth/desktop/ticket", {
    method: "POST",
    headers: { "x-desktop-secret": "wrong-secret-0000000000000000000" },
  });
  assert.equal(wrong.status, 403);

  // Calling setup directly without a desktop setup grant cookie is rejected.
  const directSetup = await otherDevice.request("/api/auth/desktop/setup", {
    method: "POST",
    body: JSON.stringify({ displayName: "不速之客" }),
  });
  assert.equal(directSetup.status, 403);

  // Launcher mints a one-time ticket and opens /api/auth/desktop/enter.
  const ticketRes = await launcher.request("/api/auth/desktop/ticket", {
    method: "POST",
    headers: { "x-desktop-secret": desktopSecret },
  });
  assert.equal(ticketRes.status, 201);
  const ticket = String(ticketRes.body.ticket);
  assert.ok(ticket.length >= 32);

  const enterRes = await browser.request(`/api/auth/desktop/enter?ticket=${encodeURIComponent(ticket)}`);
  assert.equal(enterRes.status, 302);
  assert.equal(enterRes.location, "/");
  assert.equal(browser.has("notes_desktop_setup"), true);

  // Replaying the same one-time ticket on another device grants nothing.
  const replay = await otherDevice.request(`/api/auth/desktop/enter?ticket=${encodeURIComponent(ticket)}`);
  assert.equal(replay.status, 302);
  assert.equal(otherDevice.has("notes_desktop_setup"), false);
  assert.equal(otherDevice.has("notes_session"), false);

  // Session reflects first-run desktop setup mode.
  const preSession = await browser.request("/api/session");
  assert.equal(preSession.status, 200);
  assert.equal(preSession.body.user, null);
  assert.equal(preSession.body.desktopSetup, true);
  assert.equal(preSession.body.desktopMode, true);

  // User submits only their display name.
  const setupRes = await browser.request("/api/auth/desktop/setup", {
    method: "POST",
    body: JSON.stringify({ displayName: "刘政东" }),
  });
  assert.equal(setupRes.status, 201);
  assert.equal(setupRes.body.user.displayName, "刘政东");
  assert.equal(setupRes.body.user.handle, "owner");
  assert.equal(setupRes.body.user.siteRole, "admin");
  assert.equal(setupRes.body.hasPassword, false);
  assert.equal(browser.has("notes_session"), true);
  assert.equal(browser.has("notes_desktop_setup"), false);

  // Password login must fail while the account is passwordless.
  const badLogin = await otherDevice.request("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ handle: "owner", password: "any-password-123" }),
  });
  assert.equal(badLogin.status, 401);

  // After cookies are cleared (e.g. 30d expiry), clicking Open from desktop signs right back in.
  browser.clear();
  const reentryTicket = await launcher.request("/api/auth/desktop/ticket", {
    method: "POST",
    headers: { "x-desktop-secret": desktopSecret },
  });
  assert.equal(reentryTicket.status, 201);
  const reentry = await browser.request(`/api/auth/desktop/enter?ticket=${encodeURIComponent(reentryTicket.body.ticket)}`);
  assert.equal(reentry.status, 302);
  assert.equal(reentry.location, "/");

  const resumed = await browser.request("/api/session");
  assert.equal(resumed.status, 200);
  assert.equal(resumed.body.user.handle, "owner");
  assert.equal(resumed.body.hasPassword, false);
  assert.equal(resumed.body.desktopSetup, undefined);

  // User sets a password in Settings so they can log in from another device.
  const shortPw = await browser.request("/api/account/password", {
    method: "PUT",
    body: JSON.stringify({ newPassword: "short" }),
  });
  assert.equal(shortPw.status, 400);

  const setPw = await browser.request("/api/account/password", {
    method: "PUT",
    body: JSON.stringify({ newPassword: "first-strong-password" }),
  });
  assert.equal(setPw.status, 200);
  assert.equal(setPw.body.hasPassword, true);

  const afterSet = await browser.request("/api/session");
  assert.equal(afterSet.body.hasPassword, true);

  // Other device can now sign in with handle + password.
  const remoteLogin = await otherDevice.request("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ handle: "owner", password: "first-strong-password" }),
  });
  assert.equal(remoteLogin.status, 200);
  assert.equal(remoteLogin.body.user.handle, "owner");

  // Rotating an existing password requires currentPassword and revokes other sessions.
  const wrongCurrent = await browser.request("/api/account/password", {
    method: "PUT",
    body: JSON.stringify({ currentPassword: "wrong-password", newPassword: "second-strong-password" }),
  });
  assert.equal(wrongCurrent.status, 401);

  const rotatePw = await browser.request("/api/account/password", {
    method: "PUT",
    body: JSON.stringify({ currentPassword: "first-strong-password", newPassword: "second-strong-password" }),
  });
  assert.equal(rotatePw.status, 200);

  // Current browser stays signed in; otherDevice's old session is revoked.
  assert.equal((await browser.request("/api/session")).body.user.handle, "owner");
  assert.equal((await otherDevice.request("/api/session")).body.user, null);
});

test("upgrading desktop with an existing admin account auto-signs into that admin via ticket", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "heinote-desktop-upgrade-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));

  // First boot without desktopSecret (simulates older desktop or migrated DB with existing admin).
  const legacy = await startServer({
    dataDir,
    port: 0,
    host: "127.0.0.1",
    serveStatic: false,
    registrationOpen: false,
  });
  const legacyClient = new CookieClient(() => legacy.url);
  const reg = await legacyClient.request("/api/auth/register", {
    method: "POST",
    body: JSON.stringify({ handle: "boss", displayName: "老管理员", password: "legacy-password-123" }),
  });
  assert.equal(reg.status, 201);
  await legacy.close();

  // Reboot with desktopSecret enabled.
  const desktopSecret = "f0e1d2c3b4a5f0e1d2c3b4a5f0e1d2c3";
  const upgraded = await startServer({
    dataDir,
    port: 0,
    host: "127.0.0.1",
    serveStatic: false,
    registrationOpen: false,
    desktopSecret,
  });
  t.after(() => upgraded.close());

  const launcher = new CookieClient(() => upgraded.url);
  const freshBrowser = new CookieClient(() => upgraded.url);

  const ticketRes = await launcher.request("/api/auth/desktop/ticket", {
    method: "POST",
    headers: { "x-desktop-secret": desktopSecret },
  });
  assert.equal(ticketRes.status, 201);

  const enter = await freshBrowser.request(`/api/auth/desktop/enter?ticket=${encodeURIComponent(ticketRes.body.ticket)}`);
  assert.equal(enter.status, 302);
  assert.equal(enter.location, "/");

  const session = await freshBrowser.request("/api/session");
  assert.equal(session.status, 200);
  assert.equal(session.body.user.handle, "boss");
  assert.equal(session.body.user.displayName, "老管理员");
  assert.equal(session.body.hasPassword, true);
  assert.equal(session.body.localOrigin, `http://127.0.0.1:${upgraded.port}`);
});

test("desktop owner sees unclaimed agent auth requests in-app and can approve without external browser claim", async (t) => {
  const desktopSecret = "agent-inapp-approve-secret-0123456789";
  const { server } = await bootServer(t, { desktopSecret, registrationOpen: true });
  const launcher = new CookieClient(() => server.url);
  const owner = new CookieClient(() => server.url);
  const colleague = new CookieClient(() => server.url);
  const agent = new CookieClient(() => server.url);

  // Desktop owner completes passwordless onboarding.
  const ticketRes = await launcher.request("/api/auth/desktop/ticket", {
    method: "POST",
    headers: { "x-desktop-secret": desktopSecret },
  });
  await owner.request(`/api/auth/desktop/enter?ticket=${encodeURIComponent(ticketRes.body.ticket)}`);
  await owner.request("/api/auth/desktop/setup", {
    method: "POST",
    body: JSON.stringify({ displayName: "桌面主人" }),
  });

  // A second non-admin user registers on the LAN.
  const regColleague = await colleague.request("/api/auth/register", {
    method: "POST",
    body: JSON.stringify({ handle: "colleague", displayName: "同事", password: "colleague-password-123" }),
  });
  assert.equal(regColleague.status, 201);

  // Anonymous local agent creates an auth request without opening verificationUrl.
  const reqRes = await agent.request("/api/v1/auth/requests", {
    method: "POST",
    body: JSON.stringify({ name: "Claude Code", access: "write" }),
  });
  assert.equal(reqRes.status, 201);
  const reqId = String(reqRes.body.id);

  // Desktop owner sees it immediately; non-admin colleague does not.
  const ownerPending = await owner.request("/api/auth/requests");
  assert.equal(ownerPending.status, 200);
  assert.equal(ownerPending.body.requests.length, 1);
  assert.equal(ownerPending.body.requests[0].id, reqId);
  assert.equal(ownerPending.body.requests[0].name, "Claude Code");

  const colleaguePending = await colleague.request("/api/auth/requests");
  assert.equal(colleaguePending.status, 200);
  assert.equal(colleaguePending.body.requests.length, 0);

  // Owner approves directly in-app and agent receives a working token once.
  const approve = await owner.request(`/api/auth/requests/${encodeURIComponent(reqId)}/approve`, { method: "POST" });
  assert.equal(approve.status, 200);
  assert.equal(approve.body.status, "approved");

  const polled = await agent.request(`/api/v1/auth/requests/${encodeURIComponent(reqId)}`);
  assert.equal(polled.status, 200);
  assert.equal(polled.body.status, "approved");
  assert.match(String(polled.body.token), /^notes_/);

  const page = await agent.request("/api/v1/pages", {
    method: "POST",
    headers: { authorization: `Bearer ${polled.body.token}` },
    body: JSON.stringify({ title: "本机 Agent 直连写入" }),
  });
  assert.equal(page.status, 201);
});

test("desktop launcher imports a local markdown file with images and redirects directly to the new page", async (t) => {
  const desktopSecret = "desktop-import-md-secret-0123456789";
  const { server } = await bootServer(t, { desktopSecret });
  const launcher = new CookieClient(() => server.url);
  const owner = new CookieClient(() => server.url);

  // Before first-run setup, import returns 409 desktop_setup_required.
  const beforeSetup = await launcher.request("/api/auth/desktop/import-markdown", {
    method: "POST",
    headers: { "x-desktop-secret": desktopSecret },
    body: JSON.stringify({ fileName: "demo.md", markdown: "hello" }),
  });
  assert.equal(beforeSetup.status, 409);
  assert.equal(beforeSetup.body.code, "desktop_setup_required");

  // Complete first-run setup.
  const initTicket = await launcher.request("/api/auth/desktop/ticket", {
    method: "POST",
    headers: { "x-desktop-secret": desktopSecret },
  });
  await owner.request(`/api/auth/desktop/enter?ticket=${encodeURIComponent(initTicket.body.ticket)}`);
  const setup = await owner.request("/api/auth/desktop/setup", {
    method: "POST",
    body: JSON.stringify({ displayName: "导入测试者" }),
  });
  assert.equal(setup.status, 201);

  // Import a local markdown file with relative image and links.
  const pngBase64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString("base64");
  const imported = await launcher.request("/api/auth/desktop/import-markdown", {
    method: "POST",
    headers: { "x-desktop-secret": desktopSecret },
    body: JSON.stringify({
      fileName: "本地文档.md",
      markdown: "---\ntags: [test]\n---\n# 本地文档\n\n访问 [官网](www.example.com) 或 [发邮件](mailto:dev@example.com)。\n\n![示意图](assets/pic.png)\n",
      attachments: [
        { ref: "assets/pic.png", name: "pic.png", type: "image/png", dataBase64: pngBase64 },
      ],
    }),
  });
  assert.equal(imported.status, 201);
  assert.equal(imported.body.title, "本地文档");
  assert.equal(imported.body.path, `/?page=${encodeURIComponent(imported.body.pageId)}`);

  // Ticket with safe next path redirects directly to the imported page.
  const navTicket = await launcher.request("/api/auth/desktop/ticket", {
    method: "POST",
    headers: { "x-desktop-secret": desktopSecret },
    body: JSON.stringify({ next: imported.body.path }),
  });
  assert.equal(navTicket.status, 201);
  const enterImported = await owner.request(`/api/auth/desktop/enter?ticket=${encodeURIComponent(navTicket.body.ticket)}`);
  assert.equal(enterImported.status, 302);
  assert.equal(enterImported.location, imported.body.path);

  // Ticket with unsafe external next URL falls back to "/".
  const badNextTicket = await launcher.request("/api/auth/desktop/ticket", {
    method: "POST",
    headers: { "x-desktop-secret": desktopSecret },
    body: JSON.stringify({ next: "//evil.example/phish" }),
  });
  const enterFallback = await owner.request(`/api/auth/desktop/enter?ticket=${encodeURIComponent(badNextTicket.body.ticket)}`);
  assert.equal(enterFallback.status, 302);
  assert.equal(enterFallback.location, "/");

  // Verify stored page content has links and uploaded image attachment.
  const pageRes = await owner.request(`/api/v1/pages/${encodeURIComponent(imported.body.pageId)}`);
  assert.equal(pageRes.status, 200);
  assert.equal(pageRes.body.title, "本地文档");
  const blocks = Object.values(pageRes.body.page.block_tree.by_id) as Array<{ content: Array<{ text?: string; marks?: { link?: string }; mention?: { kind?: string; file?: { path?: string } } }> }>;
  const allRuns = blocks.flatMap((b) => b.content ?? []);
  assert.ok(allRuns.some((r) => r.text === "官网" && r.marks?.link === "https://www.example.com"));
  assert.ok(allRuns.some((r) => r.text === "发邮件" && r.marks?.link === "mailto:dev@example.com"));
  assert.ok(allRuns.some((r) => r.mention?.kind === "image" && r.mention.file?.path?.startsWith("files/")));
});

test("POST /api/auth/desktop/navigate validates secret/path and pushes desktop_navigate over local WS", async (t) => {
  assert.equal(isLocalMachineAddress("127.0.0.1"), true);
  assert.equal(isLocalMachineAddress("::1"), true);
  assert.equal(isLocalMachineAddress("::ffff:127.0.0.1"), true);
  assert.equal(isLocalMachineAddress("192.0.2.99"), false);
  assert.equal(isLocalMachineAddress(undefined), false);

  const desktopSecret = "desktop-navigate-secret-0123456789";
  const { server } = await bootServer(t, { desktopSecret });
  const launcher = new CookieClient(() => server.url);
  const owner = new CookieClient(() => server.url);

  const missingSecret = await launcher.request("/api/auth/desktop/navigate", {
    method: "POST",
    body: JSON.stringify({ path: "/?page=p1" }),
  });
  assert.equal(missingSecret.status, 403);

  const wrongSecret = await launcher.request("/api/auth/desktop/navigate", {
    method: "POST",
    headers: { "x-desktop-secret": "wrong-secret-0000000000000000000" },
    body: JSON.stringify({ path: "/?page=p1" }),
  });
  assert.equal(wrongSecret.status, 403);

  for (const badBody of [
    { path: "https://evil.example/?page=p1" },
    { path: "//evil.example/steal" },
    { path: "/\\evil.example" },
    { path: "no-leading-slash" },
    { path: 123 },
  ]) {
    const badRes = await launcher.request("/api/auth/desktop/navigate", {
      method: "POST",
      headers: { "x-desktop-secret": desktopSecret },
      body: JSON.stringify(badBody),
    });
    assert.equal(badRes.status, 400);
  }

  // Before setup, returns delivered: 0 with setup_required reason.
  const beforeSetup = await launcher.request("/api/auth/desktop/navigate", {
    method: "POST",
    headers: { "x-desktop-secret": desktopSecret },
    body: JSON.stringify({ path: "/?page=p1" }),
  });
  assert.equal(beforeSetup.status, 200);
  assert.equal(beforeSetup.body.delivered, 0);
  assert.equal(beforeSetup.body.reason, "setup_required");

  // Complete first-run setup for owner.
  const initTicket = await launcher.request("/api/auth/desktop/ticket", {
    method: "POST",
    headers: { "x-desktop-secret": desktopSecret },
  });
  await owner.request(`/api/auth/desktop/enter?ticket=${encodeURIComponent(initTicket.body.ticket)}`);
  const setup = await owner.request("/api/auth/desktop/setup", {
    method: "POST",
    body: JSON.stringify({ displayName: "协议测试者" }),
  });
  assert.equal(setup.status, 201);

  // Connect local WebSocket session as owner.
  const wsUrl = server.url.replace(/^http:/, "ws:") + "/api/collaboration";
  const ws = new WebSocket(wsUrl, {
    headers: {
      Cookie: owner.rawCookieHeader(),
      Origin: server.url,
    },
  });
  const receivedFrames: Array<{ type?: string; path?: string }> = [];
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  ws.on("message", (raw) => {
    try {
      receivedFrames.push(JSON.parse(raw.toString()) as { type?: string; path?: string });
    } catch {
      // Ignore non-JSON frames.
    }
  });
  t.after(() => {
    ws.close();
  });

  const navRes = await launcher.request("/api/auth/desktop/navigate", {
    method: "POST",
    headers: { "x-desktop-secret": desktopSecret },
    body: JSON.stringify({ path: "/?page=Page_1&chat=Msg_2" }),
  });
  assert.equal(navRes.status, 200);
  assert.equal(navRes.body.delivered, 1);
  assert.equal(navRes.body.path, "/?page=Page_1&chat=Msg_2");

  await new Promise<void>((resolve, reject) => {
    const deadline = Date.now() + 2000;
    const poll = () => {
      const hit = receivedFrames.find((f) => f.type === "desktop_navigate");
      if (hit) {
        assert.equal(hit.path, "/?page=Page_1&chat=Msg_2");
        resolve();
        return;
      }
      if (Date.now() >= deadline) {
        reject(new Error(`timed out waiting for desktop_navigate frame; got ${JSON.stringify(receivedFrames)}`));
        return;
      }
      setTimeout(poll, 20);
    };
    poll();
  });
});
