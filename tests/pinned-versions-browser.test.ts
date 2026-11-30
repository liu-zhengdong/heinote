import { test, expect, type BrowserContext, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { startServer } from "../server/index.ts";

let server: Awaited<ReturnType<typeof startServer>>;
let directory: string;
const password = "Pinned-browser-password-2026";

test.beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "notes-pinned-browser-"));
  server = await startServer({ dataDir: directory, port: 0, host: "127.0.0.1" });
});

test.afterAll(async () => {
  await server?.close();
  if (directory) {
    const target = resolve(directory);
    expect(dirname(target)).toBe(resolve(tmpdir()));
    expect(basename(target)).toMatch(/^notes-pinned-browser-/);
    await rm(target, { recursive: true, force: true });
  }
});

async function register(page: Page, handle: string) {
  await page.goto(server.url);
  await page.getByRole("button", { name: "创建账号", exact: true }).click();
  await page.locator('input[name="handle"]').fill(handle);
  await page.locator('input[name="displayName"]').fill(handle);
  await page.locator('input[name="password"]').fill(password);
  await page.getByRole("button", { name: "注册", exact: true }).click();
  await expect(page.getByRole("button", { name: "切换空间", exact: true })).toBeVisible();
}

async function api(ctx: BrowserContext, path: string, method = "GET", body?: unknown) {
  const res = await ctx.request.fetch(`${server.url}${path}`, {
    method,
    headers: { Origin: server.url, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
    ...(body !== undefined ? { data: JSON.stringify(body) } : {}),
  });
  expect(res.ok(), `${method} ${path} failed: ${res.status()}`).toBeTruthy();
  return res.json();
}

async function registerApi(ctx: BrowserContext, handle: string) {
  await api(ctx, "/api/auth/register", "POST", { handle, displayName: handle, password });
}

async function openHistory(page: Page) {
  await page.getByRole("button", { name: "More page actions", exact: true }).click();
  await page.getByRole("menuitem", { name: "Page history", exact: true }).click();
  const panel = page.getByRole("complementary", { name: "Page history", exact: true });
  await expect(panel).toBeVisible();
  return panel;
}

test("personal page: save named pinned version, preview & restore, and delete with confirmation", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await register(page, "pinuser");
  await page.getByRole("button", { name: "New page", exact: true }).first().click();

  const title = page.getByRole("textbox", { name: "Page title", exact: true });
  await expect(title).toBeVisible();
  await title.fill("版本测试笔记");

  const paragraph = page.getByRole("textbox", { name: "Text", exact: true }).first();
  await paragraph.fill("第一版内容");
  await expect.poll(async () => {
    const rows = await page.request.get(`${server.url}/api/records/personal/blocks`);
    return JSON.stringify(await rows.json());
  }).toContain("第一版内容");

  // Save a named pinned version right away (content matches current page).
  let panel = await openHistory(page);
  await panel.getByRole("button", { name: /保存当前版本/ }).click();
  await panel.getByLabel("版本名称", { exact: true }).fill("v1 定稿");
  await panel.getByRole("button", { name: "保存", exact: true }).click();

  const pinnedSection = panel.getByRole("region", { name: "已保存版本", exact: true });
  await expect(pinnedSection).toBeVisible();
  await expect(pinnedSection.locator("h3")).toHaveText("已保存版本 (1/10)");
  await expect(pinnedSection.getByRole("option", { name: /v1 定稿/ })).toBeVisible();
  await panel.getByRole("button", { name: "Close page history", exact: true }).click();

  // Edit the page body, then restore back to "v1 定稿".
  await paragraph.click();
  await paragraph.fill("修改后的内容");
  await expect.poll(async () => {
    const rows = await page.request.get(`${server.url}/api/records/personal/blocks`);
    return JSON.stringify(await rows.json());
  }).toContain("修改后的内容");

  panel = await openHistory(page);
  await panel.getByRole("option", { name: /v1 定稿/ }).click();
  await expect(page.getByRole("main")).toContainText("You are looking at an older version.");
  await expect(page.locator("main > article")).toContainText("第一版内容");
  await panel.getByRole("button", { name: "Restore", exact: true }).click();
  await expect(panel).toBeHidden();
  await expect(paragraph).toHaveText("第一版内容");

  // Reopen history: "v1 定稿" is still pinned; delete it with confirmation modal.
  panel = await openHistory(page);
  await expect(panel.getByRole("option", { name: /v1 定稿/ })).toBeVisible();
  const deleteBtn = panel.getByRole("button", { name: "删除版本 v1 定稿", exact: true });
  await expect(deleteBtn).toBeInViewport();
  await deleteBtn.click({ force: true });

  const confirmDialog = page.getByRole("dialog", { name: "删除固定版本", exact: true });
  await expect(confirmDialog).toBeVisible();
  await confirmDialog.getByRole("button", { name: "删除", exact: true }).click();

  await expect(panel.getByRole("option", { name: /v1 定稿/ })).toHaveCount(0);
  await expect(panel.locator(".history-save-count")).toHaveText("0/10");
  expect(errors).toEqual([]);
});

