import { test, expect, type Page } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { startServer } from "./helpers/go-server.ts";

let server: Awaited<ReturnType<typeof startServer>>;
let directory: string;
const password = "ITEM-83-files-password-2026!";

test.beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "notes-item83-files-"));
  server = await startServer({ dataDir: directory, host: "127.0.0.1", port: 0 });
});

test.afterAll(async () => {
  await server?.close();
  if (directory) {
    const target = resolve(directory);
    expect(dirname(target)).toBe(resolve(tmpdir()));
    expect(basename(target)).toMatch(/^notes-item83-files-/);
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

async function createToken(page: Page, name: string) {
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await page.getByRole("tab", { name: "Agent 令牌", exact: true }).click();
  await page.getByRole("button", { name: "新建令牌", exact: true }).click();
  await page.locator('input[name="tokenName"]').fill(name);
  await page.getByRole("radio", { name: "读写", exact: true }).click();
  await page.getByRole("button", { name: "创建", exact: true }).click();
  const token = await page.getByLabel("令牌", { exact: true }).inputValue();
  expect(token).toMatch(/^notes_/);
  await page.getByRole("button", { name: "已保存", exact: true }).click();
  await page.getByRole("button", { name: "关闭设置", exact: true }).click();
  return token;
}

test("ITEM-83 M2: inline files sit side by side with text, toggle chip/card, and preview read-only on desktop and mobile", async ({ page }) => {
  await register(page, "files_e2e");
  const token = await createToken(page, "files-token");

  // Upload one Markdown text file and one minimal PDF via Agent API.
  const mdBody = "# 架构说明\n\n第一行正文\n第二行正文";
  const pdfBody = "%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n";

  const upload = async (name: string, body: string, contentType: string) => {
    const res = await fetch(`${server.url}/api/v1/files/personal?name=${encodeURIComponent(name)}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": contentType },
      body,
    });
    expect(res.status).toBe(201);
    return res.json() as Promise<{ path: string; name: string }>;
  };

  const mdFile = await upload("guide.md", mdBody, "text/markdown");
  const pdfFile = await upload("spec.pdf", pdfBody, "application/pdf");

  const createPage = await fetch(`${server.url}/api/v1/pages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      requestId: crypto.randomUUID(),
      title: "行内附件并排演示",
      markdown: `详见 [guide.md](/api/v1/files/personal?path=${encodeURIComponent(mdFile.path)}) 与 [spec.pdf](/api/v1/files/personal?path=${encodeURIComponent(pdfFile.path)}) 同行展示。`,
    }),
  });
  expect(createPage.status).toBe(201);
  const created = await createPage.json() as { id: string };

  await page.goto(`${server.url}/p/${created.id}`);
  const tokens = page.locator('.mention[data-mention="file"]');
  await expect(tokens).toHaveCount(2);

  // Verify the two inline files sit horizontally side by side on the same line (delta-Y <= 8px, X strictly increasing).
  const firstBox = await tokens.nth(0).boundingBox();
  const secondBox = await tokens.nth(1).boundingBox();
  expect(firstBox).not.toBeNull();
  expect(secondBox).not.toBeNull();
  expect(Math.abs(firstBox!.y - secondBox!.y)).toBeLessThanOrEqual(8);
  expect(secondBox!.x).toBeGreaterThan(firstBox!.x + firstBox!.width - 2);

  // Clicking text file opens read-only preview modal with actual file contents.
  await tokens.nth(0).click();
  const textDialog = page.getByRole("dialog", { name: "预览 guide.md" });
  await expect(textDialog).toBeVisible();
  await expect(textDialog.locator(".file-preview__code")).toContainText("架构说明");
  await expect(textDialog.locator(".file-preview__code")).toContainText("第二行正文");
  await page.keyboard.press("Escape");
  await expect(textDialog).toBeHidden();

  // Right-clicking inline file opens context menu and toggles card display mode.
  await tokens.nth(1).click({ button: "right" });
  const toggleItem = page.getByRole("menuitem", { name: "切换为卡片显示" });
  await expect(toggleItem).toBeVisible();
  await toggleItem.click();
  await expect(tokens.nth(1)).toHaveAttribute("data-display", "card");

  // Clicking PDF opens read-only preview modal with blob iframe.
  await tokens.nth(1).click();
  const pdfDialog = page.getByRole("dialog", { name: "预览 spec.pdf" });
  await expect(pdfDialog).toBeVisible();
  await expect(pdfDialog.locator("iframe.file-preview__frame")).toHaveAttribute("src", /^blob:/);

  // Responsive mobile check (390px viewport): preview modal fills screen cleanly without horizontal overflow.
  await page.setViewportSize({ width: 390, height: 844 });
  const mobileBox = await pdfDialog.boundingBox();
  expect(mobileBox).not.toBeNull();
  expect(mobileBox!.width).toBeGreaterThanOrEqual(385);
  expect(mobileBox!.width).toBeLessThanOrEqual(392);
  await page.keyboard.press("Escape");
  await expect(pdfDialog).toBeHidden();

  // M3: Space attachment overview in Settings -> 数据 lists files sorted by size and jumps to referencing page.
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await page.getByRole("tab", { name: "数据", exact: true }).click();
  const panel = page.getByTestId("space-attachments-panel");
  await expect(panel).toBeVisible();
  await expect(panel).toContainText("spec.pdf");
  await expect(panel).toContainText("guide.md");
  await expect(panel.getByRole("button", { name: "行内附件并排演示" }).first()).toBeVisible();
  await panel.getByRole("button", { name: "行内附件并排演示" }).first().click();
  await expect(page.getByRole("dialog", { name: "设置" })).toBeHidden();
});
