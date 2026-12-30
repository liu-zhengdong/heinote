import { test, expect, type Page } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { startServer } from "./helpers/go-server.ts";

let server: Awaited<ReturnType<typeof startServer>>;
let directory: string;
const password = "Page-find-password-2026";

test.use({ colorScheme: "light", deviceScaleFactor: 2 });

test.beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "notes-page-find-"));
  server = await startServer({ dataDir: directory, port: 0, host: "127.0.0.1" });
});

test.afterAll(async () => {
  await server?.close();
  if (directory) {
    const target = resolve(directory);
    expect(dirname(target)).toBe(resolve(tmpdir()));
    expect(basename(target)).toMatch(/^notes-page-find-/);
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

function buildLongMarkdown(): string {
  const lines: string[] = [];
  for (let i = 1; i <= 75; i++) {
    if (i === 2) {
      lines.push("第二段包含首个命中目标 findNeedle 和可预填选词 prefillTokenAnchor 用于测试。");
    } else if (i === 40) {
      lines.push("第四十段包含第二个目标 findNeedle 以及表格上方段落。");
      lines.push([
        "| 列1 | 列2 | 列3 | 列4 | 列5 | 列6 | 列7 | 列8 | 列9 | 列10 |",
        "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
        "| 较长的表格列说明一 | 较长的表格列说明二 | 较长的表格列说明三 | 较长的表格列说明四 | 较长的表格列说明五 | 较长的表格列说明六 | 较长的表格列说明七 | 较长的表格列说明八 | 较长的表格列说明九 | wideTableCellHit |",
      ].join("\n"));
    } else if (i === 72) {
      lines.push("第七十二段位于渐进渲染尾部：包含第三个 findNeedle 目标。");
    } else {
      lines.push(`占位段落第 ${i} 行，用于撑开足够长的页面高度以触发滚动与渐进渲染。`);
    }
  }
  return lines.join("\n\n");
}

test("Ctrl+F in-page find covers long pages, wide tables, selection prefill, live edits, split panes, fullscreen Esc, database search, and mobile", async ({ page }) => {
  await register(page, "find_owner");

  const longRes = await page.request.post(`${server.url}/api/v1/pages`, {
    data: { title: "Long Find Page", markdown: buildLongMarkdown() },
  });
  expect(longRes.status()).toBe(201);

  const otherRes = await page.request.post(`${server.url}/api/v1/pages`, {
    data: { title: "Other Split Page", markdown: "另一侧分屏里的唯一内容 findNeedle 和 rightSplitOnlyWord。" },
  });
  expect(otherRes.status()).toBe(201);

  const dbRes = await page.request.post(`${server.url}/api/v1/databases`, {
    data: { requestId: "find-db-1", title: "Find DB" },
  });
  expect(dbRes.status()).toBe(201);
  const dbJson = await dbRes.json() as { id: string; revision: string };

  const dbRowRes = await page.request.post(`${server.url}/api/v1/databases/${dbJson.id}/rows`, {
    data: { requestId: "find-db-row-1", baseRevision: dbJson.revision, title: "DBAlphaRow" },
  });
  expect(dbRowRes.status()).toBe(201);

  await page.reload();
  const tree = page.getByRole("tree", { name: "Files", exact: true });
  await tree.getByRole("button", { name: "Long Find Page", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "Page title", exact: true })).toHaveText("Long Find Page");

  // 1. Ctrl+F opens floating find bar, expands progressive tail, highlights all/current, cycles 1/3 -> 3/3
  await page.keyboard.press("ControlOrMeta+f");
  const findBar = page.getByRole("search", { name: "在当前页查找", exact: true });
  const findInput = findBar.getByRole("searchbox", { name: "在当前页查找", exact: true });
  await expect(findBar).toBeVisible();
  await expect(findInput).toBeFocused();

  await findInput.fill("findNeedle");
  await expect(findBar.locator(".page-find__count")).toHaveText("1 / 3");
  await expect.poll(() => page.evaluate(() => {
    const reg = (CSS as unknown as { highlights?: { has(name: string): boolean } }).highlights;
    return { passive: Boolean(reg?.has("page-find")), current: Boolean(reg?.has("page-find-current")) };
  })).toEqual({ passive: true, current: true });

  await page.screenshot({ path: "test-results/page-find-desktop.png" });

  await findInput.press("Enter");
  await expect(findBar.locator(".page-find__count")).toHaveText("2 / 3");
  await findInput.press("Enter");
  await expect(findBar.locator(".page-find__count")).toHaveText("3 / 3");

  // Verify deep block 72 scrolled into view
  const deepRow = page.locator(".block[data-block-id]", { hasText: "第七十二段位于渐进渲染尾部" }).first();
  await expect.poll(async () => deepRow.evaluate((row) => {
    const surface = row.closest<HTMLElement>(".page-surface")!;
    const sRect = surface.getBoundingClientRect();
    const rRect = row.getBoundingClientRect();
    return surface.scrollTop > 0 && rRect.bottom > sRect.top && rRect.top < sRect.bottom;
  })).toBe(true);

  // Wrapping forward and backward
  await findInput.press("Enter");
  await expect(findBar.locator(".page-find__count")).toHaveText("1 / 3");
  await findInput.press("Shift+Enter");
  await expect(findBar.locator(".page-find__count")).toHaveText("3 / 3");

  // 2. Wide table horizontal scroll to far-right column match
  await findInput.fill("wideTableCellHit");
  await expect(findBar.locator(".page-find__count")).toHaveText("1 / 1");
  await expect.poll(async () => page.evaluate(() => {
    const scroller = document.querySelector<HTMLElement>(".stbl__scroll");
    return scroller ? scroller.scrollLeft > 0 : false;
  })).toBe(true);

  // 3. Esc closes bar and clears CSS highlights
  await page.keyboard.press("Escape");
  await expect(findBar).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => {
    const reg = (CSS as unknown as { highlights?: { has(name: string): boolean } }).highlights;
    return Boolean(reg?.has("page-find") || reg?.has("page-find-current"));
  })).toBe(false);

  // 4. Selected text prefill
  await page.locator(".page-surface").evaluate((el) => { el.scrollTop = 0; });
  await page.evaluate(() => {
    const walker = document.createTreeWalker(document.querySelector(".doc")!, NodeFilter.SHOW_TEXT);
    let node = walker.nextNode();
    while (node) {
      const idx = (node.textContent ?? "").indexOf("prefillTokenAnchor");
      if (idx >= 0) {
        const range = document.createRange();
        range.setStart(node, idx);
        range.setEnd(node, idx + "prefillTokenAnchor".length);
        const sel = window.getSelection()!;
        sel.removeAllRanges();
        sel.addRange(range);
        break;
      }
      node = walker.nextNode();
    }
  });
  await page.keyboard.press("ControlOrMeta+f");
  await expect(findInput).toHaveValue("prefillTokenAnchor");

  // 5. Live edits update match count without stealing focus from editor
  const editable = page.locator(".block[data-block-id] .block__editable", { hasText: "占位段落第 1 行" }).first();
  await editable.click();
  await editable.type(" prefillTokenAnchor");
  await expect(findBar.locator(".page-find__count")).toHaveText("1 / 2");
  await expect(editable).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(findBar).toHaveCount(0);

  // 6. Split-screen isolation: focus right split and verify Ctrl+F only searches right pane
  await tree.getByRole("button", { name: "Other Split Page", exact: true }).click({ modifiers: ["Alt"] });
  await expect(page.locator(".workspace-pane")).toHaveCount(2);
  const rightPane = page.locator(".workspace-pane").nth(1);
  await expect(rightPane).toHaveClass(/is-focused/);
  await expect(rightPane.locator(".doc__title")).toHaveText("Other Split Page");

  await page.keyboard.press("ControlOrMeta+f");
  await expect(findBar).toHaveCount(1);
  await findInput.fill("findNeedle");
  await expect(findBar.locator(".page-find__count")).toHaveText("1 / 1");
  await findInput.fill("wideTableCellHit");
  await expect(findBar.locator(".page-find__count")).toHaveText("0 / 0");
  await page.keyboard.press("Escape");

  // Collapse split back via shortcut
  await page.keyboard.press("ControlOrMeta+w");
  await expect(page.locator(".workspace-pane")).toHaveCount(1);

  // 7. Fullscreen mode: first Esc closes find bar only, second Esc exits fullscreen
  await page.getByRole("button", { name: "More page actions", exact: true }).click();
  await page.getByRole("menuitem", { name: "全屏视图", exact: true }).click();
  await expect(page.locator(".workspace-pane--fullscreen")).toBeVisible();

  await page.keyboard.press("ControlOrMeta+f");
  await expect(findBar).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(findBar).toHaveCount(0);
  await expect(page.locator(".workspace-pane--fullscreen")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator(".workspace-pane--fullscreen")).toHaveCount(0);

  // 8. Database page: Ctrl+F focuses .db__search without opening .page-find
  await tree.getByRole("button", { name: "Find DB", exact: true }).click();
  await expect(page.locator(".dbv--page")).toBeVisible();
  await page.keyboard.press("ControlOrMeta+f");
  await expect(findBar).toHaveCount(0);
  const dbSearch = page.getByRole("textbox", { name: "Search this database", exact: true });
  await expect(dbSearch).toHaveClass(/is-open/);
  await expect(dbSearch).toBeFocused();
  await dbSearch.fill("DBAlphaRow");
  await expect(page.locator(".db__row-name", { hasText: "DBAlphaRow" })).toBeVisible();
  await dbSearch.press("Escape");

  // 9. Mobile 390x844: open via PageActions menu ("页内查找"), verify zero horizontal overflow
  await tree.getByRole("button", { name: "Other Split Page", exact: true }).click();
  await expect(page.locator(".doc__title")).toHaveText("Other Split Page");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "More page actions", exact: true }).click();
  await page.getByRole("menuitem", { name: "页内查找" }).click();
  await expect(findBar).toBeVisible();
  await expect(findInput).toBeFocused();
  await findInput.fill("rightSplitOnlyWord");
  await expect(findBar.locator(".page-find__count")).toHaveText("1 / 1");
  const mobileOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(mobileOverflow).toBeLessThanOrEqual(0);
  await page.screenshot({ path: "test-results/page-find-mobile.png" });
  await page.keyboard.press("Escape");
  await expect(findBar).toHaveCount(0);
});
