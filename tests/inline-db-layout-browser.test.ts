import { test, expect, type Page } from "@playwright/test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer } from "./helpers/go-server.ts";

const password = "inline-db-layout-password-2026!";

async function maybeShot(page: Page, filename: string) {
  const dir = process.env.INLINE_DB_SHOT_DIR;
  if (!dir) return;
  await mkdir(dir, { recursive: true });
  await page.evaluate(async () => { await document.fonts.ready; });
  await page.screenshot({ path: join(dir, filename), animations: "disabled" });
}

test("inline database Plan B: flush by default, symmetric wide toggle, default-width regression, outline/handle clearance, persistence, public share & mobile retreat", async ({ browser, page }) => {
  const directory = await mkdtemp(join(tmpdir(), "inline-db-layout-"));
  const server = await startServer({ dataDir: directory, host: "127.0.0.1", port: 0 });
  try {
    await page.setViewportSize({ width: 1440, height: 900 });

    expect((await page.request.post(`${server.url}/api/auth/register`, {
      data: { handle: "inlinedbowner", displayName: "inlinedbowner", password },
    })).status()).toBe(201);
    expect((await page.request.post(`${server.url}/api/auth/login`, {
      data: { handle: "inlinedbowner", password },
    })).status()).toBe(200);

    // 1. Host document with headings (for PageOutline) and two inline databases.
    const docRes = await page.request.post(`${server.url}/api/v1/pages`, {
      data: {
        title: "CANNBench 950DT",
        markdown: [
          "> **CANNBench 950DT**（`dav-3510`）联队战局总览",
          "",
          "## 1. 算子战局总表",
          "",
          "## 2. 算力机器清单",
          "",
          "## 3. 操作手册",
          "",
          "- 硬件红线与提单规范。",
        ].join("\n"),
      },
    });
    expect(docRes.status()).toBe(201);
    const docId = (await docRes.json()).id as string;

    // 2. Wide database with both a fixed-width 9-col view AND a default-width 3-prop view (no widths set).
    const wideDbRes = await page.request.post(`${server.url}/api/v1/databases`, {
      data: {
        requestId: "inline-wide-db",
        parentId: docId,
        title: "算子战局总表",
        database: {
          title_name: "算子",
          properties: [
            { id: "level", name: "级别", type: "select", options: ["L4", "L3"], option_colors: { L4: "red", L3: "purple" } },
            { id: "status", name: "状态", type: "select", options: ["实卡验证", "攻关中"], option_colors: { "实卡验证": "orange", "攻关中": "blue" } },
            { id: "ver", name: "版本", type: "text" },
            { id: "team", name: "联队分", type: "number" },
            { id: "top1", name: "#1 分", type: "number" },
            { id: "gap", name: "分差", type: "number" },
            { id: "ceiling", name: "物理顶", type: "text" },
            { id: "progress", name: "当前进展", type: "text" },
          ],
          views: [
            {
              id: "v_all",
              name: "全部算子",
              kind: "table",
              sorts: [{ property_id: "gap", direction: "asc" }],
              widths: { name: 148, level: 74, status: 108, ver: 88, team: 92, top1: 92, gap: 88, ceiling: 248, progress: 264 },
            },
            {
              id: "v_default3",
              name: "默认列宽",
              kind: "table",
              hidden: ["level", "top1", "gap", "ceiling", "progress"],
            },
          ],
        },
      },
    });
    expect(wideDbRes.status()).toBe(201);
    const wideDbId = (await wideDbRes.json()).id as string;

    for (const [idx, row] of [
      { title: "SelectiveScan", properties: { level: "L4", status: "实卡验证", ver: "V15", team: "110.49", top1: "114.71", gap: "-4.22", ceiling: "硅片顶 118.4", progress: "V15 实卡 66/66 全绿" } },
      { title: "FlashMLA", properties: { level: "L4", status: "攻关中", ver: "V09", team: "96.80", top1: "108.40", gap: "-11.60", ceiling: "理论顶 112.0", progress: "UB 溢出压降 18%" } },
    ].entries()) {
      const dbMeta = await (await page.request.get(`${server.url}/api/v1/databases/${wideDbId}`)).json();
      const rowRes = await page.request.post(`${server.url}/api/v1/databases/${wideDbId}/rows`, {
        data: { requestId: `wide-row-${idx}`, baseRevision: dbMeta.revision, ...row },
      });
      expect(rowRes.status()).toBe(201);
    }

    // 3. Narrow 3-column database (fits comfortably inside 704px reading column).
    const narrowDbRes = await page.request.post(`${server.url}/api/v1/databases`, {
      data: {
        requestId: "inline-narrow-db",
        parentId: docId,
        title: "机器清单",
        database: {
          title_name: "节点",
          properties: [
            { id: "role", name: "用途", type: "text" },
            { id: "state", name: "状态", type: "select", options: ["在线"], option_colors: { "在线": "green" } },
          ],
          views: [{ id: "v_narrow", name: "全部节点", kind: "table", widths: { name: 180, role: 160, state: 110 } }],
        },
      },
    });
    expect(narrowDbRes.status()).toBe(201);
    const narrowDbId = (await narrowDbRes.json()).id as string;

    const detail = await (await page.request.get(`${server.url}/api/v1/pages/${docId}`)).json();
    const initialBlocks = Object.values(detail.page.block_tree.by_id as Record<string, { id: string; order: number }>).sort((a, b) => a.order - b.order);
    const h1Block = initialBlocks.find((b) => JSON.stringify(b).includes("1. 算子战局总表"));
    const h2Block = initialBlocks.find((b) => JSON.stringify(b).includes("2. 算力机器清单"));
    expect(h1Block && h2Block).toBeTruthy();

    expect((await page.request.post(`${server.url}/api/v1/pages/${docId}/operations`, {
      data: {
        requestId: "insert-db-slots",
        epoch: detail.collaboration.epoch,
        baseSeq: detail.collaboration.seq,
        baseRevision: detail.revision,
        operations: [
          { type: "insert_block", afterId: h1Block!.id, text: "" },
          { type: "insert_block", afterId: h2Block!.id, text: "" },
        ],
      },
    })).status()).toBe(200);

    const afterInsert = await (await page.request.get(`${server.url}/api/v1/pages/${docId}`)).json();
    const afterBlocks = Object.values(afterInsert.page.block_tree.by_id as Record<string, { id: string; order: number }>).sort((a, b) => a.order - b.order);
    const wideSlotId = afterBlocks[afterBlocks.findIndex((b) => b.id === h1Block!.id) + 1]?.id;
    const narrowSlotId = afterBlocks[afterBlocks.findIndex((b) => b.id === h2Block!.id) + 1]?.id;
    expect(wideSlotId && narrowSlotId).toBeTruthy();

    expect((await page.request.post(`${server.url}/api/v1/pages/${docId}/operations`, {
      data: {
        requestId: "embed-both-dbs",
        epoch: afterInsert.collaboration.epoch,
        baseSeq: afterInsert.collaboration.seq,
        baseRevision: afterInsert.revision,
        operations: [
          { type: "insert_page_link", blockId: wideSlotId!, index: "start", pageId: wideDbId, expanded: true },
          { type: "insert_page_link", blockId: narrowSlotId!, index: "start", pageId: narrowDbId, expanded: true },
        ],
      },
    })).status()).toBe(200);

    await page.goto(server.url);
    await page.locator(".tree-row__main", { hasText: "CANNBench 950DT" }).first().click();
    await expect(page.locator(".doc__title")).toContainText("CANNBench 950DT");

    const wideInline = page.locator(`.dbv-inline[data-page-id="${wideDbId}"]`);
    const narrowInline = page.locator(`.dbv-inline[data-page-id="${narrowDbId}"]`);
    const wideToggle = wideInline.locator("[data-inline-wide-toggle]");
    const narrowToggle = narrowInline.locator("[data-inline-wide-toggle]");

    // --- 1. Default state: flush with .doc__inner, zero right bleed, narrow DB hides toggle ---
    await expect(wideToggle).toBeVisible();
    await expect(wideToggle).toHaveAttribute("aria-pressed", "false");
    await expect(narrowToggle).toHaveCount(0);

    const defaultGeom = await page.evaluate((id) => {
      const inner = document.querySelector(".doc__inner")!.getBoundingClientRect();
      const inline = document.querySelector(`.dbv-inline[data-page-id="${id}"]`)!.getBoundingClientRect();
      const wrap = document.querySelector(`.dbv-inline[data-page-id="${id}"] .db__table-wrap`) as HTMLElement;
      return {
        leftDelta: Math.abs(inline.left - inner.left),
        rightDelta: Math.abs(inline.right - inner.right),
        wrapRightDelta: Math.abs(wrap.getBoundingClientRect().right - inner.right),
        wrapOverflowX: wrap.scrollWidth - wrap.clientWidth,
        docOverflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      };
    }, wideDbId);

    expect(defaultGeom.leftDelta).toBeLessThanOrEqual(1);
    expect(defaultGeom.rightDelta).toBeLessThanOrEqual(1);
    expect(defaultGeom.wrapRightDelta).toBeLessThanOrEqual(1);
    expect(defaultGeom.wrapOverflowX).toBeGreaterThan(200);
    expect(defaultGeom.docOverflowX).toBeLessThanOrEqual(1);
    await maybeShot(page, "desktop-1440-default.png");

    // --- 2. Click expand: symmetric breakout + left handle shifts clear of expanded table ---
    await wideToggle.click();
    await expect(wideToggle).toHaveAttribute("aria-pressed", "true");
    await expect(wideInline).toHaveAttribute("data-wide", "true");

    const wideGeom = await page.evaluate((id) => {
      const doc = document.querySelector(".doc")!.getBoundingClientRect();
      const inner = document.querySelector(".doc__inner")!.getBoundingClientRect();
      const inlineEl = document.querySelector(`.dbv-inline[data-page-id="${id}"]`) as HTMLElement;
      const inline = inlineEl.getBoundingClientRect();
      const handle = inlineEl.closest(".page-frame")!.querySelector(".page-frame__handle")!.getBoundingClientRect();
      return {
        docLeft: doc.left,
        centerDelta: Math.abs((inline.left + inline.right) / 2 - (inner.left + inner.right) / 2),
        inlineWidth: inline.width,
        innerWidth: inner.width,
        handleGap: inline.left - handle.right,
        handleLeft: handle.left,
        docOverflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      };
    }, wideDbId);

    expect(wideGeom.inlineWidth).toBeGreaterThan(wideGeom.innerWidth + 120);
    expect(wideGeom.centerDelta).toBeLessThanOrEqual(2);
    expect(wideGeom.handleGap).toBeGreaterThanOrEqual(4);
    expect(wideGeom.handleLeft).toBeGreaterThanOrEqual(wideGeom.docLeft);
    expect(wideGeom.docOverflowX).toBeLessThanOrEqual(1);
    await maybeShot(page, "desktop-1440-wide.png");

    // --- 3. Regression: default-width 3-prop table (no saved widths) keeps trailing right-aligned number fully visible ---
    await wideInline.getByRole("tab", { name: "默认列宽" }).click();
    await expect(wideInline.locator("th[data-column='team']")).toBeVisible();
    const trailingColGeom = await page.evaluate((id) => {
      const wrap = document.querySelector(`.dbv-inline[data-page-id="${id}"] .db__table-wrap`) as HTMLElement;
      const lastDataTh = wrap.querySelector("th[data-column='team']") as HTMLElement;
      const scoreInput = [...wrap.querySelectorAll<HTMLInputElement>("tbody td input")].find((el) => el.value === "110.49");
      return {
        wrapRight: wrap.getBoundingClientRect().right,
        lastColRight: lastDataTh.getBoundingClientRect().right,
        scoreCellRight: scoreInput?.getBoundingClientRect().right ?? 0,
      };
    }, wideDbId);
    expect(trailingColGeom.lastColRight).toBeLessThanOrEqual(trailingColGeom.wrapRight + 1);
    expect(trailingColGeom.scoreCellRight).toBeGreaterThan(0);
    expect(trailingColGeom.scoreCellRight).toBeLessThanOrEqual(trailingColGeom.wrapRight + 1);
    await wideInline.getByRole("tab", { name: "全部算子" }).click();

    // --- 4. Pin right outline: wide database shrinks cleanly to avoid outline collision ---
    const rail = page.locator(".page-outline__rail");
    await expect(rail).toBeVisible();
    await rail.hover();
    await page.locator(".page-outline__pin").click();
    await expect(page.locator(".page-outline--pinned")).toBeVisible();

    await expect.poll(async () => page.evaluate((id) => {
      const inline = document.querySelector(`.dbv-inline[data-page-id="${id}"]`)!.getBoundingClientRect();
      const card = document.querySelector(".page-outline__card--pinned")!.getBoundingClientRect();
      return card.left - inline.right;
    }, wideDbId)).toBeGreaterThanOrEqual(12);

    const outlineGeom = await page.evaluate((id) => {
      const inner = document.querySelector(".doc__inner")!.getBoundingClientRect();
      const inline = document.querySelector(`.dbv-inline[data-page-id="${id}"]`)!.getBoundingClientRect();
      return {
        centerDelta: Math.abs((inline.left + inline.right) / 2 - (inner.left + inner.right) / 2),
        inlineWidth: inline.width,
      };
    }, wideDbId);
    expect(outlineGeom.centerDelta).toBeLessThanOrEqual(2);
    expect(outlineGeom.inlineWidth).toBeLessThan(wideGeom.inlineWidth);
    await maybeShot(page, "desktop-1440-outline.png");

    await page.locator(".page-outline__pin").click();
    await expect(page.locator(".page-outline--pinned")).toHaveCount(0);

    // --- 5. Reload persistence + collapse + full-width retreat ---
    await page.reload();
    await expect(wideInline).toHaveAttribute("data-wide", "true");
    await expect(wideToggle).toHaveAttribute("aria-pressed", "true");
    await expect(narrowToggle).toHaveCount(0);

    await wideToggle.click();
    await expect(wideToggle).toHaveAttribute("aria-pressed", "false");
    await expect(wideInline).not.toHaveAttribute("data-wide", "true");

    await page.getByRole("button", { name: "More page actions", exact: true }).click();
    await page.getByRole("menuitem", { name: "全宽显示", exact: true }).click();
    await expect(page.locator(".doc--full")).toBeVisible();
    await expect(wideToggle).toHaveCount(0);
    await page.getByRole("button", { name: "More page actions", exact: true }).click();
    await page.getByRole("menuitem", { name: "全宽显示", exact: true }).click();
    await expect(page.locator(".doc--full")).toHaveCount(0);

    // --- 6. Public share read-only toggle + reload memory ---
    const shareRes = await page.request.post(`${server.url}/api/shares`, { data: { pageId: docId } });
    expect(shareRes.status()).toBe(201);
    const shareUrl = String((await shareRes.json()).url);

    const guestCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
    try {
      const reader = await guestCtx.newPage();
      await reader.goto(`${server.url}${shareUrl}`);
      const pubWide = reader.locator(`.dbv-inline[data-page-id="${wideDbId}"]`);
      const pubToggle = pubWide.locator("[data-inline-wide-toggle]");
      await expect(pubToggle).toBeVisible();
      await pubToggle.click();
      await expect(pubWide).toHaveAttribute("data-wide", "true");
      await reader.reload();
      await expect(pubWide).toHaveAttribute("data-wide", "true");
      await expect(pubToggle).toHaveAttribute("aria-pressed", "true");
    } finally {
      await guestCtx.close();
    }

    // --- 7. Mobile (390x844) hides toggle & zero horizontal overflow ---
    const mobileCtx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 2,
      hasTouch: true,
      isMobile: true,
    });
    try {
      const mobilePage = await mobileCtx.newPage();
      await mobilePage.goto(`${server.url}${shareUrl}`);
      const mobWide = mobilePage.locator(`.dbv-inline[data-page-id="${wideDbId}"]`);
      await expect(mobWide).toBeVisible();
      await expect(mobWide.locator("[data-inline-wide-toggle]")).toHaveCount(0);
      await expect(mobWide).not.toHaveAttribute("data-wide", "true");
      expect(await mobilePage.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
      await maybeShot(mobilePage, "mobile-390.png");
    } finally {
      await mobileCtx.close();
    }
  } finally {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("inline database height cap: caps tall tables with sticky header, toggles expand/cap with persistence, keeps short tables uncapped, and reveals new row", async ({ page }) => {
  const directory = await mkdtemp(join(tmpdir(), "inline-db-height-"));
  const server = await startServer({ dataDir: directory, host: "127.0.0.1", port: 0 });
  try {
    await page.setViewportSize({ width: 1280, height: 800 });

    expect((await page.request.post(`${server.url}/api/auth/register`, {
      data: { handle: "inlineheight", displayName: "inlineheight", password },
    })).status()).toBe(201);
    expect((await page.request.post(`${server.url}/api/auth/login`, {
      data: { handle: "inlineheight", password },
    })).status()).toBe(200);

    const docRes = await page.request.post(`${server.url}/api/v1/pages`, {
      data: {
        title: "内嵌长表限高验收",
        markdown: ["## 长表", "", "## 短表", "", "## 下方正文结论", "", "这里是要快速翻到的正文内容。"].join("\n"),
      },
    });
    expect(docRes.status()).toBe(201);
    const docId = (await docRes.json()).id as string;

    const tallDbRes = await page.request.post(`${server.url}/api/v1/databases`, {
      data: {
        requestId: "inline-tall-db",
        parentId: docId,
        title: "30 行实验台账",
        database: {
          title_name: "实验项",
          properties: [{ id: "score", name: "分值", type: "number" }],
          views: [{ id: "v_tall", name: "全部", kind: "table", calcs: { score: "sum" } }],
        },
      },
    });
    expect(tallDbRes.status()).toBe(201);
    const tallDb = await tallDbRes.json();
    const tallDbId = tallDb.id as string;
    let tallRev = tallDb.revision as string;
    for (let i = 1; i <= 30; i += 1) {
      const r = await page.request.post(`${server.url}/api/v1/databases/${tallDbId}/rows`, {
        data: { requestId: `tall-r-${i}`, baseRevision: tallRev, title: `实验记录 #${String(i).padStart(2, "0")}`, properties: { score: String(i) } },
      });
      expect(r.status()).toBe(201);
      tallRev = (await r.json()).databaseRevision ?? tallRev;
    }

    const shortDbRes = await page.request.post(`${server.url}/api/v1/databases`, {
      data: {
        requestId: "inline-short-db",
        parentId: docId,
        title: "3 行速览",
        database: {
          title_name: "事项",
          properties: [{ id: "note", name: "备注", type: "text" }],
          views: [{ id: "v_short", name: "全部", kind: "table" }],
        },
      },
    });
    expect(shortDbRes.status()).toBe(201);
    const shortDb = await shortDbRes.json();
    const shortDbId = shortDb.id as string;
    let shortRev = shortDb.revision as string;
    for (let i = 1; i <= 3; i += 1) {
      const r = await page.request.post(`${server.url}/api/v1/databases/${shortDbId}/rows`, {
        data: { requestId: `short-r-${i}`, baseRevision: shortRev, title: `短项 ${i}`, properties: { note: "正常" } },
      });
      expect(r.status()).toBe(201);
      shortRev = (await r.json()).databaseRevision ?? shortRev;
    }

    const detail = await (await page.request.get(`${server.url}/api/v1/pages/${docId}`)).json();
    const blocks = Object.values(detail.page.block_tree.by_id as Record<string, { id: string; order: number }>).sort((a, b) => a.order - b.order);
    const hTall = blocks.find((b) => JSON.stringify(b).includes("长表"))!;
    const hShort = blocks.find((b) => JSON.stringify(b).includes("短表"))!;
    expect((await page.request.post(`${server.url}/api/v1/pages/${docId}/operations`, {
      data: {
        requestId: "insert-height-slots",
        epoch: detail.collaboration.epoch,
        baseSeq: detail.collaboration.seq,
        baseRevision: detail.revision,
        operations: [
          { type: "insert_block", afterId: hTall.id, text: "" },
          { type: "insert_block", afterId: hShort.id, text: "" },
        ],
      },
    })).status()).toBe(200);

    const after = await (await page.request.get(`${server.url}/api/v1/pages/${docId}`)).json();
    const afterBlocks = Object.values(after.page.block_tree.by_id as Record<string, { id: string; order: number }>).sort((a, b) => a.order - b.order);
    const tallSlot = afterBlocks[afterBlocks.findIndex((b) => b.id === hTall.id) + 1]!.id;
    const shortSlot = afterBlocks[afterBlocks.findIndex((b) => b.id === hShort.id) + 1]!.id;
    expect((await page.request.post(`${server.url}/api/v1/pages/${docId}/operations`, {
      data: {
        requestId: "embed-height-dbs",
        epoch: after.collaboration.epoch,
        baseSeq: after.collaboration.seq,
        baseRevision: after.revision,
        operations: [
          { type: "insert_page_link", blockId: tallSlot, index: "start", pageId: tallDbId, expanded: true },
          { type: "insert_page_link", blockId: shortSlot, index: "start", pageId: shortDbId, expanded: true },
        ],
      },
    })).status()).toBe(200);

    await page.goto(server.url);
    await page.locator(".tree-row__main", { hasText: "内嵌长表限高验收" }).first().click();

    const tallInline = page.locator(`.dbv-inline[data-page-id="${tallDbId}"]`);
    const shortInline = page.locator(`.dbv-inline[data-page-id="${shortDbId}"]`);
    const tallWrap = tallInline.locator(".db__table-wrap");
    const tallToggle = tallInline.locator("[data-inline-tall-toggle]");

    await expect(tallInline.locator("tbody tr")).toHaveCount(30);
    await expect(shortInline.locator("tbody tr")).toHaveCount(3);

    // Short table stays uncapped with no toggle button.
    await expect(shortInline.locator(".dbv--inline-capped")).toHaveCount(0);
    await expect(shortInline.locator("[data-inline-tall-toggle]")).toHaveCount(0);

    // Tall table is capped to <= 420px and exposes Expand toggle.
    await expect(tallInline.locator(".dbv--inline-capped")).toHaveCount(1);
    await expect(tallToggle).toHaveAttribute("aria-pressed", "false");
    const cappedMetrics = await tallWrap.evaluate((el) => ({
      clientHeight: el.clientHeight,
      scrollHeight: el.scrollHeight,
    }));
    expect(cappedMetrics.clientHeight).toBeLessThanOrEqual(422);
    expect(cappedMetrics.scrollHeight).toBeGreaterThan(cappedMetrics.clientHeight + 200);
    await maybeShot(page, "inline-height-capped.png");

    // Scrolling inside capped table keeps thead sticky at top and tfoot flush at bottom (zero 4px bleed).
    await tallWrap.evaluate((el) => { el.scrollTop = 320; });
    const stickyMetrics = await tallWrap.evaluate((el) => {
      const wrapR = el.getBoundingClientRect();
      const thR = el.querySelector("thead th")!.getBoundingClientRect();
      const nameThZ = getComputedStyle(el.querySelector("thead th.db__name")!).zIndex;
      const bottomHit = document.elementFromPoint(wrapR.left + 80, wrapR.bottom - 2)?.closest("tfoot, tbody")?.tagName ?? "";
      return { delta: Math.abs(thR.top - wrapR.top), scrollTop: el.scrollTop, nameThZ: Number(nameThZ), bottomHit };
    });
    expect(stickyMetrics.scrollTop).toBeGreaterThan(200);
    expect(stickyMetrics.delta).toBeLessThanOrEqual(1.5);
    expect(stickyMetrics.nameThZ).toBeGreaterThanOrEqual(6);
    expect(stickyMetrics.bottomHit).toBe("TFOOT");
    await maybeShot(page, "inline-height-scrolled.png");

    // Clicking toolbar New inside capped table reveals & focuses the new row inside the wrap.
    await tallWrap.evaluate((el) => { el.scrollTop = 0; });
    await tallInline.hover();
    await tallInline.locator(".db__new-btn").click();
    const newRowFocus = await tallWrap.evaluate((wrap) => {
      const el = document.activeElement as HTMLElement | null;
      if (!el) return null;
      const wr = wrap.getBoundingClientRect();
      const er = el.getBoundingClientRect();
      return { cls: el.className, top: er.top, bottom: er.bottom, wrapTop: wr.top, wrapBottom: wr.bottom, vh: window.innerHeight };
    });
    expect(newRowFocus).not.toBeNull();
    expect(newRowFocus!.cls).toContain("title-field");
    expect(newRowFocus!.top).toBeGreaterThanOrEqual(newRowFocus!.wrapTop + 26);
    expect(newRowFocus!.bottom).toBeLessThanOrEqual(Math.min(newRowFocus!.wrapBottom + 2, newRowFocus!.vh));
    await page.keyboard.type("限高表内新建项");
    await page.keyboard.press("Enter");
    await expect(tallInline.locator("tbody tr")).toHaveCount(31);

    // Toggle to full height -> persists across reload -> toggle back to capped.
    await tallInline.hover();
    await tallToggle.click();
    await expect(tallToggle).toHaveAttribute("aria-pressed", "true");
    const expandedHeight = await tallWrap.evaluate((el) => el.clientHeight);
    expect(expandedHeight).toBeGreaterThan(800);

    await page.reload();
    await expect(tallToggle).toHaveAttribute("aria-pressed", "true");
    expect(await tallWrap.evaluate((el) => el.clientHeight)).toBeGreaterThan(800);

    await tallToggle.click();
    await expect(tallToggle).toHaveAttribute("aria-pressed", "false");
    expect(await tallWrap.evaluate((el) => el.clientHeight)).toBeLessThanOrEqual(422);

    // Crossing the 560px desktop<->mobile fold (and phone portrait<->landscape rotation)
    // must rebind measurement to the active scroll container and preserve toggle + expanded state.
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(tallInline.locator(".db-feed")).toBeVisible();
    await expect(tallToggle).toBeVisible();
    await expect(tallToggle).toHaveAttribute("aria-pressed", "false");
    await tallToggle.click();
    await expect(tallToggle).toHaveAttribute("aria-pressed", "true");
    expect(await tallInline.locator(".db-feed").evaluate((el) => el.clientHeight)).toBeGreaterThan(800);

    await page.setViewportSize({ width: 844, height: 390 });
    await expect(tallWrap).toBeVisible();
    await expect(tallToggle).toHaveAttribute("aria-pressed", "true");
    expect(await tallWrap.evaluate((el) => el.clientHeight)).toBeGreaterThan(800);

    await page.setViewportSize({ width: 390, height: 844 });
    await expect(tallInline.locator(".db-feed")).toBeVisible();
    await expect(tallToggle).toHaveAttribute("aria-pressed", "true");
    expect(await tallInline.locator(".db-feed").evaluate((el) => el.clientHeight)).toBeGreaterThan(800);
  } finally {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});
