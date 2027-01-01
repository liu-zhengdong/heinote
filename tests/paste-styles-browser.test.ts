import { test, expect, type Locator, type Page } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { inflateSync } from "node:zlib";
import { startServer } from "./helpers/go-server.ts";

let server: Awaited<ReturnType<typeof startServer>>;
let directory: string;
const password = "Paste-styles-password-2026";

test.beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "notes-paste-styles-"));
  server = await startServer({ dataDir: directory, port: 0, host: "127.0.0.1" });
});

test.afterAll(async () => {
  await server?.close();
  if (directory) {
    const target = resolve(directory);
    expect(dirname(target)).toBe(resolve(tmpdir()));
    expect(basename(target)).toMatch(/^notes-paste-styles-/);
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

async function openPage(page: Page, handle: string, title: string) {
  await register(page, handle);
  await page.getByRole("button", { name: "New page", exact: true }).first().click();
  const titleField = page.getByRole("textbox", { name: "Page title", exact: true });
  await titleField.fill(title);
  await page.waitForFunction(() => {
    const id = new URL(window.location.href).searchParams.get("page");
    return id ? (window as { __collabSession?: (page: string) => boolean }).__collabSession?.(id) : false;
  });
}

const selectIn = (editable: Locator, start: number, end: number) =>
  editable.evaluate((element, { start, end }) => {
    const walker = element.ownerDocument.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    let at = 0;
    let started = false;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const length = node.textContent?.length ?? 0;
      if (!started && start <= at + length) { range.setStart(node, start - at); started = true; }
      if (end <= at + length) { range.setEnd(node, end - at); break; }
      at += length;
    }
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
  }, { start, end });

async function pasteClipboard(target: Locator, plain: string, html?: string) {
  await target.evaluate((el, payload) => {
    const data = new DataTransfer();
    data.setData("text/plain", payload.plain);
    if (payload.html !== undefined) data.setData("text/html", payload.html);
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }, { plain, html });
}

async function computedTypography(locator: Locator) {
  return locator.evaluate((el) => {
    const cs = getComputedStyle(el);
    return {
      fontSize: cs.fontSize,
      fontWeight: cs.fontWeight,
      color: cs.color,
      backgroundColor: cs.backgroundColor,
    };
  });
}

async function waitForBlockText(page: Page, pageId: string, expectedText: string) {
  await expect.poll(async () => {
    const rows = await (await page.request.get(`${server.url}/api/records/personal/blocks`)).json();
    return rows.some((row: { value?: { page?: string; content?: Array<{ text?: string }> } }) =>
      row.value?.page === pageId
      && (row.value.content ?? []).map((run) => run.text ?? "").join("") === expectedText
    );
  }).toBe(true);
}

test("external webpage styled text pasted into Heading 1 keeps Heading 1 styling, typing, undo, and reload", async ({ page }) => {
  await openPage(page, "paste_web_h1", "External Styled Paste");
  const pageId = new URL(page.url()).searchParams.get("page")!;

  // Block 1: Baseline Heading 1 to read exact expected heading typography.
  const first = page.locator('.block__editable[contenteditable="true"]').first();
  await first.click();
  await page.keyboard.type("# Baseline Heading");
  const baselineH1 = page.locator("h1.block__editable").first();
  await expect(baselineH1).toHaveText("Baseline Heading");
  const baselineStyle = await computedTypography(baselineH1);

  // Block 2: Empty Heading 1 where styled webpage text is pasted.
  await page.keyboard.press("Enter");
  await page.keyboard.type("# ");
  const targetH1 = page.locator("h1.block__editable").nth(1);
  await expect(targetH1).toBeVisible();
  await targetH1.click();

  await pasteClipboard(
    targetH1,
    "Web body text",
    '<span style="font-size:14px;font-weight:400;color:rgb(51,51,51);background-color:rgb(255,255,0);font-family:Arial">Web body text</span>',
  );

  await expect(targetH1).toHaveText("Web body text");
  await expect(targetH1.locator("span")).toHaveCount(0);
  await expect(targetH1.locator("[style]")).toHaveCount(0);
  expect(await computedTypography(targetH1)).toEqual(baselineStyle);

  // Typing immediately after paste stays directly in <h1> with Heading 1 styles.
  await page.keyboard.type(" more");
  await expect(targetH1).toHaveText("Web body text more");
  await expect(targetH1.locator("span")).toHaveCount(0);
  await expect(targetH1.locator("[style]")).toHaveCount(0);
  expect(await computedTypography(targetH1)).toEqual(baselineStyle);

  // Undo removes the typed/pasted step cleanly, redo brings it back.
  await page.keyboard.press("ControlOrMeta+z");
  await expect(targetH1).toHaveText("Web body text");
  await page.keyboard.press("ControlOrMeta+z");
  await expect(targetH1).toHaveText("");
  await waitForBlockText(page, pageId, "");
  await page.keyboard.press("ControlOrMeta+Shift+z");
  await expect(targetH1).toHaveText("Web body text");

  // Reload preserves clean text and Heading 1 styling.
  await waitForBlockText(page, pageId, "Web body text");
  await page.reload();
  const reloadedH1 = page.locator("h1.block__editable").nth(1);
  await expect(reloadedH1).toHaveText("Web body text");
  await expect(reloadedH1.locator("[style]")).toHaveCount(0);
  expect(await computedTypography(reloadedH1)).toEqual(baselineStyle);
});

test("copying between HeiNote text and heading blocks preserves target block styles", async ({ page }) => {
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: server.url });
  await openPage(page, "paste_internal_blocks", "Internal Copy Paste");

  const first = page.locator('.block__editable[contenteditable="true"]').first();
  await first.click();
  await page.keyboard.type("Normal text sample");
  const textStyle = await computedTypography(first);

  await page.keyboard.press("Enter");
  await page.keyboard.type("# Heading one sample");
  const headingSource = page.locator("h1.block__editable").first();
  const headingStyle = await computedTypography(headingSource);
  expect(headingStyle.fontSize).not.toBe(textStyle.fontSize);

  // Create empty Text destination and empty Heading 1 destination.
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await page.keyboard.type("# ");
  const headingDest = page.locator("h1.block__editable").nth(1);
  const textDest = page.locator('.block--text .block__editable[contenteditable="true"]').last();
  await expect(headingDest).toBeVisible();
  await expect(textDest).toBeVisible();

  // 1. Copy from Text block -> inspect copy payload + real Cmd/Ctrl+C/V into Heading 1.
  await first.click();
  await selectIn(first, 0, "Normal text".length);
  const copiedTextPayload = await first.evaluate((el) => {
    const data = new DataTransfer();
    el.dispatchEvent(new ClipboardEvent("copy", { clipboardData: data, bubbles: true, cancelable: true }));
    return {
      plain: data.getData("text/plain"),
      html: data.getData("text/html"),
    };
  });
  expect(copiedTextPayload.plain).toBe("Normal text");
  expect(copiedTextPayload.html).toBe("");

  await page.keyboard.press("ControlOrMeta+c");
  await headingDest.click();
  await page.keyboard.press("ControlOrMeta+v");
  await expect(headingDest).toHaveText("Normal text");
  await expect(headingDest.locator("span")).toHaveCount(0);
  await expect(headingDest.locator("[style]")).toHaveCount(0);
  expect(await computedTypography(headingDest)).toEqual(headingStyle);

  // 2. Copy from Heading 1 -> real Cmd/Ctrl+C/V into Text block.
  await headingSource.click();
  await selectIn(headingSource, 0, "Heading one".length);
  await page.keyboard.press("ControlOrMeta+c");
  await textDest.click();
  await page.keyboard.press("ControlOrMeta+v");
  await expect(textDest).toHaveText("Heading one");
  await expect(textDest.locator("h1")).toHaveCount(0);
  await expect(textDest.locator("[style]")).toHaveCount(0);
  expect(await computedTypography(textDest)).toEqual(textStyle);

  // 3. Fallback: simulated browser copy wrapping Heading CSS pasted into Text block.
  await page.keyboard.press("Enter");
  const fallbackTextDest = page.locator('.block--text .block__editable[contenteditable="true"]').last();
  await fallbackTextDest.click();
  await pasteClipboard(
    fallbackTextDest,
    "External Heading",
    '<h1><span style="font-size:28px;font-weight:700;color:rgb(20,20,20)">External Heading</span></h1>',
  );
  await expect(fallbackTextDest).toHaveText("External Heading");
  await expect(fallbackTextDest.locator("h1")).toHaveCount(0);
  await expect(fallbackTextDest.locator("[style]")).toHaveCount(0);
  expect(await computedTypography(fallbackTextDest)).toEqual(textStyle);
});

