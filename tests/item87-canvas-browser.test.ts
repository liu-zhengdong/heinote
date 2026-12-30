import { test as base, expect, type Locator, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { startServer } from "./helpers/go-server.ts";

type App = Awaited<ReturnType<typeof startServer>>;
const PASSWORD = "Canvas-browser-acceptance-2026!";

const test = base.extend<{ app: App }>({
  app: async ({}, use) => {
    const directory = await mkdtemp(join(tmpdir(), "notes-item87-canvas-browser-"));
    let server: App | undefined;
    try {
      server = await startServer({
        dataDir: directory,
        port: 0,
        host: "127.0.0.1",
        github: null,
        dev: process.env.HEINOTE_TEST_DEV === "1",
      });
      await use(server);
    } finally {
      await server?.close();
      const target = resolve(directory);
      expect(dirname(target)).toBe(resolve(tmpdir()));
      expect(basename(target)).toMatch(/^notes-item87-canvas-browser-/);
      await rm(target, { recursive: true, force: true });
    }
  },
});

async function register(page: Page, app: App, handle: string, displayName = handle) {
  await page.goto(app.url);
  await page.getByRole("button", { name: "创建账号", exact: true }).click();
  await page.locator('input[name="handle"]').fill(handle);
  await page.locator('input[name="displayName"]').fill(displayName);
  await page.locator('input[name="password"]').fill(PASSWORD);
  await page.getByRole("button", { name: "注册", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "切换空间", exact: true })
      .or(page.getByRole("navigation", { name: "移动端命令坞", exact: true })),
  ).toBeVisible();
}

async function mouseDrag(
  page: Page,
  from: { x: number; y: number },
  to: { x: number; y: number },
  steps = 10,
) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  for (let i = 1; i <= steps; i++) {
    await page.mouse.move(
      from.x + ((to.x - from.x) * i) / steps,
      from.y + ((to.y - from.y) * i) / steps,
    );
  }
  await page.mouse.up();
}

async function centerOf(locator: Locator) {
  const box = await locator.boundingBox();
  if (!box) throw new Error("Expected element to have a bounding box");
  return { x: box.x + box.width / 2, y: box.y + box.height / 2, box };
}

async function saveEvidence(page: Page, filename: string) {
  const dir = process.env.HEINOTE_CANVAS_EVIDENCE_DIR;
  if (!dir) return;
  await mkdir(dir, { recursive: true });
  await page.screenshot({ path: join(dir, filename) });
}

