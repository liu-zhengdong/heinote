import { test, expect, type Page } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { startServer } from "./helpers/go-server.ts";

let server: Awaited<ReturnType<typeof startServer>>;
let directory: string;
const password = "Nav-browser-test-password-2026!";

test.use({ colorScheme: "light", viewport: { width: 1440, height: 900 } });

test.beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "notes-nav-browser-"));
  server = await startServer({ dataDir: directory, port: 0, host: "127.0.0.1", github: null, dev: false });
});

test.afterAll(async () => {
  await server?.close();
  if (directory) {
    const target = resolve(directory);
    expect(dirname(target)).toBe(resolve(tmpdir()));
    expect(basename(target)).toMatch(/^notes-nav-browser-/);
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

async function createPageApi(page: Page, data: Record<string, unknown>) {
  const res = await page.request.post(`${server.url}/api/v1/pages`, {
    headers: { Origin: server.url },
    data,
  });
  expect(res.status()).toBe(201);
  return (await res.json()) as { id: string; title: string; revision: number };
}

function pane(page: Page, paneId: "left" | "right") {
  return page.locator(`.workspace-pane[data-pane-id="${paneId}"]`);
}

test("subpage & inline mention clicks navigate in-pane with per-pane Back/Forward buttons and shortcuts", async ({ page }) => {
  await register(page, "nav_inpane_1");

  const home = await createPageApi(page, { title: "产品首页", markdown: "欢迎阅读首页内容" });
  const features = await createPageApi(page, { title: "核心功能", parentId: home.id, markdown: "功能总览正文" });
  const detail = await createPageApi(page, { title: "块级写作", parentId: features.id, markdown: "深入块级写作说明" });
  const sideRef = await createPageApi(page, { title: "参考资料", markdown: "跨分支参考文档" });

  await page.goto(`${server.url}/?page=${encodeURIComponent(home.id)}`);
  const left = pane(page, "left");
  await expect(left.getByRole("textbox", { name: "Page title", exact: true })).toContainText("产品首页");

  const backBtn = left.locator(".topbar__nav").getByRole("button", { name: "后退", exact: true });
  const forwardBtn = left.locator(".topbar__nav").getByRole("button", { name: "前进", exact: true });
  await expect(backBtn).toBeDisabled();
  await expect(forwardBtn).toBeDisabled();

  // 1. Click subpage row on home -> navigates in-pane (no SidePeek), enables Back, shows breadcrumb.
  const subpageLink = left.locator(`.blocks .mention[data-page="${features.id}"]`);
  await expect(subpageLink).toBeVisible();
  await subpageLink.click();

  await expect(page.locator("aside.side-peek")).toHaveCount(0);
  await expect(left.getByRole("textbox", { name: "Page title", exact: true })).toContainText("核心功能");
  await expect(left.locator(".topbar__crumbs")).toContainText("产品首页");
  await expect(backBtn).toBeEnabled();
  await expect(forwardBtn).toBeDisabled();

  // 2. Insert an inline @mention to cross-branch page `sideRef` and click it -> navigates in-pane too.
  const firstEditable = left.locator(".blocks .block__editable").first();
  await firstEditable.click();
  await page.keyboard.press("End");
  await page.keyboard.type(" @参考资料", { delay: 10 });
  await page.getByRole("listbox", { name: "Mention", exact: true }).getByRole("option", { name: /^参考资料/ }).first().click();
  const inlineMention = left.locator(`.blocks .mention[data-page="${sideRef.id}"]`);
  await expect(inlineMention).toBeVisible();
  const mentionBox = await inlineMention.boundingBox();
  expect(mentionBox).not.toBeNull();
  await inlineMention.click({ position: { x: Math.max(mentionBox!.width - 8, 24), y: mentionBox!.height / 2 } });

  await expect(page.locator("aside.side-peek")).toHaveCount(0);
  await expect(left.getByRole("textbox", { name: "Page title", exact: true })).toContainText("参考资料");
  await expect(backBtn).toBeEnabled();
  await expect(forwardBtn).toBeDisabled();

  // 3. Back/Forward TopBar buttons step cleanly: 参考资料 -> 核心功能 -> 产品首页 -> 核心功能.
  await backBtn.click();
  await expect(left.getByRole("textbox", { name: "Page title", exact: true })).toContainText("核心功能");
  await expect(backBtn).toBeEnabled();
  await expect(forwardBtn).toBeEnabled();

  // Keyboard shortcut back & forward (⌘[ / ⌘] on macOS, Alt+ArrowLeft / Alt+ArrowRight elsewhere)
  const isMac = process.platform === "darwin";
  await page.keyboard.press(isMac ? "Meta+[" : "Alt+ArrowLeft");
  await expect(left.getByRole("textbox", { name: "Page title", exact: true })).toContainText("产品首页");
  await expect(backBtn).toBeDisabled();
  await expect(forwardBtn).toBeEnabled();

  await page.keyboard.press(isMac ? "Meta+]" : "Alt+ArrowRight");
  await expect(left.getByRole("textbox", { name: "Page title", exact: true })).toContainText("核心功能");
  await expect(backBtn).toBeEnabled();
  await expect(forwardBtn).toBeEnabled();

  // 4. Branching from middle (click nested subpage `detail`) truncates old forward (`sideRef`).
  const detailLink = left.locator(`.blocks .mention[data-page="${detail.id}"]`);
  await expect(detailLink).toBeVisible();
  await detailLink.click();
  await expect(left.getByRole("textbox", { name: "Page title", exact: true })).toContainText("块级写作");
  await expect(forwardBtn).toBeDisabled();

  // 5. Modifier clicks: Meta/Ctrl+click opens new tab; Alt+click opens right split pane with independent history.
  await backBtn.click();
  await expect(left.getByRole("textbox", { name: "Page title", exact: true })).toContainText("核心功能");

  await left.locator(`.blocks .mention[data-page="${detail.id}"]`).click({
    modifiers: [isMac ? "Meta" : "Control"],
  });
  await expect(left.locator(".pane-tab")).toHaveCount(2);
  await expect(left.getByRole("textbox", { name: "Page title", exact: true })).toContainText("块级写作");

  await backBtn.click();
  await expect(left.getByRole("textbox", { name: "Page title", exact: true })).toContainText("核心功能");

  await left.locator(`.blocks .mention[data-page="${detail.id}"]`).click({ modifiers: ["Alt"] });
  const right = pane(page, "right");
  await expect(right).toBeVisible();
  await expect(right.getByRole("textbox", { name: "Page title", exact: true })).toContainText("块级写作");
  const rightBack = right.locator(".topbar__nav").getByRole("button", { name: "后退", exact: true });
  await expect(rightBack).toBeDisabled();

  // Create a subpage inside `detail`, reload or insert a link in right pane, click it -> navigates ONLY right pane.
  const leaf = await createPageApi(page, { title: "叶子页面", parentId: detail.id, markdown: "最深一层" });
  const leafLink = right.locator(`.blocks .mention[data-page="${leaf.id}"]`);
  await expect(leafLink).toHaveAttribute("data-label", "叶子页面");
  await leafLink.click();

  await expect(right.getByRole("textbox", { name: "Page title", exact: true })).toContainText("叶子页面");
  await expect(left.getByRole("textbox", { name: "Page title", exact: true })).toContainText("核心功能");
  await expect(rightBack).toBeEnabled();

  await rightBack.click();
  await expect(right.getByRole("textbox", { name: "Page title", exact: true })).toContainText("块级写作");
  await expect(left.getByRole("textbox", { name: "Page title", exact: true })).toContainText("核心功能");
});

test("database rows still open in SidePeek and links clicked inside SidePeek stay in SidePeek", async ({ page }) => {
  await register(page, "nav_peek_2");

  const dbRes = await page.request.post(`${server.url}/api/v1/databases`, {
    headers: { Origin: server.url },
    data: {
      requestId: `nav-peek-db-${Date.now()}`,
      title: "需求清单",
      database: {
        properties: [{ id: "prop_note", name: "备注", type: "text" }],
        views: [{ id: "view_table", name: "全部", kind: "table" }],
      },
    },
  });
  expect(dbRes.status()).toBe(201);
  const db = await dbRes.json();

  const rowRes = await page.request.post(`${server.url}/api/v1/databases/${db.id}/rows`, {
    headers: { Origin: server.url },
    data: {
      requestId: `nav-peek-row-${Date.now()}`,
      baseRevision: db.revision,
      title: "任务卡片 A",
      properties: { prop_note: "P0" },
      markdown: "卡片正文",
    },
  });
  expect(rowRes.status()).toBe(201);
  const rowPage = (await rowRes.json()).page as { id: string };

  const childInRow = await createPageApi(page, {
    title: "卡片子说明",
    parentId: rowPage.id,
    markdown: "抽屉内继续展示的子说明正文",
  });

  await page.goto(`${server.url}/?page=${encodeURIComponent(db.id)}`);
  const left = pane(page, "left");
  await expect(left.getByRole("textbox", { name: "Database title", exact: true })).toContainText("需求清单");

  // Click database row -> opens SidePeek while database stays in main pane.
  await left.locator(`tbody tr[data-page-id="${rowPage.id}"] .db__row-mark`).click();
  const peek = page.locator("aside.side-peek");
  await expect(peek).toBeVisible();
  await expect(peek.locator(".doc__title")).toContainText("任务卡片 A");

  // Click subpage link inside SidePeek -> stays inside SidePeek, main database untouched.
  const peekSubpage = peek.locator(`.blocks .mention[data-page="${childInRow.id}"]`);
  await expect(peekSubpage).toBeVisible();
  await peekSubpage.click();

  await expect(peek).toBeVisible();
  await expect(peek.locator(".doc__title")).toContainText("卡片子说明");
  await expect(peek).toContainText("抽屉内继续展示的子说明正文");
  await expect(left.getByRole("textbox", { name: "Database title", exact: true })).toContainText("需求清单");
});
