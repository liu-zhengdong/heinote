import { test, expect, type Page } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { startServer } from "./helpers/go-server.ts";

let server: Awaited<ReturnType<typeof startServer>>;
let directory: string;
const password = "Memo-voice-browser-2026!";

test.use({ colorScheme: "light", deviceScaleFactor: 2 });

test.beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "notes-memo-voice-"));
  server = await startServer({ dataDir: directory, port: 0, host: "127.0.0.1" });
});

test.afterAll(async () => {
  await server?.close();
  if (directory) {
    const target = resolve(directory);
    expect(dirname(target)).toBe(resolve(tmpdir()));
    expect(basename(target)).toMatch(/^notes-memo-voice-/);
    await rm(target, { recursive: true, force: true });
  }
});

/** Injects a deterministic MediaRecorder + getUserMedia stub producing real PCM WAV bytes
 *  so Chromium can both record and decode/play audio in headless CI without mic hardware. */
async function installMockVoiceRecorder(page: Page) {
  await page.addInitScript(() => {
    function makeSilentWavBytes(durationMs = 600): Uint8Array {
      const sampleRate = 8000;
      const numSamples = Math.max(160, Math.floor((sampleRate * durationMs) / 1000));
      const dataSize = numSamples * 2;
      const buf = new ArrayBuffer(44 + dataSize);
      const view = new DataView(buf);
      const writeStr = (offset: number, s: string) => {
        for (let i = 0; i < s.length; i += 1) view.setUint8(offset + i, s.charCodeAt(i));
      };
      writeStr(0, "RIFF");
      view.setUint32(4, 36 + dataSize, true);
      writeStr(8, "WAVE");
      writeStr(12, "fmt ");
      view.setUint32(16, 16, true);
      view.setUint16(20, 1, true); // PCM
      view.setUint16(22, 1, true); // mono
      view.setUint32(24, sampleRate, true);
      view.setUint32(28, sampleRate * 2, true);
      view.setUint16(32, 2, true);
      view.setUint16(34, 16, true);
      writeStr(36, "data");
      view.setUint32(40, dataSize, true);
      return new Uint8Array(buf);
    }

    const fakeStream = {
      getTracks: () => [{ stop() {} }],
    };

    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: async () => fakeStream,
      },
    });

    class FakeMediaRecorder {
      static isTypeSupported(mime: string) {
        return mime === "audio/wav" || mime === "audio/webm;codecs=opus";
      }
      state: "inactive" | "recording" | "paused" = "inactive";
      mimeType = "audio/wav";
      ondataavailable: ((event: { data: Blob }) => void) | null = null;
      onstop: (() => void) | null = null;
      onerror: ((event: Event) => void) | null = null;

      start() {
        this.state = "recording";
      }
      pause() {
        if (this.state === "recording") this.state = "paused";
      }
      resume() {
        if (this.state === "paused") this.state = "recording";
      }
      stop() {
        if (this.state === "inactive") return;
        this.state = "inactive";
        const wav = makeSilentWavBytes(700);
        const blob = new Blob([wav], { type: "audio/wav" });
        this.ondataavailable?.({ data: blob });
        queueMicrotask(() => this.onstop?.());
      }
    }

    (window as unknown as { MediaRecorder: unknown }).MediaRecorder = FakeMediaRecorder;
  });
}

async function register(page: Page, handle: string) {
  await page.goto(server.url);
  await page.getByRole("button", { name: "创建账号", exact: true }).click();
  await page.locator('input[name="handle"]').fill(handle);
  await page.locator('input[name="displayName"]').fill(handle);
  await page.locator('input[name="password"]').fill(password);
  await page.getByRole("button", { name: "注册", exact: true }).click();
  const identity = page.getByRole("button", { name: "切换空间", exact: true });
  const allPages = page.getByRole("button", { name: "All pages", exact: true });
  await expect.poll(async () => await identity.isVisible() || await allPages.isVisible()).toBe(true);
}

function memoRailTab(page: Page) {
  return page.getByRole("navigation", { name: "HeiNote navigation", exact: true })
    .getByRole("tablist", { name: "Page list", exact: true })
    .getByRole("tab", { name: "Memos", exact: true });
}

