import { test as base, expect, type Page } from "@playwright/test";
import { createHmac } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { startServer } from "./helpers/go-server.ts";

function signWebhookPayload(secret: string, ts: number | string, rawBody: string): string {
  return `sha256=${createHmac("sha256", secret).update(`${ts}.${rawBody}`).digest("hex")}`;
}

type App = Awaited<ReturnType<typeof startServer>>;
const password = "Webhook-browser-2026!";

interface CapturedHook {
  headers: Record<string, string | string[] | undefined>;
  rawBody: string;
  json: Record<string, unknown>;
}

const test = base.extend<{ app: App }>({
  app: async ({}, use) => {
    const directory = await mkdtemp(join(tmpdir(), "notes-item81-webhook-browser-"));
    let server: App | undefined;
    try {
      server = await startServer({
        dataDir: directory,
        port: 0,
        host: "127.0.0.1",
        github: null,
        dev: process.env.HEINOTE_TEST_DEV === "1",
        webhooks: {
          allowPrivateNet: true,
          retryDelaysMs: [20, 40],
          timeoutMs: 3000,
        },
      });
      await use(server);
    } finally {
      await server?.close();
      const target = resolve(directory);
      expect(dirname(target)).toBe(resolve(tmpdir()));
      expect(basename(target)).toMatch(/^notes-item81-webhook-browser-/);
      await rm(target, { recursive: true, force: true });
    }
  },
});

async function register(page: Page, app: App, handle: string, displayName = handle) {
  await page.goto(app.url);
  await page.getByRole("button", { name: "创建账号", exact: true }).click();
  await page.locator('input[name="handle"]').fill(handle);
  await page.locator('input[name="displayName"]').fill(displayName);
  await page.locator('input[name="password"]').fill(password);
  await page.getByRole("button", { name: "注册", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "切换空间", exact: true })
      .or(page.getByRole("navigation", { name: "移动端命令坞", exact: true })),
  ).toBeVisible();
}

async function openAgentTokens(page: Page) {
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "账号设置", exact: true });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("tab", { name: "Agent 令牌", exact: true })
    .or(dialog.getByRole("button", { name: "Agent 令牌", exact: true }))
    .click();
  return dialog;
}

