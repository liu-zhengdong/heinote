import { test, expect } from "@playwright/test";
import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { startServer } from "./helpers/go-server.ts";

let heinote: Awaited<ReturnType<typeof startServer>>;
let callbackServer: Server;
let callbackUrl: string;
let directory: string;
let lastCallback: { code?: string; state?: string; error?: string } | null = null;
const password = "Mcp-browser-password-2026!";

test.beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "heinote-mcp-e2e-"));
  heinote = await startServer({ dataDir: directory, host: "127.0.0.1", port: 0 });
  callbackServer = createServer((req, res) => {
    const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
    lastCallback = {
      code: parsed.searchParams.get("code") ?? undefined,
      state: parsed.searchParams.get("state") ?? undefined,
      error: parsed.searchParams.get("error") ?? undefined,
    };
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end("<!doctype html><html><body>OAuth callback received</body></html>");
  });
  await new Promise<void>((resolveListen) => callbackServer.listen(0, "127.0.0.1", resolveListen));
  const address = callbackServer.address();
  const port = typeof address === "object" && address ? address.port : 0;
  callbackUrl = `http://127.0.0.1:${port}/callback`;
});

test.afterAll(async () => {
  await heinote?.close();
  callbackServer?.close();
  if (directory) {
    const target = resolve(directory);
    expect(dirname(target)).toBe(resolve(tmpdir()));
    expect(basename(target)).toMatch(/^heinote-mcp-e2e-/);
    await rm(target, { recursive: true, force: true });
  }
});

