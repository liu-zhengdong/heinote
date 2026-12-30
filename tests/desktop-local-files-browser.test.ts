import { test, expect } from "@playwright/test";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { startServer } from "./helpers/go-server.ts";

test.use({ trace: "off", screenshot: "off", video: "off" });

test("desktop local-files workspace opens external .md isolated from personal space, shows absolute path, saves via Ctrl+S, and closes without deleting disk file", async ({ page }) => {
  const secret = "desktop-local-files-e2e-secret-0123456789";
  const fileId = "lf_0123456789abcdef";
  const workDir = await mkdtemp(join(tmpdir(), "heinote-lf-e2e-work-"));
  const dataDir = await mkdtemp(join(tmpdir(), "heinote-lf-e2e-data-"));
  const mdPath = join(workDir, "外部需求.md");
  await writeFile(mdPath, "# 外部需求\n\n初始正文内容\n", "utf8");

  let isOpen = true;
  const hashOf = (buf: Buffer) => createHash("sha256").update(buf).digest("hex");
  const buildSummary = async () => {
    try {
      const st = await stat(mdPath);
      return {
        id: fileId,
        path: mdPath,
        name: "外部需求.md",
        dir: dirname(mdPath),
        openedAt: "2026-12-24T12:00:00.000Z",
        exists: st.isFile(),
        size: st.size,
        mtimeMs: Math.trunc(st.mtimeMs),
      };
    } catch {
      return {
        id: fileId,
        path: mdPath,
        name: "外部需求.md",
        dir: dirname(mdPath),
        openedAt: "2026-12-24T12:00:00.000Z",
        exists: false,
        size: 0,
        mtimeMs: 0,
      };
    }
  };

  const mockControl = createServer((req, res) => {
    void (async () => {
    if (req.headers["x-desktop-secret"] !== secret) {
      res.writeHead(403).end("forbidden");
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const rawBody = Buffer.concat(chunks).toString("utf8");
    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    res.setHeader("content-type", "application/json");

    if (req.method === "GET" && u.pathname === "/desktop/local-files") {
      res.writeHead(200).end(JSON.stringify({ files: isOpen ? [await buildSummary()] : [] }));
      return;
    }
    if (req.method === "GET" && u.pathname === "/desktop/local-files/read") {
      if (!isOpen || u.searchParams.get("id") !== fileId) {
        res.writeHead(404).end(JSON.stringify({ error: "not found" }));
        return;
      }
      const buf = await readFile(mdPath);
      res.writeHead(200).end(JSON.stringify({
        ...(await buildSummary()),
        content: buf.toString("utf8"),
        hash: hashOf(buf),
      }));
      return;
    }
    if (req.method === "POST" && u.pathname === "/desktop/local-files/save") {
      const body = rawBody ? (JSON.parse(rawBody) as { content?: string }) : {};
      const next = String(body.content ?? "");
      await writeFile(mdPath, next, "utf8");
      const buf = Buffer.from(next, "utf8");
      res.writeHead(200).end(JSON.stringify({
        ...(await buildSummary()),
        content: next,
        hash: hashOf(buf),
      }));
      return;
    }
    if (req.method === "POST" && u.pathname === "/desktop/local-files/close") {
      isOpen = false;
      res.writeHead(200).end(JSON.stringify({ ok: true, closed: true }));
      return;
    }
    res.writeHead(404).end(JSON.stringify({ error: "not found" }));
    })();
  });

  await new Promise<void>((resolve) => mockControl.listen(0, "127.0.0.1", () => resolve()));
  const ctrlAddr = mockControl.address();
  const ctrlPort = typeof ctrlAddr === "object" && ctrlAddr ? ctrlAddr.port : 0;
  const server = await startServer({
    port: 0,
    host: "127.0.0.1",
    dataDir,
    desktopSecret: secret,
    desktopControlUrl: `http://127.0.0.1:${ctrlPort}`,
    registrationOpen: true,
  });

  try {
    // Register first user (desktop owner) in browser context cookie jar.
    const res = await page.request.post(`${server.url}/api/auth/register`, {
      data: { handle: "owner", password: "password123", displayName: "桌面机主" },
    });
    expect(res.status()).toBe(201);

    // Simulate desktop launcher opening the app directly to the registered local `.md` file.
    await page.goto(`${server.url}/?localFile=${encodeURIComponent(fileId)}`);

    // Dedicated "本地文件" rail tab and workspace must show the full absolute path.
    await expect(page.getByTestId("local-file-abs-path")).toHaveText(mdPath);
    await expect(page.locator(`[data-local-file-id="${fileId}"]`)).toContainText("外部需求.md");
    await expect(page.locator(".local-ws")).toContainText("初始正文内容");

    // Verify personal space was NOT polluted with an imported note named "外部需求".
    const pagesRes = await page.request.get(`${server.url}/api/records/personal/pages`);
    expect(pagesRes.status()).toBe(200);
    const personalPages = (await pagesRes.json()) as Array<{ value?: { title?: string } }>;
    expect(personalPages.some((p) => p.value?.title === "外部需求")).toBe(false);

    // Edit content inside the local file editor -> dirty indicator appears, disk NOT yet touched.
    const editable = page.locator('.local-ws [contenteditable="true"]').nth(1);
    await editable.click();
    await page.keyboard.press("End");
    await page.keyboard.type("——新增改动");
    await expect(page.locator(".local-ws__status")).toContainText("未保存");
    expect(await readFile(mdPath, "utf8")).not.toContain("新增改动");

    // Manual save via Ctrl+S writes directly back to the original disk file.
    await page.keyboard.press("Control+s");
    await expect(page.locator(".local-ws__status")).toContainText("已保存");
    const savedDisk = await readFile(mdPath, "utf8");
    expect(savedDisk).toContain("新增改动");

    // Context menu shows "关闭文档" (never "删除" or "移入回收站").
    await page.locator(`[data-local-file-id="${fileId}"]`).click({ button: "right" });
    await expect(page.getByRole("menuitem", { name: /关闭文档/ })).toBeVisible();
    await expect(page.getByRole("menuitem", { name: /删除|回收站/ })).toHaveCount(0);

    // Click "关闭文档" removes from list without deleting the original file on disk.
    await page.getByRole("menuitem", { name: /关闭文档/ }).click();
    await expect(page.locator(`[data-local-file-id="${fileId}"]`)).toHaveCount(0);
    await expect(page.locator(".local-ws__empty")).toBeVisible();
    expect(await readFile(mdPath, "utf8")).toContain("新增改动");
  } finally {
    await server.close();
    await new Promise<void>((resolve) => mockControl.close(() => resolve()));
    await rm(dataDir, { recursive: true, force: true });
    await rm(workDir, { recursive: true, force: true });
  }
});
