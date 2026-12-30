import { test as base, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { startServer } from "./helpers/go-server.ts";

type App = Awaited<ReturnType<typeof startServer>>;
const password = "Remote-mount-e2e-2026!";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");

async function instance({}: object, use: (app: App) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "notes-item89-"));
  let server: App | undefined;
  try {
    server = await startServer({
      dataDir: dir, port: 0, host: "127.0.0.1", github: null, dev: process.env.HEINOTE_TEST_DEV === "1",
    });
    await use(server);
  } finally {
    await server?.close();
    const target = resolve(dir);
    expect(dirname(target)).toBe(resolve(tmpdir()));
    expect(basename(target)).toMatch(/^notes-item89-/);
    await rm(target, { recursive: true, force: true });
  }
}

const test = base.extend<{ instA: App; instB: App }>({ instA: instance, instB: instance });

async function copyPicture(from: Page, to: Page) {
  await from.bringToFront();
  await from.evaluate(() => navigator.clipboard.writeText("before copy"));
  const block = from.locator(".block[data-block-id]").filter({ has: from.locator('[data-mention="image"]') }).first();
  await block.hover();
  await block.locator(".block__handle").first().click();
  await from.keyboard.press("Escape");
  await expect(from.locator(".block.is-selected")).toHaveCount(1);
  await from.keyboard.press("ControlOrMeta+c");
  await expect.poll(() => from.evaluate(async () => (await navigator.clipboard.read()).flatMap((item) => item.types))).toContain("image/png");
  await to.bringToFront();
  await to.locator(".doc__pad").click();
  await to.keyboard.press("ControlOrMeta+v");
}

async function insertFile(page: Page, prefix: string, name: string, mimeType: string, buffer: Buffer) {
  await page.locator(".doc__pad").click();
  await page.keyboard.type(prefix + "/file");
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("option", { name: "File", exact: true }).click();
  await (await chooser).setFiles({ name, mimeType, buffer });
}

async function register(page: Page, app: App, handle: string, displayName: string) {
  await page.goto(app.url);
  await page.getByRole("button", { name: "创建账号", exact: true }).click();
  await page.locator('input[name="handle"]').fill(handle);
  await page.locator('input[name="displayName"]').fill(displayName);
  await page.locator('input[name="password"]').fill(password);
  await page.getByRole("button", { name: "注册", exact: true }).click();
  await expect(page.getByRole("button", { name: "切换空间", exact: true })).toBeVisible();
}

