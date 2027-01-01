import { test as base, expect, type Page } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { startServer } from "./helpers/go-server.ts";

type App = Awaited<ReturnType<typeof startServer>>;
const password = "Chat-browser-acceptance-2026!";

const test = base.extend<{ app: App }>({
  app: async ({}, use) => {
    const directory = await mkdtemp(join(tmpdir(), "notes-item80-chat-browser-"));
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
      expect(basename(target)).toMatch(/^notes-item80-chat-browser-/);
      await rm(target, { recursive: true, force: true });
    }
  },
});

async function register(page: Page, app: App, handle: string, displayName = handle) {
  await page.goto(app.url);
  await page.getByRole("button", { name: "创建账号", exact: true }).click();
  await page.locator('input[name="handle"]').fill(handle);
  await page.locator('input[name="displayName"]').fill(displayName);
  await page.locator('input[name="password"]').fill(password);
  await page.getByRole("button", { name: "注册", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "切换空间", exact: true })
      .or(page.getByRole("navigation", { name: "移动端命令坞", exact: true })),
  ).toBeVisible();
}

test("ITEM-80 desktop: workspace chat room (unified @ mention, immutable messages, right-click copy for Agent + deep link, reaction, pin, insert) + public share view, redaction, register-to-chat & hide toggle", async ({ page, context, browser, app }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await register(page, app, "owner_chat", "作者小黑");

  // Seed main public doc, public child doc, and a private doc
  const mainRes = await page.request.post(`${app.url}/api/v1/pages`, {
    headers: { Origin: app.url },
    data: { title: "路线图主页", markdown: "这是公开路线图正文段落。" },
  });
  expect(mainRes.status()).toBe(201);
  const mainDoc = await mainRes.json();

  const childRes = await page.request.post(`${app.url}/api/v1/pages`, {
    headers: { Origin: app.url },
    data: { title: "公开里程碑", parentId: mainDoc.id },
  });
  expect(childRes.status()).toBe(201);
  const childDoc = await childRes.json();

  const secretRes = await page.request.post(`${app.url}/api/v1/pages`, {
    headers: { Origin: app.url },
    data: { title: "绝密内部财务" },
  });
  expect(secretRes.status()).toBe(201);
  const secretDoc = await secretRes.json();

  await page.goto(`${app.url}/?page=${encodeURIComponent(mainDoc.id)}`);
  await expect(page.getByRole("button", { name: "页面讨论", exact: true })).toBeVisible();

  // Open chat pane from topbar (without ever opening HistoryPanel): Option B docked inside .pane-island below TabBar
  await page.getByRole("button", { name: "页面讨论", exact: true }).click();
  const drawer = page.getByRole("complementary", { name: /页面讨论：路线图主页/ });
  await expect(drawer).toBeVisible();
  const tabbarBox = await page.locator(".tabbar").first().boundingBox();
  const bodyBox = await page.locator(".pane-island__body").first().boundingBox();
  const drawerBox = await drawer.boundingBox();
  expect(tabbarBox).not.toBeNull();
  expect(bodyBox).not.toBeNull();
  expect(drawerBox).not.toBeNull();
  // Docked cleanly below TabBar and to the right of page body (zero overlap on TabBar or document)
  expect(drawerBox!.y).toBeGreaterThanOrEqual(tabbarBox!.y + tabbarBox!.height - 1);
  expect(bodyBox!.x + bodyBox!.width).toBeLessThanOrEqual(drawerBox!.x + 1);
  expect(drawerBox!.height).toBeGreaterThanOrEqual(840);
  expect(drawerBox!.width).toBeGreaterThanOrEqual(280);
  expect(drawerBox!.width).toBeLessThanOrEqual(380);
  const headBox = await drawer.locator(".page-chat__head").boundingBox();
  expect(headBox).not.toBeNull();
  expect(headBox!.height).toBeLessThanOrEqual(48);
  const styles = await drawer.evaluate((el) => {
    const cs = getComputedStyle(el);
    const head = el.querySelector(".page-chat__head");
    const hcs = head ? getComputedStyle(head) : null;
    const comp = el.querySelector(".chat-composer");
    const ccs = comp ? getComputedStyle(comp) : null;
    return {
      position: cs.position,
      bg: cs.backgroundColor,
      headBorderBottom: hcs?.borderBottomWidth ?? "",
      composerBg: ccs?.backgroundColor ?? "",
    };
  });
  expect(styles.position).toBe("relative");
  expect(styles.bg).not.toBe("rgba(0, 0, 0, 0)");
  expect(styles.headBorderBottom).toBe("0px");
  expect(styles.composerBg).not.toBe("rgba(0, 0, 0, 0)");

  // Verify adaptive composer: compact single-line capsule when empty, full-width multi-line when long
  const input = drawer.getByLabel("输入讨论消息", { exact: true });
  const composer = drawer.locator(".chat-composer");
  const idleBox = await composer.boundingBox();
  expect(idleBox).not.toBeNull();
  expect(idleBox!.height).toBeLessThanOrEqual(46);

  await input.click();
  await input.fill("这是一段很长很长会自动换行展开成通栏多行模式的讨论内容，用来确认输入框撑满整宽且右侧没有大片空白");
  await expect(composer).toHaveClass(/is-expanded/);
  const expandedComposerBox = await composer.boundingBox();
  const expandedInputBox = await input.boundingBox();
  expect(expandedComposerBox).not.toBeNull();
  expect(expandedInputBox).not.toBeNull();
  // Textarea spans the full width of the expanded composer (no right-column dead space)
  expect(expandedInputBox!.width).toBeGreaterThanOrEqual(expandedComposerBox!.width - 2);
  await input.fill("");
  await expect(composer).not.toHaveClass(/is-expanded/);

  // Attach an image + a text file via file input -> verify real image thumbnail & file card preview in composer
  const tinyPng = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  );
  const fileInput = drawer.locator('input[type="file"]');
  await fileInput.setInputFiles([
    { name: "preview.png", mimeType: "image/png", buffer: tinyPng },
    { name: "design-spec.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4\n%test") },
  ]);
  const pendingFiles = drawer.getByLabel("待发送附件", { exact: true });
  await expect(pendingFiles).toBeVisible();
  await expect(pendingFiles.locator("img[alt='preview.png']")).toBeVisible();
  await expect(pendingFiles).toContainText("design-spec.pdf");
  await expect(pendingFiles).toContainText("PDF");
  // Remove both pending attachments so the composer collapses cleanly back to single-line
  await pendingFiles.getByRole("button", { name: "移除 preview.png", exact: true }).click();
  await pendingFiles.getByRole("button", { name: "移除 design-spec.pdf", exact: true }).click();
  await expect(pendingFiles).toHaveCount(0);
  await expect(composer).not.toHaveClass(/is-expanded/);

  // Quote a paragraph directly from inside the chat drawer, send it, then click the quote to locate & flash the block
  await drawer.getByRole("button", { name: "引用本页段落", exact: true }).click();
  const quotePicker = drawer.getByRole("dialog", { name: "选择要引用的段落", exact: true });
  await expect(quotePicker).toBeVisible();
  await quotePicker.getByRole("button", { name: /这是公开路线图正文段落/ }).click();
  await expect(drawer.locator(".chat-composer__context")).toContainText("这是公开路线图正文段落");

  // Type message with unified @ page mention picker (and verify email addresses don't trigger picker)
  await input.click();
  await input.pressSequentially("联系 dev@example.com 并先看 @公开");
  const picker = drawer.getByRole("listbox", { name: "提及 Agent、成员或页面", exact: true });
  await expect(picker).toBeVisible();
  await expect(picker).toContainText("公开里程碑");
  await picker.getByRole("option", { name: /公开里程碑/ }).click();
  await input.pressSequentially("还有内部参考 @绝密");
  await expect(picker).toBeVisible();
  await picker.getByRole("option", { name: /绝密内部财务/ }).click();
  await input.press("Enter");

  // Message appears with clickable page mention pills, paragraph quote, and NO edit button
  const firstMsg = drawer.locator("article.chat-msg").first();
  await expect(firstMsg).toBeVisible();
  await expect(firstMsg).toContainText("公开里程碑");
  await expect(firstMsg).toContainText("绝密内部财务");
  await expect(firstMsg.locator(".chat-msg__quote")).toContainText("这是公开路线图正文段落");
  await expect(firstMsg.getByRole("button", { name: "编辑", exact: true })).toHaveCount(0);

  // Clicking the quoted snippet scrolls to & flashes the exact block in the page editor
  await firstMsg.locator(".chat-msg__quote").click();
  await expect(page.locator(".block.is-flash")).toBeVisible();

  // Right-click message -> copy Agent reference -> clipboard contains page_id, msg_id & deep link
  const firstMsgId = await firstMsg.getAttribute("data-chat-msg");
  expect(firstMsgId).toBeTruthy();
  await firstMsg.click({ button: "right" });
  const ctxMenu = page.getByRole("menu", { name: "消息菜单" }).first();
  await expect(ctxMenu).toBeVisible();
  await ctxMenu.getByRole("menuitem", { name: /复制消息引用给 Agent/ }).click();
  await expect(page.getByText(/已复制消息引用/)).toBeVisible();
  const copiedRef = await page.evaluate(() => navigator.clipboard.readText());
  expect(copiedRef).toContain("[HeiNote 讨论消息]");
  expect(copiedRef).toContain(`page_id: ${mainDoc.id}`);
  expect(copiedRef).toContain(`msg_id=${firstMsgId}`);
  expect(copiedRef).toContain(`/?page=${mainDoc.id}&chat=${firstMsgId}`);

  // Add emoji reaction & pin & insert to page body
  await firstMsg.hover();
  await firstMsg.getByRole("button", { name: "添加表情回应", exact: true }).click();
  await firstMsg.getByRole("button", { name: "👍" }).click();
  await expect(firstMsg.locator(".chat-reaction")).toContainText("👍");

  await firstMsg.hover();
  await firstMsg.getByRole("button", { name: "置顶", exact: true }).click();
  await expect(drawer.locator(".page-chat__pinned")).toContainText("置顶讨论 (1)");

  await firstMsg.hover();
  await firstMsg.getByRole("button", { name: "插入页面正文末尾", exact: true }).click();
  await expect(page.getByText("已插入到当前页面正文末尾")).toBeVisible();

  // Opening the copied deep link automatically opens the chat drawer and highlights the message
  await page.goto(`${app.url}/?page=${encodeURIComponent(mainDoc.id)}&chat=${encodeURIComponent(firstMsgId!)}`);
  const deepDrawer = page.getByRole("complementary", { name: /页面讨论：路线图主页/ });
  await expect(deepDrawer).toBeVisible();
  await expect(deepDrawer.locator(`article.chat-msg[data-chat-msg="${firstMsgId}"]`)).toBeVisible();

  // Selecting text in the document -> floating FormatToolbar "引用到讨论" opens chat with exact selected text
  await deepDrawer.getByRole("button", { name: "关闭讨论", exact: true }).click();
  await expect(deepDrawer).toBeHidden();
  const bodyEditable = page.locator(".block .block__editable").first();
  await bodyEditable.evaluate((el) => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const textNode = walker.nextNode();
    if (!textNode || !textNode.textContent) return;
    const idx = textNode.textContent.indexOf("公开路线图");
    if (idx < 0) return;
    const range = document.createRange();
    range.setStart(textNode, idx);
    range.setEnd(textNode, idx + 5);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
  });
  await bodyEditable.dispatchEvent("mouseup");
  const formatBar = page.getByRole("toolbar", { name: "Text formatting", exact: true });
  await expect(formatBar).toBeVisible();
  await formatBar.getByRole("button", { name: "引用到讨论", exact: true }).click();
  await expect(deepDrawer).toBeVisible();
  await expect(deepDrawer.locator(".chat-composer__context")).toContainText("公开路线图");

  // Create public share link (default chatMode='open')
  const shareRes = await page.request.post(`${app.url}/api/shares`, {
    headers: { Origin: app.url },
    data: { pageId: mainDoc.id },
  });
  expect(shareRes.status()).toBe(201);
  const share = await shareRes.json();

  // Anonymous reader visits public share in an isolated context
  const guestCtx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const guestPage = await guestCtx.newPage();
  guestPage.on("pageerror", (error) => errors.push(error.message));
  try {
    await guestPage.goto(`${app.url}${share.url}`);
    const chatBtn = guestPage.getByRole("button", { name: "页面讨论", exact: true });
    await expect(chatBtn).toBeVisible();
    await expect(chatBtn).toContainText("讨论 (1)");
    await chatBtn.click();

    const pubDrawer = guestPage.getByRole("complementary", { name: /页面讨论：路线图主页/ });
    await expect(pubDrawer).toBeVisible();
    const pubHeadBox = await guestPage.locator(".public-reader__head").boundingBox();
    const pubSurfaceBox = await guestPage.locator(".public-reader__surface").boundingBox();
    const pubBox = await pubDrawer.boundingBox();
    expect(pubHeadBox).not.toBeNull();
    expect(pubSurfaceBox).not.toBeNull();
    expect(pubBox).not.toBeNull();
    // Docked cleanly below public header and to the right of article surface
    expect(pubBox!.y).toBeGreaterThanOrEqual(pubHeadBox!.y + pubHeadBox!.height - 1);
    expect(pubSurfaceBox!.x + pubSurfaceBox!.width).toBeLessThanOrEqual(pubBox!.x + 1);
    expect(pubBox!.height).toBeGreaterThanOrEqual(840);
    // Public child page mention is visible, private secret doc title is redacted
    await expect(pubDrawer).toContainText("公开里程碑");
    await expect(pubDrawer).toContainText("未公开页面");
    await expect(pubDrawer).not.toContainText("绝密内部财务");

    // Anonymous guest sees register/login CTA -> registers inline and posts immediately without join approval
    await pubDrawer.getByRole("button", { name: "登录 / 注册参与讨论", exact: true }).click();
    const authDialog = guestPage.getByRole("dialog", { name: /注册并参与讨论/ });
    await expect(authDialog).toBeVisible();
    await authDialog.locator('input[name="handle"]').fill("reader_fresh");
    await authDialog.locator('input[name="displayName"]').fill("新读者小王");
    await authDialog.locator('input[name="password"]').fill(password);
    await authDialog.getByRole("button", { name: "注册并参与讨论", exact: true }).click();
    await expect(authDialog).toBeHidden();

    // Immediately able to type and post in the public chat drawer
    const pubInput = pubDrawer.getByLabel("输入讨论消息", { exact: true });
    await expect(pubInput).toBeVisible();
    await pubInput.fill("这个路线图非常清楚，点赞！");
    await pubInput.press("Enter");
    await expect(pubDrawer).toContainText("这个路线图非常清楚，点赞！");
    await expect(pubDrawer).toContainText("新读者小王");
    await expect(pubDrawer).toContainText("外部");

    // Owner receives the message in real time via WebSocket in workspace drawer
    await expect(drawer).toContainText("这个路线图非常清楚，点赞！", { timeout: 8000 });

    // Owner switches public link chatMode to 'hidden' -> public share hides chat button completely
    const patchRes = await page.request.patch(`${app.url}/api/shares/${share.id}`, {
      headers: { Origin: app.url },
      data: { chatMode: "hidden" },
    });
    expect(patchRes.status()).toBe(200);

    await guestPage.reload();
    await expect(guestPage.getByRole("textbox", { name: "Page title" })).toContainText("路线图主页");
    await expect(guestPage.getByRole("button", { name: "页面讨论", exact: true })).toHaveCount(0);
  } finally {
    await guestCtx.close();
  }

  expect(errors).toEqual([]);
  void childDoc;
  void secretDoc;
});

