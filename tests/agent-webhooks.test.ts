import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { startServer } from "../server/index.ts";
import {
  classifyIpAddress,
  signWebhookPayload,
  validateWebhookUrl,
  verifyTargetHostBeforeSend,
} from "../server/webhooks.ts";
import { Browser, type Json, type Reply } from "./helpers/github.ts";
import { ensureCliBinary } from "./helpers/cli-bin.ts";

const execFileAsync = promisify(execFile);

type RunningServer = Awaited<ReturnType<typeof startServer>>;

interface ReceivedWebhook {
  path: string;
  headers: Record<string, string | string[] | undefined>;
  rawBody: string;
  json: Record<string, unknown>;
}

async function startReceiver(
  t: TestContext,
  handler?: (req: IncomingMessage, rawBody: string, res: ServerResponse) => void,
) {
  const received: ReceivedWebhook[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      let json: Record<string, unknown> = {};
      try { json = JSON.parse(rawBody) as Record<string, unknown>; } catch { /* ignore */ }
      received.push({ path: req.url ?? "/", headers: req.headers, rawBody, json });
      if (handler) {
        handler(req, rawBody, res);
      } else {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ received: true }));
      }
    });
  });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((r) => server.close(() => r()));
  });
  return { url: `http://127.0.0.1:${port}/hook`, baseUrl: `http://127.0.0.1:${port}`, received };
}

function expectStatus(reply: Reply, expected: number): Json {
  assert.equal(reply.status, expected, JSON.stringify(reply.body));
  return reply.body;
}

async function fixture(t: TestContext, opts: Parameters<typeof startServer>[0] = {}) {
  const directory = await mkdtemp(join(tmpdir(), "heinote-webhooks-"));
  const server: RunningServer = await startServer({
    dataDir: directory,
    port: 0,
    host: "127.0.0.1",
    serveStatic: false,
    webhooks: {
      allowPrivateNet: true,
      retryDelaysMs: [15, 25, 35],
      timeoutMs: 2000,
      ...(opts.webhooks ?? {}),
    },
    ...opts,
  });
  t.after(async () => {
    await server.close();
    const target = resolve(directory);
    assert.equal(dirname(target), resolve(tmpdir()));
    assert.ok(basename(target).startsWith("heinote-webhooks-"));
    await rm(target, { recursive: true, force: true });
  });
  return { server, browser: () => new Browser(() => server.url) };
}

const password = "Webhook-acceptance-2026!";

async function register(browser: Browser, handle: string, displayName = handle.toUpperCase()): Promise<Json> {
  expectStatus(await browser.request("/api/auth/register", {
    method: "POST", body: { handle, displayName, password },
  }), 201);
  return expectStatus(await browser.request("/api/session"), 200).user;
}

async function apiBearer(baseUrl: string, token: string, path: string, init: RequestInit = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...(init.headers ?? {}),
    },
  });
  const text = await response.text();
  return {
    status: response.status,
    body: text ? JSON.parse(text) : null,
  };
}

function verifySignature(received: ReceivedWebhook, webhookSecret: string): void {
  const ts = String(received.headers["x-heinote-timestamp"] ?? "");
  const sig = String(received.headers["x-heinote-signature"] ?? "");
  assert.ok(ts && /^\d+$/.test(ts), `missing valid timestamp header: ${ts}`);
  const expected = signWebhookPayload(webhookSecret, ts, received.rawBody);
  assert.equal(sig, expected, "HMAC-SHA256 signature mismatch");
}

test("ITEM-81 SSRF guard: classifies metadata, private, loopback, IPv4-mapped IPv6, and DNS rebinding", async () => {
  assert.equal(classifyIpAddress("169.254.169.254"), "forbidden");
  assert.equal(classifyIpAddress("0.0.0.0"), "forbidden");
  assert.equal(classifyIpAddress("fe80::1"), "forbidden");
  assert.equal(classifyIpAddress("::ffff:169.254.169.254"), "forbidden");
  assert.equal(classifyIpAddress("127.0.0.1"), "private");
  assert.equal(classifyIpAddress("10.0.0.5"), "private");
  assert.equal(classifyIpAddress("172.16.0.1"), "private");
  assert.equal(classifyIpAddress("192.168.1.10"), "private");
  assert.equal(classifyIpAddress("100.64.0.1"), "private");
  assert.equal(classifyIpAddress("::1"), "private");
  assert.equal(classifyIpAddress("::ffff:127.0.0.1"), "private");
  assert.equal(classifyIpAddress("93.184.216.34"), "public");

  // Default policy blocks private/loopback & metadata
  assert.throws(() => validateWebhookUrl("ftp://example.com/hook", { allowPrivateNet: false }), /http/);
  assert.throws(() => validateWebhookUrl("https://user:pass@example.com/hook", { allowPrivateNet: false }), /用户名/);
  assert.throws(() => validateWebhookUrl("http://169.254.169.254/latest/meta-data", { allowPrivateNet: false }), /元数据/);
  assert.throws(() => validateWebhookUrl("http://metadata.google.internal/", { allowPrivateNet: false }), /元数据/);
  assert.throws(() => validateWebhookUrl("http://127.0.0.1:9000/hook", { allowPrivateNet: false }), /私有网段|回环/);
  assert.throws(() => validateWebhookUrl("http://localhost:9000/hook", { allowPrivateNet: false }), /回环/);

  // allowPrivateNet allows localhost/private, but STILL forbids cloud metadata!
  assert.equal(validateWebhookUrl("http://127.0.0.1:9000/hook", { allowPrivateNet: true }), "http://127.0.0.1:9000/hook");
  assert.throws(() => validateWebhookUrl("http://169.254.169.254/latest/meta-data", { allowPrivateNet: true }), /元数据/);

  // allowedHosts allows explicit host/suffix
  assert.equal(
    validateWebhookUrl("http://agent.ts.net/hook", { allowPrivateNet: false, allowedHosts: [".ts.net"] }),
    "http://agent.ts.net/hook",
  );

  // DNS rebinding defense: hostname resolves to private or metadata IP at send time
  await assert.rejects(
    verifyTargetHostBeforeSend(
      "https://rebind.example.com/hook",
      { allowPrivateNet: false },
      async () => [{ address: "127.0.0.1", family: 4 }],
    ),
    /私有地址/,
  );
  await assert.rejects(
    verifyTargetHostBeforeSend(
      "https://rebind.example.com/hook",
      { allowPrivateNet: true },
      async () => [{ address: "169.254.169.254", family: 4 }],
    ),
    /禁止访问/,
  );
});