test("ITEM-87 AC-02 & AC-03: infinite canvas primitives, card edit keystroke isolation, high-DPR ink + eraser, reload persistence & dark theme", async ({ page, app }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await register(page, app, "canvas_u1", "画布设计师");

  // Create a native canvas page via the sidebar New menu.
  await page.locator('[data-pop-group="sidebar-new"]:visible').first().click();
  await page.getByRole("menuitem", { name: "画布", exact: true }).click();

  const stage = page.locator(".canvas-stage");
  const world = page.locator(".canvas-world");
  await expect(stage).toBeVisible();
  await expect(page.locator(".canvas-dock")).toBeVisible();

  const stageBox = await stage.boundingBox();
  expect(stageBox).not.toBeNull();
  const sBox = stageBox!;

  // 1. Place a rich-text card -> immediately enters live subtree edit mode.
  await page.getByRole("button", { name: "新建卡片 (C)", exact: true }).click();
  await page.mouse.click(sBox.x + sBox.width * 0.3, sBox.y + sBox.height * 0.28);

  const editBar = page.locator(".canvas-edit-bar");
  await expect(editBar).toBeVisible();
  const cardNode = page.locator('[data-canvas-kind="canvas_card"]').first();
  const editable = cardNode.locator('.block__editable[contenteditable="true"]').first();
  await expect(editable).toBeFocused();

  // AC-03: Edit-mode keystrokes (typing, Arrow keys, Backspace) must stay in card & must not pan/delete card.
  const worldStyleDuringEdit = await world.getAttribute("style");
  await page.keyboard.type("核心设计要点Z");
  await page.keyboard.press("Backspace");
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("ArrowRight");
  await expect(cardNode).toContainText("核心设计要点");
  await expect(page.locator('[data-canvas-kind="canvas_card"]')).toHaveCount(1);
  expect(await world.getAttribute("style")).toBe(worldStyleDuringEdit);

  await saveEvidence(page, "item87-canvas-edit.png");

  // Exit edit mode via Esc back to canvas selection.
  await page.keyboard.press("Escape");
  await expect(editBar).toHaveCount(0);
  await expect(cardNode).toContainText("核心设计要点");

  // 2. Place a sticky shape (staggered vertically so edge showcases a curved Bezier) and enter label text.
  await page.getByRole("button", { name: "添加形状 (S)", exact: true }).click();
  await page.locator(".canvas-dock__pop").getByRole("button", { name: "便签" }).click();
  await page.mouse.click(sBox.x + sBox.width * 0.68, sBox.y + sBox.height * 0.34);

  const shapeLabelInput = page.getByLabel("形状文字");
  await expect(shapeLabelInput).toBeVisible();
  await page.keyboard.type("边界条件待定");
  await page.keyboard.press("Escape");
  const shapeNode = page.locator('[data-canvas-kind="canvas_shape"]').first();
  await expect(shapeNode).toContainText("边界条件待定");

  // 3. Place a group container clearly below the cards and rename it.
  await page.getByRole("button", { name: "分组框 (G)", exact: true }).click();
  await page.mouse.click(sBox.x + sBox.width * 0.5, sBox.y + sBox.height * 0.78);

  const groupLabelInput = page.getByLabel("分组名称");
  await expect(groupLabelInput).toBeVisible();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("原生原语组");
  await page.keyboard.press("Enter");
  const groupNode = page.locator('[data-canvas-kind="canvas_group"]').first();
  await expect(groupNode).toContainText("原生原语组");

  // 4. Connect card -> shape with dynamic edge, then drag card and verify edge geometry updates live.
  await page.getByRole("button", { name: "连线 (L)", exact: true }).click();
  const cardCenter = await centerOf(cardNode);
  const shapeCenter = await centerOf(shapeNode);
  await mouseDrag(page, cardCenter, shapeCenter, 12);

  const edgeGroup = page.locator("g[data-canvas-edge-id]").first();
  await expect(edgeGroup).toBeVisible();
  const edgePathBefore = await edgeGroup.locator("path.canvas-edge__path").getAttribute("d");
  expect(edgePathBefore).toBeTruthy();

  await mouseDrag(
    page,
    cardCenter,
    { x: cardCenter.x + 36, y: cardCenter.y + 48 },
    10,
  );
  const movedCardCenter = await centerOf(cardNode);
  expect(movedCardCenter.x).toBeGreaterThan(cardCenter.x + 15);
  expect(movedCardCenter.y).toBeGreaterThan(cardCenter.y + 20);
  const edgePathAfter = await edgeGroup.locator("path.canvas-edge__path").getAttribute("d");
  expect(edgePathAfter).not.toBe(edgePathBefore);

  // 5. High-DPR pen drawing + coordinate accuracy check + light & dark screenshots + stroke eraser.
  await page.getByRole("button", { name: "画笔 (P)", exact: true }).click();
  const liveInk = page.locator("canvas.canvas-ink-live");
  await expect(liveInk).toBeVisible();

  const canvasBackingInfo = await liveInk.evaluate((el) => {
    const c = el as HTMLCanvasElement;
    return { dpr: window.devicePixelRatio, width: c.width, clientWidth: c.clientWidth };
  });
  expect(canvasBackingInfo.dpr).toBeGreaterThanOrEqual(1.5);
  expect(canvasBackingInfo.width).toBeGreaterThanOrEqual(Math.floor(canvasBackingInfo.clientWidth * 1.5));

  const inkStart = { x: sBox.x + 110, y: sBox.y + 115 };
  const inkEnd = { x: sBox.x + 250, y: sBox.y + 150 };
  await mouseDrag(page, inkStart, inkEnd, 14);

  const inkNode = page.locator('[data-canvas-kind="canvas_ink"]').first();
  await expect(inkNode).toBeVisible();
  const inkBox = await inkNode.boundingBox();
  expect(inkBox).not.toBeNull();
  // Stroke bounding box should align accurately with drawn pointer coordinates (no DPR / zoom shift).
  const drawnCenterX = (inkStart.x + inkEnd.x) / 2;
  const drawnCenterY = (inkStart.y + inkEnd.y) / 2;
  const renderedCenterX = inkBox!.x + inkBox!.width / 2;
  const renderedCenterY = inkBox!.y + inkBox!.height / 2;
  expect(Math.abs(renderedCenterX - drawnCenterX)).toBeLessThan(20);
  expect(Math.abs(renderedCenterY - drawnCenterY)).toBeLessThan(20);

  // Switch back to Select and select the card so light screenshot showcases node + context bar.
  await page.getByRole("button", { name: "选择 (V)", exact: true }).click();
  await page.mouse.click(movedCardCenter.x, movedCardCenter.y);
  await expect(page.locator(".canvas-context-bar")).toBeVisible();
  await page.waitForTimeout(160);
  await saveEvidence(page, "item87-canvas-light.png");

  // Dark theme visual verification screenshot.
  await page.emulateMedia({ colorScheme: "dark" });
  await page.evaluate(() => {
    document.documentElement.dataset.theme = "dark";
  });
  await page.getByRole("button", { name: "网格背景", exact: true }).click();
  const darkBg = await stage.evaluate((el) => getComputedStyle(el).backgroundColor);
  expect(darkBg).not.toBe("rgb(255, 255, 255)");
  await page.waitForTimeout(160);
  await saveEvidence(page, "item87-canvas-dark.png");
  await page.emulateMedia({ colorScheme: "light" });
  await page.evaluate(() => {
    document.documentElement.dataset.theme = "light";
  });

  // Erase the ink stroke via Eraser tool.
  await page.getByRole("button", { name: "橡皮擦 (E)", exact: true }).click();
  await mouseDrag(page, { x: drawnCenterX - 18, y: drawnCenterY - 8 }, { x: drawnCenterX + 18, y: drawnCenterY + 8 }, 8);
  await expect(page.locator('[data-canvas-kind="canvas_ink"]')).toHaveCount(0);

  // Allow client OT queue to flush cleanly, then reload & assert full persistence.
  await page.waitForTimeout(500);
  await page.reload();
  await expect(stage).toBeVisible();
  await expect(page.locator('[data-canvas-kind="canvas_card"]').first()).toContainText("核心设计要点");
  await expect(page.locator('[data-canvas-kind="canvas_shape"]').first()).toContainText("边界条件待定");
  await expect(page.locator('[data-canvas-kind="canvas_group"]').first()).toContainText("原生原语组");
  await expect(page.locator("g[data-canvas-edge-id]")).toHaveCount(1);

  expect(errors).toEqual([]);
});