test("shared knowledge base: other editor cannot see delete button; space admin can delete", async ({ browser }) => {
  const ownerCtx = await browser.newContext();
  const editorACtx = await browser.newContext();
  const editorBCtx = await browser.newContext();
  const adminCtx = await browser.newContext();
  const errors: string[] = [];

  try {
    const editorBPage = await editorBCtx.newPage();
    const adminPage = await adminCtx.newPage();
    for (const p of [editorBPage, adminPage]) {
      p.on("pageerror", (error) => errors.push(error.message));
    }

    await registerApi(ownerCtx, "kbowner");
    await registerApi(editorACtx, "kbeditora");
    await registerApi(editorBCtx, "kbeditorb");
    await registerApi(adminCtx, "kbadmin");

    const kb = await api(ownerCtx, "/api/knowledge-bases", "POST", {
      requestId: randomUUID(),
      name: "版本协作知识库",
    });
    const spaceId = String(kb.spaceId);
    const homePageId = String(kb.knowledgeBase.homePageId);

    for (const [handle, role, ctx] of [
      ["kbeditora", "editor", editorACtx],
      ["kbeditorb", "editor", editorBCtx],
      ["kbadmin", "admin", adminCtx],
    ] as const) {
      await api(ownerCtx, `/api/spaces/${spaceId}/invitations`, "POST", { handle, role });
      const invs = await api(ctx, "/api/invitations");
      const inv = invs.find((item: { spaceId: string }) => item.spaceId === spaceId);
      await api(ctx, `/api/invitations/${inv.id}`, "POST", { accept: true });
    }

    const created = await api(editorACtx, "/api/v1/pages", "POST", {
      title: "共享方案页",
      text: "方案初始正文",
      parentId: homePageId,
    });
    const pageId = String(created.id);
    await api(editorACtx, `/api/v1/pages/${pageId}/checkpoint`, "POST", {
      summary: "方案 A",
      pinned: true,
    });

    const openKbPage = async (p: Page) => {
      await p.goto(server.url);
      await expect(p.getByRole("button", { name: "切换空间", exact: true })).toBeVisible();
      await p.getByRole("button", { name: "切换空间", exact: true }).click();
      await p.getByRole("menu", { name: "切换空间", exact: true }).last().getByRole("menuitem", { name: /版本协作知识库/ }).click();
      await p.getByRole("navigation", { name: "知识库目录", exact: true }).getByRole("button", { name: "共享方案页", exact: true }).click();
      await expect(p.getByRole("textbox", { name: "Page title", exact: true })).toHaveText("共享方案页");
    };

    // Another editor sees "方案 A" but NO delete button.
    await openKbPage(editorBPage);
    const bPanel = await openHistory(editorBPage);
    await expect(bPanel.getByRole("option", { name: /方案 A/ })).toBeVisible();
    await expect(bPanel.getByRole("button", { name: "删除版本 方案 A", exact: true })).toHaveCount(0);

    // Space admin sees "方案 A" WITH the delete button and can delete it.
    await openKbPage(adminPage);
    const adminPanel = await openHistory(adminPage);
    await expect(adminPanel.getByRole("option", { name: /方案 A/ })).toBeVisible();
    await adminPanel.getByRole("button", { name: "删除版本 方案 A", exact: true }).click({ force: true });

    const confirmDialog = adminPage.getByRole("dialog", { name: "删除固定版本", exact: true });
    await expect(confirmDialog).toBeVisible();
    await confirmDialog.getByRole("button", { name: "删除", exact: true }).click();
    await expect(adminPanel.getByRole("option", { name: /方案 A/ })).toHaveCount(0);

    expect(errors).toEqual([]);
  } finally {
    await ownerCtx.close();
    await editorACtx.close();
    await editorBCtx.close();
    await adminCtx.close();
  }
});
