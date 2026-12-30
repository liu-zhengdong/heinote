import { test, expect } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer } from "./helpers/go-server.ts";

test.use({ trace: "off", screenshot: "off", video: "off" });

test("web settings renders site QR and one-time passwordless QR login end-to-end", async ({ browser, page }) => {
  const dataDir = await mkdtemp(join(tmpdir(), "notes-qr-connect-browser-"));
  const server = await startServer({
    dataDir,
    host: "127.0.0.1",
    port: 0,
    github: null,
    registrationOpen: true,
    lanAddresses: [
      { address: "192.168.10.22", iface: "en0", virtual: false, preferred: true },
      { address: "10.0.0.8", iface: "en1", virtual: false, preferred: false },
    ],
  });

  try {
    // 1. Register on desktop browser.
    await page.goto(server.url);
    await page.getByRole("button", { name: "创建账号", exact: true }).click();
    await page.locator('input[name="handle"]').fill("zhengdong");
    await page.locator('input[name="displayName"]').fill("刘政东");
    await page.locator('input[name="password"]').fill("qr-e2e-password-123");
    await page.getByRole("button", { name: "注册", exact: true }).click();
    await expect(page.getByRole("button", { name: "切换空间", exact: true })).toBeVisible();

    // 2. Open Settings -> Account -> click "手机扫码连接" nav row -> lands on QR card in Preferences.
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "账号设置", exact: true });
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: /手机扫码连接/ }).click();

    const qrSection = dialog.locator('[data-setting="mobile-connect"]');
    await expect(qrSection).toBeVisible();
    await expect(qrSection.locator(".settings-qr__frame svg path")).toBeVisible();
    // Multiple LAN origins are selectable.
    const originSelect = qrSection.getByLabel("选择供手机访问的站点地址");
    await expect(originSelect).toBeVisible();
    await expect(originSelect).toHaveValue(/^http:\/\/192\.168\.10\.22:\d+$/);

    // 3. Switch to one-time passwordless login QR and intercept the minted code.
    const createRespPromise = page.waitForResponse((res) =>
      res.url().endsWith("/api/auth/qr/create") && res.request().method() === "POST",
    );
    await qrSection.getByRole("radio", { name: "含免密登录", exact: true }).click();
    const createResp = await createRespPromise;
    expect(createResp.status()).toBe(201);
    const { code } = await createResp.json() as { code: string };
    expect(code.length).toBeGreaterThanOrEqual(24);
    await expect(qrSection.getByText(/免密 · \d:\d\d/)).toBeVisible();

    // 4. Simulate a fresh mobile device scanning the URL fragment (`/#qr_login=<code>`).
    const mobileContext = await browser.newContext();
    const mobilePage = await mobileContext.newPage();
    try {
      await mobilePage.goto(`${server.url}/#qr_login=${encodeURIComponent(code)}`);
      const mobileSwitcher = mobilePage.getByRole("button", { name: "切换空间", exact: true });
      await expect(mobileSwitcher).toBeVisible({ timeout: 10_000 });
      await expect(mobileSwitcher.locator(".space-switcher__user")).toHaveText("刘政东");
      // Fragment must be scrubbed from the address bar immediately.
      expect(new URL(mobilePage.url()).hash).toBe("");
    } finally {
      await mobileContext.close();
    }

    // 5. Desktop card polls status and reflects redeemed login automatically.
    await expect(qrSection.getByText("已在新设备登录")).toBeVisible({ timeout: 6_000 });

    // 6. Replaying the consumed code on a third device fails cleanly on the login gate.
    const replayContext = await browser.newContext();
    const replayPage = await replayContext.newPage();
    try {
      await replayPage.goto(`${server.url}/#qr_login=${encodeURIComponent(code)}`);
      await expect(replayPage.getByRole("alert")).toContainText("已失效或已被使用");
      expect(new URL(replayPage.url()).hash).toBe("");
    } finally {
      await replayContext.close();
    }
  } finally {
    await server.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});