test("AC-01: auth request declares webhookUrl/events; approval grants one-time token + webhookSecret", async (t) => {
  const f = await fixture(t);
  const receiver = await startReceiver(t);
  const agent = f.browser();
  const alice = f.browser();
  await register(alice, "alice", "爱丽丝");

  // 1. Approved with webhook enabled
  const created = expectStatus(await agent.request("/api/v1/auth/requests", {
    method: "POST",
    body: {
      name: "Claude 助手",
      access: "write",
      webhookUrl: receiver.url,
      webhookEvents: ["chat.mention", "chat.message"],
    },
  }), 201);
  assert.equal(created.webhookUrl, receiver.url);
  assert.deepEqual(created.webhookEvents, ["chat.mention", "chat.message"]);

  const claimed = expectStatus(await alice.request(`/api/auth/requests/${created.id}/claim`, { method: "POST" }), 200);
  assert.equal(claimed.request.webhookUrl, receiver.url);
  assert.deepEqual(claimed.request.webhookEvents, ["chat.mention", "chat.message"]);

  expectStatus(await alice.request(`/api/auth/requests/${created.id}/approve`, {
    method: "POST",
    body: { webhookEnabled: true, webhookEvents: ["chat.mention"], webhookSharedTrigger: true },
  }), 200);

  const firstPoll = expectStatus(await agent.request(`/api/v1/auth/requests/${created.id}`), 200);
  assert.equal(firstPoll.status, "approved");
  assert.match(firstPoll.token, /^notes_/);
  assert.match(firstPoll.webhookSecret, /^whsec_/);

  // Second poll returns neither token nor webhookSecret
  const secondPoll = expectStatus(await agent.request(`/api/v1/auth/requests/${created.id}`), 200);
  assert.equal(secondPoll.status, "approved");
  assert.equal(secondPoll.token, undefined);
  assert.equal(secondPoll.webhookSecret, undefined);

  // Verify the minted token reflects approver's chosen events
  const whInfo = await apiBearer(f.server.url, firstPoll.token, "/api/v1/webhook");
  assert.equal(whInfo.status, 200);
  assert.equal(whInfo.body.configured, true);
  assert.deepEqual(whInfo.body.webhook.events, ["chat.mention"]);
  assert.equal(whInfo.body.webhook.enabled, true);

  // 2. Approver disables webhook on consent page -> no webhookSecret issued
  const created2 = expectStatus(await agent.request("/api/v1/auth/requests", {
    method: "POST",
    body: { name: "QuietBot", access: "read", webhookUrl: receiver.url },
  }), 201);
  expectStatus(await alice.request(`/api/auth/requests/${created2.id}/approve`, {
    method: "POST",
    body: { webhookEnabled: false },
  }), 200);
  const poll2 = expectStatus(await agent.request(`/api/v1/auth/requests/${created2.id}`), 200);
  assert.match(poll2.token, /^notes_/);
  assert.equal(poll2.webhookSecret, undefined);
  const whInfo2 = await apiBearer(f.server.url, poll2.token, "/api/v1/webhook");
  assert.equal(whInfo2.body.configured, false);
});