test("ITEM-80 mobile (390px): chat drawer opens cleanly with zero horizontal overflow", async ({ page, app }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await register(page, app, "mobile_chat", "移动读者");
  const docRes = await page.request.post(`${app.url}/api/v1/pages`, {
    headers: { Origin: app.url },
    data: { title: "移动端讨论页", markdown: "手机端测试内容" },
  });
  expect(docRes.status()).toBe(201);
  const doc = await docRes.json();

  await page.goto(`${app.url}/?page=${encodeURIComponent(doc.id)}`);
  await page.getByRole("button", { name: "页面讨论", exact: true }).click();
  const drawer = page.getByRole("complementary", { name: /页面讨论：移动端讨论页/ });
  await expect(drawer).toBeVisible();

  const box = await drawer.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.width).toBeLessThanOrEqual(390);
  expect(box!.width).toBeGreaterThanOrEqual(360);

  const input = drawer.getByLabel("输入讨论消息", { exact: true });
  await input.fill("手机端发一条讨论");
  await drawer.getByRole("button", { name: "发送", exact: true }).click();
  await expect(drawer).toContainText("手机端发一条讨论");

  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(1);
  expect(errors).toEqual([]);
});

test("ITEM-80 desktop alerts: PWA app badge, tab title, badged favicon, settings toggle, and background OS notification", async ({ page, browser, app }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await page.addInitScript(() => {
    const win = window as unknown as {
      __badgeCalls: Array<{ kind: string; value?: number }>;
      __notifications: Array<{ title: string; body?: string; tag?: string; click: () => void }>;
      __mockBackground: boolean;
      __mockPermission: NotificationPermission;
    };
    win.__badgeCalls = [];
    win.__notifications = [];
    win.__mockBackground = false;
    win.__mockPermission = "default";

    Object.defineProperty(navigator, "setAppBadge", {
      configurable: true,
      value: async (value?: number) => {
        win.__badgeCalls.push({ kind: "set", value });
      },
    });
    Object.defineProperty(navigator, "clearAppBadge", {
      configurable: true,
      value: async () => {
        win.__badgeCalls.push({ kind: "clear" });
      },
    });

    const realHasFocus = document.hasFocus.bind(document);
    document.hasFocus = () => (win.__mockBackground ? false : realHasFocus());

    class MockNotification {
      static get permission(): NotificationPermission {
        return win.__mockPermission;
      }
      static async requestPermission(): Promise<NotificationPermission> {
        win.__mockPermission = "granted";
        return "granted";
      }
      onclick: (() => void) | null = null;
      close() {}
      constructor(title: string, options?: NotificationOptions) {
        const entry = {
          title,
          body: options?.body,
          tag: options?.tag,
          click: () => {
            this.onclick?.();
          },
        };
        win.__notifications.push(entry);
      }
    }
    Object.defineProperty(window, "Notification", {
      configurable: true,
      writable: true,
      value: MockNotification,
    });
  });

  await register(page, app, "badge_owner", "小黑主人");
  const meRes = await page.request.get(`${app.url}/api/session`);
  expect(meRes.status()).toBe(200);
  const meData = await meRes.json();
  const ownerId = meData.user.id as string;

  const docRes = await page.request.post(`${app.url}/api/v1/pages`, {
    headers: { Origin: app.url },
    data: { title: "通知联动页", markdown: "正文" },
  });
  expect(docRes.status()).toBe(201);
  const doc = await docRes.json();

  // Create a shared knowledge base, share the page into it, and invite a teammate.
  const spaceRes = await page.request.post(`${app.url}/api/spaces`, {
    headers: { Origin: app.url },
    data: { name: "提醒测试空间" },
  });
  expect(spaceRes.status()).toBe(201);
  const space = await spaceRes.json();
  const spaceId = String(space.spaceId ?? space.id);
  const transferRes = await page.request.post(`${app.url}/api/pages/${encodeURIComponent(doc.id)}/transfer`, {
    headers: { Origin: app.url },
    data: { action: "share", spaceId },
  });
  expect(transferRes.status()).toBe(200);

  const peerContext = await browser.newContext();
  const peerPage = await peerContext.newPage();
  try {
    await register(peerPage, app, "badge_peer", "同事阿强");
    const inviteRes = await page.request.post(`${app.url}/api/spaces/${encodeURIComponent(spaceId)}/invitations`, {
      headers: { Origin: app.url },
      data: { handle: "badge_peer", role: "editor" },
    });
    expect(inviteRes.status()).toBe(200);
    const pendingInvsRes = await peerPage.request.get(`${app.url}/api/invitations`);
    expect(pendingInvsRes.status()).toBe(200);
    const pendingInvs = await pendingInvsRes.json() as Array<{ id: string }>;
    expect(pendingInvs.length).toBeGreaterThanOrEqual(1);
    const acceptRes = await peerPage.request.post(`${app.url}/api/invitations/${encodeURIComponent(pendingInvs[0].id)}`, {
      headers: { Origin: app.url },
      data: { accept: true },
    });
    expect(acceptRes.status()).toBe(200);

    // Reload owner page cleanly so it sits on personal space (unread arrives from team space).
    await page.goto(app.url);
    await expect(page.getByRole("button", { name: "切换空间", exact: true })).toBeVisible();

    // 1. Peer posts a normal message (no @mention) -> default badgeScope="all" should show (1) + setAppBadge(1) + badged PNG favicon.
    const msg1 = await peerPage.request.post(`${app.url}/api/v1/pages/${encodeURIComponent(doc.id)}/messages`, {
      headers: { Origin: app.url },
      data: { body: "普通进度同步一条" },
    });
    expect(msg1.status()).toBe(201);

    await expect(page).toHaveTitle("(1) 小黑笔记");
    await expect.poll(async () => page.evaluate(() => {
      const win = window as unknown as { __badgeCalls: Array<{ kind: string; value?: number }> };
      return win.__badgeCalls[win.__badgeCalls.length - 1];
    })).toEqual({ kind: "set", value: 1 });
    await expect.poll(async () => page.evaluate(() => {
      const link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
      return link?.getAttribute("href") ?? "";
    })).toMatch(/^data:image\/png;base64,/);

    // 2. Open Settings -> 偏好 -> switch badge scope to "仅提到我 (@)" => badge clears because msg1 wasn't a mention.
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const settingsDialog = page.getByRole("dialog", { name: "账号设置", exact: true });
    await expect(settingsDialog).toBeVisible();
    await settingsDialog.getByRole("tab", { name: "偏好", exact: true }).click();
    const alertsSection = settingsDialog.locator('section[data-setting="desktop-notifications"]');
    await expect(alertsSection).toBeVisible();

    await alertsSection.getByRole("radiogroup", { name: "图标未读角标", exact: true }).getByRole("radio", { name: "仅 @我", exact: true }).click();

    await expect(page).toHaveTitle("小黑笔记");
    await expect.poll(async () => page.evaluate(() => {
      const win = window as unknown as { __badgeCalls: Array<{ kind: string; value?: number }> };
      return win.__badgeCalls[win.__badgeCalls.length - 1];
    })).toEqual({ kind: "clear" });

    // Enable system notifications right inside Settings -> 偏好 and send a test notification.
    await alertsSection.getByRole("button", { name: "开启桌面通知", exact: true }).click();
    await expect(alertsSection.getByRole("button", { name: "发送测试", exact: true })).toBeVisible();
    await alertsSection.getByRole("button", { name: "发送测试", exact: true }).click();
    await expect.poll(async () => page.evaluate(() => {
      const win = window as unknown as { __notifications: Array<{ title: string }> };
      return win.__notifications.some((n) => n.title === "小黑笔记通知测试");
    })).toBe(true);

    // Close settings modal
    await page.keyboard.press("Escape");
    await expect(settingsDialog).toBeHidden();

    // 3. Put owner window in background, peer sends an @mention -> OS Notification fires + badge becomes 1!
    await page.evaluate(() => {
      const win = window as unknown as { __mockBackground: boolean };
      win.__mockBackground = true;
    });

    const msg2 = await peerPage.request.post(`${app.url}/api/v1/pages/${encodeURIComponent(doc.id)}/messages`, {
      headers: { Origin: app.url },
      data: { body: `麻烦看看 @[user:${ownerId}:小黑主人]` },
    });
    expect(msg2.status()).toBe(201);

    await expect(page).toHaveTitle("(1) 小黑笔记");
    await expect.poll(async () => page.evaluate(() => {
      const win = window as unknown as { __notifications: Array<{ title: string; body?: string }> };
      return win.__notifications.find((n) => n.title === "同事阿强 提到了你") ?? null;
    })).toMatchObject({ title: "同事阿强 提到了你" });

    // Clicking the OS notification jumps across spaces into the page's chat drawer and marks it read -> badge clears!
    await page.evaluate(() => {
      const win = window as unknown as {
        __mockBackground: boolean;
        __notifications: Array<{ title: string; click: () => void }>;
      };
      win.__mockBackground = false;
      const target = win.__notifications.find((n) => n.title === "同事阿强 提到了你");
      target?.click();
    });

    const drawer = page.getByRole("complementary", { name: /页面讨论：通知联动页/ });
    await expect(drawer).toBeVisible();
    await expect(drawer).toContainText("麻烦看看");
    await expect(page).toHaveTitle("小黑笔记");
    await expect.poll(async () => page.evaluate(() => {
      const link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
      return link?.getAttribute("href") ?? "";
    })).toBe("/brand/favicon.ico");

    // 4. Verify responsive settings layout on mobile 390px has zero horizontal overflow.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(app.url);
    await page.getByRole("button", { name: "All pages", exact: true }).click();
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await expect(settingsDialog).toBeVisible();
    await settingsDialog.getByRole("button", { name: "偏好", exact: true }).click();
    await expect(settingsDialog.locator('section[data-setting="desktop-notifications"]')).toBeVisible();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow).toBeLessThanOrEqual(1);
  } finally {
    await peerContext.close();
  }

  expect(errors).toEqual([]);
});

