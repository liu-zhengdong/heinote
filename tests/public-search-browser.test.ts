import { test, expect, type Page } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer } from "./helpers/go-server.ts";

const password = "public-search-password-2026";

async function makePage(page: Page, url: string, body: Record<string, string>): Promise<{ id: string }> {
  const created = await page.request.post(`${url}/api/v1/pages`, { data: body });
  expect(created.status()).toBe(201);
  return created.json();
}

async function shareToken(page: Page, url: string, pageId: string): Promise<string> {
  const share = await page.request.post(`${url}/api/shares`, { data: { pageId } });
  expect(share.status()).toBe(201);
  return String((await share.json()).url).replace("/s/", "");
}

function buildLongChildMarkdown(): string {
  const lines: string[] = [];
  for (let i = 1; i <= 75; i++) {
    if (i === 30) {
      lines.push([
        "| 列一 | 列二 |",
        "| --- | --- |",
        "| 说明 | 表内目标单元格 |",
      ].join("\n"));
    } else if (i === 72) {
      lines.push("第 72 段包含深层分享关键词：deepPublicNeedle987 和页内二次命中 sharedInPageHit。");
    } else if (i === 74) {
      lines.push("第 74 段再次出现 sharedInPageHit 用来测试公开页内的上下步进。");
    } else {
      lines.push(`公开长文占位段落第 ${i} 行，用于检验跨页跳转定位与页内查找。`);
    }
  }
  return lines.join("\n\n");
}