test("AC-02: Agent self-service /api/v1/webhook* (including read-only token, audit events, HMAC ping & CLI)", async (t) => {
  const f = await fixture(t);
  const receiver = await startReceiver(t);
  const alice = f.browser();
  await register(alice, "alice", "爱丽丝");

  // Create a READ-ONLY token to confirm read tokens can still self-manage their own webhook
  const minted = expectStatus(await alice.request("/api/tokens", {
    method: "POST",
    body: { name: "ReaderBot", access: "read" },
  }), 201);
  const token = String(minted.token);
  const tokenId = String(minted.id);

  // Browser session cannot call /api/v1/webhook
  expectStatus(await alice.request("/api/v1/webhook"), 403);

  // Initially unconfigured
  const initial = await apiBearer(f.server.url, token, "/api/v1/webhook");
  assert.equal(initial.status, 200);
  assert.equal(initial.body.configured, false);

  // PUT registers webhook and returns one-time webhookSecret
  const putRes = await apiBearer(f.server.url, token, "/api/v1/webhook", {
    method: "PUT",
    body: JSON.stringify({ url: receiver.url, events: ["chat.mention"] }),
  });
  assert.equal(putRes.status, 200);
  assert.match(putRes.body.webhookSecret, /^whsec_/);
  const secret1 = String(putRes.body.webhookSecret);

  // GET never echoes secret
  const getRes = await apiBearer(f.server.url, token, "/api/v1/webhook");
  assert.equal(getRes.status, 200);
  assert.equal(getRes.body.webhookSecret, undefined);
  assert.equal(getRes.body.webhook.url, receiver.url);
  assert.equal(getRes.body.webhook.hasSecret, true);

  // POST /test sends real signed ping
  const pingRes = await apiBearer(f.server.url, token, "/api/v1/webhook/test", { method: "POST" });
  assert.equal(pingRes.status, 200);
  assert.equal(pingRes.body.ok, true);
  assert.equal(pingRes.body.httpStatus, 200);
  assert.equal(receiver.received.length, 1);
  assert.equal(receiver.received[0].headers["x-heinote-event"], "ping");
  assert.equal(receiver.received[0].headers["x-heinote-token-id"], tokenId);
  verifySignature(receiver.received[0], secret1);

  // Rotate secret -> new secret signs subsequent ping
  const rotRes = await apiBearer(f.server.url, token, "/api/v1/webhook", {
    method: "PUT",
    body: JSON.stringify({ url: receiver.url, rotateSecret: true }),
  });
  assert.equal(rotRes.status, 200);
  assert.match(rotRes.body.webhookSecret, /^whsec_/);
  assert.notEqual(rotRes.body.webhookSecret, secret1);
  const secret2 = String(rotRes.body.webhookSecret);

  const pingRes2 = await apiBearer(f.server.url, token, "/api/v1/webhook/test", { method: "POST" });
  assert.equal(pingRes2.body.ok, true);
  verifySignature(receiver.received[1], secret2);

  // Deliveries list shows both pings
  const dlvRes = await apiBearer(f.server.url, token, "/api/v1/webhook/deliveries?limit=10");
  assert.equal(dlvRes.status, 200);
  assert.equal(dlvRes.body.deliveries.length, 2);
  assert.equal(dlvRes.body.deliveries[0].status, "delivered");

  // Audit trail in token_events recorded self-service webhook updates
  const activity = expectStatus(await alice.request(`/api/tokens/${tokenId}/activity`), 200);
  assert.ok(activity.some((ev: Json) => ev.action === "webhook_update"));

  // Exercise real Go `heinote` CLI subcommands
  const cliBin = ensureCliBinary();
  const cliEnv = { ...process.env, HEINOTE_URL: f.server.url, HEINOTE_TOKEN: token, HEINOTE_AUTO_UPDATE: "0" };
  const cliGet = await execFileAsync(cliBin, ["webhook"], { env: cliEnv });
  assert.equal(JSON.parse(cliGet.stdout).configured, true);

  const cliTest = await execFileAsync(cliBin, ["webhook-test"], { env: cliEnv });
  assert.equal(JSON.parse(cliTest.stdout).ok, true);

  const cliLogs = await execFileAsync(cliBin, ["webhook-deliveries", "--limit", "5"], { env: cliEnv });
  assert.equal(JSON.parse(cliLogs.stdout).deliveries.length, 3);

  const cliDel = await execFileAsync(cliBin, ["webhook-delete"], { env: cliEnv });
  assert.equal(JSON.parse(cliDel.stdout).configured, false);

  const afterDel = await apiBearer(f.server.url, token, "/api/v1/webhook/deliveries");
  assert.equal(afterDel.body.deliveries.length, 0);
});

