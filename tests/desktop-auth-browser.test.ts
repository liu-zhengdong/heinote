import { test, expect } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer } from "../server/index.ts";

test.use({ trace: "off", screenshot: "off", video: "off" });

async function mintTicket(baseUrl: string, secret: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/auth/desktop/ticket`, {
    method: "POST",
    headers: { "x-desktop-secret": secret },
  });
  expect(res.status).toBe(201);
  const body = await res.json() as { ticket: string };
  return body.ticket;
}

test("desktop first-run name onboarding, password setup in settings, and ticket auto-login", async ({ page, context }) => {
  const desktopSecret = "desktop-e2e-secret-0123456789abcdef";
  const dataDir = await mkdtemp(join(tmpdir(), "notes-desktop-auth-browser-"));
  const server = await startServer({
    dataDir,
    host: "127.0.0.1",
    port: 0,
    github: null,
    registrationOpen: false,
    desktopSecret,
  });

  try {
    // 1. Desktop launcher opens browser with one-time entry ticket on fresh DB.
    const firstTicket = await mintTicket(server.url, desktopSecret);
    await page.goto(`${server.url}/api/auth/desktop/enter?ticket=${encodeURIComponent(firstTicket)}`);

    await expect(page.getByRole("heading", { name: "欢迎使用小黑笔记" })).toBeVisible();
    await expect(page.locator('input[name="password"]')).toHaveCount(0);
    await page.locator('input[name="displayName"]').fill("张三");
    await page.getByRole("button", { name: "开始使用", exact: true }).click();

    const switcher = page.getByRole("button", { name: "切换空间", exact: true });
    await expect(switcher).toBeVisible();
    await expect(switcher.locator(".space-switcher__user")).toHaveText("张三");

    // 2. Open Account Settings and set a password for cross-device login.
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "账号设置", exact: true });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText("未设置密码", { exact: true })).toBeVisible();

    await dialog.getByRole("button", { name: "设置密码", exact: true }).click();
    await expect(dialog.getByText("设置后，可在手机或其他电脑使用账号 @owner 与密码登录。")).toBeVisible();
    await dialog.locator('input[name="newPassword"]').fill("desktop-cross-device-pw");
    await dialog.locator('input[name="confirmPassword"]').fill("desktop-cross-device-pw");
    await dialog.getByRole("button", { name: "保存密码", exact: true }).click();
    await expect(dialog.getByText("已设置密码", { exact: true })).toBeVisible();

    // 3. Clear cookies (simulating session expiry) and re-enter via desktop ticket.
    await context.clearCookies();
    const reentryTicket = await mintTicket(server.url, desktopSecret);
    await page.goto(`${server.url}/api/auth/desktop/enter?ticket=${encodeURIComponent(reentryTicket)}`);
    await expect(switcher).toBeVisible();
    await expect(switcher.locator(".space-switcher__user")).toHaveText("张三");

    // 4. Sign out and verify password login works on the standard login screen.
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await dialog.getByRole("button", { name: "退出登录", exact: true }).click();
    await expect(page.getByRole("heading", { name: "登录" })).toBeVisible();

    await page.locator('input[name="handle"]').fill("owner");
    await page.locator('input[name="password"]').fill("desktop-cross-device-pw");
    await page.getByRole("button", { name: "登录", exact: true }).click();
    await expect(switcher).toBeVisible();
    await expect(switcher.locator(".space-switcher__user")).toHaveText("张三");
  } finally {
    await server.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});