test("ITEM-80 quote snapshots: edited diff card, deleted snapshot card, and opportunistic history-version jump (no version leak on public share)", async ({ page, browser, app }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await register(page, app, "quote_snap_owner", "快照主人");
  const docRes = await page.request.post(`${app.url}/api/v1/pages`, {
    headers: { Origin: app.url },
    data: {
      title: "引用快照演练",
      markdown: "## 核心方案\n\n第一段待修改的原始描述\n\n第二段后续会被删除的重要结论",
    },
  });
  expect(docRes.status()).toBe(201);
  const doc = await docRes.json();

  await page.goto(`${app.url}/?page=${encodeURIComponent(doc.id)}`);
  await expect(page.getByRole("textbox", { name: "Page title", exact: true })).toContainText("引用快照演练");

  // Open chat drawer and quote both paragraphs via the in-drawer picker
  await page.getByRole("button", { name: "页面讨论", exact: true }).click();
  const drawer = page.getByRole("complementary", { name: /页面讨论：引用快照演练/ });
  await expect(drawer).toBeVisible();

  const input = drawer.getByLabel("输入讨论消息", { exact: true });

  await drawer.getByRole("button", { name: "引用本页段落", exact: true }).click();
  let picker = drawer.getByRole("dialog", { name: "选择要引用的段落", exact: true });
  await picker.getByRole("button", { name: /第一段待修改的原始描述/ }).click();
  await input.fill("这段措辞建议再精炼一下");
  await input.press("Enter");
  await expect(drawer).toContainText("这段措辞建议再精炼一下");

  await drawer.getByRole("button", { name: "引用本页段落", exact: true }).click();
  picker = drawer.getByRole("dialog", { name: "选择要引用的段落", exact: true });
  await picker.getByRole("button", { name: /第二段后续会被删除的重要结论/ }).click();
  await input.fill("这条重要结论先留档讨论");
  await input.press("Enter");
  await expect(drawer).toContainText("这条重要结论先留档讨论");

  // Save a pinned version BEFORE editing/deleting (quoting itself never creates/pins versions)
  await page.getByRole("button", { name: "More page actions", exact: true }).click();
  await page.getByRole("menuitem", { name: "页面历史", exact: true }).click();
  const historyPanel = page.getByRole("complementary", { name: "Page history", exact: true });
  await expect(historyPanel).toBeVisible();
  await historyPanel.getByRole("button", { name: /保存当前版本/ }).click();
  await historyPanel.getByLabel("版本名称", { exact: true }).fill("修改前归档");
  await historyPanel.getByRole("button", { name: "保存", exact: true }).click();
  await expect(historyPanel.getByRole("option", { name: /修改前归档/ })).toBeVisible();
  await historyPanel.getByRole("button", { name: "Close page history", exact: true }).click();
  await expect(historyPanel).toBeHidden();

  // Edit the first paragraph -> re-open chat drawer -> chat quote badge switches to "已修改"
  const para1 = page.locator('[contenteditable="true"]').filter({ hasText: "第一段待修改的原始描述" }).first();
  await para1.click();
  await para1.fill("第一段已经改写成了全新表述");

  await page.getByRole("button", { name: "页面讨论", exact: true }).click();
  await expect(drawer).toBeVisible();

  const firstQuoteBtn = drawer.locator("article.chat-msg").first().locator(".chat-msg__quote");
  await expect(firstQuoteBtn).toContainText("已修改");
  await firstQuoteBtn.click();

  const editedCard = drawer.locator(".chat-quote-card");
  await expect(editedCard).toBeVisible();
  await expect(editedCard).toContainText("原段落已被修改");
  await expect(editedCard).toContainText("原位于「核心方案」");
  await expect(editedCard).toContainText("第一段待修改的原始描述");
  await expect(editedCard).toContainText("第一段已经改写成了全新表述");
  await editedCard.getByRole("button", { name: "收起引用快照", exact: true }).click();
  await expect(editedCard).toHaveCount(0);

  // Delete the second paragraph completely -> chat quote badge switches to "已删除"
  const para2 = page.locator('[contenteditable="true"]').filter({ hasText: "第二段后续会被删除的重要结论" }).first();
  await para2.click();
  await para2.fill("");
  await page.keyboard.press("Backspace");
  await expect(page.locator('[contenteditable="true"]').filter({ hasText: "第二段后续会被删除的重要结论" })).toHaveCount(0);

  const secondQuoteBtn = drawer.locator("article.chat-msg").nth(1).locator(".chat-msg__quote");
  await expect(secondQuoteBtn).toContainText("已删除");
  await secondQuoteBtn.click();

  const deletedCard = drawer.locator(".chat-quote-card");
  await expect(deletedCard).toBeVisible();
  await expect(deletedCard).toContainText("原段落已从正文删除");
  await expect(deletedCard).toContainText("原位于「核心方案」");
  await expect(deletedCard).toContainText("第二段后续会被删除的重要结论");

  // Opportunistic history link appears and jumps straight to the matching historical version & highlights the block!
  const jumpHistoryBtn = deletedCard.getByRole("button", { name: /在历史版本中查看当时整页/ });
  await expect(jumpHistoryBtn).toBeVisible();
  await jumpHistoryBtn.click();

  await expect(historyPanel).toBeVisible();
  await expect(page.getByText("You are looking at an older version.")).toBeVisible();
  await expect(page.locator("main article")).toContainText("第二段后续会被删除的重要结论");
  await expect(page.locator(".block.is-flash")).toBeVisible();
  await historyPanel.getByRole("button", { name: "Close page history", exact: true }).click();

  // Public share shows the deleted quote snapshot cleanly and NEVER exposes private version history
  const shareRes = await page.request.post(`${app.url}/api/shares`, {
    headers: { Origin: app.url },
    data: { pageId: doc.id },
  });
  expect(shareRes.status()).toBe(201);
  const share = await shareRes.json();

  const guestCtx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const guestPage = await guestCtx.newPage();
  guestPage.on("pageerror", (error) => errors.push(error.message));
  try {
    await guestPage.goto(`${app.url}${share.url}`);
    await guestPage.getByRole("button", { name: "页面讨论", exact: true }).click();
    const pubDrawer = guestPage.getByRole("complementary", { name: /页面讨论：引用快照演练/ });
    await expect(pubDrawer).toBeVisible();
    const pubDeletedQuote = pubDrawer.locator("article.chat-msg").nth(1).locator(".chat-msg__quote");
    await expect(pubDeletedQuote).toContainText("已删除");
    await pubDeletedQuote.click();
    const pubCard = pubDrawer.locator(".chat-quote-card");
    await expect(pubCard).toBeVisible();
    await expect(pubCard).toContainText("第二段后续会被删除的重要结论");
    await expect(pubCard.getByRole("button", { name: /在历史版本中查看当时整页/ })).toHaveCount(0);
  } finally {
    await guestCtx.close();
  }

  expect(errors).toEqual([]);
});