test("AC-04 & AC-05: personal & shared-space @Agent mention/reply, dedupe, anti-self-loop, sharedTrigger guard, public isolation & permission revocation", async (t) => {
  const f = await fixture(t);
  const receiver = await startReceiver(t);
  const alice = f.browser();
  const bob = f.browser();
  const outsider = f.browser();
  await register(alice, "alice", "爱丽丝");
  const bobUser = await register(bob, "bob", "鲍勃");
  await register(outsider, "outsider", "路人甲");

  // Mint Alice's Agent token with both chat.mention and chat.message subscribed
  const minted = expectStatus(await alice.request("/api/tokens", {
    method: "POST",
    body: {
      name: "研发助手",
      access: "write",
      avatarPreset: "claude",
      webhookUrl: receiver.url,
      webhookEvents: ["chat.mention", "chat.message"],
      webhookSharedTrigger: true,
    },
  }), 201);
  const tokenId = String(minted.id);
  const token = String(minted.token);
  const whSecret = String(minted.webhookSecret);

  // Create personal page
  const personalPage = expectStatus(await alice.request("/api/v1/pages", {
    method: "POST",
    body: { title: "Q4 规划", markdown: "个人规划内容" },
  }), 201);

  // List messages includes mentionable agents
  const listBefore = expectStatus(await alice.request(`/api/v1/pages/${personalPage.id}/messages`), 200);
  assert.equal(listBefore.agents.length, 1);
  assert.equal(listBefore.agents[0].tokenId, tokenId);

  // 1. Mentioning Agent when subscribed to BOTH chat.mention and chat.message -> deduped to 1 chat.mention
  const m1 = expectStatus(await alice.request(`/api/v1/pages/${personalPage.id}/messages`, {
    method: "POST",
    body: { body: `请 @[agent:${tokenId}:研发助手] 整理一下这段` },
  }), 201);
  assert.equal(m1.plainText, "请 @研发助手 整理一下这段");
  assert.equal(m1.resolvedAgents[tokenId].name, "研发助手");

  await f.server.webhooks.waitForIdle();
  assert.equal(receiver.received.length, 1);
  const firstHook = receiver.received[0];
  assert.equal(firstHook.headers["x-heinote-event"], "chat.mention");
  verifySignature(firstHook, whSecret);
  assert.equal(firstHook.json.event, "chat.mention");
  const d1 = firstHook.json.data as Record<string, unknown>;
  assert.equal(d1.trigger, "mention");
  assert.equal(d1.scope, "personal");
  assert.equal((d1.page as Record<string, unknown>).id, personalPage.id);
  assert.equal((d1.contextHints as Record<string, unknown>).messagesEndpoint, `/api/v1/pages/${personalPage.id}/messages?around=${m1.id}`);

  // 2. Plain message triggers chat.message
  expectStatus(await alice.request(`/api/v1/pages/${personalPage.id}/messages`, {
    method: "POST",
    body: { body: "补充一条普通讨论" },
  }), 201);
  await f.server.webhooks.waitForIdle();
  assert.equal(receiver.received.length, 2);
  assert.equal(receiver.received[1].headers["x-heinote-event"], "chat.message");
  assert.equal((receiver.received[1].json.data as Record<string, unknown>).trigger, "message");

  // 3. Anti-self-loop: Agent itself sends a message mentioning itself -> ZERO webhooks
  const agentMsg = await apiBearer(f.server.url, token, `/api/v1/pages/${personalPage.id}/messages`, {
    method: "POST",
    body: JSON.stringify({ body: `已收到 @[agent:${tokenId}:研发助手]` }),
  });
  assert.equal(agentMsg.status, 201);
  await f.server.webhooks.waitForIdle();
  assert.equal(receiver.received.length, 2);

  // 4. Human replies to Agent's message -> triggers chat.mention with trigger="reply"
  expectStatus(await alice.request(`/api/v1/pages/${personalPage.id}/messages`, {
    method: "POST",
    body: { body: "再加一列优先级", replyToId: agentMsg.body.id },
  }), 201);
  await f.server.webhooks.waitForIdle();
  assert.equal(receiver.received.length, 3);
  assert.equal(receiver.received[2].headers["x-heinote-event"], "chat.mention");
  assert.equal((receiver.received[2].json.data as Record<string, unknown>).trigger, "reply");

  // 5. Public share external visitor cannot see agents, agent mentions stripped, zero webhooks
  const share = expectStatus(await alice.request("/api/shares", {
    method: "POST",
    body: { pageId: personalPage.id, chatMode: "open" },
  }), 201);
  const shareToken = String(share.url).replace(/^\/s\//, "");
  const pubList = expectStatus(await outsider.request(`/api/public/${shareToken}/messages`), 200);
  assert.equal(pubList.agents, undefined);
  const pubPost = expectStatus(await outsider.request(`/api/public/${shareToken}/messages`, {
    method: "POST",
    body: { body: `外部访客尝试 @[agent:${tokenId}:研发助手]` },
  }), 201);
  assert.ok(!String(pubPost.body).includes("@[agent:"), "agent mention syntax must be stripped from public visitor posts");
  await f.server.webhooks.waitForIdle();
  assert.equal(receiver.received.length, 3);

  // 6. Shared space: Bob can see and @ Alice's Agent when sharedTrigger=true
  const space = expectStatus(await alice.request("/api/spaces", {
    method: "POST",
    body: { name: "研发协作" },
  }), 201);
  const spaceId = String(space.spaceId ?? space.id);
  expectStatus(await alice.request(`/api/spaces/${spaceId}/invitations`, {
    method: "POST",
    body: { handle: "bob", role: "editor" },
  }), 200);
  const bobInvs = expectStatus(await bob.request("/api/invitations"), 200) as Json[];
  assert.ok(bobInvs.length >= 1);
  expectStatus(await bob.request(`/api/invitations/${bobInvs[0].id}`, { method: "POST", body: { accept: true } }), 200);
  const sharedPage = expectStatus(await alice.request("/api/v1/pages", {
    method: "POST",
    body: { title: "周会纪要", spaceId },
  }), 201);

  // Switch token to chat.mention only to keep assertions crisp
  expectStatus(await alice.request(`/api/tokens/${tokenId}`, {
    method: "PATCH",
    body: { webhookEvents: ["chat.mention"] },
  }), 200);

  const bobList = expectStatus(await bob.request(`/api/v1/pages/${sharedPage.id}/messages`), 200);
  assert.equal(bobList.agents.length, 1);
  assert.equal(bobList.agents[0].isOwn, false);

  expectStatus(await bob.request(`/api/v1/pages/${sharedPage.id}/messages`, {
    method: "POST",
    body: { body: `请 @[agent:${tokenId}:研发助手] 总结会议` },
  }), 201);
  await f.server.webhooks.waitForIdle();
  assert.equal(receiver.received.length, 4);
  assert.equal((receiver.received[3].json.data as Record<string, unknown>).scope, spaceId);

  // 7. Turn off sharedTrigger -> hidden from Bob & manual @[agent:...] triggers ZERO webhooks
  expectStatus(await alice.request(`/api/tokens/${tokenId}`, {
    method: "PATCH",
    body: { webhookSharedTrigger: false },
  }), 200);
  const bobListAfter = expectStatus(await bob.request(`/api/v1/pages/${sharedPage.id}/messages`), 200);
  assert.equal(bobListAfter.agents.length, 0);

  expectStatus(await bob.request(`/api/v1/pages/${sharedPage.id}/messages`, {
    method: "POST",
    body: { body: `手工强行 @[agent:${tokenId}:研发助手]` },
  }), 201);
  await f.server.webhooks.waitForIdle();
  assert.equal(receiver.received.length, 4);

  // 8. Create Bob's token, then remove Bob from space -> Bob's token stops receiving
  const bobToken = expectStatus(await bob.request("/api/tokens", {
    method: "POST",
    body: { name: "BobBot", access: "write", webhookUrl: receiver.url, webhookEvents: ["chat.mention"] },
  }), 201);
  expectStatus(await alice.request(`/api/spaces/${spaceId}/members/${bobUser.id}`, { method: "DELETE" }), 200);
  expectStatus(await alice.request(`/api/v1/pages/${sharedPage.id}/messages`, {
    method: "POST",
    body: { body: `尝试呼叫已离场成员的 @[agent:${bobToken.id}:BobBot]` },
  }), 201);
  await f.server.webhooks.waitForIdle();
  assert.equal(receiver.received.length, 4);

  // 9. Revoking token deletes deliveries and prevents further triggers
  expectStatus(await alice.request(`/api/tokens/${tokenId}`, { method: "DELETE" }), 200);
  expectStatus(await alice.request(`/api/v1/pages/${personalPage.id}/messages`, {
    method: "POST",
    body: { body: `呼叫已撤销 @[agent:${tokenId}:研发助手]` },
  }), 201);
  await f.server.webhooks.waitForIdle();
  assert.equal(receiver.received.length, 4);
});

test("AC-06: retries with stable deliveryId, no retry on 410, rejects 302 redirect, auto-pauses on consecutive failures, and recovers on re-enable/retry", async (t) => {
  let mode: "flaky" | "gone" | "redirect" | "fail" | "ok" = "flaky";
  let flakyCount = 0;

  const receiver = await startReceiver(t, (_req, _body, res) => {
    if (mode === "flaky") {
      flakyCount += 1;
      if (flakyCount <= 2) {
        res.writeHead(500);
        res.end("temporary outage");
        return;
      }
      res.writeHead(200);
      res.end("recovered");
      return;
    }
    if (mode === "gone") {
      res.writeHead(410);
      res.end("endpoint removed");
      return;
    }
    if (mode === "redirect") {
      res.writeHead(302, { Location: "http://127.0.0.1:1/evil" });
      res.end();
      return;
    }
    if (mode === "fail") {
      res.writeHead(502);
      res.end("bad gateway");
      return;
    }
    res.writeHead(200);
    res.end("ok");
  });

  const f = await fixture(t, {
    webhooks: {
      allowPrivateNet: true,
      retryDelaysMs: [10, 15],
      maxConsecutiveFailures: 3,
      timeoutMs: 2000,
    },
  });
  const alice = f.browser();
  await register(alice, "alice", "爱丽丝");
  const page = expectStatus(await alice.request("/api/v1/pages", {
    method: "POST",
    body: { title: "可靠性测试" },
  }), 201);
  const minted = expectStatus(await alice.request("/api/tokens", {
    method: "POST",
    body: { name: "OpsBot", access: "write", webhookUrl: receiver.url, webhookEvents: ["chat.mention"] },
  }), 201);
  const tokenId = String(minted.id);

  // 1. Flaky: 500 -> 500 -> 200 on 3rd attempt, same deliveryId across attempts
  mode = "flaky";
  expectStatus(await alice.request(`/api/v1/pages/${page.id}/messages`, {
    method: "POST",
    body: { body: `@[agent:${tokenId}:OpsBot] 第一次测试` },
  }), 201);
  await f.server.webhooks.waitForIdle();
  assert.equal(receiver.received.length, 3);
  const dlvId = receiver.received[0].headers["x-heinote-delivery"];
  assert.equal(receiver.received[1].headers["x-heinote-delivery"], dlvId);
  assert.equal(receiver.received[2].headers["x-heinote-delivery"], dlvId);

  const logsAfterFlaky = expectStatus(await alice.request(`/api/tokens/${tokenId}/webhook/deliveries`), 200).deliveries;
  assert.equal(logsAfterFlaky[0].status, "delivered");
  assert.equal(logsAfterFlaky[0].attempts, 3);

  // 2. 410 Gone stops immediately without retries (failCount = 1)
  mode = "gone";
  const countBeforeGone = receiver.received.length;
  expectStatus(await alice.request(`/api/v1/pages/${page.id}/messages`, {
    method: "POST",
    body: { body: `@[agent:${tokenId}:OpsBot] 410 测试` },
  }), 201);
  await f.server.webhooks.waitForIdle();
  assert.equal(receiver.received.length - countBeforeGone, 1, "410 must not retry");

  // 3. 302 redirect is refused (failCount = 2)
  mode = "redirect";
  expectStatus(await alice.request(`/api/v1/pages/${page.id}/messages`, {
    method: "POST",
    body: { body: `@[agent:${tokenId}:OpsBot] 重定向测试` },
  }), 201);
  await f.server.webhooks.waitForIdle();
  const logsAfterRedirect = expectStatus(await alice.request(`/api/tokens/${tokenId}/webhook/deliveries`), 200).deliveries;
  assert.equal(logsAfterRedirect[0].status, "failed");
  assert.match(logsAfterRedirect[0].errorMessage, /重定向/);

  // 4. Third terminal failure triggers auto-pause (maxConsecutiveFailures = 3)
  mode = "fail";
  expectStatus(await alice.request(`/api/v1/pages/${page.id}/messages`, {
    method: "POST",
    body: { body: `@[agent:${tokenId}:OpsBot] 触发熔断` },
  }), 201);
  await f.server.webhooks.waitForIdle();
  const tokensAfterPause = expectStatus(await alice.request("/api/tokens"), 200);
  const pausedToken = tokensAfterPause.find((item: Json) => item.id === tokenId);
  assert.equal(pausedToken.webhook.enabled, false);
  assert.match(pausedToken.webhook.pausedReason, /自动暂停/);
  const failedDeliveryId = expectStatus(await alice.request(`/api/tokens/${tokenId}/webhook/deliveries`), 200).deliveries[0].id;

  // 5. While paused, new mentions do not fire
  mode = "ok";
  const countWhilePaused = receiver.received.length;
  expectStatus(await alice.request(`/api/v1/pages/${page.id}/messages`, {
    method: "POST",
    body: { body: `@[agent:${tokenId}:OpsBot] 熔断期间不该发` },
  }), 201);
  await f.server.webhooks.waitForIdle();
  assert.equal(receiver.received.length, countWhilePaused);

  // 6. Re-enable + manually retry failed delivery -> succeeds and clears failCount
  expectStatus(await alice.request(`/api/tokens/${tokenId}`, {
    method: "PATCH",
    body: { webhookEnabled: true },
  }), 200);
  expectStatus(await alice.request(`/api/tokens/${tokenId}/webhook/deliveries/${failedDeliveryId}/retry`, {
    method: "POST",
  }), 200);
  await f.server.webhooks.waitForIdle();
  assert.equal(receiver.received.length, countWhilePaused + 1);
  const retriedLog = expectStatus(await alice.request(`/api/tokens/${tokenId}/webhook/deliveries`), 200)
    .deliveries.find((d: Json) => d.id === failedDeliveryId);
  assert.equal(retriedLog.status, "delivered");
});

test("Local/private webhook site setting toggles live without restart and persists across reboot", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "heinote-webhooks-policy-"));
  let server: RunningServer | undefined = await startServer({
    dataDir: directory,
    port: 0,
    host: "127.0.0.1",
    serveStatic: false,
    webhooks: { allowPrivateNet: false, timeoutMs: 2000 },
  });
  t.after(async () => {
    await server?.close();
    await rm(directory, { recursive: true, force: true });
  });

  const receiver = await startReceiver(t);
  const adminBrowser = new Browser(() => server!.url);
  await register(adminBrowser, "wh_admin", "Admin");

  const created = expectStatus(await adminBrowser.request("/api/tokens", {
    method: "POST",
    body: { name: "LocalBot", access: "write" },
  }), 201);
  const token = String(created.token);

  // 1. Default blocks localhost / 127.0.0.1.
  const initialSettings = expectStatus(await adminBrowser.request("/api/admin/settings"), 200);
  assert.equal(initialSettings.webhookAllowPrivateNet, false);
  const blocked = await apiBearer(server.url, token, "/api/v1/webhook", {
    method: "PUT",
    body: JSON.stringify({ url: receiver.url, events: ["chat.mention"] }),
  });
  assert.equal(blocked.status, 400);
  assert.equal(blocked.body.code, "webhook_ssrf_blocked");

  // 2. Enabling via PATCH /api/admin/settings takes effect immediately without restart.
  const updated = expectStatus(await adminBrowser.request("/api/admin/settings", {
    method: "PATCH",
    body: { webhookAllowPrivateNet: true },
  }), 200);
  assert.equal(updated.webhookAllowPrivateNet, true);

  const allowed = await apiBearer(server.url, token, "/api/v1/webhook", {
    method: "PUT",
    body: JSON.stringify({ url: receiver.url, events: ["chat.mention"] }),
  });
  assert.equal(allowed.status, 200);

  const ping = await apiBearer(server.url, token, "/api/v1/webhook/test", { method: "POST" });
  assert.equal(ping.status, 200);
  assert.equal(ping.body.ok, true);
  assert.equal(receiver.received.length, 1);

  // Cloud metadata remains strictly blocked even when webhookAllowPrivateNet=true.
  const metadataBlocked = await apiBearer(server.url, token, "/api/v1/webhook", {
    method: "PUT",
    body: JSON.stringify({ url: "http://169.254.169.254/latest/meta-data" }),
  });
  assert.equal(metadataBlocked.status, 400);
  assert.equal(metadataBlocked.body.code, "webhook_ssrf_blocked");

  // Audit log records the change.
  const logs = expectStatus(await adminBrowser.request("/api/admin/audit-logs?action=site."), 200);
  assert.ok(logs.some((entry: Json) => entry.action === "site.webhook_policy"));

  // 3. Restart persists the setting.
  await server.close();
  server = await startServer({
    dataDir: directory,
    port: 0,
    host: "127.0.0.1",
    serveStatic: false,
    webhooks: { allowPrivateNet: false, timeoutMs: 2000 },
  });
  const afterReboot = await apiBearer(server.url, token, "/api/v1/webhook/test", { method: "POST" });
  assert.equal(afterReboot.status, 200);
  assert.equal(afterReboot.body.ok, true);
});

