import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startServer } from "./helpers/go-server.ts";

class SessionClient {
  private readonly cookies = new Map<string, string>();
  constructor(private readonly baseUrl: string) {}

  private cookieHeader(): string {
    return Array.from(this.cookies.entries()).map(([k, v]) => `${k}=${v}`).join("; ");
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
      const expired = attrs.some((a) => a.trim().toLowerCase() === "max-age=0");
      if (!value || expired) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }

  async request(path: string, init: RequestInit = {}): Promise<{ status: number; body: Record<string, unknown> }> {
    const headers = new Headers(init.headers);
    const cookie = this.cookieHeader();
    if (cookie) headers.set("cookie", cookie);
    if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json");
    const response = await fetch(`${this.baseUrl}${path}`, { ...init, headers, redirect: "manual" });
    this.absorb(response);
    const body = await response.json().catch(() => ({})) as Record<string, unknown>;
    return { status: response.status, body };
  }
}

test("QR one-time login lifecycle: create, status, single-use redeem, revoke, expiry, and security guards", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "heinote-qr-auth-"));
  const server = await startServer({
    dataDir,
    port: 0,
    serveStatic: false,
    registrationOpen: true,
    qrLoginTtlMs: 250,
  });
  t.after(async () => {
    await server.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  const alice = new SessionClient(server.url);
  const bob = new SessionClient(server.url);
  const phone = new SessionClient(server.url);
  const anon = new SessionClient(server.url);

  // Unauthenticated cannot create QR login tickets
  assert.equal((await anon.request("/api/auth/qr/create", { method: "POST" })).status, 401);

  // Register Alice & Bob
  assert.equal((await alice.request("/api/auth/register", {
    method: "POST",
    body: JSON.stringify({ handle: "alice", displayName: "Alice", password: "alice-password-123" }),
  })).status, 201);
  assert.equal((await bob.request("/api/auth/register", {
    method: "POST",
    body: JSON.stringify({ handle: "bob", displayName: "Bob", password: "bob-password-123" }),
  })).status, 201);

  // Agent Bearer token cannot mint human QR login tickets
  const tokenRes = await alice.request("/api/tokens", {
    method: "POST",
    body: JSON.stringify({ name: "cli", access: "write" }),
  });
  assert.equal(tokenRes.status, 201);
  const agentToken = String(tokenRes.body.token ?? "");
  assert.ok(agentToken);
  const agentCreate = await anon.request("/api/auth/qr/create", {
    method: "POST",
    headers: { authorization: `Bearer ${agentToken}` },
  });
  assert.equal(agentCreate.status, 403);

  // Alice creates a ticket -> pending; Bob cannot inspect or delete Alice's ticket
  const created = await alice.request("/api/auth/qr/create", { method: "POST" });
  assert.equal(created.status, 201);
  const ticketId = String(created.body.ticketId ?? "");
  const code = String(created.body.code ?? "");
  assert.ok(ticketId.length > 0 && code.length >= 24);
  assert.equal((await alice.request(`/api/auth/qr/status/${ticketId}`)).body.status, "pending");
  assert.equal((await bob.request(`/api/auth/qr/status/${ticketId}`)).body.status, "expired");
  await bob.request(`/api/auth/qr/${ticketId}`, { method: "DELETE" });
  assert.equal((await alice.request(`/api/auth/qr/status/${ticketId}`)).body.status, "pending");

  // Phone redeems ticket -> receives session as Alice; Alice observes redeemed status
  const redeemed = await phone.request("/api/auth/qr/redeem", {
    method: "POST",
    body: JSON.stringify({ code }),
  });
  assert.equal(redeemed.status, 200);
  assert.equal((redeemed.body.user as { handle: string }).handle, "alice");
  const phoneSession = await phone.request("/api/session");
  assert.equal((phoneSession.body.user as { handle: string }).handle, "alice");
  assert.equal((await alice.request(`/api/auth/qr/status/${ticketId}`)).body.status, "redeemed");

  // Single-use: second redeem with same code fails
  const replay = await anon.request("/api/auth/qr/redeem", {
    method: "POST",
    body: JSON.stringify({ code }),
  });
  assert.equal(replay.status, 401);

  // Revoke invalidates pending ticket immediately
  const revokable = await alice.request("/api/auth/qr/create", { method: "POST" });
  await alice.request(`/api/auth/qr/${String(revokable.body.ticketId)}`, { method: "DELETE" });
  assert.equal((await anon.request("/api/auth/qr/redeem", {
    method: "POST",
    body: JSON.stringify({ code: String(revokable.body.code) }),
  })).status, 401);

  // Password change revokes pending QR tickets
  const prePw = await alice.request("/api/auth/qr/create", { method: "POST" });
  assert.equal((await alice.request("/api/account/password", {
    method: "PUT",
    body: JSON.stringify({ currentPassword: "alice-password-123", newPassword: "alice-password-456" }),
  })).status, 200);
  assert.equal((await anon.request("/api/auth/qr/redeem", {
    method: "POST",
    body: JSON.stringify({ code: String(prePw.body.code) }),
  })).status, 401);

  // Malformed code is rejected cleanly
  assert.equal((await anon.request("/api/auth/qr/redeem", {
    method: "POST",
    body: JSON.stringify({ code: "short" }),
  })).status, 401);

  // Disabled account cannot be redeemed even with an otherwise valid ticket
  const bobTicket = await bob.request("/api/auth/qr/create", { method: "POST" });
  assert.equal(bobTicket.status, 201);
  const bobId = String((await bob.request("/api/session")).body.user && ((await bob.request("/api/session")).body.user as { id: string }).id);
  const disableRes = await alice.request(`/api/admin/users/${bobId}`, {
    method: "PATCH",
    body: JSON.stringify({ disabled: true }),
  });
  assert.equal(disableRes.status, 200);
  const disabledRedeem = await anon.request("/api/auth/qr/redeem", {
    method: "POST",
    body: JSON.stringify({ code: String(bobTicket.body.code) }),
  });
  assert.equal(disabledRedeem.status, 403);

  // Expired ticket cannot be redeemed
  const expiring = await alice.request("/api/auth/qr/create", { method: "POST" });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal((await alice.request(`/api/auth/qr/status/${String(expiring.body.ticketId)}`)).body.status, "expired");
  assert.equal((await anon.request("/api/auth/qr/redeem", {
    method: "POST",
    body: JSON.stringify({ code: String(expiring.body.code) }),
  })).status, 401);
});

