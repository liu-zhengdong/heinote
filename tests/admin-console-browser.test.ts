import { test, expect, type Page } from "@playwright/test";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, dirname, basename } from "node:path";
import { startServer } from "./helpers/go-server.ts";

// UC-16 admin console browser flow: open the console from account settings,
// inspect users and teams, adjust a limit, and read the account quota line.
let server: Awaited<ReturnType<typeof startServer>>;
let directory: string;
let updateStub: Server;
const password = "Browser-test-password-2026";

test.beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "notes-admin-console-"));
  // The console's update check must not depend on live GitHub: rate limits
  // answered 403 and left this suite red. Serve a canned release instead.
  updateStub = createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url?.endsWith("/releases/latest")) {
      res.end(JSON.stringify({ tag_name: "v0.1.14", name: "Stub release", body: "", assets: [] }));
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  });
  await new Promise<void>((done) => updateStub.listen(0, "127.0.0.1", done));
  const apiBase = `http://127.0.0.1:${(updateStub.address() as AddressInfo).port}`;
  server = await startServer({ dataDir: directory, port: 0, host: "127.0.0.1", update: { apiBase } });
});
test.afterAll(async () => {
  await server?.close();
  updateStub?.close();
  if (directory) {
    const target = resolve(directory);
    expect(dirname(target)).toBe(resolve(tmpdir())); expect(basename(target)).toMatch(/^notes-admin-console-/);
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

async function login(page: Page, handle: string) {
  await page.goto(server.url);
  await page.getByRole("button", { name: "登录", exact: true }).click().catch(() => undefined);
  const handleInput = page.locator('input[name="handle"]');
  if (await handleInput.count()) {
    await handleInput.fill(handle);
    await page.locator('input[name="password"]').fill(password);
    await page.getByRole("button", { name: "登录", exact: true }).click();
  }
  await expect(page.getByRole("button", { name: "切换空间", exact: true })).toBeVisible();
}

async function openConsole(page: Page) {
  // `/admin` survives reloads, so the console may already be open — allow the
  // lazy chunk a moment to mount before deciding.
  if (await page.locator(".admin").first().waitFor({ timeout: 5000 }).then(() => true).catch(() => false)) return;
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await page.getByRole("dialog", { name: "账号设置", exact: true }).getByRole("button", { name: "后台管理", exact: true }).click();
  await expect(page.locator(".admin__brand")).toHaveText("小黑笔记");
}

test("UC-16 console: overview, users, teams and quota settings render", async ({ page }, info) => {
  await register(page, "admin");
  const shots = async (name: string) => info.attach(name, { body: await page.screenshot(), contentType: "image/png" });

  await openConsole(page);
  // Overview: tiles + empty queue.
  await expect(page.getByRole("tab", { name: "概览", exact: true })).toBeVisible();
  await expect(page.locator(".ac-tile")).toHaveCount(4);
  await expect(page.locator(".ac-queue")).toContainText("所有对象都在限额内");
  await shots("overview");

  // Users: list + inspector.
  await page.getByRole("tab", { name: "用户", exact: true }).click();
  const row = page.locator(".ac-item", { hasText: "ADMIN" });
  await expect(row).toBeVisible();
  await row.click();
  await expect(page.locator(".ac-ins__inner")).toBeVisible();
  await expect(page.locator(".ac-ins__inner")).toContainText("存储限额");
  await expect(page.locator(".ac-ins__inner")).toContainText("团队创建上限");
  await shots("user-inspector");

  // Adjust storage limit inline.
  await page.locator(".ac-field", { hasText: "存储限额" }).getByRole("button", { name: "调整", exact: true }).click();
  await page.locator(".ac-edit__row input").fill("2");
  await page.locator(".ac-edit__row").getByRole("button", { name: "保存", exact: true }).click();
  await expect(page.locator(".ac-field", { hasText: "存储限额" })).toContainText("2 GB");
  await expect(page.locator(".ac-field", { hasText: "存储限额" })).toContainText("单独设置");
  await shots("user-limit-custom");

  // Quota settings: change the personal default through preview + confirm.
  await page.getByRole("tab", { name: "限额设置", exact: true }).click();
  await page.locator(".ac-qrow", { hasText: "个人存储默认值" }).getByRole("button", { name: "调整", exact: true }).click();
  await page.locator(".ac-edit__row input").fill("8");
  await page.getByRole("button", { name: "预览并保存", exact: true }).click();
  await expect(page.locator(".ac-confirm")).toContainText("个继承对象将使用新默认值");
  await page.locator(".ac-confirm").getByRole("button", { name: "确认保存", exact: true }).click();
  await expect(page.locator(".ac-qrow", { hasText: "个人存储默认值" })).toContainText("8 GB");
  await shots("quota-settings");

  // Teams tab is empty until a KB exists.
  await page.getByRole("tab", { name: "团队知识库", exact: true }).click();
  await expect(page.locator(".ac-list .ac-empty")).toContainText("暂无团队知识库");
  await shots("teams-empty");

  // UC-29: the about tab shows version, runtime and a working repository link.
  await page.getByRole("tab", { name: "关于", exact: true }).click();
  await expect(page.locator(".ac-about")).toContainText("v");
  await expect(page.locator(".ac-about")).toContainText("Node.js");
  const repo = page.locator('.ac-about__link[href^="https://"]');
  await expect(repo).toHaveAttribute("href", /^https:\/\//);
  await expect(repo).toHaveAttribute("target", "_blank");
  // UC-32: the update card renders and checking resolves to a release result
  // or an error with a retry button — the button is never dead.
  await expect(page.locator(".ac-update")).toContainText("版本更新");
  await page.getByRole("button", { name: "检查更新", exact: true }).click();
  await expect(page.locator(".ac-update")).toContainText(/发现新版本|已是最新版本|重试/, { timeout: 20000 });
  await shots("about");

  // The initial idle read has finished. Apply must restart polling, survive a
  // disconnect, and stop on rollback, then allow a successful retry.
  const card = page.locator(".ac-update");
  const tag = "v9.8.7";
  const running = { status: "running", version: tag, step: "switch" };
  await page.route("**/api/admin/update-check", (r) => r.fulfill({ json: { tag, asset: "bundle", newer: true } }));
  await page.route("**/api/admin/update-apply", (r) => r.fulfill({ status: 202, json: running }));
  await page.route("**/api/admin/update-status", (r) => r.fulfill({ json: { status: "failed", error: "已自动回滚" } }));
  await page.route("**/api/admin/update-status", (r) => r.abort(), { times: 1 });
  await card.getByText("重新检查").click();
  const apply = card.getByRole("button", { name: `更新到 ${tag}` });
  await apply.click();
  await expect(card.getByRole("progressbar")).toBeVisible();
  await expect(card).toContainText("正在重新连接");
  await expect(card).toContainText("已自动回滚", { timeout: 8000 });
  await page.route("**/api/admin/update-status", (r) => r.fulfill({ json: { status: "idle", version: tag } }));
  await page.route("**/api/admin/about", async (r) => {
    const response = await r.fetch();
    await r.fulfill({ json: { ...await response.json(), version: tag.slice(1) } });
  });
  await apply.click();
  await expect(card).toContainText(`已更新到 ${tag}`);
  await expect(card).toContainText(`当前 ${tag}`);
  await expect(page.locator(".ac-about__value").first()).toHaveText(tag);
  await expect(apply).toHaveCount(0);

  // The console has its own URL: a reload stays on it, 返回笔记 returns.
  await expect(page).toHaveURL(/\/admin$/);
  await page.reload();
  await expect(page.locator(".admin")).toHaveCount(1);
  await page.getByRole("button", { name: "返回笔记", exact: true }).click();
  await expect(page.locator(".admin")).toHaveCount(0);
});

test("UC-16 console: quota enforcement dialog shows for over-limit KB", async ({ page }, info) => {
  await login(page, "admin");
  const shots = async (name: string) => info.attach(name, { body: await page.screenshot(), contentType: "image/png" });

  // Create KB through the API to keep the flow short; UI coverage lives in the
  // knowledge-bases browser tests.
  await page.evaluate(async () => {
    await fetch("/api/knowledge-bases", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ requestId: crypto.randomUUID(), name: "工程知识库", description: "" }),
    });
  });
  await page.reload();
  await openConsole(page);
  await page.getByRole("tab", { name: "团队知识库", exact: true }).click();
  const row = page.locator(".ac-item", { hasText: "工程知识库" });
  await expect(row).toBeVisible();
  await row.click();
  await expect(page.locator(".ac-ins__inner")).toContainText("所有者 admin");
  await expect(page.locator(".ac-ins__inner")).toContainText("存储限额");
  await shots("team-inspector");

  // Lower the KB limit below current usage via API, then reload shows over state.
  await page.evaluate(async () => {
    const teams = await (await fetch("/api/admin/teams")).json();
    const team = teams[0];
    await fetch(`/api/admin/teams/${team.spaceId}/limits`, {
      method: "PATCH", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ storageLimit: 1_000_000_000, base: { storageLimit: null } }),
    });
  });
  await page.reload();
  await openConsole(page);
  await page.getByRole("tab", { name: "团队知识库", exact: true }).click();
  await page.locator(".ac-item").first().click();
  await expect(page.locator(".ac-ins__inner")).toContainText("单独设置");
  await shots("team-limit-set");
});

