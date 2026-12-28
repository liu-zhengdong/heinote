import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { startServer } from "../server/index.ts";
import { Browser, type Json } from "./helpers/github.ts";

// UC-69: Remote MCP (Streamable HTTP) + OAuth 2.1 (RFC 9728 / 8414 / 7591 DCR /
// CIMD / PKCE S256 / Refresh Rotation / Revocation / Resource Isolation / 9 Tools)

type RunningServer = Awaited<ReturnType<typeof startServer>>;

const password = "Mcp-oauth-test-password-2026!";

async function fixture(t: TestContext, opts: Parameters<typeof startServer>[0] = {}) {
  const directory = await mkdtemp(join(tmpdir(), "heinote-mcp-"));
  const server: RunningServer = await startServer({
    dataDir: directory,
    port: 0,
    host: "127.0.0.1",
    serveStatic: false,
    ...opts,
  });
  t.after(async () => {
    await server.close();
    const target = resolve(directory);
    assert.equal(dirname(target), resolve(tmpdir()));
    assert.ok(basename(target).startsWith("heinote-mcp-"));
    await rm(target, { recursive: true, force: true });
  });
  return { server, browser: () => new Browser(() => server.url) };
}

async function registerUser(browser: Browser, handle: string): Promise<Json> {
  const res = await browser.request("/api/auth/register", {
    method: "POST",
    body: { handle, displayName: handle.toUpperCase(), password },
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.user;
}

function makePkce() {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

async function rpc(server: RunningServer, token: string, payload: unknown, extraHeaders: Record<string, string> = {}) {
  const res = await fetch(`${server.url}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      ...extraHeaders,
    },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) as Json : null };
}

async function completeOAuthFlow(
  server: RunningServer,
  browser: Browser,
  opts: {
    clientName?: string;
    redirectUri?: string;
    requestedScope?: string;
    decisionAccess?: "read" | "write";
    authMethod?: "none" | "client_secret_post" | "client_secret_basic";
    resource?: string;
  } = {},
) {
  const redirectUri = opts.redirectUri ?? "https://claude.ai/api/mcp/auth_callback";
  const regRes = await fetch(`${server.url}/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "https://claude.ai" },
    body: JSON.stringify({
      client_name: opts.clientName ?? "Claude",
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: opts.authMethod ?? "none",
    }),
  });
  assert.equal(regRes.status, 201);
  const client = (await regRes.json()) as { client_id: string; client_secret?: string };

  const pkce = makePkce();
  const state = "st_" + randomBytes(8).toString("hex");
  const authParams = new URLSearchParams({
    response_type: "code",
    client_id: client.client_id,
    redirect_uri: redirectUri,
    code_challenge: pkce.challenge,
    code_challenge_method: "S256",
    state,
    scope: opts.requestedScope ?? "mcp:read mcp:write",
    resource: opts.resource ?? `${server.url}/mcp`,
  });
  const authRes = await fetch(`${server.url}/oauth/authorize?${authParams.toString()}`, { redirect: "manual" });
  assert.equal(authRes.status, 302);
  const location = authRes.headers.get("location") ?? "";
  const reqId = new URL(location, server.url).searchParams.get("oauth_request");
  assert.ok(reqId, `missing oauth_request in ${location}`);

  const infoRes = await browser.request(`/api/oauth/requests/${reqId}`);
  assert.equal(infoRes.status, 200, JSON.stringify(infoRes.body));

  const decisionRes = await browser.request(`/api/oauth/requests/${reqId}/decision`, {
    method: "POST",
    body: { approve: true, ...(opts.decisionAccess ? { access: opts.decisionAccess } : {}) },
  });
  assert.equal(decisionRes.status, 200, JSON.stringify(decisionRes.body));
  const redirectUrl = new URL(decisionRes.body.redirectTo as string);
  assert.equal(redirectUrl.searchParams.get("state"), state);
  const code = redirectUrl.searchParams.get("code");
  assert.ok(code);

  const tokenForm = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri,
    code_verifier: pkce.verifier,
    resource: opts.resource ?? `${server.url}/mcp`,
  });
  const headers: Record<string, string> = {
    "Content-Type": "application/x-www-form-urlencoded",
    Origin: "https://claude.ai",
  };
  if (opts.authMethod === "client_secret_basic") {
    const basic = Buffer.from(`${encodeURIComponent(client.client_id)}:${encodeURIComponent(client.client_secret!)}`).toString("base64");
    headers.Authorization = `Basic ${basic}`;
  } else {
    tokenForm.set("client_id", client.client_id);
    if (client.client_secret) tokenForm.set("client_secret", client.client_secret);
  }

  const tokenRes = await fetch(`${server.url}/oauth/token`, {
    method: "POST",
    headers,
    body: tokenForm.toString(),
  });
  assert.equal(tokenRes.status, 200);
  const tokens = (await tokenRes.json()) as {
    access_token: string;
    refresh_token: string;
    token_type: string;
    expires_in: number;
    scope: string;
  };
  return { client, pkce, code, redirectUri, tokens };
}