test("Desktop passwordless owner can mint QR ticket and sign in mobile device", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "heinote-qr-desktop-"));
  const desktopSecret = "desktop-secret-0123456789abcdef";
  const server = await startServer({
    dataDir,
    port: 0,
    serveStatic: false,
    desktopSecret,
  });
  t.after(async () => {
    await server.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  const desktop = new SessionClient(server.url);
  const mobile = new SessionClient(server.url);
  const launchTicket = await desktop.request("/api/auth/desktop/ticket", {
    method: "POST",
    headers: { "x-desktop-secret": desktopSecret },
  });
  assert.equal(launchTicket.status, 201);
  const entered = await desktop.request(`/api/auth/desktop/enter?ticket=${encodeURIComponent(String(launchTicket.body.ticket))}`);
  assert.equal(entered.status, 302);
  const setup = await desktop.request("/api/auth/desktop/setup", {
    method: "POST",
    body: JSON.stringify({ displayName: "Zhengdong" }),
  });
  assert.equal(setup.status, 201);

  const created = await desktop.request("/api/auth/qr/create", { method: "POST" });
  assert.equal(created.status, 201);
  const redeemed = await mobile.request("/api/auth/qr/redeem", {
    method: "POST",
    body: JSON.stringify({ code: String(created.body.code) }),
  });
  assert.equal(redeemed.status, 200);
  const mobileSession = await mobile.request("/api/session");
  assert.equal((mobileSession.body.user as { displayName: string }).displayName, "Zhengdong");
  assert.equal(mobileSession.body.hasPassword, false);
});