test("ITEM-87 AC-04: real dual-browser canvas collaboration converges layout and card text while isolating each user's viewport", async ({ browser, app }) => {
  const ownerCtx = await browser.newContext();
  const peerCtx = await browser.newContext();
  const ownerPage = await ownerCtx.newPage();
  const peerPage = await peerCtx.newPage();
  const errors: string[] = [];
  ownerPage.on("pageerror", (e) => errors.push(`owner:${e.message}`));
  peerPage.on("pageerror", (e) => errors.push(`peer:${e.message}`));

  try {
    await register(ownerPage, app, "canvas_owner", "画布作者");
    await register(peerPage, app, "canvas_peer", "画布协作者");

    // Owner creates shared space and invites peer as editor; peer accepts.
    const spaceRes = await ownerPage.request.post(`${app.url}/api/spaces`, {
      headers: { Origin: app.url },
      data: { name: "双人画布共编空间" },
    });
    expect(spaceRes.status()).toBe(201);
    const { spaceId } = await spaceRes.json();

    const inviteRes = await ownerPage.request.post(`${app.url}/api/spaces/${encodeURIComponent(spaceId)}/invitations`, {
      headers: { Origin: app.url },
      data: { handle: "canvas_peer", role: "editor" },
    });
    expect(inviteRes.status()).toBe(200);

    const invListRes = await peerPage.request.get(`${app.url}/api/invitations`);
    expect(invListRes.status()).toBe(200);
    const invList = await invListRes.json();
    expect(invList.length).toBeGreaterThanOrEqual(1);
    const acceptRes = await peerPage.request.post(`${app.url}/api/invitations/${encodeURIComponent(invList[0].id)}`, {
      headers: { Origin: app.url },
      data: { accept: true },
    });
    expect(acceptRes.status()).toBe(200);

    // Seed a shared canvas page with two cards A and B.
    const pageRes = await ownerPage.request.post(`${app.url}/api/v1/pages`, {
      headers: { Origin: app.url },
      data: { title: "双人共编画布", kind: "canvas", spaceId },
    });
    expect(pageRes.status()).toBe(201);
    const canvasPage = await pageRes.json();

    const cardAId = "block_collab_card_a";
    const cardBId = "block_collab_card_b";
    const seedOps = await ownerPage.request.post(`${app.url}/api/v1/pages/${encodeURIComponent(canvasPage.id)}/operations`, {
      headers: { Origin: app.url },
      data: {
        requestId: randomUUID(),
        epoch: canvasPage.collaboration.epoch,
        baseRevision: canvasPage.revision,
        operations: [
          { type: "insert_block", id: cardAId, kind: "canvas_card", frame: { x: 100, y: 120, w: 260, h: 160, z: 2 } },
          { type: "insert_block", parentId: cardAId, kind: "text", text: "卡片A初始内容" },
          { type: "insert_block", id: cardBId, kind: "canvas_card", frame: { x: 460, y: 140, w: 260, h: 160, z: 2 } },
          { type: "insert_block", parentId: cardBId, kind: "text", text: "" },
        ],
      },
    });
    expect(seedOps.status()).toBe(200);

    await ownerPage.goto(`${app.url}/?page=${encodeURIComponent(canvasPage.id)}`);
    await peerPage.goto(`${app.url}/?page=${encodeURIComponent(canvasPage.id)}`);

    const ownerCardA = ownerPage.locator(`[data-canvas-node-id="${cardAId}"]`);
    const peerCardA = peerPage.locator(`[data-canvas-node-id="${cardAId}"]`);
    const ownerCardB = ownerPage.locator(`[data-canvas-node-id="${cardBId}"]`);
    const peerCardB = peerPage.locator(`[data-canvas-node-id="${cardBId}"]`);

    await expect(ownerCardA).toBeVisible();
    await expect(peerCardA).toBeVisible();

    // Give each browser a distinct viewport zoom.
    await ownerPage.getByRole("button", { name: "放大", exact: true }).click();
    await ownerPage.getByRole("button", { name: "放大", exact: true }).click();
    await peerPage.getByRole("button", { name: "缩小", exact: true }).click();

    const ownerWorld = ownerPage.locator(".canvas-world");
    const peerWorld = peerPage.locator(".canvas-world");
    const ownerTransformBefore = await ownerWorld.getAttribute("style");
    const peerTransformBefore = await peerWorld.getAttribute("style");
    expect(ownerTransformBefore).not.toBe(peerTransformBefore);

    // Owner drags Card A -> Peer sees Card A move while Peer's viewport transform stays untouched.
    const peerCardABefore = await centerOf(peerCardA);
    const ownerCardACenter = await centerOf(ownerCardA);
    await mouseDrag(
      ownerPage,
      ownerCardACenter,
      { x: ownerCardACenter.x + 110, y: ownerCardACenter.y + 75 },
      12,
    );

    await expect.poll(async () => {
      const box = await peerCardA.boundingBox();
      return box ? box.x - peerCardABefore.box.x : 0;
    }, { timeout: 10000 }).toBeGreaterThan(40);
    expect(await peerWorld.getAttribute("style")).toBe(peerTransformBefore);

    // Peer double-clicks Card B and types live text -> Owner sees text converge without Owner's viewport shifting.
    const peerCardBCenter = await centerOf(peerCardB);
    await peerPage.mouse.dblclick(peerCardBCenter.x, peerCardBCenter.y);
    const peerEditable = peerCardB.locator('.block__editable[contenteditable="true"]').first();
    await expect(peerEditable).toBeVisible();
    await peerEditable.click();
    await peerPage.keyboard.type("协作者并发文本已送达");
    await peerPage.getByRole("button", { name: "完成", exact: true }).click();

    await expect(ownerCardB).toContainText("协作者并发文本已送达", { timeout: 10000 });
    expect(await ownerWorld.getAttribute("style")).toBe(ownerTransformBefore);
    expect(errors).toEqual([]);
  } finally {
    await ownerCtx.close();
    await peerCtx.close();
  }
});