test("Memo voice recording end-to-end: composer insert & quick-send, edit memo, voice comment, edit comment, promote to document & mobile", async ({ page }) => {
  await installMockVoiceRecorder(page);
  await register(page, "voice_memo_e2e");

  // Switch to Memos stream.
  await memoRailTab(page).click();
  await expect(page.getByRole("main", { name: "闪念卡片流", exact: true })).toBeVisible();

  // 1) Record in composer, pause/resume, insert into draft, add text + tag, then send.
  await page.locator(".memo-composer").getByRole("button", { name: "录音", exact: true }).click();
  const recorderRegion = page.locator(".memo-composer").getByRole("region", { name: "语音录制", exact: true });
  await expect(recorderRegion).toBeVisible();
  await expect(recorderRegion).toContainText("正在录音");

  await recorderRegion.getByRole("button", { name: "暂停录音", exact: true }).click();
  await expect(recorderRegion).toContainText("已暂停");
  await recorderRegion.getByRole("button", { name: "继续录音", exact: true }).click();
  await expect(recorderRegion).toContainText("正在录音");

  await recorderRegion.getByRole("button", { name: "完成并插入录音", exact: true }).click();
  await expect(recorderRegion).toBeHidden();

  // Inserted audio player renders directly inside composer for instant preview before sending.
  await expect(page.locator(".memo-composer .audio-player")).toHaveCount(1);
  const composerEditable = page.locator('.memo-composer .block__editable[contenteditable="true"]').last();
  await composerEditable.click();
  await page.keyboard.type("晨间语音灵感 #语音");
  await page.locator(".memo-composer__foot").getByRole("button", { name: "发送", exact: true }).click();

  // Card renders inline audio player + text + tag.
  const firstCard = page.locator(".memo-entry").first();
  await expect(firstCard).toContainText("晨间语音灵感");
  await expect(firstCard.locator(".audio-player")).toHaveCount(1);

  // Clicking playback speed / play inside audio player must NOT enter memo edit mode.
  const rateBtn = firstCard.locator(".audio-player__rate");
  await expect(rateBtn).toHaveText("1x");
  await rateBtn.click();
  await expect(rateBtn).toHaveText("1.5x");
  await expect(firstCard.locator(".memo-inline-edit")).toHaveCount(0);

  // 2) Quick-send pure voice memo directly from recorder bar.
  await page.locator(".memo-composer").getByRole("button", { name: "录音", exact: true }).click();
  await expect(recorderRegion).toBeVisible();
  await recorderRegion.getByRole("button", { name: "完成并发送录音", exact: true }).click();
  await expect(page.locator(".memo-entry")).toHaveCount(2);
  const voiceOnlyCard = page.locator(".memo-entry").first();
  await expect(voiceOnlyCard.locator(".audio-player")).toHaveCount(1);

  // 3) Edit existing memo and append a second voice recording without blur closing the editor.
  await voiceOnlyCard.hover();
  await voiceOnlyCard.getByRole("button", { name: "编辑", exact: true }).click();
  const editBox = voiceOnlyCard.locator(".memo-inline-edit");
  await expect(editBox).toBeVisible();
  await editBox.getByRole("button", { name: "在闪念中追加录音", exact: true }).click();
  const editRecorder = editBox.getByRole("region", { name: "语音录制", exact: true });
  await expect(editRecorder).toBeVisible();
  await editRecorder.getByRole("button", { name: "完成并插入录音", exact: true }).click();
  await expect(editBox.locator(".audio-player")).toHaveCount(2);
  await editBox.getByRole("button", { name: "完成", exact: true }).click();
  await expect(editBox).toBeHidden();
  await expect(voiceOnlyCard.locator(".audio-player")).toHaveCount(2);

  // 4) Record a voice comment via quick-send, then edit the comment to append a second recording.
  await voiceOnlyCard.hover();
  await voiceOnlyCard.getByRole("button", { name: "批注", exact: true }).click();
  const commentThread = voiceOnlyCard.locator(".memo-comment-thread");
  await expect(commentThread).toBeVisible();
  await commentThread.getByRole("button", { name: "录制语音批注", exact: true }).click();
  const commentRecorder = commentThread.getByRole("region", { name: "语音录制", exact: true });
  await expect(commentRecorder).toBeVisible();
  await commentRecorder.getByRole("button", { name: "完成并发送录音", exact: true }).click();
  const commentItem = commentThread.locator(".memo-comment-item").first();
  await expect(commentItem.locator(".audio-player")).toHaveCount(1);

  // Edit existing comment and append voice recording.
  await commentItem.hover();
  await commentItem.getByRole("button", { name: "编辑批注", exact: true }).click();
  const editCommentBox = commentItem.locator(".memo-inline-edit--comment");
  await expect(editCommentBox).toBeVisible();
  await editCommentBox.getByRole("button", { name: "在批注中追加录音", exact: true }).click();
  const editCommentRec = editCommentBox.getByRole("region", { name: "语音录制", exact: true });
  await expect(editCommentRec).toBeVisible();
  await editCommentRec.getByRole("button", { name: "完成并插入录音", exact: true }).click();
  await expect(editCommentBox.locator(".audio-player")).toHaveCount(2);
  await editCommentBox.getByRole("button", { name: "完成", exact: true }).click();
  await expect(commentItem.locator(".audio-player")).toHaveCount(2);

  // 5) Mobile viewport check (390px) — audio player & recorder bar fit cleanly without horizontal overflow.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator(".memo-composer").getByRole("button", { name: "录音", exact: true }).click();
  await expect(recorderRegion).toBeVisible();
  const recBox = await recorderRegion.boundingBox();
  expect(recBox).not.toBeNull();
  expect(recBox!.x + recBox!.width).toBeLessThanOrEqual(392);
  await recorderRegion.getByRole("button", { name: "取消录音", exact: true }).click();

  const cardAudioBox = await voiceOnlyCard.locator(".audio-player").first().boundingBox();
  expect(cardAudioBox).not.toBeNull();
  expect(cardAudioBox!.x + cardAudioBox!.width).toBeLessThanOrEqual(392);

  // 6) Promote voice memo to a formal document page and verify inline audio players render in DocumentEditor.
  await page.setViewportSize({ width: 1280, height: 800 });
  await voiceOnlyCard.hover();
  await voiceOnlyCard.getByRole("button", { name: "转为正式页面", exact: true }).click();
  const promoteDialog = page.getByRole("dialog", { name: "转为正式页面", exact: true });
  await expect(promoteDialog).toBeVisible();
  await promoteDialog.getByLabel("正式页面标题", { exact: true }).fill("语音闪念转正页");
  await promoteDialog.getByRole("button", { name: "确认转正", exact: true }).click();

  await expect(page.getByLabel("Page title", { exact: true })).toHaveText("语音闪念转正页");
  // Original 2 audio blocks + 2 audio blocks merged from the voice comment = 4 inline AudioPlayers.
  await expect(page.locator(".block--file .audio-player")).toHaveCount(4);

  // Also verify clicking playback rate inside formal document audio block works smoothly.
  const docRate = page.locator(".block--file .audio-player__rate").first();
  await expect(docRate).toHaveText("1x");
  await docRate.click();
  await expect(docRate).toHaveText("1.5x");
});
