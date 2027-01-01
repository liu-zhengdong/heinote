import { expect, test, type Locator, type Page } from "@playwright/test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { startServer } from "./helpers/go-server.ts";

let server: Awaited<ReturnType<typeof startServer>>;
let directory: string;
const password = "ReadingWidth-2026-Password!";
const SHOT_DIR = process.env.READING_WIDTH_SHOT_DIR ?? "";

test.use({ colorScheme: "light", deviceScaleFactor: 2, viewport: { width: 1440, height: 900 } });

test.beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "notes-reading-width-"));
  server = await startServer({ dataDir: directory, port: 0, host: "127.0.0.1", github: null });
  if (SHOT_DIR) await mkdir(SHOT_DIR, { recursive: true }).catch(() => undefined);
});

test.afterAll(async () => {
  await server?.close();
  if (directory) {
    const target = resolve(directory);
    expect(dirname(target)).toBe(resolve(tmpdir()));
    expect(basename(target)).toMatch(/^notes-reading-width-/);
    await rm(target, { recursive: true, force: true });
  }
});

const shot = async (page: Page, name: string) => {
  if (SHOT_DIR) await page.screenshot({ path: join(SHOT_DIR, name) });
};

const afterOpacity = (locator: Locator) => locator.evaluate((el) => Number.parseFloat(getComputedStyle(el, "::after").opacity));

async function dragHandle(page: Page, handle: Locator, dx: number, release = true) {
  const box = await handle.boundingBox();
  expect(box).not.toBeNull();
  const x = box!.x + box!.width / 2;
  const y = box!.y + box!.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx, y, { steps: 10 });
  if (release) await page.mouse.up();
}

const railTab = (page: Page, name: "Files" | "Memos" | "Todos") =>
  page.getByRole("navigation", { name: "HeiNote navigation", exact: true })
    .getByRole("tablist", { name: "Page list", exact: true })
    .getByRole("tab", { name, exact: true });

const docTreeBtn = (page: Page, name: string) =>
  page.getByRole("tree", { name: "Files", exact: true }).getByRole("button", { name, exact: true });