test("AC-06: 浏览器完整走通 OAuth 2.1 授权（含未登录跳转、切换只读/读写、回调换票与 /mcp 工具调用）", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  // Seed user and a searchable page via REST
  const regUser = await page.request.post(`${heinote.url}/api/auth/register`, {
    data: { handle: "alice", displayName: "Alice", password },
  });
  expect(regUser.status()).toBe(201);
  const mintRes = await page.request.post(`${heinote.url}/api/tokens`, {
    data: { name: "Seeder", access: "write" },
  });
  expect(mintRes.status()).toBe(201);
  const { token: seedToken } = (await mintRes.json()) as { token: string };
  const seedPage = await page.request.post(`${heinote.url}/api/v1/pages`, {
    headers: { Authorization: `Bearer ${seedToken}` },
    data: { title: "MCP 联调指南", markdown: "包含关键词：银河列车。" },
  });
  expect(seedPage.status()).toBe(201);
  await page.request.post(`${heinote.url}/api/auth/logout`);
  await page.context().clearCookies();

  // Dynamic Client Registration
  const dcrRes = await page.request.post(`${heinote.url}/oauth/register`, {
    data: {
      client_name: "Claude",
      redirect_uris: [callbackUrl],
      token_endpoint_auth_method: "none",
    },
  });
  expect(dcrRes.status()).toBe(201);
  const client = (await dcrRes.json()) as { client_id: string };

  // 1) Unauthenticated browser hits /oauth/authorize -> login -> consent card -> switch to 只读 -> approve
  const verifier1 = randomBytes(32).toString("base64url");
  const challenge1 = createHash("sha256").update(verifier1).digest("base64url");
  const state1 = "state_read_" + randomBytes(4).toString("hex");
  lastCallback = null;

  await page.goto(`${heinote.url}/oauth/authorize?${new URLSearchParams({
    response_type: "code",
    client_id: client.client_id,
    redirect_uri: callbackUrl,
    code_challenge: challenge1,
    code_challenge_method: "S256",
    state: state1,
    scope: "mcp:read mcp:write",
    resource: `${heinote.url}/mcp`,
  }).toString()}`);

  await expect(page.getByRole("heading", { name: "登录", exact: true })).toBeVisible();
  await page.locator('input[name="handle"]').fill("alice");
  await page.locator('input[name="password"]').fill(password);
  await page.getByRole("button", { name: "登录", exact: true }).click();

  const card = page.getByRole("region", { name: "授权 Claude 连接小黑笔记" });
  await expect(card).toBeVisible();
  await expect(card).toContainText(new URL(callbackUrl).host);
  await expect(page.locator('input[name="oauth-access"][value="write"]')).toBeChecked();

  // Switch to read-only
  await card.getByText("只读", { exact: true }).click();
  await expect(page.locator('input[name="oauth-access"][value="read"]')).toBeChecked();

  await page.getByRole("button", { name: "批准连接", exact: true }).click();
  await page.waitForURL((url) => url.origin === new URL(callbackUrl).origin);
  await expect(page.locator("body")).toContainText("OAuth callback received");
  expect(lastCallback?.state).toBe(state1);
  expect(lastCallback?.code).toBeTruthy();

  const tokenRes1 = await page.request.post(`${heinote.url}/oauth/token`, {
    form: {
      grant_type: "authorization_code",
      code: lastCallback!.code!,
      redirect_uri: callbackUrl,
      client_id: client.client_id,
      code_verifier: verifier1,
      resource: `${heinote.url}/mcp`,
    },
  });
  expect(tokenRes1.status()).toBe(200);
  const tokens1 = (await tokenRes1.json()) as { access_token: string; scope: string };
  expect(tokens1.scope).toBe("mcp:read");

  // Call /mcp tools/list & search with read-only OAuth token
  const listRes1 = await page.request.post(`${heinote.url}/mcp`, {
    headers: { Authorization: `Bearer ${tokens1.access_token}` },
    data: { jsonrpc: "2.0", id: 1, method: "tools/list" },
  });
  expect(listRes1.status()).toBe(200);
  const listJson1 = await listRes1.json();
  expect(listJson1.result.tools).toHaveLength(8);

  const searchRes = await page.request.post(`${heinote.url}/mcp`, {
    headers: { Authorization: `Bearer ${tokens1.access_token}` },
    data: { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "search", arguments: { query: "银河列车" } } },
  });
  expect(searchRes.status()).toBe(200);
  const searchJson = await searchRes.json();
  const searchPayload = JSON.parse(searchJson.result.content[0].text as string);
  expect(searchPayload.total).toBe(1);
  expect(searchPayload.hits[0].title).toBe("MCP 联调指南");

  // 2) Already-logged-in browser hits /oauth/authorize -> directly sees consent -> approve write -> create_page
  const verifier2 = randomBytes(32).toString("base64url");
  const challenge2 = createHash("sha256").update(verifier2).digest("base64url");
  const state2 = "state_write_" + randomBytes(4).toString("hex");
  lastCallback = null;

  await page.goto(`${heinote.url}/oauth/authorize?${new URLSearchParams({
    response_type: "code",
    client_id: client.client_id,
    redirect_uri: callbackUrl,
    code_challenge: challenge2,
    code_challenge_method: "S256",
    state: state2,
    scope: "mcp:read mcp:write",
    resource: `${heinote.url}/mcp`,
  }).toString()}`);

  await expect(card).toBeVisible();
  await expect(page.locator('input[name="oauth-access"][value="write"]')).toBeChecked();
  await page.getByRole("button", { name: "批准连接", exact: true }).click();
  await page.waitForURL((url) => url.origin === new URL(callbackUrl).origin);
  expect(lastCallback?.state).toBe(state2);

  const tokenRes2 = await page.request.post(`${heinote.url}/oauth/token`, {
    form: {
      grant_type: "authorization_code",
      code: lastCallback!.code!,
      redirect_uri: callbackUrl,
      client_id: client.client_id,
      code_verifier: verifier2,
      resource: `${heinote.url}/mcp`,
    },
  });
  expect(tokenRes2.status()).toBe(200);
  const tokens2 = (await tokenRes2.json()) as { access_token: string; scope: string };
  expect(tokens2.scope).toBe("mcp:read mcp:write");

  const createRes = await page.request.post(`${heinote.url}/mcp`, {
    headers: { Authorization: `Bearer ${tokens2.access_token}` },
    data: {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "create_page", arguments: { title: "E2E 新建页面", markdown: "来自浏览器 OAuth 流程" } },
    },
  });
  expect(createRes.status()).toBe(200);
  const createJson = await createRes.json();
  expect(createJson.result.isError).not.toBe(true);
  const created = JSON.parse(createJson.result.content[0].text as string);
  expect(created.title).toBe("E2E 新建页面");

  expect(errors).toEqual([]);
});