test("ITEM-87 AC-05: public read-only canvas share omits edit dock and supports zoom + pan", async ({ page, browser, app }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));

  await register(page, app, "canvas_pub", "画布分享者");

  const pageRes = await page.request.post(`${app.url}/api/v1/pages`, {
    headers: { Origin: app.url },
    data: { title: "公开建筑设计画布", kind: "canvas" },
  });
  expect(pageRes.status()).toBe(201);
  const created = await pageRes.json();

  const opsRes = await page.request.post(`${app.url}/api/v1/pages/${encodeURIComponent(created.id)}/operations`, {
    headers: { Origin: app.url },
    data: {
      requestId: randomUUID(),
      epoch: created.collaboration.epoch,
      baseRevision: created.revision,
      operations: [
        { type: "insert_block", id: "pub_card_1", kind: "canvas_card", frame: { x: 140, y: 120, w: 280, h: 160, z: 2 } },
        { type: "insert_block", parentId: "pub_card_1", kind: "text", text: "公开卡片核心结论" },
        { type: "insert_block", id: "pub_shape_1", kind: "canvas_shape", shape: { kind: "sticky" }, color: "yellow_background", text: "公开便签提示", frame: { x: 520, y: 160, w: 210, h: 170, z: 3 } },
      ],
    },
  });
  expect(opsRes.status()).toBe(200);

  const shareRes = await page.request.post(`${app.url}/api/shares`, {
    headers: { Origin: app.url },
    data: { pageId: created.id },
  });
  expect(shareRes.status()).toBe(201);
  const shareDto = await shareRes.json();
  const shareUrl = `${app.url}${String(shareDto.url)}`;

  const guestCtx = await browser.newContext();
  const guestPage = await guestCtx.newPage();
  guestPage.on("pageerror", (e) => errors.push(`guest:${e.message}`));
  try {
    await guestPage.goto(shareUrl);
    await expect(guestPage.locator(".canvas-stage")).toBeVisible();
    await expect(guestPage.locator('[data-canvas-kind="canvas_card"]')).toContainText("公开卡片核心结论");
    await expect(guestPage.locator('[data-canvas-kind="canvas_shape"]')).toContainText("公开便签提示");
    await expect(guestPage.locator(".canvas-dock")).toHaveCount(0);
    await expect(guestPage.locator(".canvas-hud__badge")).toContainText("只读视图");

    const guestWorld = guestPage.locator(".canvas-world");
    const transformInitial = await guestWorld.getAttribute("style");
    await guestPage.getByRole("button", { name: "放大", exact: true }).click();
    const transformZoomed = await guestWorld.getAttribute("style");
    expect(transformZoomed).not.toBe(transformInitial);

    const stageCenter = await centerOf(guestPage.locator(".canvas-stage"));
    await mouseDrag(guestPage, stageCenter, { x: stageCenter.x + 80, y: stageCenter.y + 40 }, 8);
    const transformPanned = await guestWorld.getAttribute("style");
    expect(transformPanned).not.toBe(transformZoomed);
  } finally {
    await guestCtx.close();
  }

  expect(errors).toEqual([]);
});

