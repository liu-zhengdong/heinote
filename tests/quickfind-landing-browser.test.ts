import { test, expect, type Page } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { startServer } from "./helpers/go-server.ts";

let server: Awaited<ReturnType<typeof startServer>>;
let directory: string;
const password = "Quickfind-landing-password-2026";

test.use({ colorScheme: "light", deviceScaleFactor: 2 });

test.beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "notes-quickfind-landing-"));
  server = await startServer({ dataDir: directory, port: 0, host: "127.0.0.1" });
});

test.afterAll(async () => {
  await server?.close();
  if (directory) {
    const target = resolve(directory);
    expect(dirname(target)).toBe(resolve(tmpdir()));
    expect(basename(target)).toMatch(/^notes-quickfind-landing-/);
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

function buildLongTargetMarkdown(): string {
  const lines: string[] = [];
  for (let i = 1; i <= 75; i++) {
    if (i === 70) {
      lines.push("第 70 段包含**加粗混合**定位词 `formattedAnchorToken` 结束。");
    } else if (i === 72) {
      lines.push("第 72 段是深层目标段落：deepNeedleKeyword987 用来验证滚动与高亮。");
    } else {
      lines.push(`普通占位段落第 ${i} 行，用于撑开足够长的页面高度以触发滚动与渐进渲染。`);
    }
  }
  return lines.join("\n\n");
}

async function searchAndOpen(page: Page, query: string, expectedTitle: string) {
  await page.keyboard.press("ControlOrMeta+k");
  const dialog = page.getByRole("dialog", { name: "Search pages", exact: true });
  await expect(dialog).toBeVisible();
  const input = dialog.getByRole("textbox", { name: "Search pages", exact: true });
  await input.fill(query);
  const option = dialog.getByRole("option").filter({ hasText: expectedTitle }).first();
  await expect(option).toBeVisible();
  await input.press("Enter");
  await expect(dialog).toBeHidden();
}

async function expectTextVisibleAndHighlighted(page: Page, snippet: string) {
  const targetRow = page.locator(".block[data-block-id]").filter({ hasText: snippet }).first();
  await expect(targetRow).toBeVisible();
  await expect.poll(async () => {
    return targetRow.evaluate((row) => {
      const surface = row.closest<HTMLElement>(".page-surface");
      if (!surface) return { ok: false, reason: "no-surface" };
      const sRect = surface.getBoundingClientRect();
      const rRect = row.getBoundingClientRect();
      const inView = rRect.bottom > sRect.top && rRect.top < sRect.bottom;
      const registry = (CSS as unknown as { highlights?: { has(name: string): boolean } }).highlights;
      return {
        ok: surface.scrollTop > 0 && inView && Boolean(registry?.has("search-landing")),
        scrollTop: surface.scrollTop,
        inView,
        hasHighlight: Boolean(registry?.has("search-landing")),
        flashing: row.classList.contains("is-flash"),
      };
    });
  }).toMatchObject({ ok: true, inView: true, hasHighlight: true });
  return targetRow;
}

test("Ctrl+K body search jumps directly to matched block across pages, same page, and cached Activity tabs", async ({ page }) => {
  await register(page, "qf_lander");

  const longPage = await page.request.post(`${server.url}/api/v1/pages`, {
    data: { title: "Target Long Page", markdown: buildLongTargetMarkdown() },
  });
  expect(longPage.status()).toBe(201);

  const otherPage = await page.request.post(`${server.url}/api/v1/pages`, {
    data: { title: "Other Page", markdown: "这是一个短页面，作为起始页。" },
  });
  expect(otherPage.status()).toBe(201);

  await page.reload();
  const tree = page.getByRole("tree", { name: "Files", exact: true });
  await tree.getByRole("button", { name: "Other Page", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "Page title", exact: true })).toHaveText("Other Page");

  // 1. Cross-page jump to a block past PROGRESSIVE_INITIAL (paragraph 72).
  await searchAndOpen(page, "deepNeedleKeyword987", "Target Long Page");
  await expect(page.getByRole("textbox", { name: "Page title", exact: true })).toHaveText("Target Long Page");
  const deepRow = await expectTextVisibleAndHighlighted(page, "deepNeedleKeyword987");
  await expect(deepRow).toHaveClass(/is-flash/);

  // 2. Same-page jump: scroll back to top, then Ctrl+K to a formatted mixed-segment match on paragraph 70.
  await page.locator(".page-surface").evaluate((el) => { el.scrollTop = 0; });
  await expect.poll(() => page.locator(".page-surface").evaluate((el) => el.scrollTop)).toBe(0);
  await searchAndOpen(page, "加粗混合定位词", "Target Long Page");
  await expectTextVisibleAndHighlighted(page, "加粗混合定位词");

  // 3. Cached <Activity> tab jump: scroll Target Long Page to 0, switch to Other Page, then Ctrl+K back.
  await page.locator(".page-surface").evaluate((el) => { el.scrollTop = 0; });
  await tree.getByRole("button", { name: "Other Page", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "Page title", exact: true })).toHaveText("Other Page");
  await searchAndOpen(page, "deepNeedleKeyword987", "Target Long Page");
  await expect(page.getByRole("textbox", { name: "Page title", exact: true })).toHaveText("Target Long Page");
  await expectTextVisibleAndHighlighted(page, "deepNeedleKeyword987");
});