test("page quote anchors: right-margin badge, phrase CSS highlight, edit non-interception, popover, direct jump to chat stream, toggle & public share", async ({ page, browser, app }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await register(page, app, "anchor_owner", "AnchorOwner");

  const docRes = await page.request.post(`${app.url}/api/v1/pages`, {
    headers: { Origin: app.url },
    data: {
      title: "正文引用反向定位测试",
      markdown: [
        "这是一段包含关键机制词组和架构说明的长正文段落，用来验证划词高亮和边注徽标。",
        "",
        "这是第二段，会被整段引用，用来确认不涂满整段底色但保留右侧轻量徽标。",
      ].join("\n"),
      requestId: "req-anchor-e2e-doc",
    },
  });
  expect(docRes.status()).toBe(201);
  const doc = await docRes.json();

  const detailRes = await page.request.get(`${app.url}/api/v1/pages/${encodeURIComponent(doc.id)}`);
  expect(detailRes.status()).toBe(200);
  const detail = await detailRes.json();
  const orderedBlocks = (Object.values(detail.page.block_tree.by_id) as Array<{ id: string; order: number }>)
    .sort((a, b) => a.order - b.order);
  const [blk1, blk2] = orderedBlocks.map((b) => b.id);

  // Seed one phrase quote on blk1 and one whole-paragraph quote on blk2 via API (chat drawer never opened yet)
  const m1Res = await page.request.post(`${app.url}/api/v1/pages/${encodeURIComponent(doc.id)}/messages`, {
    headers: { Origin: app.url },
    data: {
      body: "关键机制词组这里很值得展开说明",
      quoteBlockId: blk1,
      quotePreview: "关键机制词组",
      quoteSnapshot: {
        selected: "关键机制词组",
        blockText: "这是一段包含关键机制词组和架构说明的长正文段落，用来验证划词高亮和边注徽标。",
      },
    },
  });
  expect(m1Res.status()).toBe(201);
  const m1 = await m1Res.json();

  const m2Res = await page.request.post(`${app.url}/api/v1/pages/${encodeURIComponent(doc.id)}/messages`, {
    headers: { Origin: app.url },
    data: {
      body: "整段同意，方向很稳",
      quoteBlockId: blk2,
      quotePreview: "这是第二段，会被整段引用，用来确认不涂满整段底色但保留右侧轻量徽标。",
      quoteSnapshot: {
        selected: "这是第二段，会被整段引用，用来确认不涂满整段底色但保留右侧轻量徽标。",
        blockText: "这是第二段，会被整段引用，用来确认不涂满整段底色但保留右侧轻量徽标。",
      },
    },
  });
  expect(m2Res.status()).toBe(201);
  const m2 = await m2Res.json();

  await page.setViewportSize({ width: 1360, height: 900 });
  await page.goto(`${app.url}/?page=${encodeURIComponent(doc.id)}`);
  await expect(page.getByRole("textbox", { name: "Page title", exact: true })).toContainText("正文引用反向定位测试");

  // 1. Default ON: right-margin quote badges appear immediately without opening chat drawer
  const blk1Row = page.locator(`.block[data-block-id="${blk1}"]`);
  const blk2Row = page.locator(`.block[data-block-id="${blk2}"]`);
  const badge1 = blk1Row.locator(".block__quote-badge");
  const badge2 = blk2Row.locator(".block__quote-badge");
  await expect(badge1).toBeVisible();
  await expect(badge1).toContainText("1");
  await expect(badge2).toBeVisible();
  await expect(badge2).toContainText("1");

  // CSS Custom Highlight "chat-quote" is registered for the phrase quote
  await expect.poll(async () => page.evaluate(() => {
    const h = (CSS as unknown as { highlights?: Map<string, Set<Range>> }).highlights?.get("chat-quote");
    return h ? h.size : 0;
  })).toBeGreaterThan(0);

  // 2. Clicking editable paragraph text MUST NOT intercept or open the quote popover
  await blk1Row.locator(".block__editable").click();
  await expect(page.locator(".quote-pop")).toHaveCount(0);

  // 3. Clicking the right-margin badge while chat is closed opens the quick-peek popover
  await badge1.click();
  const popover = page.locator(".quote-pop");
  await expect(popover).toBeVisible();
  await expect(popover).toContainText("1 条讨论引用了此段");
  await expect(popover).toContainText("关键机制词组这里很值得展开说明");

  // Clicking "定位到讨论" opens docked chat drawer directly at m1 inside the FULL chat stream (no isolated filter)
  await popover.getByRole("button", { name: "定位到讨论" }).click();
  const drawer = page.getByRole("complementary", { name: /页面讨论：正文引用反向定位测试/ });
  await expect(drawer).toBeVisible();
  await expect(drawer).toContainText("关键机制词组这里很值得展开说明");
  await expect(drawer).toContainText("整段同意，方向很稳");
  await expect(drawer.locator(`article[data-chat-msg="${m1.id}"]`)).toHaveClass(/is-highlighted/);

  // Clicking blk2's single-quote badge while drawer is docked jumps straight to m2 in the full stream (no popover)
  await badge2.click();
  await expect(page.locator(".quote-pop")).toHaveCount(0);
  await expect(drawer.locator(`article[data-chat-msg="${m2.id}"]`)).toHaveClass(/is-highlighted/);
  await expect(drawer).toContainText("关键机制词组这里很值得展开说明");
  await expect(drawer).toContainText("整段同意，方向很稳");

  // 4. Toggle off "隐藏正文引用标记" hides badges and clears CSS highlight; toggle back restores them
  await drawer.getByRole("button", { name: "隐藏正文引用标记", exact: true }).click();
  await expect(badge1).toHaveCount(0);
  await expect(badge2).toHaveCount(0);
  await expect.poll(async () => page.evaluate(() => {
    const h = (CSS as unknown as { highlights?: Map<string, Set<Range>> }).highlights?.get("chat-quote");
    return h ? h.size : 0;
  })).toBe(0);

  await drawer.getByRole("button", { name: "显示正文引用标记", exact: true }).click();
  await expect(badge1).toBeVisible();
  await expect(badge2).toBeVisible();

  // 5. Public share reader also displays quote badges and quick-peek popover
  const shareRes = await page.request.post(`${app.url}/api/shares`, {
    headers: { Origin: app.url },
    data: { pageId: doc.id },
  });
  expect(shareRes.status()).toBe(201);
  const share = await shareRes.json();

  const guestCtx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const guestPage = await guestCtx.newPage();
  guestPage.on("pageerror", (error) => errors.push(error.message));
  try {
    await guestPage.goto(`${app.url}${share.url}`);
    const pubBadge1 = guestPage.locator(`.block[data-block-id="${blk1}"] .block__quote-badge`);
    await expect(pubBadge1).toBeVisible();
    await pubBadge1.click();
    const pubPop = guestPage.locator(".quote-pop");
    await expect(pubPop).toBeVisible();
    await expect(pubPop).toContainText("关键机制词组这里很值得展开说明");
    await pubPop.getByRole("button", { name: "定位到讨论" }).click();
    const pubDrawer = guestPage.getByRole("complementary", { name: /页面讨论：正文引用反向定位测试/ });
    await expect(pubDrawer).toBeVisible();
    await expect(pubDrawer).toContainText("关键机制词组这里很值得展开说明");
    await expect(pubDrawer).toContainText("整段同意，方向很稳");
    await expect(pubDrawer.locator(`article[data-chat-msg="${m1.id}"]`)).toHaveClass(/is-highlighted/);
  } finally {
    await guestCtx.close();
  }

  expect(errors).toEqual([]);
});