test("public share supports Ctrl+K multi-page search with block landing and Ctrl+F in-page find across desktop and mobile", async ({ page, browser }) => {
  const directory = await mkdtemp(join(tmpdir(), "public-search-"));
  const server = await startServer({ dataDir: directory, port: 0, host: "127.0.0.1" });
  try {
    const reg = await page.request.post(`${server.url}/api/auth/register`, {
      data: { handle: "pubsearch", displayName: "pubsearch", password },
    });
    expect(reg.status()).toBe(201);
    const login = await page.request.post(`${server.url}/api/auth/login`, {
      data: { handle: "pubsearch", password },
    });
    expect(login.status()).toBe(200);

    // Unshared private page must never leak into public search
    await makePage(page, server.url, { title: "私有笔记", text: "privateSecretOnly999" });

    // Multi-page shared tree
    const root = await makePage(page, server.url, { title: "公开知识库", text: "首页总览说明" });
    await makePage(page, server.url, { title: "架构总览", parentId: root.id, text: "这里讲解整体结构。" });
    await makePage(page, server.url, {
      title: "长篇实践手册",
      parentId: root.id,
      markdown: buildLongChildMarkdown(),
    });
    const multiToken = await shareToken(page, server.url, root.id);

    // Single-page share
    const single = await makePage(page, server.url, {
      title: "单独分享页",
      text: "单页内出现两次 soloFindWord 和 soloFindWord 供页内查找。",
    });
    const singleToken = await shareToken(page, server.url, single.id);

    const guest = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
    const reader = await guest.newPage();

    // 1. Multi-page share: header search button + isolation + Ctrl+K modal + deep landing
    await reader.goto(`${server.url}/s/${multiToken}`);
    const searchBtn = reader.getByRole("button", { name: "搜索公开页面", exact: true });
    await expect(searchBtn).toBeVisible();

    await searchBtn.click();
    const dialog = reader.getByRole("dialog", { name: "搜索公开页面", exact: true });
    await expect(dialog).toBeVisible();
    const searchInput = dialog.getByRole("textbox", { name: "搜索公开页面", exact: true });
    await expect(searchInput).toBeFocused();

    // Unshared private content must not appear
    await searchInput.fill("privateSecretOnly999");
    await expect(dialog.getByText("没有找到包含「privateSecretOnly999」的公开页面")).toBeVisible();
    await reader.keyboard.press("Escape");
    await expect(dialog).toBeHidden();

    // Ctrl+K opens multi-page search and finds deep paragraph
    await reader.keyboard.press("ControlOrMeta+k");
    await expect(dialog).toBeVisible();
    await searchInput.fill("deepPublicNeedle987");
    const hitOption = dialog.getByRole("option", { name: /长篇实践手册/ });
    await expect(hitOption).toBeVisible();
    await expect(hitOption).toContainText("deepPublicNeedle987");
    await expect(reader.locator(".overlay.is-shown .overlay__card")).toHaveCSS("opacity", "1");
    await reader.screenshot({ path: "test-results/public-search-desktop.png" });

    await searchInput.press("Enter");
    await expect(dialog).toBeHidden();
    await expect(reader.locator(".doc__title")).toHaveText("长篇实践手册");

    const deepRow = reader.locator(".block[data-block-id]", { hasText: "deepPublicNeedle987" }).first();
    await expect(deepRow).toBeVisible();
    await expect.poll(async () => deepRow.evaluate((row) => {
      const surface = row.closest<HTMLElement>(".public-reader__surface")!;
      const sRect = surface.getBoundingClientRect();
      const rRect = row.getBoundingClientRect();
      const reg = (CSS as unknown as { highlights?: { has(name: string): boolean } }).highlights;
      return surface.scrollTop > 0 && rRect.bottom > sRect.top && rRect.top < sRect.bottom && Boolean(reg?.has("search-landing"));
    })).toBe(true);

    // Table cell search via Ctrl+K
    await reader.keyboard.press("ControlOrMeta+k");
    await expect(dialog).toBeVisible();
    await searchInput.fill("表内目标单元格");
    await expect(dialog.getByRole("option", { name: /长篇实践手册/ })).toBeVisible();
    await reader.keyboard.press("Escape");

    // 2. Public share in-page Ctrl+F find
    await reader.keyboard.press("ControlOrMeta+f");
    const findBar = reader.getByRole("search", { name: "在当前页查找", exact: true });
    const findInput = findBar.getByRole("searchbox", { name: "在当前页查找", exact: true });
    await expect(findBar).toBeVisible();
    await expect(findInput).toBeFocused();
    await findInput.fill("sharedInPageHit");
    await expect(findBar.locator(".page-find__count")).toHaveText("1 / 2");
    await findInput.press("Enter");
    await expect(findBar.locator(".page-find__count")).toHaveText("2 / 2");
    await page.waitForTimeout(50);
    await reader.keyboard.press("Escape");
    await expect(findBar).toHaveCount(0);

    // 3. Single-page share: no multi-page search button or Ctrl+K modal, Ctrl+F still works
    await reader.goto(`${server.url}/s/${singleToken}`);
    await expect(reader.locator(".doc__title")).toHaveText("单独分享页");
    await expect(reader.getByRole("button", { name: "搜索公开页面", exact: true })).toHaveCount(0);
    await reader.keyboard.press("ControlOrMeta+k");
    await expect(dialog).toHaveCount(0);

    await reader.keyboard.press("ControlOrMeta+f");
    await expect(findBar).toBeVisible();
    await findInput.fill("soloFindWord");
    await expect(findBar.locator(".page-find__count")).toHaveText("1 / 2");
    await reader.keyboard.press("Escape");

    // 4. Mobile 390x844: header search button stays single-line with zero horizontal overflow, opens tall BottomSheet
    await reader.setViewportSize({ width: 390, height: 844 });
    await reader.goto(`${server.url}/s/${multiToken}`);
    const mobileSearchBtn = reader.getByRole("button", { name: "搜索公开页面", exact: true });
    await expect(mobileSearchBtn).toBeVisible();
    const mobileOverflow = await reader.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(mobileOverflow).toBeLessThanOrEqual(0);

    await mobileSearchBtn.click();
    const mobileSheet = reader.locator(".bottom-sheet.is-shown.public-search");
    await expect(mobileSheet).toBeVisible();
    const mobileInput = mobileSheet.getByRole("textbox", { name: "搜索公开页面", exact: true });
    await mobileInput.fill("架构");
    const archOption = mobileSheet.getByRole("option", { name: /^架构总览/ });
    await expect(archOption).toBeVisible();
    await expect(mobileSheet).toHaveCSS("opacity", "1");
    await expect(mobileSheet).toHaveCSS("transform", "none");
    await reader.screenshot({ path: "test-results/public-search-mobile.png" });

    await archOption.click();
    await expect(mobileSheet).toBeHidden();
    await expect(reader.locator(".doc__title")).toHaveText("架构总览");

    await guest.close();
  } finally {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});