test("semantic inline marks survive pasted HTML without CSS style pollution or style-tag leakage", async ({ page }) => {
  await openPage(page, "paste_semantic_marks", "Semantic Marks Paste");

  const first = page.locator('.block__editable[contenteditable="true"]').first();
  await first.click();
  await page.keyboard.type("# Baseline");
  const baselineH1 = page.locator("h1.block__editable").first();
  const headingFontSize = (await computedTypography(baselineH1)).fontSize;

  await page.keyboard.press("Enter");
  await page.keyboard.type("# ");
  const targetH1 = page.locator("h1.block__editable").nth(1);
  await targetH1.click();

  await pasteClipboard(
    targetH1,
    "plain bold ital cd lnk clr",
    '<style>.leak{color:red}</style><b style="font-weight:normal">plain</b> <strong style="font-size:12px">bold</strong> <em style="font-size:12px">ital</em> <code style="font-size:12px">cd</code> <a href="https://example.com" style="font-size:12px;color:rgb(0,0,255)">lnk</a> <span data-color="red" style="font-size:12px;background-color:yellow">clr</span>',
  );

  await expect(targetH1).toHaveText("plain bold ital cd lnk clr");
  await expect(targetH1).not.toContainText(".leak");
  await expect(targetH1.locator("[style]")).toHaveCount(0);
  await expect(targetH1.locator("[class]")).toHaveCount(0);
  await expect(targetH1.locator("strong")).toHaveCount(1);
  await expect(targetH1.locator("strong")).toHaveText("bold");
  await expect(targetH1.locator("b")).toHaveCount(0);
  await expect(targetH1.locator("em")).toHaveText("ital");
  await expect(targetH1.locator("code")).toHaveText("cd");
  await expect(targetH1.locator('a[href="https://example.com"]')).toHaveText("lnk");
  await expect(targetH1.locator('span[data-color="red"]')).toHaveText("clr");

  expect((await computedTypography(targetH1)).fontSize).toBe(headingFontSize);
  expect((await computedTypography(targetH1.locator('a[href="https://example.com"]'))).fontSize).toBe(headingFontSize);
  expect((await computedTypography(targetH1.locator('span[data-color="red"]'))).fontSize).toBe(headingFontSize);
});