test("SSE GET /api/v1/events streams real-time chat events without webhook URL, enforces scope/anti-loop, replays Last-Event-ID, and drops on revoke", async (t) => {
  const f = await fixture(t, { webhooks: { sseHeartbeatMs: 60_000 } });
  const alice = f.browser();
  const bob = f.browser();
  await register(alice, "sse_alice", "Alice");
  await register(bob, "sse_bob", "Bob");

  const tokenResp = expectStatus(await alice.request("/api/tokens", {
    method: "POST",
    body: { name: "LocalClaude", access: "write" },
  }), 201);
  const token = String(tokenResp.token);
  const tokenId = String(tokenResp.id);

  // Create Alice's personal page and Bob's private personal page.
  const alicePage = expectStatus(await alice.request("/api/v1/pages", {
    method: "POST",
    body: { title: "SSE 讨论页", text: "测试正文" },
  }), 201);
  const bobPage = expectStatus(await bob.request("/api/v1/pages", {
    method: "POST",
    body: { title: "Bob 私有页", text: "不应对 Alice 令牌可见" },
  }), 201);

  // Open live SSE connection without configuring any webhook URL!
  const abort1 = new AbortController();
  t.after(() => abort1.abort());
  const sseRes = await fetch(`${f.server.url}/api/v1/events?events=chat.mention`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "text/event-stream" },
    signal: abort1.signal,
  });
  assert.equal(sseRes.status, 200);
  assert.match(sseRes.headers.get("content-type") ?? "", /text\/event-stream/);
  const reader = sseRes.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  const nextFrame = async (timeoutMs = 3000): Promise<{ id: string; event: string; data: Json }> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const sep = buffer.indexOf("\n\n");
      if (sep !== -1) {
        const block = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        let idVal = "";
        let eventVal = "";
        const dataLines: string[] = [];
        for (const line of block.split("\n")) {
          if (line.startsWith(":")) continue;
          if (line.startsWith("id:")) idVal = line.slice(3).trim();
          else if (line.startsWith("event:")) eventVal = line.slice(6).trim();
          else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
        }
        if (dataLines.length > 0) {
          return { id: idVal, event: eventVal, data: JSON.parse(dataLines.join("\n")) };
        }
        continue;
      }
      const chunk = await Promise.race([
        reader.read(),
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error("SSE frame timeout")), Math.max(50, deadline - Date.now()))),
      ]);
      if (chunk.done) throw new Error("SSE stream ended unexpectedly");
      buffer += decoder.decode(chunk.value, { stream: true });
    }
    throw new Error("SSE frame timeout");
  };

  // 1. Initial ready frame
  const ready = await nextFrame();
  assert.equal(ready.event, "ready");
  assert.equal(ready.data.agent.tokenId, tokenId);

  // 2. Bob's private page message + token's own message must NOT trigger SSE.
  expectStatus(await bob.request(`/api/v1/pages/${bobPage.id}/messages`, {
    method: "POST",
    body: { body: `@[agent:${tokenId}:LocalClaude] 不应越权推送` },
  }), 201);
  const selfMsg = await apiBearer(f.server.url, token, `/api/v1/pages/${alicePage.id}/messages`, {
    method: "POST",
    body: JSON.stringify({ body: `@[agent:${tokenId}:LocalClaude] 自己发的绝不回推` }),
  });
  assert.equal(selfMsg.status, 201);

  // 3. Alice mentions the agent -> delivered immediately over SSE!
  expectStatus(await alice.request(`/api/v1/pages/${alicePage.id}/messages`, {
    method: "POST",
    body: { body: `@[agent:${tokenId}:LocalClaude] 第一条实时通知` },
  }), 201);
  const firstEvt = await nextFrame();
  assert.equal(firstEvt.event, "chat.mention");
  assert.ok(Number(firstEvt.id) > 0);
  assert.equal(firstEvt.data.data.page.id, alicePage.id);
  assert.match(firstEvt.data.data.message.body, /第一条实时通知/);

  // 4. Send a second mention while connected so it enters history, then test Last-Event-ID replay with once=1.
  expectStatus(await alice.request(`/api/v1/pages/${alicePage.id}/messages`, {
    method: "POST",
    body: { body: `@[agent:${tokenId}:LocalClaude] 第二条补发通知` },
  }), 201);
  const secondEvt = await nextFrame();
  assert.equal(secondEvt.event, "chat.mention");
  assert.ok(Number(secondEvt.id) > Number(firstEvt.id));

  const replayRes = await fetch(`${f.server.url}/api/v1/events?events=chat.mention&once=1`, {
    headers: {
      Authorization: `Bearer ${token}`,
      "Last-Event-ID": firstEvt.id,
    },
  });
  assert.equal(replayRes.status, 200);
  const replayText = await replayRes.text();
  assert.match(replayText, /第二条补发通知/);
  assert.doesNotMatch(replayText, /第一条实时通知/);

  // 5. Revoking the token closes active SSE streams immediately.
  expectStatus(await alice.request(`/api/tokens/${tokenId}`, { method: "DELETE" }), 200);
  const endChunk = await Promise.race([
    reader.read(),
    new Promise<{ done: boolean }>((r) => setTimeout(() => r({ done: false }), 2000)),
  ]);
  assert.equal(endChunk.done, true, "revoking token should close SSE stream");
});