test("Fixed shoulder handles: zero rest chrome, directional snap, unified ruler, abort on shrink, memos/todos zero-overflow, outline dark & public share", async ({ page, browser }) => {
  const metrics: Record<string, unknown> = {};
  await page.goto(server.url);
  await page.getByRole("button", { name: "创建账号", exact: true }).click();
  await page.locator('input[name="handle"]').fill("rw_e2e");
  await page.locator('input[name="displayName"]').fill("rw_e2e");
  await page.locator('input[name="password"]').fill(password);
  await page.getByRole("button", { name: "注册", exact: true }).click();
  await expect(page.getByRole("button", { name: "切换空间", exact: true })).toBeVisible();

  const { token } = (await (await page.request.post(`${server.url}/api/tokens`, {
    headers: { Origin: server.url },
    data: { name: "rw-e2e", access: "write" },
  })).json()) as { token: string };

  const createDoc = async (title: string, markdown: string) =>
    ((await (await page.request.post(`${server.url}/api/v1/pages`, {
      headers: { Authorization: `Bearer ${token}` },
      data: { title, markdown },
    })).json()) as { id: string }).id;

  const docA = await createDoc("研究总览", [
    "正文阅读舒适行宽，宽表按需拉宽。",
    "",
    "## 一、实验对照",
    "",
    "| 编号 | 问题 | 状态 | 结论 |",
    "| --- | --- | --- | --- |",
    "| Q-0 | 无睡眠多尺度记忆 | 推进中 | 零显式巩固 |",
    "| Q-1 | 预测误差驱动分化 | 已成立 | 非平稳成立 |",
    "",
    "## 二、局部连续动力学",
    "",
    "鼠标划过正文段落左侧时块级 + 保持无干扰。",
  ].join("\n"));
  const docB = await createDoc("纯文随笔", "纯文字笔记保持全局版心，不被另一页全宽污染。");

  const getServerFullWidth = async (id: string) => {
    const res = await page.request.get(`${server.url}/api/v1/pages/${id}`, { headers: { Authorization: `Bearer ${token}` } });
    return Boolean(((await res.json()) as { page?: { full_width?: boolean } }).page?.full_width);
  };

  await page.goto(`${server.url}/?page=${docA}`);
  const left = page.locator('.doc__head .reading-resize__handle[data-side="left"]');
  const right = page.locator('.doc__head .reading-resize__handle[data-side="right"]');
  await expect(right).toBeVisible();

  // 1. Zero resting chrome; hover anchor reveals pair; moving to body hides again & leaves block "+" undisturbed.
  await page.mouse.move(720, 560);
  await expect.poll(() => afterOpacity(left)).toBe(0);
  await expect.poll(() => afterOpacity(right)).toBe(0);
  await shot(page, "01-doc-rest.png");

  await right.hover();
  await expect.poll(() => afterOpacity(left)).toBe(1);
  await expect.poll(() => afterOpacity(right)).toBe(1);
  await expect.poll(() => right.locator(".reading-resize__tip").evaluate((el) => Number.parseFloat(getComputedStyle(el).opacity))).toBe(1);
  await shot(page, "02-doc-hover.png");

  const firstPara = page.locator(".block--text").first();
  await firstPara.hover();
  await expect.poll(() => afterOpacity(right)).toBe(0);
  await expect(firstPara.locator(".block__add")).toBeVisible();

  // 2. Regression: 1180px inward drag (-4px) must NOT snap into full-width or write server full_width=true.
  await page.setViewportSize({ width: 1180, height: 900 });
  await dragHandle(page, right, -4);
  await expect(page.locator("article.doc")).not.toHaveClass(/doc--full/);
  const w1180 = Math.round((await page.locator(".doc__inner").boundingBox())!.width);
  expect(w1180).toBeLessThan(704);
  expect(await getServerFullWidth(docA)).toBe(false);
  metrics.inward1180 = { width: w1180, serverFullWidth: false };
  await left.dblclick();

  // 3. Regression: 925px outward drag (+6px) enters full-width WITHOUT shrinking or losing handles, and pulls back in place.
  await page.setViewportSize({ width: 925, height: 900 });
  const w925Before = Math.round((await page.locator(".doc__inner").boundingBox())!.width);
  await dragHandle(page, right, 6, false);
  const w925Preview = Math.round((await page.locator(".doc__inner").boundingBox())!.width);
  await page.mouse.up();
  await expect(page.locator("article.doc")).toHaveClass(/doc--full/);
  const w925Commit = Math.round((await page.locator(".doc__inner").boundingBox())!.width);
  expect(w925Commit).toBe(w925Preview);
  expect(w925Commit).toBeGreaterThanOrEqual(w925Before);
  await expect(right).toBeVisible();
  await dragHandle(page, right, -40);
  await expect(page.locator("article.doc")).not.toHaveClass(/doc--full/);
  metrics.narrow925 = { before: w925Before, preview: w925Preview, commit: w925Commit };
  await left.dblclick();

  // 4. 1440px: 2x symmetrical drag, zero preview->commit jump on full-width snap & exit, per-page isolation, zero toast.
  await page.setViewportSize({ width: 1440, height: 900 });
  const initBox = (await page.locator(".doc__inner").boundingBox())!;
  await dragHandle(page, right, 80, false);
  const dragBox = (await page.locator(".doc__inner").boundingBox())!;
  expect(Math.abs(dragBox.width - (initBox.width + 160))).toBeLessThanOrEqual(3);
  expect(Math.abs((dragBox.x + dragBox.width / 2) - (initBox.x + initBox.width / 2))).toBeLessThanOrEqual(2);
  await expect(right.locator(".reading-resize__readout")).toHaveText(`${Math.round(dragBox.width)}px`);
  await shot(page, "03-doc-dragging.png");
  await page.mouse.up();
  const committedDragWidth = Math.round((await page.locator(".doc__inner").boundingBox())!.width);
  expect(committedDragWidth).toBe(Math.round(dragBox.width));

  await dragHandle(page, right, 220, false);
  await expect(right).toHaveClass(/is-snapped/);
  const snapPreviewW = Math.round((await page.locator(".doc__inner").boundingBox())!.width);
  await page.mouse.up();
  await expect(page.locator("article.doc")).toHaveClass(/doc--full/);
  const snapCommitW = Math.round((await page.locator(".doc__inner").boundingBox())!.width);
  expect(snapCommitW).toBe(snapPreviewW);
  await shot(page, "04-doc-full-committed.png");

  // DocB stays unaffected at committedDragWidth; zero toasts stacked.
  await docTreeBtn(page, "纯文随笔").click();
  await expect(page.locator("article.doc")).not.toHaveClass(/doc--full/);
  expect(Math.abs(Math.round((await page.locator(".doc__inner").boundingBox())!.width) - committedDragWidth)).toBeLessThanOrEqual(2);
  await expect(page.locator(".toast")).toHaveCount(0);

  // Pull DocA inward from full-width -> preview === commit (zero ruler jump).
  await docTreeBtn(page, "研究总览").click();
  await expect(page.locator("article.doc")).toHaveClass(/doc--full/);
  await dragHandle(page, right, -20, false);
  const pullPreviewW = Math.round((await page.locator(".doc__inner").boundingBox())!.width);
  await page.mouse.up();
  await expect(page.locator("article.doc")).not.toHaveClass(/doc--full/);
  const pullCommitW = Math.round((await page.locator(".doc__inner").boundingBox())!.width);
  expect(pullCommitW).toBe(pullPreviewW);
  metrics.ruler1440 = { drag: committedDragWidth, snapPreview: snapPreviewW, snapCommit: snapCommitW, pullPreview: pullPreviewW, pullCommit: pullCommitW };

  // 5. Regression: mid-drag viewport shrink aborts drag and never leaves body.is-col-resizing or user-select: none.
  await dragHandle(page, right, 30, false);
  await page.setViewportSize({ width: 760, height: 900 });
  await expect(page.locator(".reading-resize__handle")).toHaveCount(0);
  await page.mouse.up();
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(right).toBeVisible();
  const stuckResizing = await page.evaluate(() => ({
    bodyClass: document.body.classList.contains("is-col-resizing"),
    previewVar: document.querySelector<HTMLElement>(".page-surface")?.style.getPropertyValue("--reading-preview") ?? "",
    userSelect: getComputedStyle(document.querySelector(".block__editable")!).userSelect,
  }));
  expect(stuckResizing).toEqual({ bodyClass: false, previewVar: "", userSelect: "auto" });
  metrics.abortOnShrink = stuckResizing;

  // Double-click reset + keyboard resize.
  await left.dblclick();
  await expect.poll(async () => Math.round((await page.locator(".doc__inner").boundingBox())!.width)).toBe(704);
  await right.focus();
  await page.keyboard.press("Shift+ArrowRight");
  await expect.poll(async () => Math.round((await page.locator(".doc__inner").boundingBox())!.width)).toBe(736);
  await page.keyboard.press("Home");
  await expect.poll(async () => Math.round((await page.locator(".doc__inner").boundingBox())!.width)).toBe(704);

  // 6. Memos & Todos: shared width + dragging to container max has 0 horizontal overflow & unclipped readout.
  for (const [tab, surfaceSel, handleSel, shotName] of [
    ["Memos", ".memo-page-surface", '.memo-composer .reading-resize__handle[data-side="right"]', "05-memo-max-drag.png"],
    ["Todos", ".todo-ws__scroll", '.todo-header .reading-resize__handle[data-side="right"]', "06-todo-max-drag.png"],
  ] as const) {
    await railTab(page, tab).click();
    const h = page.locator(handleSel);
    await expect(h).toBeVisible();
    await dragHandle(page, h, 260, false);
    const check = await page.locator(surfaceSel).evaluate((surface) => {
      const tip = surface.querySelector<HTMLElement>('.reading-resize__handle[data-side="right"] .reading-resize__tip');
      const readout = surface.querySelector<HTMLElement>('.reading-resize__handle[data-side="right"] .reading-resize__readout');
      const edge = surface.getBoundingClientRect().right;
      return {
        overflow: surface.scrollWidth - surface.clientWidth,
        tipFits: Boolean(tip && tip.getBoundingClientRect().right <= edge + 1),
        readoutFits: Boolean(readout && readout.getBoundingClientRect().right <= edge + 1),
      };
    });
    expect(check).toEqual({ overflow: 0, tipFits: true, readoutFits: true });
    await shot(page, shotName);
    await page.mouse.up();
    metrics[`${tab.toLowerCase()}Max`] = check;
  }

  // 7. Pinned outline + dark mode + full-width: zero collision, zero overflow, zero toasts.
  await railTab(page, "Files").click();
  await docTreeBtn(page, "研究总览").click();
  await page.emulateMedia({ colorScheme: "dark" });
  await page.locator(".page-outline__rail").click();
  await page.locator(".page-outline__pin").click();
  await dragHandle(page, right, 260);
  await expect(page.locator("article.doc")).toHaveClass(/doc--full/);
  await right.hover();
  const outlineCheck = await page.evaluate(() => {
    const h = document.querySelector('.doc__head .reading-resize__handle[data-side="right"]')?.getBoundingClientRect();
    const o = document.querySelector(".page-outline__card")?.getBoundingClientRect();
    const s = document.querySelector(".page-surface");
    return { noOverlap: Boolean(h && o && h.right <= o.left + 1), overflow: s ? s.scrollWidth - s.clientWidth : 999 };
  });
  expect(outlineCheck).toEqual({ noOverlap: true, overflow: 0 });
  await shot(page, "07-pinned-outline-dark.png");
  await page.locator(".page-outline__pin").click();
  await page.emulateMedia({ colorScheme: "light" });

  // 8. Public share: local-only drag, zero backend writes.
  const shareUrl = new URL(((await (await page.request.post(`${server.url}/api/shares`, {
    headers: { Origin: server.url },
    data: { pageId: docB },
  })).json()) as { url: string }).url, server.url).toString();
  const guestCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  const guest = await guestCtx.newPage();
  const writes: string[] = [];
  guest.on("request", (req) => { if (["POST", "PUT", "PATCH", "DELETE"].includes(req.method())) writes.push(req.method()); });
  try {
    await guest.goto(shareUrl);
    const pubRight = guest.locator('.doc__head .reading-resize__handle[data-side="right"]');
    await expect(pubRight).toBeVisible();
    await dragHandle(guest, pubRight, 75);
    expect(writes).toEqual([]);
  } finally {
    await guestCtx.close();
  }

  // 9. default_full_width preference: pulling inward persists explicit full_width=false across reload.
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "账号设置", exact: true });
  await dialog.getByRole("tab", { name: "偏好", exact: true }).click();
  await dialog.getByRole("radiogroup", { name: "默认页面宽度", exact: true }).getByRole("radio", { name: /全宽铺满/ }).click();
  await expect(dialog.locator(".settings-saved")).toHaveText("已保存");
  await page.keyboard.press("Escape");
  await docTreeBtn(page, "纯文随笔").click();
  await expect(page.locator("article.doc")).toHaveClass(/doc--full/);
  await dragHandle(page, right, -140);
  await expect(page.locator("article.doc")).not.toHaveClass(/doc--full/);
  await expect(page.getByRole("status", { name: "All changes saved", exact: true })).toHaveCount(1);
  await page.reload({ waitUntil: "networkidle" });
  await expect(page.locator("article.doc")).not.toHaveClass(/doc--full/);

  if (SHOT_DIR) await writeFile(join(SHOT_DIR, "metrics.json"), JSON.stringify(metrics, null, 2));
});
