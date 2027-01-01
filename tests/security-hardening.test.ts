import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { startServer } from "./helpers/go-server.ts";
import { APP_CSP, APP_SHIM, appDocument } from "../src/core/artifact.ts";

async function createTestServer(t: test.TestContext, opts: Parameters<typeof startServer>[0] = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "heinote-sec-"));
  const server = await startServer({ dataDir, port: 0, serveStatic: false, ...opts });
  t.after(async () => {
    await server.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  return server;
}

test("appDocument ignores commented or scripted <head> tags when injecting CSP", () => {
  const crafted = "<!--<head>--><script>const s = '<head>';</script><html><head><title>x</title></head><body>ok</body></html>";
  const out = appDocument(crafted, "dark");
  const commentEnd = out.indexOf("-->");
  const cspIdx = out.indexOf("Content-Security-Policy");
  assert.ok(cspIdx > commentEnd, "CSP meta must not be injected inside leading HTML comment");
  const realHeadIdx = out.indexOf("<head><meta http-equiv=\"Content-Security-Policy\"");
  assert.ok(realHeadIdx > out.indexOf("</script>"), "CSP meta must be inside real <head> after <script>");
  assert.ok(out.includes('<html data-theme="dark">'), "data-theme must be attached to real <html>");
});

test("Pre-auth import routes reject unauthenticated callers before buffering raw bodies", async (t) => {
  const server = await createTestServer(t);
  const res1 = await fetch(`${server.url}/api/account/import/obsidian`, {
    method: "POST",
    headers: { "Content-Type": "application/zip" },
    body: Buffer.alloc(1024, 1),
  });
  assert.equal(res1.status, 401);

  const res2 = await fetch(`${server.url}/api/v1/imports/fake-id/parts/0`, {
    method: "PUT",
    headers: { "Content-Type": "application/octet-stream" },
    body: Buffer.alloc(1024, 1),
  });
  assert.equal(res2.status, 401);
});

test("TRUST_PROXY isolates IP rate limits per forwarded client and blocks registration handle rotation", async (t) => {
  const server = await createTestServer(t, {
    trustProxy: "loopback",
    publicUrl: "https://notes.example.test",
  });

  // Verify security headers & hidden lanOrigins for unauthenticated session probe.
  const sessionRes = await fetch(`${server.url}/api/session`);
  assert.equal(sessionRes.status, 200);
  assert.match(sessionRes.headers.get("strict-transport-security") ?? "", /max-age=31536000/);
  assert.equal(sessionRes.headers.get("permissions-policy"), "camera=(), geolocation=()");
  const sessionJson = await sessionRes.json() as { lanOrigins: string[] };
  assert.deepEqual(sessionJson.lanOrigins, []);

  // Spam 15 different handles from IP A -> 16th is rate limited.
  for (let i = 0; i < 15; i += 1) {
    const res = await fetch(`${server.url}/api/auth/register`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://notes.example.test",
        "X-Forwarded-For": "203.0.113.10",
      },
      body: JSON.stringify({ handle: `spammer_${i}`, displayName: "Spam", password: "password12345" }),
    });
    assert.equal(res.status, 201, `register #${i} should succeed`);
  }
  const blocked = await fetch(`${server.url}/api/auth/register`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: "https://notes.example.test",
      "X-Forwarded-For": "203.0.113.10",
    },
    body: JSON.stringify({ handle: "spammer_16", displayName: "Spam", password: "password12345" }),
  });
  assert.equal(blocked.status, 429);

  // Legitimate user from IP B is unaffected by IP A's rate limit.
  const okOtherIp = await fetch(`${server.url}/api/auth/register`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: "https://notes.example.test",
      "X-Forwarded-For": "203.0.113.20",
    },
    body: JSON.stringify({ handle: "real_user", displayName: "Real", password: "password12345" }),
  });
  assert.equal(okOtherIp.status, 201);
});

test("Agent auth requests enforce IP rate limit before avatarData decoding", async (t) => {
  const server = await createTestServer(t, { trustProxy: "loopback" });
  const ip = "198.51.100.7";
  for (let i = 0; i < 10; i += 1) {
    const res = await fetch(`${server.url}/api/v1/auth/requests`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Forwarded-For": ip },
      body: JSON.stringify({ name: `Agent-${i}` }),
    });
    assert.equal(res.status, 201);
  }
  // 11th request carries invalid avatarData; must hit 429 BEFORE avatarData parsing (which would return 400).
  const res = await fetch(`${server.url}/api/v1/auth/requests`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Forwarded-For": ip },
    body: JSON.stringify({ name: "Agent-11", avatarData: "not-a-valid-data-url" }),
  });
  assert.equal(res.status, 429);
});

test("MCP endpoint rejects oversized JSON-RPC batches (>20)", async (t) => {
  const server = await createTestServer(t);
  const reg = await fetch(`${server.url}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ handle: "mcp_admin", displayName: "MCP", password: "password12345" }),
  });
  const cookie = reg.headers.getSetCookie().map((c) => c.split(";", 1)[0]).join("; ");
  const tokRes = await fetch(`${server.url}/api/tokens`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({ name: "mcp", access: "read" }),
  });
  const { token } = await tokRes.json() as { token: string };

  const bigBatch = Array.from({ length: 21 }, (_, idx) => ({
    jsonrpc: "2.0",
    id: idx + 1,
    method: "ping",
  }));
  const res = await fetch(`${server.url}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(bigBatch),
  });
  assert.equal(res.status, 400);
  const body = await res.json() as { error: { code: number; message: string } };
  assert.equal(body.error.code, -32600);
  assert.match(body.error.message, /20/);
});

test("cli/cmd_app_shim.go stays byte-identical to src/core/artifact.ts APP_CSP and APP_SHIM", () => {
  const goSrc = readFileSync(resolve(import.meta.dirname, "../cli/cmd_app_shim.go"), "utf8");
  const cspMatch = /appCSP\s*=\s*"([^"]+)"/.exec(goSrc);
  assert.equal(cspMatch?.[1], APP_CSP);
  assert.match(goSrc, /\/\/go:embed assets\/app-shim\.txt\r?\nvar appProductionShim string/);
  const embeddedShim = readFileSync(resolve(import.meta.dirname, "../cli/assets/app-shim.txt"), "utf8").replace(/\r\n/g, "\n");
  assert.equal(embeddedShim, APP_SHIM);
});