test("ITEM-89 E2E: U1 on Instance A mounts U2's Database from Instance B, edits rows, reads and uploads attachments, and survives revocation", async ({ browser, instA, instB }) => {
  test.setTimeout(90_000);
  const ctxB = await browser.newContext();
  const ctxA = await browser.newContext({ permissions: ["clipboard-read", "clipboard-write"] });
  const pageB = await ctxB.newPage();
  const pageA = await ctxA.newPage();

  try {
    // 1. Captain registers on Instance B and creates a competition Database.
    await register(pageB, instB, "captain", "队长");
    const dbCreated = await pageB.request.post(instB.url + "/api/v1/databases", {
      data: {
        requestId: randomUUID(), title: "比赛进度表",
        database: { properties: [{ id: "prop_note", name: "备注", type: "text" }, { id: "prop_score", name: "截图", type: "image" }] },
      },
    });
    await expect(dbCreated).toBeOK();
    const { id: dbId } = await dbCreated.json();

    // Open the Database page on Instance B, open Share dialog, and generate mount link.
    await pageB.goto(`${instB.url}/?page=${encodeURIComponent(dbId)}`);
    await expect(pageB.getByText("比赛进度表").first()).toBeVisible();
    await pageB.getByRole("button", { name: "Share", exact: true }).click();
    await pageB.getByRole("button", { name: "生成挂载链接", exact: true }).click();
    const mountUrlInput = pageB.getByRole("textbox", { name: "跨实例挂载链接", exact: true });
    await expect(mountUrlInput).toBeVisible();
    const mountUrl = await mountUrlInput.inputValue();
    expect(mountUrl).toContain(`${instB.url}/m/`);

    // Store an image on the source instance before the receiver joins.
    const db = await pageB.request.get(`${instB.url}/api/v1/pages/${dbId}`);
    await expect(db).toBeOK();
    const { revision, collaboration: { scope } } = await db.json();
    expect(scope).not.toBe("personal");
    const path = "files/score.png";
    const upload = await pageB.request.put(`${instB.url}/api/v1/files/${scope}?path=${path}&name=score.png`, {
      headers: { "Content-Type": "image/png" },
      data: png,
    });
    await expect(upload).toBeOK();
    const row = await pageB.request.post(`${instB.url}/api/v1/databases/${dbId}/rows`, {
      data: {
        requestId: randomUUID(), baseRevision: revision, title: "计分截图",
        propertyFiles: { prop_score: [await upload.json()] },
        markdown: `![score](/api/v1/files/${scope}?path=${path})`,
      },
    });
    await expect(row).toBeOK();
    const { id: rowId } = await row.json();

    const routes = new Set<string>();
    ctxA.on("request", (request) => {
      const url = new URL(request.url());
      if (url.pathname === "/api/files/" + scope) routes.add(url.origin);
    });

    // 2. Member registers on Instance A and starts mounting via SpaceSwitcher -> "挂载远程空间".
    await register(pageA, instA, "member", "队员小明");
    await pageA.getByRole("button", { name: "切换空间", exact: true }).click();
    await pageA.getByRole("menuitem", { name: "挂载远程空间" }).click();
    await pageA.getByPlaceholder("https://teammate.example.com/m/...").fill(mountUrl);
    await pageA.getByRole("button", { name: "前往挂载", exact: true }).click();

    // 3. Browser lands on Instance B's /m/:token preview page, auto-filled with Instance A origin.
    await expect(pageA.getByRole("heading", { name: "比赛进度表" })).toBeVisible();
    await expect(pageA.locator('input[name="peerUrl"]')).toHaveValue(instA.url);
    await pageA.getByRole("button", { name: "挂载到我的小黑笔记", exact: true }).click();

    // 4. Browser hops to Instance A for Ed25519 identity approval -> back to B -> lands in A's workspace!
    await expect(pageA.getByText("授权你的小黑身份用于挂载外部协作空间？")).toBeVisible();
    await pageA.getByRole("button", { name: "允许并继续", exact: true }).click();

    // 5. Member lands directly in Instance A viewing Captain's mounted Database!
    await expect(pageA).toHaveURL(new RegExp(`^${instA.url.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    const hostB = new URL(instB.url).host;
    await expect(pageA.locator(".sidebar__remote-bar")).toContainText(hostB, { timeout: 15_000 });
    await expect(pageA.locator(".database-page, .db-table, .db-view, main").getByText("比赛进度表").first()).toBeVisible({ timeout: 15_000 });

    await expect(pageA.locator('.img-thumb img[alt="score.png"]').first()).toHaveJSProperty("naturalWidth", 1);

    await pageA.getByLabel("Add images to 截图").first().setInputFiles({ name: "column.png", mimeType: "image/png", buffer: png });
    await expect(pageB.locator('.img-thumb img[alt="column.png"]').first()).toHaveJSProperty("naturalWidth", 1);

    // 6. Member adds a new row inside Captain's Database right from Instance A's UI!
    const newRowBtn = pageA.getByRole("button", { name: /^New(\s+row)?$/i }).first();
    await expect(newRowBtn).toBeVisible();
    await newRowBtn.click();

    // Verify row persisted live on Instance B's SQLite database!
    await expect.poll(async () => {
      const result = await pageB.request.post(instB.url + "/api/v1/databases/" + dbId + "/query", { data: {} });
      return (await result.json()).rows.length;
    }, { timeout: 10_000 }).toBeGreaterThanOrEqual(2);

    // Read the same image after navigating directly to a nested row.
    await pageA.goto(instA.url + "/?page=" + rowId);
    const picture = pageA.locator('.mention[data-mention="image"]').first();
    await expect(picture).toHaveCSS("background-image", /blob:/);
    await picture.click();
    await expect(pageA.locator(".viewer__frame img").first()).toHaveJSProperty("naturalWidth", 1);
    await pageA.keyboard.press("Escape");

    // A new attachment must be uploaded through the mount but remain readable from B.
    await insertFile(pageA, "备注 ", "note.txt", "text/plain", Buffer.from("match note"));
    await expect(pageA.locator('.mention[data-label="note.txt"]')).toBeVisible();
    await expect(pageA.locator('.mention[data-label="note.txt"][data-upload]')).toHaveCount(0);
    await expect.poll(async () => {
      const response = await pageB.request.get(`${instB.url}/api/v1/pages/${rowId}/markdown`);
      const { markdown } = await response.json() as { markdown: string };
      const href = markdown.match(/\[note\.txt\]\(([^)]+)\)/)?.[1];
      if (!href?.startsWith(`/api/v1/files/${scope}?path=`)) return null;
      return (await pageB.request.get(instB.url + href)).text();
    }).toBe("match note");

    await pageA.reload();
    await pageA.locator('.mention[data-label="note.txt"]').click();
    await expect(pageA.locator(".file-preview__code")).toHaveText("match note");
    await pageA.keyboard.press("Escape");
    const more = pageA.getByRole("button", { name: "More page actions", exact: true });
    await more.click();
    await pageA.getByRole("menuitem", { name: "导出…", exact: true }).click();
    await pageA.getByRole("radio", { name: "HTML" }).click();
    const download = pageA.waitForEvent("download");
    await pageA.locator(".export-dialog").getByRole("button", { name: "导出", exact: true }).click();
    const html = await readFile(await (await download).path(), "utf8");
    for (const bytes of [png, Buffer.from("match note")]) expect(html).toContain(bytes.toString("base64"));
    await more.click();
    await pageA.getByRole("menuitem", { name: "生成分享图…", exact: true }).click();
    await expect(pageA.locator(".share-preview .public-reader__image").first()).toHaveJSProperty("naturalWidth", 1);
    await pageA.keyboard.press("Escape");

    for (const kind of ["cover", "icon"]) {
      await pageA.locator(".doc__head").hover();
      await pageA.getByRole("button", { name: "Add " + kind, exact: true }).click();
      if (kind === "cover") await pageA.locator(".doc__cover").hover();
      await pageA.getByRole("button", { name: kind === "cover" ? "Change cover" : "Change page icon", exact: true }).click();
      await pageA.getByText("Upload", { exact: true }).first().click();
      await pageA.getByLabel(kind + " picture").setInputFiles({ name: kind + ".png", mimeType: "image/png", buffer: png });
    }
    // A short PCM WAV. An enabled playback button alone does not prove the stream works.
    const header = Buffer.from("524946466406000057415645666d74201000000001000100401f0000803e0000020010006461746140060000", "hex");
    await insertFile(pageA, "", "sound.wav", "audio/wav", Buffer.concat([header, Buffer.alloc(1600)]));
    await expect.poll(async () => {
      const result = await pageB.request.get(instB.url + "/api/v1/pages/" + rowId + "/markdown");
      return (await result.json()).markdown;
    }).toContain("sound.wav");
    await pageA.reload();
    for (const selector of [".doc__cover-image", ".doc__icon-img"]) await expect(pageA.locator(selector)).toHaveJSProperty("naturalWidth", 1);
    await expect(pageA.locator(".block .audio-player__play")).toBeEnabled();
    await expect.poll(() => pageA.locator(".block audio").evaluate((el: HTMLMediaElement) => el.duration)).toBeCloseTo(0.1);

    // Distinct paths force both directions to transfer bytes even with a warm cache.
    const localPath = "files/local.png";
    const original = await pageA.request.put(instA.url + "/api/v1/files/personal?path=" + localPath, {
      headers: { "Content-Type": "image/png" }, data: png,
    });
    await expect(original).toBeOK();
    const local = await pageA.request.post(instA.url + "/api/v1/pages", {
      data: { requestId: randomUUID(), title: "Local", markdown: `![local](/api/v1/files/personal?path=${localPath})` },
    });
    const localId = (await local.json()).id;
    const other = await ctxA.newPage();
    await other.goto(instA.url + "/?page=" + localId);
    await expect(other.locator(".doc__title").first()).toContainText("Local");
    await copyPicture(pageA, other);
    await expect.poll(async () => {
      const result = await other.request.get(instA.url + "/api/v1/pages/" + localId + "/markdown");
      return (await result.json()).markdown.match(/\/api\/v1\/files\/personal\?/g)?.length;
    }).toBe(2);
    await other.reload();
    const pictures = other.locator('[data-mention="image"]');
    await expect(pictures).toHaveCount(2);
    for (const image of await pictures.all()) await expect(image).toHaveCSS("background-image", /blob:/);
    await copyPicture(other, pageA);
    await expect.poll(async () => {
      const result = await pageB.request.get(instB.url + "/api/v1/files/" + scope + "?path=" + localPath);
      return result.ok() && (await result.body()).equals(png);
    }).toBe(true);
    await pageB.goto(instB.url + "/?page=" + rowId);
    await expect(pageB.locator('[data-mention="image"]')).toHaveCount(2);
    for (const image of await pageB.locator('[data-mention="image"]').all()) await expect(image).toHaveCSS("background-image", /blob:/);
    await pageB.goto(instB.url + "/?page=" + dbId);
    await other.getByRole("button", { name: "切换空间", exact: true }).click();
    await other.getByRole("menuitem", { name: /比赛进度表/ }).click();
    await expect(other.locator(".sidebar__remote-bar")).toContainText(hostB);
    await other.getByRole("tree").getByRole("button", { name: "比赛进度表", exact: true }).click();
    await expect(other.locator('.img-thumb img[alt="column.png"]').first()).toHaveJSProperty("naturalWidth", 1);
    await other.close();
    expect([...routes]).toEqual([instB.url]);

    // 7. Captain revokes the remote mount grant on Instance B.
    await pageB.getByRole("button", { name: "Share", exact: true }).click();
    const mountSection = pageB.getByRole("region", { name: "跨实例挂载协作" });
    await expect(mountSection.getByText("队员小明")).toBeVisible();
    await mountSection.getByRole("button", { name: "吊销", exact: true }).click();
    await expect(mountSection.getByText("已挂载的外部实例")).toHaveCount(0);

    // 8. Member reloads Instance A -> local login stays intact, remote mount shows revoked & can unmount cleanly.
    await pageA.reload();
    await expect(pageA.getByRole("button", { name: "切换空间", exact: true })).toBeVisible();
    await expect(pageA.locator(".sidebar__remote-bar")).toContainText("已失效", { timeout: 15_000 });
    await pageA.getByRole("button", { name: "卸载远程挂载", exact: true }).click();
    await expect(pageA.locator(".sidebar__remote-bar")).toHaveCount(0, { timeout: 10_000 });
  } finally {
    await ctxA.close();
    await ctxB.close();
  }
});