test("AC-01: OAuth 发现端点、401 WWW-Authenticate、DCR 校验与 CIMD", async (t) => {
  const cimdClientId = "https://client.example.com/oauth/client-metadata.json";
  const f = await fixture(t, {
    cimdFetcher: async (url) => {
      assert.equal(url, cimdClientId);
      return {
        client_id: cimdClientId,
        client_name: "ChatGPT CIMD",
        redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"],
      };
    },
  });

  // Unauthenticated /mcp returns 401 with RFC 9728 WWW-Authenticate + CORS headers
  const unauthPost = await fetch(`${f.server.url}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "https://claude.ai" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
  });
  assert.equal(unauthPost.status, 401);
  assert.equal(unauthPost.headers.get("access-control-allow-origin"), "*");
  const wwwAuth = unauthPost.headers.get("www-authenticate") ?? "";
  assert.match(wwwAuth, /resource_metadata="[^"]+\/\.well-known\/oauth-protected-resource\/mcp"/);

  const unauthGet = await fetch(`${f.server.url}/mcp`);
  assert.equal(unauthGet.status, 401);

  // OPTIONS preflight
  const preflight = await fetch(`${f.server.url}/mcp`, { method: "OPTIONS", headers: { Origin: "https://chatgpt.com" } });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), "*");

  // RFC 9728 Protected Resource Metadata (root & /mcp suffix)
  for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
    const res = await fetch(`${f.server.url}${path}`);
    assert.equal(res.status, 200);
    const meta = (await res.json()) as Json;
    assert.equal(meta.resource, `${f.server.url}/mcp`);
    assert.deepEqual(meta.authorization_servers, [f.server.url]);
  }

  // RFC 8414 Authorization Server Metadata & OIDC alias
  for (const path of ["/.well-known/oauth-authorization-server", "/.well-known/openid-configuration"]) {
    const res = await fetch(`${f.server.url}${path}`);
    assert.equal(res.status, 200);
    const meta = (await res.json()) as Json;
    assert.equal(meta.issuer, f.server.url);
    assert.equal(meta.authorization_endpoint, `${f.server.url}/oauth/authorize`);
    assert.equal(meta.token_endpoint, `${f.server.url}/oauth/token`);
    assert.equal(meta.registration_endpoint, `${f.server.url}/oauth/register`);
    assert.equal(meta.revocation_endpoint, `${f.server.url}/oauth/revoke`);
    assert.deepEqual(meta.code_challenge_methods_supported, ["S256"]);
    assert.equal(meta.client_id_metadata_document_supported, true);
  }

  // DCR validation: reject non-HTTPS non-loopback, javascript:, and #fragment
  for (const badUri of [
    "http://evil.example.com/cb",
    "javascript:alert(1)",
    "https://claude.ai/cb#frag",
  ]) {
    const badReg = await fetch(`${f.server.url}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ redirect_uris: [badUri] }),
    });
    assert.equal(badReg.status, 400, `expected 400 for ${badUri}`);
  }

  // DCR allows loopback HTTP
  const loopReg = await fetch(`${f.server.url}/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "Local Test", redirect_uris: ["http://127.0.0.1:41234/callback"] }),
  });
  assert.equal(loopReg.status, 201);

  // CIMD authorize succeeds without DCR
  const pkce = makePkce();
  const cimdAuth = await fetch(`${f.server.url}/oauth/authorize?${new URLSearchParams({
    response_type: "code",
    client_id: cimdClientId,
    redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect",
    code_challenge: pkce.challenge,
    code_challenge_method: "S256",
  }).toString()}`, { redirect: "manual" });
  assert.equal(cimdAuth.status, 302);
  assert.match(cimdAuth.headers.get("location") ?? "", /^\/\?oauth_request=/);
});

test("AC-02: /oauth/authorize 安全拦截、拒绝跳转、降级只读、PKCE 失败与授权码重放吊销", async (t) => {
  const f = await fixture(t);
  const alice = f.browser();
  await registerUser(alice, "alice");

  const reg = await (await fetch(`${f.server.url}/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "ChatGPT",
      redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"],
    }),
  })).json() as { client_id: string };

  const pkce = makePkce();

  // Unknown client or mismatched redirect_uri MUST return 400 directly, NEVER 302
  const badClient = await fetch(`${f.server.url}/oauth/authorize?response_type=code&client_id=unknown&redirect_uri=https://evil.com/cb&code_challenge=${pkce.challenge}&code_challenge_method=S256`, { redirect: "manual" });
  assert.equal(badClient.status, 400);

  const badRedirect = await fetch(`${f.server.url}/oauth/authorize?response_type=code&client_id=${reg.client_id}&redirect_uri=https://evil.com/cb&code_challenge=${pkce.challenge}&code_challenge_method=S256`, { redirect: "manual" });
  assert.equal(badRedirect.status, 400);

  // Valid redirect_uri + wrong resource => 302 back to registered redirect_uri with error=invalid_target
  const badResource = await fetch(`${f.server.url}/oauth/authorize?response_type=code&client_id=${reg.client_id}&redirect_uri=https://chatgpt.com/connector_platform_oauth_redirect&code_challenge=${pkce.challenge}&code_challenge_method=S256&resource=https://other.example/mcp&state=s1`, { redirect: "manual" });
  assert.equal(badResource.status, 302);
  const badResLoc = new URL(badResource.headers.get("location")!);
  assert.equal(badResLoc.origin + badResLoc.pathname, "https://chatgpt.com/connector_platform_oauth_redirect");
  assert.equal(badResLoc.searchParams.get("error"), "invalid_target");
  assert.equal(badResLoc.searchParams.get("state"), "s1");

  // Deny decision -> redirect with error=access_denied
  const denyAuth = await fetch(`${f.server.url}/oauth/authorize?response_type=code&client_id=${reg.client_id}&redirect_uri=https://chatgpt.com/connector_platform_oauth_redirect&code_challenge=${pkce.challenge}&code_challenge_method=S256&state=s2`, { redirect: "manual" });
  const denyReqId = new URL(denyAuth.headers.get("location")!, f.server.url).searchParams.get("oauth_request")!;
  const denyRes = await alice.request(`/api/oauth/requests/${denyReqId}/decision`, {
    method: "POST",
    body: { approve: false },
  });
  assert.equal(denyRes.status, 200);
  const denyUrl = new URL(denyRes.body.redirectTo as string);
  assert.equal(denyUrl.searchParams.get("error"), "access_denied");
  assert.equal(denyUrl.searchParams.get("state"), "s2");
  // Re-submitting same request returns 409
  const replayDeny = await alice.request(`/api/oauth/requests/${denyReqId}/decision`, {
    method: "POST",
    body: { approve: true },
  });
  assert.equal(replayDeny.status, 409);

  // Wrong PKCE verifier rejected; code replay revokes the previously minted grant
  const { client, code, redirectUri, tokens } = await completeOAuthFlow(f.server, alice, {
    clientName: "Claude",
    decisionAccess: "read",
  });
  assert.equal(tokens.scope, "mcp:read");

  // Confirm minted token works right now
  const listBefore = await rpc(f.server, tokens.access_token, { jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.equal(listBefore.status, 200);
  assert.equal((listBefore.body.result.tools as Array<{ name: string }>).length, 8);

  // Replaying the same authorization code fails AND revokes the issued token
  const replayRes = await fetch(`${f.server.url}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      client_id: client.client_id,
      code_verifier: "wrong-verifier-value-that-should-trigger-replay-check",
    }).toString(),
  });
  assert.equal(replayRes.status, 400);
  assert.equal(((await replayRes.json()) as Json).error, "invalid_grant");

  // Token minted from the replayed code MUST now be revoked (401)
  const listAfter = await rpc(f.server, tokens.access_token, { jsonrpc: "2.0", id: 2, method: "tools/list" });
  assert.equal(listAfter.status, 401);
});

test("AC-03 & AC-04: Refresh 轮换保持 token_id、设置页撤销与 /oauth/revoke、资源隔离与静态令牌兼容", async (t) => {
  const f = await fixture(t);
  const alice = f.browser();
  await registerUser(alice, "alice");

  const { client, redirectUri, tokens } = await completeOAuthFlow(f.server, alice, {
    clientName: "ChatGPT",
    redirectUri: "https://chatgpt.com/connector_platform_oauth_redirect",
    authMethod: "client_secret_basic",
    decisionAccess: "write",
  });

  // Token appears in /api/tokens with preset:gpt avatar
  const list1 = await alice.request("/api/tokens");
  assert.equal(list1.status, 200);
  assert.equal(list1.body.length, 1);
  const tokenId = list1.body[0].id as string;
  assert.equal(list1.body[0].avatar, "preset:gpt");

  // AC-04: OAuth token MUST NOT call /api/v1/* (resource isolation -> 403)
  const apiAttempt = await fetch(`${f.server.url}/api/v1/pages`, {
    headers: { Authorization: `Bearer ${tokens.access_token}` },
  });
  assert.equal(apiAttempt.status, 403);

  // Refresh token rotation (using Basic auth)
  const basic = Buffer.from(`${encodeURIComponent(client.client_id)}:${encodeURIComponent(client.client_secret!)}`).toString("base64");
  const refreshRes = await fetch(`${f.server.url}/oauth/token`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Authorization: `Basic ${basic}`,
      Origin: "https://chatgpt.com",
    },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token,
    }).toString(),
  });
  assert.equal(refreshRes.status, 200);
  const rotated = (await refreshRes.json()) as { access_token: string; refresh_token: string };
  assert.notEqual(rotated.access_token, tokens.access_token);
  assert.notEqual(rotated.refresh_token, tokens.refresh_token);

  // Same token_id preserved in /api/tokens
  const list2 = await alice.request("/api/tokens");
  assert.equal(list2.body.length, 1);
  assert.equal(list2.body[0].id, tokenId);

  // Old access token and old refresh token are invalid
  const oldUse = await rpc(f.server, tokens.access_token, { jsonrpc: "2.0", id: 1, method: "ping" });
  assert.equal(oldUse.status, 401);
  const oldRefresh = await fetch(`${f.server.url}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Authorization: `Basic ${basic}` },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: tokens.refresh_token }).toString(),
  });
  assert.equal(oldRefresh.status, 400);

  // Revoke via DELETE /api/tokens/:id kills both new access & refresh tokens
  const delRes = await alice.request(`/api/tokens/${tokenId}`, { method: "DELETE" });
  assert.equal(delRes.status, 200);
  assert.equal((await rpc(f.server, rotated.access_token, { jsonrpc: "2.0", id: 2, method: "ping" })).status, 401);
  const revokedRefresh = await fetch(`${f.server.url}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Authorization: `Basic ${basic}` },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: rotated.refresh_token }).toString(),
  });
  assert.equal(revokedRefresh.status, 400);

  // Also test RFC 7009 /oauth/revoke
  const second = await completeOAuthFlow(f.server, alice, { clientName: "Claude" });
  const revokeRes = await fetch(`${f.server.url}/oauth/revoke`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "https://claude.ai" },
    body: new URLSearchParams({ token: second.tokens.refresh_token }).toString(),
  });
  assert.equal(revokeRes.status, 200);
  assert.equal((await rpc(f.server, second.tokens.access_token, { jsonrpc: "2.0", id: 3, method: "ping" })).status, 401);

  // Static notes_... token works on BOTH /api/v1/* and /mcp
  const staticMint = await alice.request("/api/tokens", {
    method: "POST",
    body: { name: "CLI Agent", access: "write" },
  });
  assert.equal(staticMint.status, 201);
  const staticToken = staticMint.body.token as string;
  assert.equal((await fetch(`${f.server.url}/api/v1/pages`, { headers: { Authorization: `Bearer ${staticToken}` } })).status, 200);
  const staticMcp = await rpc(f.server, staticToken, { jsonrpc: "2.0", id: 4, method: "tools/list" });
  assert.equal(staticMcp.status, 200);
  assert.equal((staticMcp.body.result.tools as Array<Json>).length, 14);
  void redirectUri;
});

test("AC-05: MCP Streamable HTTP 协议与全部 9 个工具端到端", async (t) => {
  const f = await fixture(t);
  const alice = f.browser();
  await registerUser(alice, "alice");

  const { tokens: writeTokens } = await completeOAuthFlow(f.server, alice, {
    clientName: "Claude",
    decisionAccess: "write",
  });
  const { tokens: readTokens } = await completeOAuthFlow(f.server, alice, {
    clientName: "Claude Reader",
    decisionAccess: "read",
  });

  // Protocol handshake, notifications (202), ping, batch, GET->405, DELETE->204
  const initRes = await rpc(f.server, writeTokens.access_token, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "Claude", version: "1.0" } },
  });
  assert.equal(initRes.status, 200);
  assert.equal(initRes.body.result.protocolVersion, "2025-11-25");
  assert.equal(initRes.body.result.serverInfo.name, "heinote");

  const notifRes = await rpc(f.server, writeTokens.access_token, {
    jsonrpc: "2.0",
    method: "notifications/initialized",
  });
  assert.equal(notifRes.status, 202);
  assert.equal(notifRes.body, null);

  const batchRes = await rpc(f.server, writeTokens.access_token, [
    { jsonrpc: "2.0", id: 2, method: "ping" },
    { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 99 } },
    { jsonrpc: "2.0", id: 3, method: "tools/list" },
  ]);
  assert.equal(batchRes.status, 200);
  assert.equal(batchRes.body.length, 2);
  assert.deepEqual(batchRes.body[0].result, {});
  assert.equal(batchRes.body[1].result.tools.length, 14);

  const getRes = await fetch(`${f.server.url}/mcp`, { headers: { Authorization: `Bearer ${writeTokens.access_token}` } });
  assert.equal(getRes.status, 405);
  const delRes = await fetch(`${f.server.url}/mcp`, { method: "DELETE", headers: { Authorization: `Bearer ${writeTokens.access_token}` } });
  assert.equal(delRes.status, 204);

  // Read-only token only sees 7 tools and is blocked when calling a write tool
  const readList = await rpc(f.server, readTokens.access_token, { jsonrpc: "2.0", id: 10, method: "tools/list" });
  const readNames = (readList.body.result.tools as Array<{ name: string }>).map((x) => x.name);
  assert.deepEqual(readNames, ["search", "list_pages", "read_page", "query_database", "list_memos", "list_todos", "list_page_chat", "list_agents"]);
  const readWriteAttempt = await rpc(f.server, readTokens.access_token, {
    jsonrpc: "2.0",
    id: 11,
    method: "tools/call",
    params: { name: "create_page", arguments: { title: "Should fail" } },
  });
  assert.equal(readWriteAttempt.status, 200);
  assert.equal(readWriteAttempt.body.result.isError, true);

  const callTool = async (name: string, args: Record<string, unknown>) => {
    const res = await rpc(f.server, writeTokens.access_token, {
      jsonrpc: "2.0",
      id: Math.floor(Math.random() * 100000),
      method: "tools/call",
      params: { name, arguments: args },
    });
    assert.equal(res.status, 200);
    assert.notEqual(res.body.result.isError, true, JSON.stringify(res.body));
    return JSON.parse(res.body.result.content[0].text as string) as Json;
  };

  // 1. create_page (with icon & cover)
  const created = await callTool("create_page", {
    title: "MCP 测试笔记",
    markdown: "# 标题\n\n第一段内容。",
    icon: "🧪",
    cover: "dawn",
  });
  assert.ok(created.id);
  const pageId = created.id as string;

  // 2. edit_page (append + replace + rename + decorate)
  const appended = await callTool("edit_page", {
    pageId,
    action: "append",
    markdown: "- 追加条目 A",
  });
  assert.ok(appended.revision);

  const replaced = await callTool("edit_page", {
    pageId,
    action: "replace",
    markdown: "## 重写后正文\n\n关键词：星海航行。",
  });
  assert.ok(replaced.revision);

  const renamed = await callTool("edit_page", {
    pageId,
    action: "rename",
    title: "MCP 测试笔记（已改名）",
  });
  assert.equal(renamed.title, "MCP 测试笔记（已改名）");

  const decorated = await callTool("edit_page", {
    pageId,
    action: "decorate",
    icon: "🚀",
    cover: "tide",
  });
  assert.equal(decorated.icon, "🚀");
  assert.equal(decorated.cover, "tide");

  const clearedDecoration = await callTool("edit_page", {
    pageId,
    action: "decorate",
    icon: "",
    cover: "",
  });
  assert.equal(clearedDecoration.icon, "");
  assert.equal(clearedDecoration.cover, null);

  // 3. read_page (document)
  const doc = await callTool("read_page", { pageId });
  assert.equal(doc.kind, "document");
  assert.match(doc.markdown as string, /星海航行/);

  // 4. list_pages & 5. search
  const listed = await callTool("list_pages", { space: "personal" });
  assert.ok((listed.pages as Array<{ id: string }>).some((p) => p.id === pageId));
  const searched = await callTool("search", { query: "星海航行" });
  assert.equal(searched.total, 1);
  assert.equal(searched.hits[0].id, pageId);

  // 6. save_memo (create, comment, update) & 7. list_memos
  const memo = await callTool("save_memo", { markdown: "一条闪念 #工作/MCP", pinned: true });
  assert.ok(memo.id);
  const comment = await callTool("save_memo", { parentId: memo.id, markdown: "补充一条批注" });
  assert.equal(comment.parentId, memo.id);
  const updatedMemo = await callTool("save_memo", { memoId: memo.id, markdown: "更新后的闪念 #工作/MCP" });
  assert.match(updatedMemo.markdown as string, /更新后的闪念/);

  const memos = await callTool("list_memos", { tag: "工作", includeTags: true });
  assert.equal((memos.memos as Array<Json>).length, 1);
  assert.equal(memos.memos[0].comments.length, 1);
  assert.ok(memos.tags);

  // 7b. save_todo, list_todos & read_page (todo)
  const todoCreated = await callTool("save_todo", {
    title: "MCP 待办回归检查",
    note: "验证关联页与补录时间",
    linkedPageIds: [pageId],
    pinned: true,
    color: "blue",
  });
  assert.ok(todoCreated.id);
  assert.equal(todoCreated.completed, false);
  assert.equal(todoCreated.color, "blue");
  assert.deepEqual(todoCreated.linkedPageIds, [pageId]);

  const todoCompleted = await callTool("save_todo", {
    todoId: todoCreated.id,
    completed: true,
    completedAt: "2026-11-30T13:45:00.000Z",
  });
  assert.equal(todoCompleted.completed, true);
  assert.equal(todoCompleted.color, "blue");
  assert.equal(todoCompleted.completedAt, "2026-11-30T13:45:00.000Z");

  const todoRead = await callTool("read_page", { pageId: todoCreated.id });
  assert.equal(todoRead.kind, "todo");
  assert.equal(todoRead.title, "MCP 待办回归检查");

  const todoList = await callTool("list_todos", { status: "completed", date: "2026-11-30", color: "blue", tzOffset: -480 });
  assert.equal((todoList.todos as Array<Json>).length, 1);
  assert.equal(todoList.todos[0].id, todoCreated.id);
  assert.deepEqual(todoList.days, [{ date: "2026-11-30", count: 1 }]);

  // Create a database via session to test 8. read_page (database), 9. save_database_row, query_database
  const dbRes = await alice.request("/api/records/personal/pages", {
    method: "POST",
    body: {
      title: "任务表",
      kind: "database",
      database: {
        properties: [
          { id: "status", name: "状态", type: "select", options: ["Todo", "Done"] },
          { id: "points", name: "点数", type: "number" },
        ],
        views: [{ id: "table", name: "Table", kind: "table" }],
      },
    },
  });
  // Fallback if /api/records/personal/pages isn't REST POST: create via static token /api/v1/databases
  const tokenMint = await alice.request("/api/tokens", { method: "POST", body: { name: "Seeder", access: "write" } });
  const seedDbRes = await fetch(`${f.server.url}/api/v1/databases`, {
    method: "POST",
    headers: { Authorization: `Bearer ${tokenMint.body.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      requestId: "seed-db-1",
      title: "任务表",
      database: {
        properties: [
          { id: "status", name: "状态", type: "select", options: ["Todo", "Done"] },
          { id: "points", name: "点数", type: "number" },
        ],
        views: [{ id: "table", name: "Table", kind: "table" }],
      },
    }),
  });
  void dbRes;
  assert.equal(seedDbRes.status, 201);
  const db = (await seedDbRes.json()) as { id: string };

  const dbSummary = await callTool("read_page", { pageId: db.id });
  assert.equal(dbSummary.kind, "database");
  assert.equal(dbSummary.database.properties.length, 2);

  const row1 = await callTool("save_database_row", {
    databaseId: db.id,
    title: "接入 MCP",
    properties: { status: "Todo", points: 5 },
    markdown: "详细说明",
  });
  assert.equal(row1.values.status, "Todo");
  assert.equal(row1.values.points, "5");

  const row1Updated = await callTool("save_database_row", {
    databaseId: db.id,
    rowId: row1.id,
    properties: { status: "Done" },
  });
  assert.equal(row1Updated.values.status, "Done");

  const queried = await callTool("query_database", {
    databaseId: db.id,
    filters: [{ property_id: "status", op: "is", value: "Done" }],
  });
  assert.equal(queried.total, 1);
  assert.equal(queried.rows[0].id, row1.id);

  // Verify token activity audit recorded MCP writes
  const tokensList = await alice.request("/api/tokens");
  const claudeToken = (tokensList.body as Array<{ id: string; name: string }>).find((tok) => tok.name === "Claude")!;
  const activity = await alice.request(`/api/tokens/${claudeToken.id}/activity`);
  assert.equal(activity.status, 200);
  assert.ok((activity.body as Array<Json>).length >= 5);
});