test("SidePeek Direction B: docks inside pane-island sharing .island-dock with Chat, aligns 44px topbar & 16px icons, resizes via seam, and toggles mutually exclusively in workspace and public share", async ({ page, browser, app }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await register(page, app, "peek_dock_owner", "副栏测试");

  const dbRes = await page.request.post(`${app.url}/api/v1/databases`, {
    headers: { Origin: app.url },
    data: {
      requestId: `peek-dock-db-${Date.now()}`,
      title: "主文档工作台",
      database: {
        properties: [{ id: "prop_tag", name: "分类", type: "text" }],
        views: [{ id: "view_table", name: "全部", kind: "table" }],
      },
    },
  });
  expect(dbRes.status()).toBe(201);
  const mainDoc = await dbRes.json();

  const rowRes = await page.request.post(`${app.url}/api/v1/databases/${mainDoc.id}/rows`, {
    headers: { Origin: app.url },
    data: {
      requestId: `peek-dock-row-${Date.now()}`,
      baseRevision: mainDoc.revision,
      title: "伴生子页面",
      properties: { prop_tag: "副栏" },
      markdown: "这是在岛内副栏中展示的子页面正文。",
    },
  });
  expect(rowRes.status()).toBe(201);
  const childDoc = (await rowRes.json()).page;

  await page.setViewportSize({ width: 1360, height: 900 });
  await page.goto(`${app.url}/?page=${encodeURIComponent(mainDoc.id)}`);
  await expect(page.getByRole("textbox", { name: "Database title", exact: true })).toContainText("主文档工作台");

  // 1. Open SidePeek from a database row and verify Direction B geometry & shared .island-dock appearance.
  const openRow = async () => {
    const rowTr = page.locator(`tbody tr[data-page-id="${childDoc.id}"]`);
    await expect(rowTr).toBeVisible();
    await rowTr.locator(".db__row-mark").click();
  };
  await openRow();
  const peek = page.locator("aside.side-peek.island-dock.side-peek--docked");
  await expect(peek).toBeVisible();
  await expect(peek).toContainText("这是在岛内副栏中展示的子页面正文。");

  const tabbarBox = await page.locator(".tabbar").first().boundingBox();
  const bodyBox = await page.locator(".pane-island__body").first().boundingBox();
  const mainTopbarBox = await page.locator(".pane-island__body .topbar").first().boundingBox();
  const peekBox = await peek.boundingBox();
  const peekBarBox = await peek.locator(".side-peek__bar").boundingBox();
  expect(tabbarBox && bodyBox && mainTopbarBox && peekBox && peekBarBox).toBeTruthy();

  // Docked cleanly below TabBar beside pane-island__body with 0px topbar alignment delta.
  expect(peekBox!.y).toBeGreaterThanOrEqual(tabbarBox!.y + tabbarBox!.height - 1);
  expect(bodyBox!.x + bodyBox!.width).toBeLessThanOrEqual(peekBox!.x + 1);
  expect(Math.abs(peekBarBox!.y - mainTopbarBox!.y)).toBeLessThanOrEqual(1);
  expect(Math.abs(peekBarBox!.height - mainTopbarBox!.height)).toBeLessThanOrEqual(1);

  // Workspace SidePeek does not duplicate Copy link button in header; all icons are strictly 16x16.
  await expect(peek.locator(".side-peek__bar").getByRole("button", { name: "Copy link", exact: true })).toHaveCount(0);

  const peekLayoutStats = await page.evaluate(() => {
    const mainSvgs = [...document.querySelectorAll(".pane-island__body .topbar__actions .icon-btn svg")].map((el) => {
      const r = el.getBoundingClientRect();
      return { w: Math.round(r.width), h: Math.round(r.height) };
    });
    const peekSvgs = [...document.querySelectorAll(".side-peek__bar .icon-btn svg")].map((el) => {
      const r = el.getBoundingClientRect();
      return { w: Math.round(r.width), h: Math.round(r.height) };
    });
    const peekEl = document.querySelector(".side-peek--docked")!;
    const cs = getComputedStyle(peekEl);
    return {
      position: cs.position,
      bg: cs.backgroundColor,
      mainSvgs,
      peekSvgs,
    };
  });
  expect(peekLayoutStats.position).toBe("relative");
  expect(peekLayoutStats.bg).not.toBe("rgba(0, 0, 0, 0)");
  expect(peekLayoutStats.mainSvgs.length).toBeGreaterThan(0);
  expect(peekLayoutStats.peekSvgs.length).toBeGreaterThan(0);
  for (const s of [...peekLayoutStats.mainSvgs, ...peekLayoutStats.peekSvgs]) {
    expect(s).toEqual({ w: 16, h: 16 });
  }

  // 2. Dragging .island-dock__seam resizes SidePeek width cleanly.
  const seamBox = await peek.locator(".island-dock__seam").boundingBox();
  expect(seamBox).not.toBeNull();
  const widthBefore = peekBox!.width;
  await page.mouse.move(seamBox!.x + seamBox!.width / 2, seamBox!.y + 140);
  await page.mouse.down();
  await page.mouse.move(seamBox!.x - 70, seamBox!.y + 140, { steps: 5 });
  await page.mouse.up();
  const widthAfter = (await peek.boundingBox())!.width;
  expect(widthAfter).toBeGreaterThan(widthBefore + 40);

  // 3. Peek -> Chat mutual exclusion reuses the same in-island right slot.
  await page.locator(".pane-island__body .topbar").getByRole("button", { name: "页面讨论", exact: true }).click();
  await expect(peek).toHaveCount(0);
  const drawer = page.getByRole("complementary", { name: /页面讨论：主文档工作台/ });
  await expect(drawer).toBeVisible();
  await expect(drawer).toHaveClass(/island-dock/);
  const chatStats = await page.evaluate(() => {
    const el = document.querySelector(".page-chat--docked")!;
    const svgs = [...el.querySelectorAll(".page-chat__head .icon-btn svg")].map((svg) => {
      const r = svg.getBoundingClientRect();
      return { w: Math.round(r.width), h: Math.round(r.height) };
    });
    return { bg: getComputedStyle(el).backgroundColor, svgs };
  });
  expect(chatStats.bg).toBe(peekLayoutStats.bg);
  expect(chatStats.svgs.length).toBeGreaterThan(0);
  for (const s of chatStats.svgs) {
    expect(s).toEqual({ w: 16, h: 16 });
  }

  // 4. Chat -> Peek mutual exclusion returns SidePeek into the same slot.
  await openRow();
  await expect(drawer).toHaveCount(0);
  await expect(peek).toBeVisible();

  // 5. Public share reader also supports docked SidePeek <-> Chat mutual exclusion.
  const shareRes = await page.request.post(`${app.url}/api/shares`, {
    headers: { Origin: app.url },
    data: { pageId: mainDoc.id },
  });
  expect(shareRes.status()).toBe(201);
  const share = await shareRes.json();

  const guestCtx = await browser.newContext({ viewport: { width: 1360, height: 900 } });
  const guestPage = await guestCtx.newPage();
  guestPage.on("pageerror", (error) => errors.push(error.message));
  try {
    await guestPage.goto(`${app.url}${share.url}`);
    const pubRowMark = guestPage.locator(`tbody tr[data-page-id="${childDoc.id}"] .db__row-mark`);
    await expect(pubRowMark).toBeVisible();
    await pubRowMark.click();
    const pubPeek = guestPage.locator("aside.side-peek.island-dock.side-peek--docked");
    await expect(pubPeek).toBeVisible();
    await expect(pubPeek.locator(".side-peek__bar").getByRole("button", { name: "Copy link", exact: true })).toBeVisible();

    await guestPage.locator(".public-reader__head").getByRole("button", { name: /讨论/ }).click();
    await expect(pubPeek).toHaveCount(0);
    const pubDrawer = guestPage.getByRole("complementary", { name: /页面讨论：主文档工作台/ });
    await expect(pubDrawer).toBeVisible();

    await pubRowMark.click();
    await expect(pubDrawer).toHaveCount(0);
    await expect(pubPeek).toBeVisible();
  } finally {
    await guestCtx.close();
  }

  expect(errors).toEqual([]);
});