test("single-line newline trimming, identical paste, and DOM purity guard in InlineEditor and RichField", async ({ page }) => {
  await openPage(page, "paste_dom_purity", "DOM Purity Guard");

  const first = page.locator('.block__editable[contenteditable="true"]').first();
  await first.click();
  await page.keyboard.type("# ");
  const h1 = page.locator("h1.block__editable").first();
  const headingStyle = await computedTypography(h1);

  // 1. Surrounding newlines paste as a single clean line inside Heading 1.
  await pasteClipboard(h1, "\nTrimmed line\n", '<span style="font-size:12px;color:red">Trimmed line</span>');
  await expect(h1).toHaveText("Trimmed line");
  await expect(page.locator(".block")).toHaveCount(1);
  await expect(h1.locator("[style]")).toHaveCount(0);
  expect(await computedTypography(h1)).toEqual(headingStyle);

  // 2. Identical text pasted over selection does not leave dirty wrapper or fail.
  await selectIn(h1, 0, "Trimmed line".length);
  await pasteClipboard(h1, "Trimmed line", '<span style="font-size:12px;color:red">Trimmed line</span>');
  await expect(h1).toHaveText("Trimmed line");
  await expect(h1.locator("[style]")).toHaveCount(0);

  // 3. Direct foreign DOM injection into InlineEditor is cleaned immediately on input.
  await h1.evaluate((el) => {
    el.innerHTML = '<span style="font-size:12px;color:rgb(255,0,0)">dirty</span>';
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await expect(h1).toHaveText("dirty");
  await expect(h1.locator("span")).toHaveCount(0);
  await expect(h1.locator("[style]")).toHaveCount(0);
  expect(await computedTypography(h1)).toEqual(headingStyle);

  // 4. Direct foreign DOM injection into SimpleTable RichField cell is cleaned immediately on input.
  await h1.click();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  const nextLine = page.locator('.block--text .block__editable[contenteditable="true"]').last();
  await nextLine.click();
  await nextLine.pressSequentially("/table");
  await page.getByRole("option", { name: "Table", exact: true }).click();
  const cell = page.locator('.stbl__table td[data-row-index="0"][data-column-index="0"] .stbl__text');
  await cell.click();
  await cell.evaluate((el) => {
    el.innerHTML = '<span style="font-size:24px;color:rgb(255,0,0)">cell</span>';
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await expect(cell).toHaveText("cell");
  await expect(cell.locator("span")).toHaveCount(0);
  await expect(cell.locator("[style]")).toHaveCount(0);
});

test("editor Cmd/Ctrl+C copies readable plain text + self-contained rich HTML, distinct from Copy as Markdown, and print preview preserves indentation", async ({ page, browser }) => {
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: server.url });
  await openPage(page, "copy_md_inline", "Editor Copy Formats");

  const first = page.locator('.block__editable[contenteditable="true"]').first();
  await first.click();
  await pasteClipboard(
    first,
    "prefix bold and code",
    'prefix <strong><span data-color="red">bold</span></strong> and <code>code</code>',
  );
  await expect(first.locator("strong")).toHaveText("bold");
  await expect(first.locator('[data-color="red"]')).toHaveText("bold");

  // 1. Single-block partial inline selection: clean readable plain text (no Markdown markers) + inline styled HTML, round-trips bold+color.
  await selectIn(first, "prefix ".length, "prefix bold and code".length);
  const inlineCopied = await first.evaluate((el) => {
    const data = new DataTransfer();
    el.dispatchEvent(new ClipboardEvent("copy", { clipboardData: data, bubbles: true, cancelable: true }));
    return { plain: data.getData("text/plain"), html: data.getData("text/html") };
  });
  expect(inlineCopied.plain).toBe("bold and code");
  expect(inlineCopied.html).toContain('data-color="red" style="color:#d44c47"');
  expect(inlineCopied.html).toContain("<code style=");

  await page.keyboard.press("ControlOrMeta+c");
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  const roundTripLine = page.locator('.block--text .block__editable[contenteditable="true"]').last();
  await roundTripLine.click();
  await page.keyboard.press("ControlOrMeta+v");
  await expect(roundTripLine.locator("strong")).toHaveText("bold");
  await expect(roundTripLine.locator('[data-color="red"]')).toHaveText("bold");
  await expect(roundTripLine.locator("code")).toHaveText("code");

  // 2. Whole structured Heading 1 copies clean plain text + rich <h1> HTML.
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await page.keyboard.type("# Heading Title");
  const h1 = page.locator("h1.block__editable").last();
  await selectIn(h1, 0, "Heading Title".length);
  const wholeH1Copied = await h1.evaluate((el) => {
    const data = new DataTransfer();
    el.dispatchEvent(new ClipboardEvent("copy", { clipboardData: data, bubbles: true, cancelable: true }));
    return { plain: data.getData("text/plain"), html: data.getData("text/html") };
  });
  expect(wholeH1Copied.plain).toBe("Heading Title");
  expect(wholeH1Copied.html).toContain("<h1 style=");

  // 3. Build nested list + indented paragraph + todo + code block, then copy all blocks.
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await page.keyboard.type("- Parent bullet");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  await page.keyboard.type("Nested bullet");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Backspace");
  await page.keyboard.type("Parent paragraph");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  await page.keyboard.type("Indented paragraph");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.type("[] Check item");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  await page.keyboard.type("Nested check item");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Backspace");
  await page.keyboard.type("```js");
  await page.keyboard.press("Enter");
  const codeEditable = page.locator("pre.block__editable").last();
  await codeEditable.click();
  await page.keyboard.type("const a = 1;");
  await selectIn(codeEditable, 0, "const a = 1;".length);
  const codeCopied = await codeEditable.evaluate((el) => {
    const data = new DataTransfer();
    el.dispatchEvent(new ClipboardEvent("copy", { clipboardData: data, bubbles: true, cancelable: true }));
    return data.getData("text/plain");
  });
  expect(codeCopied).toBe("const a = 1;");

  // Select all blocks from h1 through Nested check item via block selection (Shift+click) and copy.
  const blocks = page.locator(".blocks");
  const multiCopied = await blocks.evaluate((root) => {
    const items = [...root.querySelectorAll<HTMLElement>(".block__editable")];
    const startEl = items.find((el) => el.textContent === "Heading Title");
    const endEl = items.find((el) => el.textContent === "Nested check item");
    if (!startEl || !endEl) throw new Error("missing test blocks");
    const range = document.createRange();
    range.setStart(startEl.firstChild!, 0);
    range.setEnd(endEl.firstChild!, endEl.textContent!.length);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
    const data = new DataTransfer();
    root.dispatchEvent(new ClipboardEvent("copy", { clipboardData: data, bubbles: true, cancelable: true }));
    return { plain: data.getData("text/plain"), html: data.getData("text/html") };
  });

  // Plain text (for chat apps): readable formatting, indentation preserved, zero Markdown syntax.
  expect(multiCopied.plain).toContain("Heading Title");
  expect(multiCopied.plain).toContain("• Parent bullet\n    ◦ Nested bullet");
  expect(multiCopied.plain).toContain("Parent paragraph\n    Indented paragraph");
  expect(multiCopied.plain).toContain("☐ Check item\n    ☐ Nested check item");
  expect(multiCopied.plain).not.toContain("# Heading Title");
  expect(multiCopied.plain).not.toContain("- Parent bullet");

  // Rich HTML (for email clients with zero HeiNote CSS): verify actual rendered indentation in a bare page.
  const mailPage = await browser.newPage();
  try {
    await mailPage.setContent(`<!doctype html><html><body style="margin:0;padding:16px">${multiCopied.html}</body></html>`);
    const metrics = await mailPage.evaluate(() => {
      const leftOf = (text: string) => {
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          if (node.textContent?.includes(text)) {
            const range = document.createRange();
            range.selectNodeContents(node);
            return Math.round(range.getBoundingClientRect().left);
          }
        }
        return -1;
      };
      return {
        parentBullet: leftOf("Parent bullet"),
        nestedBullet: leftOf("Nested bullet"),
        parentPara: leftOf("Parent paragraph"),
        indentedPara: leftOf("Indented paragraph"),
        parentTodo: leftOf("Check item"),
        nestedTodo: leftOf("Nested check item"),
      };
    });
    expect(metrics.nestedBullet).toBeGreaterThanOrEqual(metrics.parentBullet + 18);
    expect(metrics.indentedPara).toBeGreaterThanOrEqual(metrics.parentPara + 18);
    expect(metrics.nestedTodo).toBeGreaterThanOrEqual(metrics.parentTodo + 18);
  } finally {
    await mailPage.close();
  }

  // 4. Copy as Markdown from ··· menu explicitly emits raw Markdown syntax, distinct from direct editor copy.
  await page.getByRole("button", { name: "More page actions", exact: true }).click();
  await page.getByRole("menuitem", { name: "复制为 Markdown", exact: true }).click();
  const copiedMarkdown = await page.evaluate(() => navigator.clipboard.readText().then((t) => t.replace(/\r\n/g, "\n")));
  expect(copiedMarkdown).toContain("# Editor Copy Formats");
  expect(copiedMarkdown).toContain("# Heading Title");
  expect(copiedMarkdown).toContain("- Parent bullet\n  - Nested bullet");
  expect(copiedMarkdown).not.toBe(multiCopied.plain);

  // 5. Print Preview (@media print + real Chromium PDF) hides workspace chrome and keeps both visual & text-stream indentation.
  await page.emulateMedia({ media: "print" });
  const printState = await page.evaluate(() => {
    const leftOf = (text: string) => {
      const el = [...document.querySelectorAll<HTMLElement>(".block__editable")].find((node) => node.textContent === text);
      return el ? Math.round(el.getBoundingClientRect().left) : -1;
    };
    const rail = document.querySelector<HTMLElement>(".rail");
    const sidebar = document.querySelector<HTMLElement>(".sidebar");
    const topbar = document.querySelector<HTMLElement>(".topbar");
    const doc = document.querySelector<HTMLElement>(".doc");
    const indentSpans = [...document.querySelectorAll<HTMLElement>(".block__print-indent")].map((el) => ({
      display: getComputedStyle(el).display,
      width: Math.round(el.getBoundingClientRect().width),
      nbspCount: (el.textContent?.match(/\u00A0/g) ?? []).length,
    }));
    return {
      railDisplay: rail ? getComputedStyle(rail).display : "none",
      sidebarDisplay: sidebar ? getComputedStyle(sidebar).display : "none",
      topbarDisplay: topbar ? getComputedStyle(topbar).display : "none",
      docTop: doc ? Math.round(doc.getBoundingClientRect().top) : -1,
      parentBullet: leftOf("Parent bullet"),
      nestedBullet: leftOf("Nested bullet"),
      parentPara: leftOf("Parent paragraph"),
      indentedPara: leftOf("Indented paragraph"),
      indentSpans,
    };
  });
  expect(printState.railDisplay).toBe("none");
  expect(printState.sidebarDisplay).toBe("none");
  expect(printState.topbarDisplay).toBe("none");
  expect(printState.docTop).toBeLessThan(80);
  expect(printState.nestedBullet).toBeGreaterThanOrEqual(printState.parentBullet + 20);
  expect(printState.indentedPara).toBeGreaterThanOrEqual(printState.parentPara + 20);
  expect(printState.indentSpans.length).toBeGreaterThanOrEqual(3);
  expect(printState.indentSpans.every((item) => item.display === "block" && item.width >= 20 && item.nbspCount >= 4)).toBe(true);

  const pdfBytes = await page.pdf({ format: "A4" });
  expect(pdfBytes.byteLength).toBeGreaterThan(1000);
  const pdfLatin1 = Buffer.from(pdfBytes).toString("latin1");
  let hasIndentSpaceCmap = false;
  for (const match of pdfLatin1.matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g)) {
    try {
      const inflated = inflateSync(Buffer.from(match[1], "latin1")).toString("latin1");
      if (inflated.includes("<0020>") || inflated.includes("<00A0>")) {
        hasIndentSpaceCmap = true;
        break;
      }
    } catch {
      // Non-Flate stream; skip.
    }
  }
  expect(hasIndentSpaceCmap).toBe(true);
  await page.emulateMedia({ media: "screen" });
});
