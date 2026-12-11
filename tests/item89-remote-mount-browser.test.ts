import { test as base, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { startServer } from "../server/index.ts";

type App = Awaited<ReturnType<typeof startServer>>;
const password = "Remote-mount-e2e-2026!";

const test = base.extend<{ instA: App; instB: App }>({
  instA: async ({}, use) => {
    const dir = await mkdtemp(join(tmpdir(), "notes-item89-a-"));
    let server: App | undefined;
    try {
      server = await startServer({
        dataDir: dir,
        port: 0,
        host: "127.0.0.1",
        github: null,
        dev: process.env.HEINOTE_TEST_DEV === "1",
      });
      await use(server);
    } finally {
      await server?.close();
      const target = resolve(dir);
      expect(dirname(target)).toBe(resolve(tmpdir()));
      expect(basename(target)).toMatch(/^notes-item89-a-/);
      await rm(target, { recursive: true, force: true });
    }
  },
  instB: async ({}, use) => {
    const dir = await mkdtemp(join(tmpdir(), "notes-item89-b-"));
    let server: App | undefined;
    try {
      server = await startServer({
        dataDir: dir,
        port: 0,
        host: "127.0.0.1",
        github: null,
        dev: process.env.HEINOTE_TEST_DEV === "1",
      });
      await use(server);
    } finally {
      await server?.close();
      const target = resolve(dir);
      expect(dirname(target)).toBe(resolve(tmpdir()));
      expect(basename(target)).toMatch(/^notes-item89-b-/);
      await rm(target, { recursive: true, force: true });
    }
  },
});

async function register(page: Page, app: App, handle: string, displayName: string) {
  await page.goto(app.url);
  await page.getByRole("button", { name: "创建账号", exact: true }).click();
  await page.locator('input[name="handle"]').fill(handle);
  await page.locator('input[name="displayName"]').fill(displayName);
  await page.locator('input[name="password"]').fill(password);
  await page.getByRole("button", { name: "注册", exact: true }).click();
  await expect(page.getByRole("button", { name: "切换空间", exact: true })).toBeVisible();
}

test("ITEM-89 E2E: U1 on Instance A mounts U2's Database from Instance B, adds rows in real time, and survives revocation", async ({ browser, instA, instB }) => {
  const ctxB = await browser.newContext();
  const ctxA = await browser.newContext();
  const pageB = await ctxB.newPage();
  const pageA = await ctxA.newPage();

  try {
    // 1. Captain registers on Instance B and creates a competition Database.
    await register(pageB, instB, "captain", "队长");
    const dbCreated = await pageB.evaluate(async (reqId) => {
      const res = await fetch("/api/v1/databases", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          requestId: reqId,
          title: "比赛进度表",
          database: {
            properties: [{ id: "prop_note", name: "备注", type: "text" }],
          },
        }),
      });
      return res.json() as Promise<{ id: string }>;
    }, randomUUID());
    const dbId = dbCreated.id;

    // Open the Database page on Instance B, open Share dialog, and generate mount link.
    await pageB.goto(`${instB.url}/?page=${encodeURIComponent(dbId)}`);
    await expect(pageB.getByText("比赛进度表").first()).toBeVisible();
    await pageB.getByRole("button", { name: "Share", exact: true }).click();
    await pageB.getByRole("button", { name: "生成挂载链接", exact: true }).click();
    const mountUrlInput = pageB.getByRole("textbox", { name: "跨实例挂载链接", exact: true });
    await expect(mountUrlInput).toBeVisible();
    const mountUrl = await mountUrlInput.inputValue();
    expect(mountUrl).toContain(`${instB.url}/m/`);

    // 2. Member registers on Instance A and starts mounting via SpaceSwitcher -> "挂载远程空间".
    await register(pageA, instA, "member", "队员小明");
    await pageA.getByRole("button", { name: "切换空间", exact: true }).click();
    await pageA.getByRole("menuitem", { name: "挂载远程空间" }).click();
    await pageA.getByPlaceholder("https://teammate.example.com/m/...").fill(mountUrl);
    await pageA.getByRole("button", { name: "前往挂载", exact: true }).click();

    // 3. Browser lands on Instance B's /m/:token preview page, auto-filled with Instance A origin.
    await expect(pageA.getByRole("heading", { name: "比赛进度表" })).toBeVisible();
    await expect(pageA.locator('input[name="peerUrl"]')).toHaveValue(instA.url);
    await pageA.getByRole("button", { name: "挂载到我的小黑笔记", exact: true }).click();

    // 4. Browser hops to Instance A for Ed25519 identity approval -> back to B -> lands in A's workspace!
    await expect(pageA.getByText("授权你的小黑身份用于挂载外部协作空间？")).toBeVisible();
    await pageA.getByRole("button", { name: "允许并继续", exact: true }).click();

    // 5. Member lands directly in Instance A viewing Captain's mounted Database!
    await expect(pageA).toHaveURL(new RegExp(`^${instA.url.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    const hostB = new URL(instB.url).host;
    await expect(pageA.locator(".sidebar__remote-bar")).toContainText(hostB, { timeout: 15_000 });
    await expect(pageA.locator(".database-page, .db-table, .db-view, main").getByText("比赛进度表").first()).toBeVisible({ timeout: 15_000 });

    // 6. Member adds a new row inside Captain's Database right from Instance A's UI!
    const newRowBtn = pageA.getByRole("button", { name: /^New(\s+row)?$/i }).first();
    await expect(newRowBtn).toBeVisible();
    await newRowBtn.click();

    // Verify row persisted live on Instance B's SQLite database!
    await expect.poll(async () => {
      return await pageB.evaluate(async (id) => {
        const res = await fetch(`/api/v1/databases/${encodeURIComponent(id)}/query`, {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({}),
        });
        const data = await res.json() as { rows?: unknown[] };
        return data.rows?.length ?? 0;
      }, dbId);
    }, { timeout: 10_000 }).toBeGreaterThanOrEqual(1);

    // 7. Captain revokes the remote mount grant on Instance B.
    await pageB.reload();
    await pageB.getByRole("button", { name: "Share", exact: true }).click();
    const mountSection = pageB.getByRole("region", { name: "跨实例挂载协作" });
    await expect(mountSection.getByText("队员小明")).toBeVisible();
    await mountSection.getByRole("button", { name: "吊销", exact: true }).click();
    await expect(mountSection.getByText("已挂载的外部实例")).toHaveCount(0);

    // 8. Member reloads Instance A -> local login stays intact, remote mount shows revoked & can unmount cleanly.
    await pageA.reload();
    await expect(pageA.getByRole("button", { name: "切换空间", exact: true })).toBeVisible();
    await expect(pageA.locator(".sidebar__remote-bar")).toContainText("已失效", { timeout: 15_000 });
    await pageA.getByRole("button", { name: "卸载远程挂载", exact: true }).click();
    await expect(pageA.locator(".sidebar__remote-bar")).toHaveCount(0, { timeout: 10_000 });
  } finally {
    await ctxA.close();
    await ctxB.close();
  }
});
