import { test, expect, type Page } from "@playwright/test";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { startServer } from "./helpers/go-server.ts";

function detectLanAddresses(): Array<{ name: string; address: string }> {
  const out: Array<{ name: string; address: string }> = [];
  for (const [name, list] of Object.entries(networkInterfaces())) {
    for (const info of list ?? []) {
      if (info.internal || info.family !== "IPv4") continue;
      if (/^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(info.address)) {
        out.push({ name, address: info.address });
      }
    }
  }
  return out;
}

test.use({ trace: "off", screenshot: "off", video: "off" });

const PASSWORD = "Desktop-export-password-2026!";
const DESKTOP_SECRET = "desktop-export-browser-secret-0123456789";

async function register(page: Page, serverUrl: string, handle: string) {
  await page.goto(serverUrl);
  await page.getByRole("button", { name: "创建账号", exact: true }).click();
  await page.locator('input[name="handle"]').fill(handle);
  await page.locator('input[name="displayName"]').fill(handle);
  await page.locator('input[name="password"]').fill(PASSWORD);
  await page.getByRole("button", { name: "注册", exact: true }).click();
  await expect(page.getByRole("button", { name: "切换空间", exact: true })).toBeVisible();
}

async function createToken(page: Page): Promise<string> {
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await page.getByRole("tab", { name: "Agent 令牌", exact: true }).click();
  await page.getByRole("button", { name: "新建令牌", exact: true }).click();
  await page.locator('input[name="tokenName"]').fill("desktop-export-e2e");
  await page.getByRole("radio", { name: "读写", exact: true }).click();
  await page.getByRole("button", { name: "创建", exact: true }).click();
  const value = await page.getByLabel("令牌", { exact: true }).inputValue();
  await page.getByRole("button", { name: "已保存", exact: true }).click();
  await page.getByRole("button", { name: "关闭设置", exact: true }).click();
  return value;
}

async function injectWailsBridge(page: Page) {
  await page.addInitScript(() => {
    (window as unknown as { __HEINOTE_DESKTOP_SHELL__: string }).__HEINOTE_DESKTOP_SHELL__ = "wails";
    (window as unknown as { __HEINOTE_DESKTOP_PLATFORM__: string }).__HEINOTE_DESKTOP_PLATFORM__ = "darwin";
    (window as unknown as { __HEINOTE_DESKTOP__: unknown }).__HEINOTE_DESKTOP__ = {
      shell: "wails",
      platform: "darwin",
      getState: () => ({ maximized: false, fullscreen: false }),
      setState: () => undefined,
      subscribe: () => () => undefined,
      minimize: () => true,
      toggleMaximize: () => true,
      close: () => true,
      setTheme: () => true,
      requestState: () => true,
      startDrag: () => true,
      toggleTitlebarDoubleClick: () => true,
    };
    const applyAttrs = () => {
      if (document.documentElement) {
        document.documentElement.dataset.desktopShell = "wails";
        document.documentElement.dataset.desktopPlatform = "darwin";
      }
    };
    applyAttrs();
    document.addEventListener("DOMContentLoaded", applyAttrs, { once: true });
  });
}

