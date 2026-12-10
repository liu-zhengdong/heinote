import { test as base, expect, type Page } from "@playwright/test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { startServer } from "../server/index.ts";

type App = Awaited<ReturnType<typeof startServer>>;
const PASSWORD = "OneNote-browser-password-2026!";
const FIXTURE_PKG = resolve("tests/fixtures/onenote/sample-notebook.onepkg");

const test = base.extend<{ app: App }>({
  app: async ({}, use) => {
    const directory = await mkdtemp(join(tmpdir(), "notes-onenote-browser-"));
    let server: App | undefined;
    try {
      server = await startServer({ dataDir: directory, host: "127.0.0.1", port: 0, github: null });
      await use(server);
    } finally {
      await server?.close();
      const target = resolve(directory);
      expect(dirname(target)).toBe(resolve(tmpdir()));
      expect(basename(target)).toMatch(/^notes-onenote-browser-/);
      await rm(target, { recursive: true, force: true });
    }
  },
});
test.use({ trace: "off", screenshot: "off", video: "off", deviceScaleFactor: 2 });

function settings(page: Page) {
  return page.getByRole("dialog", { name: "账号设置", exact: true });
}

async function register(page: Page, app: App, handle: string) {
  await page.goto(app.url);
  await page.getByRole("button", { name: "创建账号", exact: true }).click();
  await page.locator('input[name="handle"]').fill(handle);
  await page.locator('input[name="displayName"]').fill(handle);
  await page.locator('input[name="password"]').fill(PASSWORD);
  await page.getByRole("button", { name: "注册", exact: true }).click();
  const identity = page.getByRole("button", { name: "切换空间", exact: true });
  const pages = page.getByRole("button", { name: "All pages", exact: true });
  await expect.poll(async () => await identity.isVisible() || await pages.isVisible()).toBe(true);
  if (!await identity.isVisible()) await pages.click();
  await expect(identity).toBeVisible();
}

async function openDataTab(page: Page) {
  const entry = page.getByRole("button", { name: "设置", exact: true });
  await entry.click();
  const dialog = settings(page);
  await expect(dialog).toBeVisible();
  await dialog.getByRole("tab", { name: "数据", exact: true }).or(dialog.getByRole("button", { name: "数据", exact: true })).click();
  return dialog;
}

async function maybeShot(page: Page, name: string) {
  if (!process.env.HEINOTE_EVIDENCE) return;
  const dir = resolve(".evidence/onenote");
  await mkdir(dir, { recursive: true });
  await page.screenshot({ path: join(dir, `${name}@2x.png`), animations: "disabled" });
}

test("Web UI OneNote 向导导入 .onepkg 并正确渲染智能判定的画布墨迹与文档页", async ({ page, app }) => {
  await register(page, app, "onenote_ui");
  const dialog = await openDataTab(page);

  const row = dialog.locator('[data-setting="import-onenote"]');
  await expect(row).toBeVisible();
  await row.click();

  await expect(dialog.getByRole("group", { name: "从 OneNote 导入", exact: true })).toBeVisible();
  await maybeShot(page, "01-wizard-pick");

  await page.locator('input[type="file"][accept*=".onepkg"]').setInputFiles(FIXTURE_PKG);
  await expect(dialog.getByText("sample-notebook.onepkg", { exact: true })).toBeVisible();
  await expect(dialog.getByText(/OneNote 笔记本包（\.onepkg）/)).toBeVisible();

  const modeGroup = dialog.getByRole("radiogroup", { name: "页面导入方式", exact: true });
  await expect(modeGroup).toBeVisible();
  await expect(modeGroup.getByRole("radio", { name: /智能判定/ })).toHaveAttribute("aria-checked", "true");
  await maybeShot(page, "02-wizard-confirm");

  await dialog.getByRole("button", { name: "开始导入", exact: true }).click();
  await expect(dialog.getByText(/导入完成：\d+ 个页面（内容画布 \d+ 页、文档 \d+ 页）/)).toBeVisible({ timeout: 25000 });
  await maybeShot(page, "03-wizard-done");

  await dialog.getByRole("button", { name: /打开「OneNote 导入/ }).click();
  await expect(dialog).toBeHidden();

  // Locate an imported canvas page that specifically has canvas_ink strokes and the Math document page
  const pagesRes = await page.request.get(`${app.url}/api/records/personal/pages`);
  const allRows = await pagesRes.json() as Array<{ id: string; value: { kind?: string; parent_id?: string; title_content?: Array<{ text?: string }> } }>;
  const parentIds = new Set(allRows.map((r) => r.value.parent_id).filter(Boolean));
  const inkRows = allRows.filter((r) => r.value.kind === "canvas" && r.value.title_content?.some((t) => t.text === "Test Page"));
  const mathRow = allRows.find((r) => r.value.kind !== "canvas" && !parentIds.has(r.id) && r.value.title_content?.some((t) => t.text === "Math"));
  expect(inkRows.length).toBeGreaterThanOrEqual(2);
  expect(mathRow).toBeTruthy();

  await page.goto(`${app.url}/?page=${encodeURIComponent(inkRows[0].id)}`);
  await expect(page.locator(".canvas-stage")).toBeVisible();
  await expect(page.locator(".canvas-ink-node svg path").first()).toBeVisible();
  await maybeShot(page, "04-canvas-light");

  // Open Math document page & check light mode rendering
  await page.goto(`${app.url}/?page=${encodeURIComponent(mathRow!.id)}`);
  await expect(page.getByText(/Cauchy's Integral Formula/)).toBeVisible();
  await maybeShot(page, "05-doc-light");

  // Switch to Dark theme and inspect canvas rendering + settings import wizard contrast
  const dlgDark = await openDataTab(page);
  await dlgDark.getByRole("tab", { name: "偏好", exact: true }).or(dlgDark.getByRole("button", { name: "偏好", exact: true })).click();
  await dlgDark.getByRole("combobox", { name: "外观", exact: true }).click();
  await page.getByRole("listbox", { name: "外观", exact: true }).getByRole("option", { name: "深色", exact: true }).click();
  await dlgDark.getByRole("tab", { name: "数据", exact: true }).or(dlgDark.getByRole("button", { name: "数据", exact: true })).click();
  await dlgDark.locator('[data-setting="import-onenote"]').click();
  await page.locator('input[type="file"][accept*=".onepkg"]').setInputFiles(FIXTURE_PKG);
  await expect(dlgDark.getByRole("radiogroup", { name: "页面导入方式", exact: true })).toBeVisible();
  await maybeShot(page, "06-wizard-confirm-dark");

  await page.keyboard.press("Escape");
  await expect(dlgDark).toBeHidden();
  await page.goto(`${app.url}/?page=${encodeURIComponent(inkRows[inkRows.length - 1].id)}`);
  await expect(page.locator(".canvas-stage")).toBeVisible();
  await expect(page.locator(".canvas-ink-node svg path").first()).toBeVisible();
  await maybeShot(page, "07-canvas-dark");
});