test("ITEM-81 E2E: auth-request webhook consent -> settings ping/logs/rotate -> chat @Agent wakeup & agent reply -> mobile responsive check", async ({ page, app }) => {
  const errors: string[] = [];
  page.on("pageerror", (err) => errors.push(err.message));

  const received: CapturedHook[] = [];
  const hookServer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      received.push({ headers: req.headers, rawBody, json: JSON.parse(rawBody) });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise<void>((r) => hookServer.listen(0, "127.0.0.1", r));
  const hookPort = (hookServer.address() as { port: number }).port;
  const hookUrl = `http://127.0.0.1:${hookPort}/agent-hook`;

  try {
    await register(page, app, "owner_wh", "小黑主人");

    // 1. Agent requests token with webhookUrl; human approves via standalone consent page
    const reqRes = await page.request.post(`${app.url}/api/v1/auth/requests`, {
      data: {
        name: "Claude 研发助手",
        access: "write",
        webhookUrl: hookUrl,
        webhookEvents: ["chat.mention"],
      },
    });
    expect(reqRes.status()).toBe(201);
    const reqBody = await reqRes.json();

    await page.goto(reqBody.verificationUrl);
    await expect(page.getByText("同时启用 Webhook 主动通知")).toBeVisible();
    await expect(page.getByText(hookUrl)).toBeVisible();
    await page.getByRole("button", { name: "批准访问", exact: true }).click();
    await expect(page.getByText("已授权")).toBeVisible();
    await expect(page.getByText(/令牌与 Webhook 签名密钥/)).toBeVisible();

    const poll1 = await (await page.request.get(`${app.url}/api/v1/auth/requests/${reqBody.id}`)).json();
    expect(poll1.token).toMatch(/^notes_/);
    expect(poll1.webhookSecret).toMatch(/^whsec_/);
    let currentSecret: string = poll1.webhookSecret;

    // 2. Open Settings -> Agent Tokens -> test ping, inspect delivery logs, rotate secret
    await page.getByRole("button", { name: "回到小黑笔记", exact: true }).click();
    await expect(page.getByRole("button", { name: "设置", exact: true })).toBeVisible();

    const dialog = await openAgentTokens(page);
    await dialog.getByRole("button", { name: "令牌「Claude 研发助手」", exact: true }).click();
    await expect(dialog.getByText("Webhook 主动通知")).toBeVisible();

    await dialog.getByRole("button", { name: "发送测试通知", exact: true }).click();
    await expect(dialog.getByText(/测试通过 · HTTP 200/)).toBeVisible();
    expect(received.length).toBe(1);
    expect(received[0].headers["x-heinote-event"]).toBe("ping");
    const ts0 = String(received[0].headers["x-heinote-timestamp"]);
    expect(received[0].headers["x-heinote-signature"]).toBe(signWebhookPayload(currentSecret, ts0, received[0].rawBody));

    await dialog.getByRole("button", { name: "最近投递记录", exact: true }).click();
    const logList = dialog.getByRole("list", { name: "投递记录「Claude 研发助手」" });
    await expect(logList).toBeVisible();
    await expect(logList).toContainText("已送达");
    await expect(logList).toContainText("ping");

    // Rotate secret and capture the new secret shown once
    await dialog.getByRole("button", { name: "轮换密钥", exact: true }).click();
    const secretInput = dialog.getByLabel("Webhook 签名密钥值", { exact: true });
    await expect(secretInput).toBeVisible();
    currentSecret = await secretInput.inputValue();
    expect(currentSecret).toMatch(/^whsec_/);

    // Verify 390px mobile viewport layout inside settings has no horizontal overflow
    await page.setViewportSize({ width: 390, height: 844 });
    const whBox = await dialog.locator(".token-webhook").boundingBox();
    expect(whBox).not.toBeNull();
    expect(whBox!.x + whBox!.width).toBeLessThanOrEqual(392);
    await page.setViewportSize({ width: 1280, height: 800 });

    await dialog.getByRole("button", { name: "关闭设置", exact: true }).click();

    // 3. Create a doc, open page chat, type @ -> pick Agent -> send -> verify capsule & signed chat.mention webhook
    const pageRes = await page.request.post(`${app.url}/api/v1/pages`, {
      headers: { Origin: app.url },
      data: { title: "架构评审", markdown: "这是待整理的评审笔记。" },
    });
    expect(pageRes.status()).toBe(201);
    const doc = await pageRes.json();

    await page.goto(`${app.url}/?page=${encodeURIComponent(doc.id)}`);
    await page.getByRole("button", { name: "页面讨论", exact: true }).click();
    const drawer = page.getByRole("complementary", { name: /页面讨论：架构评审/ });
    await expect(drawer).toBeVisible();

    const input = drawer.getByLabel("输入讨论消息", { exact: true });
    await input.click();
    await input.type("@");
    const picker = drawer.getByRole("listbox", { name: /提及/ });
    await expect(picker).toBeVisible();
    await expect(picker).toContainText("Agent");
    await picker.getByRole("option", { name: /Claude 研发助手/ }).click();
    await input.type("请帮我提炼三条结论");
    await input.press("Enter");

    // Verify rendered Agent mention capsule in message list
    const agentCapsule = drawer.locator(".chat-mention--agent").first();
    await expect(agentCapsule).toBeVisible();
    await expect(agentCapsule).toContainText("@Claude 研发助手");

    // Wait for async webhook delivery & verify HMAC signature with rotated secret
    await expect.poll(() => received.length, { timeout: 5000 }).toBe(2);
    const mentionHook = received[1];
    expect(mentionHook.headers["x-heinote-event"]).toBe("chat.mention");
    const ts1 = String(mentionHook.headers["x-heinote-timestamp"]);
    expect(mentionHook.headers["x-heinote-signature"]).toBe(signWebhookPayload(currentSecret, ts1, mentionHook.rawBody));

    const hookData = mentionHook.json.data as {
      trigger: string;
      page: { id: string };
      message: { id: string; plainText: string };
      contextHints: { messagesEndpoint: string; replyEndpoint: string };
    };
    expect(hookData.trigger).toBe("mention");
    expect(hookData.page.id).toBe(doc.id);
    expect(hookData.message.plainText).toContain("@Claude 研发助手");

    // 4. Simulate Agent calling back with Bearer token using contextHints -> browser shows Agent's reply live
    const ctxRes = await page.request.get(`${app.url}${hookData.contextHints.messagesEndpoint}`, {
      headers: { Authorization: `Bearer ${poll1.token}` },
    });
    expect(ctxRes.status()).toBe(200);
    const replyRes = await page.request.post(`${app.url}${hookData.contextHints.replyEndpoint}`, {
      headers: { Authorization: `Bearer ${poll1.token}` },
      data: { body: "收到！已整理三条核心结论。", replyToId: hookData.message.id },
    });
    expect(replyRes.status()).toBe(201);
    await expect(drawer).toContainText("收到！已整理三条核心结论。");

    // Agent's own message must NOT echo a webhook back to itself
    await page.waitForTimeout(200);
    const dlvAfterReply = await (await page.request.get(`${app.url}/api/v1/webhook/deliveries?limit=10`, {
      headers: { Authorization: `Bearer ${poll1.token}` },
    })).json();
    expect(dlvAfterReply.deliveries.every((d: { status: string }) => d.status === "delivered" || d.status === "failed")).toBe(true);
    expect(received.length).toBe(2);

    expect(errors).toEqual([]);
  } finally {
    hookServer.closeAllConnections?.();
    await new Promise<void>((r) => hookServer.close(() => r()));
  }
});