test("ITEM-80 regression: closing and reopening chat drawer preserves unsent draft and attachment across desktop and mobile viewports", async ({ page, app }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await register(page, app, "draft_keeper", "草稿守护者");
  const docRes = await page.request.post(`${app.url}/api/v1/pages`, {
    headers: { Origin: app.url },
    data: { title: "草稿留存测试页", markdown: "正文内容" },
  });
  expect(docRes.status()).toBe(201);
  const doc = await docRes.json();

  for (const [label, viewport] of [
    ["desktop", { width: 1360, height: 900 }],
    ["mobile", { width: 390, height: 844 }],
  ] as const) {
    await page.setViewportSize(viewport);
    await page.goto(`${app.url}/?page=${encodeURIComponent(doc.id)}`);

    const openBtn = page.getByRole("button", { name: "页面讨论", exact: true });
    await expect(openBtn).toBeVisible();
    await openBtn.click();

    const drawer = page.getByRole("complementary", { name: /页面讨论：草稿留存测试页/ });
    await expect(drawer).toBeVisible();

    const draftText = `未发送草稿-${label}`;
    const fileName = `note-${label}.txt`;
    await drawer.getByLabel("输入讨论消息", { exact: true }).fill(draftText);
    await drawer.locator('input[type="file"]').setInputFiles({
      name: fileName,
      mimeType: "text/plain",
      buffer: Buffer.from(`hello ${label}`),
    });
    await expect(drawer.locator(".chat-composer__file-title", { hasText: fileName })).toBeVisible();

    // Close drawer (unmounts ChatComposer in both docked and slide-over modes), then reopen on the same page.
    await drawer.getByRole("button", { name: "关闭讨论", exact: true }).click();
    await expect(drawer).toHaveCount(0);

    await openBtn.click();
    await expect(drawer).toBeVisible();
    await expect(drawer.getByLabel("输入讨论消息", { exact: true })).toHaveValue(draftText);
    await expect(drawer.locator(".chat-composer__file-title", { hasText: fileName })).toBeVisible();

    // Sending clears both the draft text and pending attachments.
    await drawer.getByRole("button", { name: "发送", exact: true }).click();
    await expect(drawer.locator(".chat-msg__body", { hasText: draftText })).toBeVisible();
    await expect(drawer.getByLabel("输入讨论消息", { exact: true })).toHaveValue("");
    await expect(drawer.locator(".chat-composer__files")).toHaveCount(0);
  }

  // Slow in-flight upload: closing and reopening mid-upload must keep send disabled until upload finishes.
  await page.setViewportSize({ width: 1360, height: 900 });
  await page.goto(`${app.url}/?page=${encodeURIComponent(doc.id)}`);
  const openBtn = page.getByRole("button", { name: "页面讨论", exact: true });
  await openBtn.click();
  const drawer = page.getByRole("complementary", { name: /页面讨论：草稿留存测试页/ });
  await expect(drawer).toBeVisible();

  let releaseUpload: (() => void) | null = null;
  let uploadStarted: (() => void) | null = null;
  const uploadGate = new Promise<void>((resolve) => { releaseUpload = resolve; });
  const uploadHit = new Promise<void>((resolve) => { uploadStarted = resolve; });
  await page.route("**/api/files/**", async (route) => {
    if (route.request().method() === "PUT") {
      uploadStarted?.();
      await uploadGate;
    }
    await route.continue();
  });

  await drawer.getByLabel("输入讨论消息", { exact: true }).fill("慢网附件见本条");
  await drawer.locator('input[type="file"]').setInputFiles({
    name: "slow-report.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("slow upload payload"),
  });
  await uploadHit;
  await expect(drawer.getByText("上传中…", { exact: true })).toBeVisible();

  await drawer.getByRole("button", { name: "关闭讨论", exact: true }).click();
  await expect(drawer).toHaveCount(0);
  await openBtn.click();
  await expect(drawer).toBeVisible();
  await expect(drawer.getByText("上传中…", { exact: true })).toBeVisible();
  await expect(drawer.getByRole("button", { name: "发送", exact: true })).toBeDisabled();

  releaseUpload!();
  await expect(drawer.locator(".chat-composer__file-title", { hasText: "slow-report.txt" })).toBeVisible();
  await page.unroute("**/api/files/**");
  await expect(drawer.getByRole("button", { name: "发送", exact: true })).toBeEnabled();
  await drawer.getByRole("button", { name: "发送", exact: true }).click();
  await expect(drawer.locator(".chat-msg__body", { hasText: "慢网附件见本条" })).toBeVisible();
  await expect(drawer.locator(".chat-msg__file", { hasText: "slow-report.txt" })).toBeVisible();
  await expect(drawer.locator(".chat-composer__files")).toHaveCount(0);

  expect(errors).toEqual([]);
});
