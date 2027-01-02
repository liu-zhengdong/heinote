import { test, expect, type Page } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { startServer } from "./helpers/go-server.ts";

let server: Awaited<ReturnType<typeof startServer>>;
let directory: string;
const password = "Database-feedback-e2e-password-2026!";

test.beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "notes-db-feedback-browser-"));
  server = await startServer({ dataDir: directory, host: "127.0.0.1", port: 0 });
});
test.afterAll(async () => {
  await server?.close();
  if (directory) {
    const target = resolve(directory);
    expect(dirname(target)).toBe(resolve(tmpdir()));
    expect(basename(target)).toMatch(/^notes-db-feedback-browser-/);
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

async function createToken(page: Page, name: string) {
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await page.getByRole("tab", { name: "Agent 令牌", exact: true }).click();
  await page.getByRole("button", { name: "新建令牌", exact: true }).click();
  await page.locator('input[name="tokenName"]').fill(name);
  await page.getByRole("radio", { name: "读写", exact: true }).click();
  await page.getByRole("button", { name: "创建", exact: true }).click();
  const value = await page.getByLabel("令牌", { exact: true }).inputValue();
  await page.getByRole("button", { name: "已保存", exact: true }).click();
  await page.getByRole("button", { name: "关闭设置", exact: true }).click();
  return value;
}

async function agent(token: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const response = await fetch(`${server.url}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() };
}

test("inline select/multi_select Enter-to-create, sub-items tree, and formula editor work end-to-end", async ({ page }) => {
  await register(page, "db_feedback_user");
  const token = await createToken(page, "DB 反馈验收");

  const created = await agent(token, "POST", "/api/v1/databases", {
    requestId: "db-fb-create",
    title: "迭代台账",
    database: {
      properties: [
        { id: "prop_cat", name: "分类", type: "select", options: [] },
        { id: "prop_tags", name: "标签", type: "multi_select", options: ["已有"] },
        { id: "prop_price", name: "单价", type: "number" },
        { id: "prop_qty", name: "数量", type: "number" },
        { id: "prop_total", name: "小计", type: "formula", formula: 'prop("单价") * prop("数量")' },
      ],
      views: [{ id: "view_table", name: "全部", kind: "table" }],
    },
  });
  expect(created.status).toBe(201);
  const dbId = created.body.id as string;

  const rowRes = await agent(token, "POST", `/api/v1/databases/${dbId}/rows`, {
    requestId: "db-fb-row-1",
    baseRevision: created.body.revision,
    title: "采购主机",
    properties: { prop_price: "25", prop_qty: "4" },
  });
  expect(rowRes.status).toBe(201);
  const rowId = rowRes.body.id as string;

  await page.reload();
  await page.locator(".tree-row__main").filter({ hasText: "迭代台账" }).first().click();
  const table = page.locator("table.db__table").first();
  const firstRow = table.locator(`tbody tr[data-page-id="${rowId}"]`);
  await expect(firstRow).toBeVisible();

  // 1. Formula column renders evaluated value immediately.
  await expect(firstRow.locator(".db__formula")).toContainText("100");

  // 2. Select cell: click, type new option name, press Enter -> creates option + selects + closes popover.
  const selectCell = firstRow.locator('.db__multi-cell[aria-label="分类"]');
  await selectCell.click();
  const searchInput = page.getByLabel("Search or create option");
  await expect(searchInput).toBeVisible();
  await searchInput.fill("硬件");
  await expect(page.locator(".db-multi-menu__new")).toContainText("创建");
  await searchInput.press("Enter");
  await expect(selectCell).toContainText("硬件");
  await expect(searchInput).toBeHidden();

  // 3. Multi-select cell: type two new tags with Enter back-to-back, then Backspace to pop last.
  const multiCell = firstRow.locator('.db__multi-cell[aria-label="标签"]');
  await multiCell.click();
  const multiInput = page.getByLabel("Search or create option");
  await multiInput.fill("高优");
  await multiInput.press("Enter");
  await expect(multiCell).toContainText("高优");
  await multiInput.fill("临时");
  await multiInput.press("Enter");
  await expect(multiCell).toContainText("临时");
  await multiInput.press("Backspace");
  await expect(multiCell).not.toContainText("临时");
  await multiInput.press("Escape");

  // Verify database options persisted on server.
  const dbAfter = await agent(token, "GET", `/api/v1/databases/${dbId}`);
  expect(dbAfter.status).toBe(200);
  const catProp = dbAfter.body.page.database.properties.find((p: any) => p.id === "prop_cat");
  expect(catProp.options).toEqual(["硬件"]);
  expect(catProp.option_colors["硬件"]).toBeTruthy();

  // 4. Formula editor via column menu: update expression and confirm live update.
  await table.locator('thead th[data-column="prop_total"] button.db__th').click();
  await page.getByRole("menuitem", { name: "编辑公式" }).click();
  const formulaBox = page.getByLabel("公式表达式");
  await expect(formulaBox).toBeVisible();
  await formulaBox.fill('concat("¥", prop("单价") * prop("数量"))');
  await expect(page.locator(".formula-panel__preview")).toContainText("¥100");
  await page.getByRole("button", { name: "保存公式", exact: true }).click();
  await expect(firstRow.locator(".db__formula")).toContainText("¥100");

  // 5. Sub-items: toggle on from view settings, add child via row button, collapse and expand.
  await page.getByRole("button", { name: "View and database settings", exact: true }).click();
  await page.getByRole("menuitem", { name: "子项目" }).click();
  await page.keyboard.press("Escape");

  await firstRow.hover();
  const subBox = await firstRow.getByRole("button", { name: "添加子项", exact: true }).boundingBox();
  const openBox = await firstRow.locator(".db__open").boundingBox();
  expect(subBox && openBox && subBox.x + subBox.width <= openBox.x).toBe(true);
  await firstRow.getByRole("button", { name: "添加子项", exact: true }).click();
  await page.keyboard.type("购买电源");
  await page.keyboard.press("Enter");

  const childRow = table.locator('tbody tr[data-sub-depth="1"]');
  await expect(childRow).toHaveCount(1);
  await expect(childRow).toContainText("购买电源");

  // Collapse hides child and shows badge count; expand restores it.
  await firstRow.getByRole("button", { name: "折叠子项", exact: true }).click();
  await expect(table.locator('tbody tr[data-sub-depth="1"]')).toHaveCount(0);
  await expect(firstRow.locator(".db__sub-count")).toHaveText("1");
  await firstRow.getByRole("button", { name: "展开子项", exact: true }).click();
  await expect(table.locator('tbody tr[data-sub-depth="1"]')).toHaveCount(1);

  // 6. Idle tables render zero footer row and no bottom + New row; New lives in
  // the toolbar, and footer calculations appear on demand via column menu.
  await expect(table.locator("tfoot")).toHaveCount(0);
  await expect(page.locator(".db__add-row")).toHaveCount(0);
  await table.locator('thead th[data-column="prop_price"] button.db__th').click();
  await page.getByRole("menuitem", { name: /列尾统计/ }).click();
  await page.locator('.menu[role="menu"][aria-label="列尾统计"]').getByRole("menuitem", { name: "求和", exact: true }).click();
  await page.keyboard.press("Escape");
  await expect(table.locator("tfoot")).toContainText("25");
  const priceCalc = table.locator("tfoot").getByRole("combobox", { name: "Calculation for 单价", exact: true });
  await priceCalc.click();
  await page.getByRole("option", { name: "不统计", exact: true }).click();
  await expect(table.locator("tfoot")).toHaveCount(0);

  // 7. Toolbar primary New button adds a row directly into the table.
  const rowsBefore = await table.locator("tbody tr").count();
  await page.locator(".db__new-btn").first().click();
  await page.keyboard.type("新增测试行");
  await page.keyboard.press("Enter");
  await expect(table.locator("tbody tr")).toHaveCount(rowsBefore + 1);
  await expect(table.locator("tbody")).toContainText("新增测试行");
});

test("long database toolbar New scrolls newly created item into view across table, list, and gallery; hidden calc column & mobile feed stay clean", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await register(page, "db_reveal_user");
  const token = await createToken(page, "DB 滚动回归验收");

  const created = await agent(token, "POST", "/api/v1/databases", {
    requestId: "db-reveal-create",
    title: "长表新建回归",
    database: {
      properties: [{ id: "prop_num", name: "数值", type: "number" }],
      views: [
        { id: "v_table", name: "表格", kind: "table", calcs: { prop_num: "sum" }, hidden: ["prop_num"] },
        { id: "v_list", name: "列表", kind: "list" },
        { id: "v_gallery", name: "画廊", kind: "gallery" },
      ],
    },
  });
  expect(created.status).toBe(201);
  const dbId = created.body.id as string;
  let rev = created.body.revision as string;
  for (let i = 1; i <= 40; i++) {
    const r = await agent(token, "POST", `/api/v1/databases/${dbId}/rows`, {
      requestId: `db-reveal-row-${i}`,
      baseRevision: rev,
      title: `条目 ${String(i).padStart(2, "0")}`,
      properties: { prop_num: String(i) },
    });
    expect(r.status).toBe(201);
    rev = r.body.databaseRevision ?? rev;
  }

  await page.reload();
  await page.locator(".tree-row__main").filter({ hasText: "长表新建回归" }).first().click();
  const table = page.locator("table.db__table").first();
  await expect(table.locator("tbody tr")).toHaveCount(40);

  // Hiding the only calculated column must not render a blank 30px tfoot row.
  await expect(table.locator("tfoot")).toHaveCount(0);

  const assertFocusedVisible = async () => {
    const box = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { className: el.className, top: r.top, bottom: r.bottom, vh: window.innerHeight };
    });
    expect(box).not.toBeNull();
    expect(box!.className).toContain("title-field");
    expect(box!.top).toBeGreaterThanOrEqual(40);
    expect(box!.bottom).toBeLessThanOrEqual(box!.vh);
  };

  // Table view: clicking toolbar New from scrollTop=0 scrolls new row into view before typing.
  await page.locator(".db__new-btn").first().click();
  await assertFocusedVisible();
  await page.keyboard.type("表格新建可见");
  await page.keyboard.press("Enter");
  await expect(table.locator("tbody tr")).toHaveCount(41);

  // List view: switch to list, reset scroll to top, click toolbar New -> visible before typing.
  await page.getByRole("tab", { name: "列表", exact: true }).click();
  await expect(page.locator(".db-list__row")).toHaveCount(41);
  await page.locator(".page-surface").evaluate((el) => { el.scrollTop = 0; });
  await page.locator(".db__new-btn").first().click();
  await assertFocusedVisible();
  await page.keyboard.type("列表新建可见");
  await page.keyboard.press("Enter");
  await expect(page.locator(".db-list__row")).toHaveCount(42);

  // Gallery view: switch to gallery, reset scroll to top, click toolbar New -> card visible before typing.
  await page.getByRole("tab", { name: "画廊", exact: true }).click();
  await expect(page.locator(".db-card[data-page-id]")).toHaveCount(42);
  await page.locator(".page-surface").evaluate((el) => { el.scrollTop = 0; });
  await page.locator(".db__new-btn").first().click();
  await assertFocusedVisible();
  await page.keyboard.type("画廊新建可见");
  await page.keyboard.press("Enter");
  await expect(page.locator(".db-card[data-page-id]")).toHaveCount(43);

  // Mobile 390px default feed: toolbar has + button and feed has no duplicate bottom + New.
  await page.getByRole("tab", { name: "表格", exact: true }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator(".db-feed")).toBeVisible();
  await expect(page.locator(".db-feed__add")).toHaveCount(0);
  await expect(page.locator(".db__new-btn").first()).toBeVisible();
});