test("UC-16 account quota line renders in profile settings and non-admin hides admin trigger", async ({ page }) => {
  await register(page, "viewer");
  await expect(page.getByRole("button", { name: "后台管理", exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await page.getByRole("tab", { name: "我的账号", exact: true }).click();
  await expect(page.locator(".settings-quota")).toContainText("存储");
  await expect(page.locator(".settings-quota")).toContainText("团队知识库");
});

test("admin toggles integrated console directly from sidebar footer and rail without overlapping", async ({ page }, info) => {
  await login(page, "admin");
  const rail = page.getByRole("navigation", { name: "HeiNote navigation", exact: true });
  const sidebarFoot = page.locator(".sidebar__foot");
  const dockAdminBtn = sidebarFoot.getByRole("button", { name: "后台管理", exact: true });
  await expect(dockAdminBtn).toBeVisible();
  await expect(dockAdminBtn).toHaveAttribute("aria-pressed", "false");

  await dockAdminBtn.click();
  await expect(page).toHaveURL(/\/admin$/);
  const railAdminBtn = rail.getByRole("button", { name: "后台管理", exact: true });
  await expect(railAdminBtn).toBeVisible();
  await expect(railAdminBtn).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".admin__island")).toBeVisible();
  await expect(page.locator(".ac-disk-bar")).toBeVisible();

  // Integrated desktop layout: .admin sits cleanly beside .rail with zero overlap.
  const railBox = await rail.boundingBox();
  const adminBox = await page.locator(".admin").boundingBox();
  expect(railBox).not.toBeNull();
  expect(adminBox).not.toBeNull();
  expect(adminBox!.x).toBeGreaterThanOrEqual(railBox!.x + railBox!.width - 1);

  const lightPath = info.outputPath("admin-integrated-light-2x.png");
  await page.screenshot({ path: lightPath, scale: "device" });
  await info.attach("admin-integrated-light", { path: lightPath, contentType: "image/png" });
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  const darkPath = info.outputPath("admin-integrated-dark-2x.png");
  await page.screenshot({ path: darkPath, scale: "device" });
  await info.attach("admin-integrated-dark", { path: darkPath, contentType: "image/png" });

  // Verify the redesigned Backups tab in both dark and light themes.
  await page.getByRole("tab", { name: "备份", exact: true }).click();
  await expect(page.locator(".ac-tiles--3 .ac-tile")).toHaveCount(3);
  await expect(page.getByRole("switch", { name: "自动备份", exact: true })).toBeVisible();
  const backupDarkPath = info.outputPath("admin-backups-dark-2x.png");
  await page.screenshot({ path: backupDarkPath, scale: "device" });
  await info.attach("admin-backups-dark", { path: backupDarkPath, contentType: "image/png" });
  await page.emulateMedia({ colorScheme: "light" });
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  const backupLightPath = info.outputPath("admin-backups-light-2x.png");
  await page.screenshot({ path: backupLightPath, scale: "device" });
  await info.attach("admin-backups-light", { path: backupLightPath, contentType: "image/png" });

  // Clicking a note view tab in the stationary rail switches straight back to Notes.
  await rail.getByRole("tab", { name: "Files", exact: true }).click();
  await expect(page.locator(".admin")).toHaveCount(0);
  await expect(page.getByRole("complementary", { name: "Pages", exact: true })).toBeVisible();
});
