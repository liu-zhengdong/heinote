import { test, expect } from "@playwright/test";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer } from "./helpers/go-server.ts";

test.use({ trace: "off", screenshot: "off", video: "off" });

test("desktop admin console storage location bar, preflight validation, and hot migration UI", async ({ page }) => {
  const secret = "desktop-storage-e2e-secret-0123456789";
  let currentDir = "C:\\Users\\Alice\\AppData\\Local\\HeiNote\\data";
  let isCustom = false;
  let state: "idle" | "migrating" = "idle";
  let openCalls = 0;

  const mockControl = createServer((req, res) => {
    if (req.headers["x-desktop-secret"] !== secret) {
      res.writeHead(403).end("forbidden");
      return;
    }
    let raw = "";
    req.on("data", (chunk) => { raw += String(chunk); });
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.method === "GET" && req.url === "/desktop/storage/status") {
        res.writeHead(200).end(JSON.stringify({
          managed: true,
          supported: true,
          currentDir,
          defaultDir: "C:\\Users\\Alice\\AppData\\Local\\HeiNote\\data",
          isCustom,
          dataBytes: 512_000_000,
          freeBytes: isCustom ? 240_000_000_000 : 2_100_000_000,
          state,
          phase: state === "migrating" ? "copying" : undefined,
        }));
        return;
      }
      if (req.method === "POST" && req.url === "/desktop/storage/inspect") {
        const body = raw ? JSON.parse(raw) as { targetDir?: string } : {};
        const target = String(body.targetDir ?? "").trim();
        if (target === "D:\\") {
          res.writeHead(200).end(JSON.stringify({
            valid: false,
            resolvedDir: "D:\\",
            suggestedDir: "D:\\HeiNoteData",
            nonEmpty: true,
            reason: "不能直接使用磁盘根目录，建议新建子目录（例如 D:\\HeiNoteData）。",
            freeBytes: 240_000_000_000,
            sourceBytes: 512_000_000,
            requiredBytes: 560_000_000,
          }));
          return;
        }
        res.writeHead(200).end(JSON.stringify({
          valid: target.length > 3,
          resolvedDir: target,
          reason: target.length > 3 ? undefined : "请输入完整的绝对路径。",
          freeBytes: 240_000_000_000,
          sourceBytes: 512_000_000,
          requiredBytes: 560_000_000,
        }));
        return;
      }
      if (req.method === "POST" && req.url === "/desktop/storage/pick") {
        res.writeHead(200).end(JSON.stringify({
          cancelled: false,
          path: "D:\\Work",
          nonEmpty: true,
          suggestedDir: "D:\\Work\\HeiNoteData",
        }));
        return;
      }
      if (req.method === "POST" && req.url === "/desktop/storage/open") {
        openCalls += 1;
        res.writeHead(200).end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.method === "POST" && req.url === "/desktop/storage/migrate") {
        const body = raw ? JSON.parse(raw) as { targetDir?: string } : {};
        const nextTarget = String(body.targetDir ?? "").trim();
        state = "migrating";
        setTimeout(() => {
          currentDir = nextTarget;
          isCustom = true;
          state = "idle";
        }, 500);
        res.writeHead(202).end(JSON.stringify({
          managed: true,
          supported: true,
          currentDir,
          defaultDir: "C:\\Users\\Alice\\AppData\\Local\\HeiNote\\data",
          isCustom,
          dataBytes: 512_000_000,
          freeBytes: 2_100_000_000,
          state: "migrating",
          phase: "stopping",
          targetDir: nextTarget,
        }));
        return;
      }
      res.writeHead(404).end();
    });
  });

  await new Promise<void>((resolve) => mockControl.listen(0, "127.0.0.1", resolve));
  const ctrlAddr = mockControl.address();
  expect(ctrlAddr && typeof ctrlAddr === "object").toBeTruthy();
  const controlUrl = `http://127.0.0.1:${(ctrlAddr as { port: number }).port}`;

  const dataDir = await mkdtemp(join(tmpdir(), "notes-desktop-storage-browser-"));
  const server = await startServer({
    dataDir,
    host: "127.0.0.1",
    port: 0,
    github: null,
    registrationOpen: false,
    desktopSecret: secret,
    desktopControlUrl: controlUrl,
  });

  try {
    // 1. Desktop ticket sign-in + first-run onboarding as admin owner.
    const ticketRes = await fetch(`${server.url}/api/auth/desktop/ticket`, {
      method: "POST",
      headers: { "x-desktop-secret": secret },
    });
    expect(ticketRes.status).toBe(201);
    const { ticket } = await ticketRes.json() as { ticket: string };
    await page.goto(`${server.url}/api/auth/desktop/enter?ticket=${encodeURIComponent(ticket)}`);
    await page.locator('input[name="displayName"]').fill("管理员");
    await page.getByRole("button", { name: "开始使用", exact: true }).click();
    await expect(page.getByRole("button", { name: "切换空间", exact: true })).toBeVisible();

    // 2. Navigate directly to Admin Console (/admin).
    await page.goto(`${server.url}/admin`);
    const storageBar = page.getByTestId("desktop-storage-bar");
    await expect(storageBar).toBeVisible();
    await expect(page.getByTestId("desktop-storage-path")).toHaveText("C:\\Users\\Alice\\AppData\\Local\\HeiNote\\data");

    // 3. Open directory button triggers control server.
    await storageBar.getByRole("button", { name: "打开目录" }).click();
    await expect.poll(() => openCalls).toBe(1);

    // 4. Open migration modal, test invalid root path -> one-click suggested subdir.
    await storageBar.getByRole("button", { name: "更改存储位置" }).click();
    const modal = page.getByTestId("desktop-storage-modal");
    await expect(modal).toBeVisible();

    const input = modal.locator("#desktop-storage-target");
    await input.fill("D:\\");
    await expect(modal.getByText(/不能直接使用磁盘根目录/)).toBeVisible();
    await modal.getByRole("button", { name: "改用推荐子目录" }).click();
    await expect(input).toHaveValue("D:\\HeiNoteData");
    await expect(modal.getByText(/目标目录可用/)).toBeVisible();

    // 5. Also test native folder picker suggestion.
    await modal.getByRole("button", { name: "选择文件夹" }).click();
    await expect(input).toHaveValue("D:\\Work\\HeiNoteData");
    await expect(modal.getByText(/所选文件夹非空，已自动指定新建子目录/)).toBeVisible();
    await expect(modal.getByText(/目标目录可用/)).toBeVisible();

    // 6. Start migration -> waits until idle & updates Overview and About tabs.
    await modal.getByRole("button", { name: "开始迁移" }).click();
    await expect(modal).toBeHidden({ timeout: 10_000 });
    await expect(page.getByTestId("desktop-storage-path")).toHaveText("D:\\Work\\HeiNoteData");
    await expect(storageBar.getByText("已自定义")).toBeVisible();

    // 7. Verify About tab also reflects the new custom directory.
    await page.getByRole("tab", { name: "关于" }).click();
    await expect(page.locator(".ac-storage-field .ac-storage__path")).toHaveText("D:\\Work\\HeiNoteData");
  } finally {
    await server.close();
    await new Promise<void>((resolve) => {
      mockControl.closeAllConnections();
      mockControl.close(() => resolve());
    });
    await rm(dataDir, { recursive: true, force: true });
  }
});