test("Real heinote CLI binary: listen --once and Claude Code MCP stdio channel work end-to-end", async (t) => {
  const cliBin = ensureCliBinary();
  const f = await fixture(t, { webhooks: { sseHeartbeatMs: 60_000 } });
  const alice = f.browser();
  await register(alice, "cli_evt_alice", "Alice");

  const tokenResp = expectStatus(await alice.request("/api/tokens", {
    method: "POST",
    body: { name: "ClaudeLocal", access: "write" },
  }), 201);
  const token = String(tokenResp.token);
  const tokenId = String(tokenResp.id);

  const page = expectStatus(await alice.request("/api/v1/pages", {
    method: "POST",
    body: { title: "CLI 实时通道测试页", text: "页面正文内容" },
  }), 201);

  const env = {
    ...process.env,
    HEINOTE_URL: f.server.url,
    HEINOTE_TOKEN: token,
    HEINOTE_AUTO_UPDATE: "0",
  };

  // 1. Test `heinote listen --once`
  const listenChild = spawn(cliBin, ["listen", "--once"], { env, stdio: ["ignore", "pipe", "pipe"] });
  let listenOut = "";
  listenChild.stdout.on("data", (d: Buffer) => { listenOut += d.toString("utf8"); });
  await new Promise<void>((resolveReady, rejectReady) => {
    const timer = setTimeout(() => rejectReady(new Error("listen ready timeout")), 4000);
    listenChild.stderr.on("data", (d: Buffer) => {
      if (d.toString("utf8").includes("已连接")) {
        clearTimeout(timer);
        resolveReady();
      }
    });
  });

  expectStatus(await alice.request(`/api/v1/pages/${page.id}/messages`, {
    method: "POST",
    body: { body: `@[agent:${tokenId}:ClaudeLocal] 触发 listen` },
  }), 201);

  const listenExit = await new Promise<number | null>((r) => listenChild.on("close", r));
  assert.equal(listenExit, 0);
  const listened = JSON.parse(listenOut.trim());
  assert.equal(listened.event, "chat.mention");
  assert.match(listened.data.message.body, /触发 listen/);

  // 2. Test `heinote channel` (Claude Code MCP stdio Channel)
  const chanChild = spawn(cliBin, ["channel"], { env, stdio: ["pipe", "pipe", "pipe"] });
  t.after(() => { try { chanChild.kill(); } catch { /* ignore */ } });

  let chanBuf = "";
  const waiters: Array<(line: string) => void> = [];
  chanChild.stdout.on("data", (d: Buffer) => {
    chanBuf += d.toString("utf8");
    let nl = chanBuf.indexOf("\n");
    while (nl !== -1) {
      const line = chanBuf.slice(0, nl).trim();
      chanBuf = chanBuf.slice(nl + 1);
      if (line && waiters.length > 0) waiters.shift()!(line);
      nl = chanBuf.indexOf("\n");
    }
  });
  const readRpc = (timeoutMs = 4000): Promise<Json> => new Promise((resolveRpc, rejectRpc) => {
    const timer = setTimeout(() => rejectRpc(new Error("channel stdout timeout")), timeoutMs);
    const deliver = (line: string) => {
      clearTimeout(timer);
      resolveRpc(JSON.parse(line));
    };
    const nl = chanBuf.indexOf("\n");
    if (nl !== -1) {
      const line = chanBuf.slice(0, nl).trim();
      chanBuf = chanBuf.slice(nl + 1);
      if (line) { deliver(line); return; }
    }
    waiters.push(deliver);
  });

  // Wait until channel's SSE connection is established (logged on stderr)
  await new Promise<void>((resolveReady, rejectReady) => {
    const timer = setTimeout(() => rejectReady(new Error("channel sse connect timeout")), 4000);
    chanChild.stderr.on("data", (d: Buffer) => {
      if (d.toString("utf8").includes("connected to")) {
        clearTimeout(timer);
        resolveReady();
      }
    });
  });

  // MCP initialize handshake
  chanChild.stdin.write(JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-03-26" },
  }) + "\n");
  const initRes = await readRpc();
  assert.ok(initRes.result?.capabilities?.experimental?.["claude/channel"]);

  // Send chat mention -> channel emits notifications/claude/channel
  const mentionMsg = expectStatus(await alice.request(`/api/v1/pages/${page.id}/messages`, {
    method: "POST",
    body: { body: `@[agent:${tokenId}:ClaudeLocal] 请通过 channel 回复我` },
  }), 201);
  const notif = await readRpc();
  assert.equal(notif.method, "notifications/claude/channel");
  assert.equal(notif.params.meta.page_id, page.id);
  assert.equal(notif.params.meta.message_id, mentionMsg.id);
  assert.match(notif.params.content, /请通过 channel 回复我/);

  // Call reply_page_chat via MCP stdio and verify message persisted in page chat
  chanChild.stdin.write(JSON.stringify({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: {
      name: "reply_page_chat",
      arguments: {
        page_id: page.id,
        body: "已通过 Claude Code channel 收到并回复！",
        reply_to_id: mentionMsg.id,
      },
    },
  }) + "\n");
  const toolRes = await readRpc();
  assert.equal(toolRes.id, 2);
  assert.ok(!toolRes.result?.isError, JSON.stringify(toolRes));

  const messages = expectStatus(await alice.request(`/api/v1/pages/${page.id}/messages`), 200).messages;
  assert.ok(messages.some((m: Json) => m.body === "已通过 Claude Code channel 收到并回复！" && m.replyTo?.id === mentionMsg.id));

  chanChild.stdin.end();
  const chanExit = await new Promise<number | null>((r) => chanChild.on("close", r));
  assert.equal(chanExit, 0);
});