test("Issues #30/#31: Desktop WebView native Save As dialog (cancel vs save + reveal) and browser objective toast", async ({ browser }) => {
  const dataDir = await mkdtemp(join(tmpdir(), "notes-desktop-export-e2e-data-"));
  const outDir = await mkdtemp(join(tmpdir(), "notes-desktop-export-e2e-out-"));
  let dialogMode: "save" | "cancel" = "cancel";
  const revealed: string[] = [];
  const lan = detectLanAddresses()[0]?.address;
  let cancel = Promise.withResolvers<void>();
  let opened = 0;

  const server = await startServer({
    dataDir,
    host: lan ? "0.0.0.0" : "127.0.0.1",
    port: 0,
    github: null,
    registrationOpen: true,
    desktopSecret: DESKTOP_SECRET,
    desktopControlUrl: "http://127.0.0.1:49998",
    desktopExport: { defaultDir: outDir },
  });

  try {
    // 1. Desktop WebView context (stub only the native OS Save-As / Finder dialog endpoints
    // so CI/headless runs never pop real osascript dialogs; backend native runner behavior
    // is verified directly in backend/internal/site/site_test.go).
    const desktopCtx = await browser.newContext();
    const page = await desktopCtx.newPage();
    await injectWailsBridge(page);

    let dialogBusy = false;
    const revealTokens = new Map<string, string>();
    await page.route("**/api/admin/desktop-export/**", async (route) => {
      const req = route.request();
      const pathname = new URL(req.url()).pathname;
      if (pathname === "/api/admin/desktop-export/reveal") {
        const body = req.postDataJSON() as { token?: string; path?: string };
        const target = body.token ? revealTokens.get(body.token) : body.path;
        if (!target) {
          await route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ error: "not found" }) });
          return;
        }
        revealed.push(target);
        await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true }) });
        return;
      }
      if (dialogBusy) {
        await route.fulfill({
          status: 409,
          contentType: "application/json",
          body: JSON.stringify({ error: "当前已有保存对话框正在打开。", code: "desktop_dialog_busy" }),
        });
        return;
      }
      dialogBusy = true;
      try {
        if (dialogMode === "cancel") {
          opened++;
          await cancel.promise;
          await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ saved: false, cancelled: true }) });
          return;
        }
        if (pathname === "/api/admin/desktop-export/save") {
          const fileName = new URL(req.url()).searchParams.get("name") || "export";
          const outPath = join(outDir, fileName);
          const buf = req.postDataBuffer() ?? Buffer.alloc(0);
          await writeFile(outPath, buf);
          const revealToken = `tok-${revealTokens.size + 1}`;
          revealTokens.set(revealToken, outPath);
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ saved: true, cancelled: false, path: outPath, fileName, bytes: buf.length, revealToken }),
          });
          return;
        }
        if (pathname === "/api/admin/desktop-export/account") {
          const today = new Date().toISOString().slice(0, 10);
          const fileName = `notes-export-${today}.zip`;
          const outPath = join(outDir, fileName);
          const zipRes = await page.request.get(`${new URL(req.url()).origin}/api/account/export`);
          expect(zipRes.status()).toBe(200);
          const buf = await zipRes.body();
          await writeFile(outPath, buf);
          const revealToken = `tok-${revealTokens.size + 1}`;
          revealTokens.set(revealToken, outPath);
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ saved: true, cancelled: false, path: outPath, fileName, bytes: buf.length, revealToken }),
          });
          return;
        }
        await route.continue();
      } finally {
        dialogBusy = false;
      }
    });

    await register(page, server.url, "desktop_owner");
    // The launcher mints on loopback, then opens the WebView on the LAN URL.
    const ticket = await fetch(`${server.url}/api/auth/desktop/ticket`, {
      method: "POST", headers: { "x-desktop-secret": DESKTOP_SECRET },
    });
    expect(ticket.status).toBe(201);
    const origin = lan ? `http://${lan}:${server.port}` : server.url;
    await page.goto(`${origin}/api/auth/desktop/enter?ticket=${encodeURIComponent((await ticket.json()).ticket)}`);
    await expect(page.getByRole("button", { name: "切换空间", exact: true })).toBeVisible();
    expect(new URL(page.url()).origin).toBe(origin);
    const token = await createToken(page);
    const created = await fetch(`${server.url}/api/v1/pages`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        title: "stevedb.sql",
        markdown: "```sql\nCREATE TABLE users (id INT);\nSELECT * FROM users;\n```",
      }),
    });
    expect(created.status).toBe(201);

    await page.reload();
    await page.locator(".tree-row__main").filter({ hasText: "stevedb.sql" }).first().click();
    await page.getByRole("button", { name: "More page actions", exact: true }).click();
    await page.getByRole("menuitem", { name: "导出…", exact: true }).click();

    const dialog = page.locator(".export-dialog");
    await expect(dialog.getByRole("radio").first()).toContainText("原文件（.sql）");
    await expect(dialog.getByRole("radio").first()).toHaveAttribute("aria-checked", "true");

    // Cancel Save As -> no file written, no false success toast, dialog stays open
    dialogMode = "cancel";
    await dialog.getByRole("button", { name: "导出", exact: true }).click();
    await expect.poll(() => opened).toBe(1);
    await expect(dialog.getByRole("button", { name: "导出中…" })).toBeDisabled();
    const duplicate = await page.evaluate(async () => {
      const res = await fetch("/api/admin/desktop-export/account", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      return { status: res.status, body: await res.json() };
    });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.code).toBe("desktop_dialog_busy");
    cancel.resolve();
    await expect(dialog.getByRole("button", { name: "导出", exact: true })).toBeEnabled();
    await expect(page.locator(".toast")).toHaveCount(0);
    expect(existsSync(join(outDir, "stevedb.sql"))).toBe(false);

    // Confirm Save As -> real file written to disk, toast shows path + "打开所在文件夹"
    dialogMode = "save";
    await dialog.getByRole("button", { name: "导出", exact: true }).click();
    const savedSqlPath = join(outDir, "stevedb.sql");
    await expect(page.locator(".toast")).toContainText(`已保存到 ${savedSqlPath}`);
    expect(await readFile(savedSqlPath, "utf8")).toBe("CREATE TABLE users (id INT);\nSELECT * FROM users;");

    await page.locator(".toast__action", { hasText: "打开所在文件夹" }).click();
    await expect.poll(() => revealed.length).toBe(1);
    expect(revealed[0]).toBe(savedSqlPath);

    // DataExport in Settings -> Data (Desktop WebView)
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await page.getByRole("tab", { name: "数据", exact: true }).click();

    // Cancel -> no saved status shown
    cancel = Promise.withResolvers<void>();
    dialogMode = "cancel";
    await page.locator('[data-setting="export-download"]').click();
    await expect.poll(() => opened).toBe(2);
    await expect(page.locator('[data-setting="export-download"]')).toBeDisabled();
    cancel.resolve();
    await expect(page.locator('[data-setting="export-download"]')).toBeEnabled();
    await expect(page.getByTestId("desktop-export-saved")).toHaveCount(0);

    // Save -> ZIP written to disk, path + reveal button shown in status area
    dialogMode = "save";
    await page.locator('[data-setting="export-download"]').click();
    const savedBox = page.getByTestId("desktop-export-saved");
    await expect(savedBox).toBeVisible();
    await expect(savedBox).toContainText(outDir);
    await expect(savedBox).toContainText(".zip");

    await page.getByTestId("desktop-export-reveal").click();
    await expect.poll(() => revealed.length).toBe(2);
    expect(revealed[1]).toMatch(/notes-export-\d{4}-\d{2}-\d{2}\.zip$/);
    const zipBytes = await readFile(revealed[1]);
    expect(zipBytes.subarray(0, 2).toString("ascii")).toBe("PK");

    await desktopCtx.close();

    // 2. Normal browser context (NO window.__HEINOTE_DESKTOP__) -> uses browser download & objective copy
    const webCtx = await browser.newContext();
    const webPage = await webCtx.newPage();
    await webPage.goto(server.url);
    await webPage.locator('input[name="handle"]').fill("desktop_owner");
    await webPage.locator('input[name="password"]').fill(PASSWORD);
    await webPage.getByRole("button", { name: "登录", exact: true }).click();
    await expect(webPage.getByRole("button", { name: "切换空间", exact: true })).toBeVisible();

    await webPage.locator(".tree-row__main").filter({ hasText: "stevedb.sql" }).first().click();
    await webPage.getByRole("button", { name: "More page actions", exact: true }).click();
    await webPage.getByRole("menuitem", { name: "导出…", exact: true }).click();
    const webDialog = webPage.locator(".export-dialog");
    const dlPromise = webPage.waitForEvent("download");
    await webDialog.getByRole("button", { name: "导出", exact: true }).click();
    const dl = await dlPromise;
    expect(dl.suggestedFilename()).toBe("stevedb.sql");
    await expect(webPage.locator(".toast")).toContainText("已开始下载 stevedb.sql，请在浏览器下载列表查看");

    await webCtx.close();
  } finally {
    cancel.resolve();
    await server.close();
    await rm(dataDir, { recursive: true, force: true });
    await rm(outDir, { recursive: true, force: true });
  }
});