test("Canvas 2.0: live mindmap projection, folding, timeline toggle, Space SidePeek excerpt jump & presentation walkthrough", async ({ page, app }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.setViewportSize({ width: 1440, height: 900 });
  await register(page, app, "canvas_v2", "画布规划者");

  // Seed a real 2-level page tree + empty canvas via API.
  const postPage = async (data: Record<string, unknown>) => {
    const res = await page.request.post(`${app.url}/api/v1/pages`, { headers: { Origin: app.url }, data });
    expect(res.status()).toBe(201);
    return res.json();
  };
  const root = await postPage({ title: "v0.2 离线架构", text: "统一 SQLite 事实源目标" });
  const brSpecs = await postPage({ title: "协议与规范", parentId: root.id, text: "规范索引" });
  const leafOt = await postPage({ title: "ADR-004 语义 OT", parentId: brSpecs.id, text: "records 表为唯一永久事实源，语义变换在同一事务提交。" });
  const brSync = await postPage({ title: "同步演进脉络", parentId: root.id, text: "版本记录" });
  await postPage({ title: "v1 全量快照", parentId: brSync.id, text: "早期整页覆写" });
  await postPage({ title: "v2 滑动窗口", parentId: brSync.id, text: "200 条语义操作窗口" });
  const canvas = await postPage({ kind: "canvas", title: "v0.2 架构活画布" });

  await page.goto(`${app.url}/?page=${encodeURIComponent(canvas.id)}`);
  await expect(page.locator(".canvas-stage")).toBeVisible();

  // 1. Pick project root from empty-canvas projection button.
  await page.getByRole("button", { name: "投影已有页面树或数据库" }).click();
  await page.locator(".canvas-proj-picker__item", { hasText: "v0.2 离线架构" }).click();
  await expect(page.locator(`[data-canvas-proj-page="${root.id}"]`).first()).toBeVisible();
  await expect(page.locator(`[data-canvas-proj-page="${leafOt.id}"]`)).toBeVisible();

  // 2. Toggle single-branch timeline mode on "同步演进脉络".
  const syncBranch = page.locator(`[data-canvas-proj-page="${brSync.id}"]`);
  await syncBranch.getByRole("button", { name: "时间线" }).click();
  await expect(page.locator(".canvas-tl__spine")).toHaveCount(1);
  await saveEvidence(page, "canvas-v2-live-mindmap.png");

  // 3. Fold and re-expand "协议与规范".
  const specsBranch = page.locator(`[data-canvas-proj-page="${brSpecs.id}"]`);
  await specsBranch.getByRole("button", { name: "收起分支" }).click();
  await expect(page.locator(`[data-canvas-proj-page="${leafOt.id}"]`)).toHaveCount(0);
  await specsBranch.getByRole("button", { name: "展开分支" }).click();
  await expect(page.locator(`[data-canvas-proj-page="${leafOt.id}"]`)).toBeVisible();

  // 4. Select ADR-004 projected leaf -> press Space -> SidePeek opens -> excerpt block onto canvas -> jump back to source!
  await page.locator(`[data-canvas-proj-page="${leafOt.id}"]`).click();
  await page.keyboard.press("Space");
  const sidePeek = page.locator(".side-peek.is-shown");
  await expect(sidePeek).toBeVisible();
  await expect(sidePeek).toContainText("records 表为唯一永久事实源");

  const peekBlock = sidePeek.locator(".block[data-block-id]").first();
  await peekBlock.hover();
  await peekBlock.locator(".block__handle").click();
  await page.getByRole("menuitem", { name: "摘录到画布", exact: true }).click();

  const excerptCard = page.locator(".canvas-card--excerpt");
  await expect(excerptCard).toBeVisible();
  await expect(excerptCard).toContainText("records 表为唯一永久事实源");
  await expect(page.locator(".canvas-edge__label", { hasText: "摘录" })).toBeVisible();
  await saveEvidence(page, "canvas-v2-peek-excerpt.png");

  // Close SidePeek, click "看原文" on excerpt card -> SidePeek re-opens target page cleanly.
  await sidePeek.getByRole("button", { name: "Close side peek" }).click();
  await expect(sidePeek).toHaveCount(0);
  await excerptCard.getByRole("button", { name: "看原文" }).click();
  await expect(page.locator(".side-peek.is-shown")).toContainText("ADR-004 语义 OT");

  // 5. Enter step-by-step presentation mode, step forward, verify dimming & exit via Esc.
  await page.locator(".side-peek.is-shown").getByRole("button", { name: "Close side peek" }).click();
  await page.getByRole("button", { name: "分步聚焦演示" }).click();
  const presentBar = page.locator(".canvas-present-bar");
  await expect(presentBar).toBeVisible();
  await expect(presentBar).toContainText("1 / 3");
  await presentBar.getByRole("button", { name: "下一步" }).click();
  await expect(presentBar).toContainText("2 / 3");
  await expect(page.locator(".is-present-dimmed").first()).toBeVisible();
  await saveEvidence(page, "canvas-v2-present.png");

  await page.keyboard.press("Escape");
  await expect(presentBar).toHaveCount(0);

  // 6. Reload persistence: projection, timeline spine & excerpt card survive full reload.
  await page.reload();
  await expect(page.locator(`[data-canvas-proj-page="${root.id}"]`).first()).toBeVisible();
  await expect(page.locator(".canvas-tl__spine")).toHaveCount(1);
  await expect(page.locator(".canvas-card--excerpt")).toContainText("records 表为唯一永久事实源");
  expect(errors).toEqual([]);
});