test("OAuth client_secret_post、凭据冲突、不支持 grant_type 与 Bearer 禁止确认授权", async (t) => {
  const f = await fixture(t);
  const alice = f.browser();
  await registerUser(alice, "alice");

  // client_secret_post happy path
  const flow = await completeOAuthFlow(f.server, alice, {
    clientName: "PostClient",
    authMethod: "client_secret_post",
    decisionAccess: "read",
  });
  assert.equal(flow.tokens.scope, "mcp:read");

  // Wrong client_secret rejected with 401 invalid_client
  const badSecret = await fetch(`${f.server.url}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: flow.tokens.refresh_token,
      client_id: flow.client.client_id,
      client_secret: "wrong-secret",
    }).toString(),
  });
  assert.equal(badSecret.status, 401);
  assert.equal(((await badSecret.json()) as Json).error, "invalid_client");

  // Basic header vs body client_id conflict -> 400 invalid_request
  const conflictBasic = Buffer.from(`${encodeURIComponent(flow.client.client_id)}:${encodeURIComponent(flow.client.client_secret!)}`).toString("base64");
  const conflictRes = await fetch(`${f.server.url}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Authorization: `Basic ${conflictBasic}` },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: flow.tokens.refresh_token,
      client_id: "different_client_id",
    }).toString(),
  });
  assert.equal(conflictRes.status, 400);
  assert.equal(((await conflictRes.json()) as Json).error, "invalid_request");

  // Unsupported grant_type -> 400 unsupported_grant_type
  const badGrant = await fetch(`${f.server.url}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: flow.client.client_id,
      client_secret: flow.client.client_secret!,
    }).toString(),
  });
  assert.equal(badGrant.status, 400);
  assert.equal(((await badGrant.json()) as Json).error, "unsupported_grant_type");

  // Consent endpoints forbid Bearer auth (must use browser cookie session)
  const bearerConsent = await fetch(`${f.server.url}/api/oauth/requests/any-id`, {
    headers: { Authorization: `Bearer ${flow.tokens.access_token}` },
  });
  assert.equal(bearerConsent.status, 403);
});
