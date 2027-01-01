import { test, expect } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer } from "./helpers/go-server.ts";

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
    await expect(dialog.getByText("本机桌面端免密进入；跨设备登录需先设置密码", { exact: true })).toBeVisible();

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

test("desktop agent onboarding card shows stable local URL and approves pending agent request in-app via live toast", async ({ page }) => {
  const desktopSecret = "desktop-agent-e2e-secret-0123456789";
  const dataDir = await mkdtemp(join(tmpdir(), "notes-desktop-agent-browser-"));
  const server = await startServer({
    dataDir,
    host: "127.0.0.1",
    port: 0,
    github: null,
    registrationOpen: false,
    desktopSecret,
    lanAddresses: [{ address: "192.168.50.88", iface: "en0", virtual: false, preferred: true }],
  });

  try {
    const ticket = await mintTicket(server.url, desktopSecret);
    await page.goto(`${server.url}/api/auth/desktop/enter?ticket=${encodeURIComponent(ticket)}`);
    await page.locator('input[name="displayName"]').fill("李四");
    await page.getByRole("button", { name: "开始使用", exact: true }).click();

    const switcher = page.getByRole("button", { name: "切换空间", exact: true });
    await expect(switcher).toBeVisible();

    // Wait briefly so the workspace WebSocket subscribes to auth_requests before agent calls.
    await page.waitForTimeout(300);

    // Local agent initiates self-bootstrap auth request.
    const createReq = await fetch(`${server.url}/api/v1/auth/requests`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Claude Code", access: "write" }),
    });
    expect(createReq.status).toBe(201);
    const { id: requestId } = await createReq.json() as { id: string };

    // Live toast alerts the user and jumps straight to Settings -> Agent Tokens.
    const toastAction = page.getByRole("button", { name: "去批准", exact: true });
    await expect(toastAction).toBeVisible();
    await toastAction.click();

    const dialog = page.getByRole("dialog", { name: "账号设置", exact: true });
    await expect(dialog).toBeVisible();

    // Agent connection card defaults to stable loopback URL and can toggle to LAN URL.
    const urlInput = dialog.getByRole("textbox", { name: "Agent 接入地址", exact: true });
    await expect(urlInput).toHaveValue(`http://127.0.0.1:${server.port}`);
    await dialog.getByRole("radio", { name: "局域网", exact: true }).click();
    await expect(urlInput).toHaveValue(`http://192.168.50.88:${server.port}`);
    await dialog.getByRole("radio", { name: "本机", exact: true }).click();
    await expect(urlInput).toHaveValue(`http://127.0.0.1:${server.port}`);

    // Pending agent request is displayed right inside Agent Tokens and can be approved in-app.
    const pendingSection = dialog.getByRole("region", { name: "待批准的 Agent 请求", exact: true });
    await expect(pendingSection).toBeVisible();
    await expect(pendingSection.getByText("Claude Code")).toBeVisible();
    await pendingSection.getByRole("button", { name: "批准", exact: true }).click();

    await expect(pendingSection).toHaveCount(0);
    await expect(dialog.getByRole("button", { name: "令牌「Claude Code」", exact: true })).toBeVisible();

    // Agent polls and gets its one-time token.
    const poll = await fetch(`${server.url}/api/v1/auth/requests/${encodeURIComponent(requestId)}`);
    expect(poll.status).toBe(200);
    const polled = await poll.json() as { status: string; token?: string };
    expect(polled.status).toBe("approved");
    expect(polled.token).toMatch(/^notes_/);
  } finally {
    await server.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("desktop navigate reuses existing browser window in-place across pages and views without reload", async ({ page }) => {
  const desktopSecret = "desktop-reuse-e2e-secret-0123456789";
  const dataDir = await mkdtemp(join(tmpdir(), "notes-desktop-reuse-browser-"));
  const server = await startServer({
    dataDir,
    host: "127.0.0.1",
    port: 0,
    github: null,
    registrationOpen: false,
    desktopSecret,
  });

  try {
    const ticket = await mintTicket(server.url, desktopSecret);
    await page.goto(`${server.url}/api/auth/desktop/enter?ticket=${encodeURIComponent(ticket)}`);
    await page.locator('input[name="displayName"]').fill("窗口复用测试");
    await page.getByRole("button", { name: "开始使用", exact: true }).click();
    await expect(page.getByRole("button", { name: "切换空间", exact: true })).toBeVisible();

    // Create Page A and Page B via browser session API, then open Page A.
    const created = await page.evaluate(async () => {
      const tokenRes = await fetch("/api/tokens", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "temp-e2e-token", access: "write" }),
      });
      const { token } = await tokenRes.json() as { token: string };
      const postPage = async (title: string) => {
        const res = await fetch("/api/v1/pages", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
          body: JSON.stringify({ title, text: `${title} body` }),
        });
        return (await res.json() as { id: string }).id;
      };
      return { pageA: await postPage("复用页面甲"), pageB: await postPage("复用页面乙") };
    });

    await page.goto(`${server.url}/?page=${encodeURIComponent(created.pageA)}`);
    await expect(page.getByLabel("Page title", { exact: true })).toHaveText("复用页面甲");

    await page.evaluate(() => {
      (window as unknown as { __desktopReuseMarker?: string }).__desktopReuseMarker = "alive";
    });

    // Wait until WS client has connected so desktop_navigate delivers to it.
    await expect.poll(async () => {
      const res = await fetch(`${server.url}/api/auth/desktop/navigate`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-desktop-secret": desktopSecret },
        body: JSON.stringify({ path: `/?page=${encodeURIComponent(created.pageB)}` }),
      });
      const body = await res.json() as { delivered: number };
      return body.delivered;
    }, { timeout: 10_000 }).toBe(1);

    await expect(page.getByLabel("Page title", { exact: true })).toHaveText("复用页面乙");
    expect(new URL(page.url()).searchParams.get("page")).toBe(created.pageB);
    expect(await page.evaluate(() => (window as unknown as { __desktopReuseMarker?: string }).__desktopReuseMarker)).toBe("alive");

    // Navigate to memos view in-place without reload.
    const memoRes = await fetch(`${server.url}/api/auth/desktop/navigate`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-desktop-secret": desktopSecret },
      body: JSON.stringify({ path: "/?action=memo" }),
    });
    expect(memoRes.status).toBe(200);
    expect((await memoRes.json() as { delivered: number }).delivered).toBe(1);
    await expect(page.locator(".memo-composer")).toBeVisible();
    expect(await page.evaluate(() => (window as unknown as { __desktopReuseMarker?: string }).__desktopReuseMarker)).toBe("alive");

    // Switch back from memos to Page A in-place without reload.
    const backRes = await fetch(`${server.url}/api/auth/desktop/navigate`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-desktop-secret": desktopSecret },
      body: JSON.stringify({ path: `/?page=${encodeURIComponent(created.pageA)}` }),
    });
    expect(backRes.status).toBe(200);
    expect((await backRes.json() as { delivered: number }).delivered).toBe(1);
    await expect(page.getByLabel("Page title", { exact: true })).toHaveText("复用页面甲");
    expect(await page.evaluate(() => (window as unknown as { __desktopReuseMarker?: string }).__desktopReuseMarker)).toBe("alive");
  } finally {
    await server.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});
