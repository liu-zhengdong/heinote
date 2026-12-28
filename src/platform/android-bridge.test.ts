import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  __resetAndroidBridgeForTests,
  getAndroidHostInfo,
  isAndroidApp,
  materializeAndroidShare,
  openAndroidQrScanner,
  openAndroidServerSwitcher,
  saveAndroidExportBlob,
  setAndroidBackHandler,
  subscribeAndroidEvents,
  syncAndroidSystemBars,
  type HeiNoteAndroidNative,
} from "./android-bridge";

const cssProps = new Map<string, string>();
let mockWindow: Record<string, unknown>;

beforeEach(() => {
  cssProps.clear();
  mockWindow = {};
  vi.stubGlobal("window", mockWindow);
  vi.stubGlobal("document", {
    documentElement: {
      style: {
        setProperty: (key: string, value: string) => { cssProps.set(key, value); },
        getPropertyValue: (key: string) => cssProps.get(key) ?? "",
        removeProperty: (key: string) => { cssProps.delete(key); },
      },
    },
  });
  __resetAndroidBridgeForTests();
});

function installMockBridge(overrides: Partial<HeiNoteAndroidNative> = {}) {
  const chunks: string[] = [];
  let pending: string[] = [];
  const released: string[] = [];
  const bridge: HeiNoteAndroidNative = {
    getInfo: vi.fn(() => JSON.stringify({
      appVersion: "0.1.151",
      versionCode: 115199,
      sdkInt: 35,
      deviceModel: "Pixel 9",
      serverUrl: "https://notes.example.com",
      safeInsetTop: 28,
      safeInsetBottom: 16,
    })),
    setSystemBars: vi.fn(),
    openServerSwitcher: vi.fn(),
    openQrScanner: vi.fn(),
    drainPendingEvents: vi.fn(() => {
      const out = `[${pending.join(",")}]`;
      pending = [];
      return out;
    }),
    readSharedFileChunk: vi.fn((_token, offset, _len) => (offset === 0 ? btoa("hello-share") : "")),
    releaseSharedFile: vi.fn((token) => { released.push(token); }),
    beginFileSave: vi.fn(),
    writeFileChunk: vi.fn((_id, chunk) => { chunks.push(chunk); }),
    finishFileSave: vi.fn((id) => {
      const win = window as Window & { __heinoteAndroidEvent?: (raw: string) => void };
      win.__heinoteAndroidEvent?.(JSON.stringify({
        type: "file_save_result",
        requestId: id,
        saved: true,
        path: "Download/HeiNote/note.md",
      }));
    }),
    ...overrides,
  };
  (window as Window & { __heinoteAndroid?: HeiNoteAndroidNative }).__heinoteAndroid = bridge;
  return {
    bridge,
    chunks,
    released,
    enqueue: (ev: object) => pending.push(JSON.stringify(ev)),
  };
}

afterEach(() => {
  __resetAndroidBridgeForTests();
  vi.unstubAllGlobals();
});

describe("platform/android-bridge", () => {
  it("stays a safe no-op outside the Android shell", async () => {
    expect(isAndroidApp()).toBe(false);
    expect(getAndroidHostInfo()).toBeNull();
    expect(openAndroidServerSwitcher()).toBe(false);
    expect(openAndroidQrScanner()).toBe(false);
    const res = await saveAndroidExportBlob(new Blob(["hi"]), "hi.txt");
    expect(res.saved).toBe(false);
  });

  it("reads host info, applies safe-area insets, syncs bars, and handles back stack", () => {
    const { bridge, enqueue } = installMockBridge();
    enqueue({ type: "insets_changed", top: 32, bottom: 20 });

    const seen: string[] = [];
    const unsub = subscribeAndroidEvents((ev) => seen.push(ev.type));
    expect(isAndroidApp()).toBe(true);
    expect(getAndroidHostInfo()?.serverUrl).toBe("https://notes.example.com");
    expect(seen).toContain("insets_changed");
    expect(document.documentElement.style.getPropertyValue("--android-safe-top")).toBe("32px");
    expect(document.documentElement.style.getPropertyValue("--android-safe-bottom")).toBe("20px");

    syncAndroidSystemBars("dark", "#191919");
    expect(bridge.setSystemBars).toHaveBeenCalledWith("#191919", true);
    expect(openAndroidServerSwitcher()).toBe(true);
    expect(bridge.openServerSwitcher).toHaveBeenCalledTimes(1);
    expect(openAndroidQrScanner()).toBe(true);
    expect(bridge.openQrScanner).toHaveBeenCalledTimes(1);

    const clearBack = setAndroidBackHandler(() => true);
    const win = window as Window & { __heinoteAndroidBack?: () => boolean };
    expect(win.__heinoteAndroidBack?.()).toBe(true);
    clearBack();
    expect(win.__heinoteAndroidBack).toBeUndefined();
    unsub();
  });

  it("streams blobs via chunked save and materializes shared files before releasing tokens", async () => {
    const { bridge, chunks, released } = installMockBridge();
    const saveRes = await saveAndroidExportBlob(new Blob(["# HeiNote\n"], { type: "text/markdown" }), "note.md");
    expect(saveRes).toEqual({ saved: true, path: "Download/HeiNote/note.md" });
    expect(bridge.beginFileSave).toHaveBeenCalledTimes(1);
    expect(chunks.length).toBe(1);
    expect(atob(chunks[0])).toBe("# HeiNote\n");

    const shared = materializeAndroidShare({
      type: "share",
      subject: "灵感",
      text: "https://example.com/article",
      files: [{ token: "tok-1", name: "clip.txt", mimeType: "text/plain", size: 11 }],
    });
    expect(shared?.title).toBe("灵感");
    expect(shared?.url).toBe("https://example.com/article");
    expect(shared?.files.length).toBe(1);
    expect(await shared?.files[0]?.blob.text()).toBe("hello-share");
    expect(released).toEqual(["tok-1"]);
  });
});
