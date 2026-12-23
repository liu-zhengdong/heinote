import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  downloadHrefFile,
  formatExportFeedback,
  isDesktopWebView,
  revealExportedFile,
  saveDesktopAccountExport,
  saveExportFile,
} from "./download";

function stubDomEnv(options: { desktop?: boolean; showSaveFilePicker?: unknown; webdriver?: boolean } = {}) {
  const clicked: Array<{ href: string; download: string }> = [];
  const removed = vi.fn();
  const createdUrls: string[] = [];
  const revokedUrls: string[] = [];

  const doc = {
    documentElement: {
      dataset: options.desktop ? { desktopShell: "wails" } : {},
    },
    body: {
      append: vi.fn(),
    },
    createElement: (tag: string) => {
      if (tag !== "a") return {};
      const el = {
        href: "",
        download: "",
        rel: "",
        click: () => {
          clicked.push({ href: el.href, download: el.download });
        },
        remove: removed,
      };
      return el;
    },
  };

  const win: Record<string, unknown> = {
    location: { origin: "http://127.0.0.1:3000" },
  };
  win.self = win;
  win.top = win;
  if (options.desktop) {
    win.__HEINOTE_DESKTOP__ = { shell: "wails", platform: "darwin" };
  }
  if (options.showSaveFilePicker !== undefined) {
    win.showSaveFilePicker = options.showSaveFilePicker;
  }

  vi.stubGlobal("window", win);
  vi.stubGlobal("document", doc);
  vi.stubGlobal("navigator", { webdriver: Boolean(options.webdriver) });
  vi.stubGlobal("URL", Object.assign(URL, {
    createObjectURL: vi.fn((_blob: Blob) => {
      const url = `blob:mock-${createdUrls.length + 1}`;
      createdUrls.push(url);
      return url;
    }),
    revokeObjectURL: vi.fn((url: string) => {
      revokedUrls.push(url);
    }),
  }));

  return { clicked, removed, createdUrls, revokedUrls };
}

describe("platform/download", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("routes Desktop WebView exports through native backend and handles saved/cancelled/error", async () => {
    const { clicked } = stubDomEnv({ desktop: true });
    expect(isDesktopWebView()).toBe(true);

    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        saved: true,
        cancelled: false,
        path: "/Users/alice/Downloads/stevedb.sql",
        fileName: "stevedb.sql",
        revealToken: "tok-1",
      }), { status: 200, headers: { "content-type": "application/json" } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        saved: false,
        cancelled: true,
      }), { status: 200, headers: { "content-type": "application/json" } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        error: "磁盘空间不足",
      }), { status: 500, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);

    const saved = await saveExportFile(new Blob(["SELECT 1;"], { type: "text/plain" }), "stevedb.sql");
    expect(saved).toEqual({
      status: "saved",
      fileName: "stevedb.sql",
      path: "/Users/alice/Downloads/stevedb.sql",
      revealToken: "tok-1",
    });
    expect(clicked).toHaveLength(0);
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      "/api/admin/desktop-export/save?name=stevedb.sql",
      expect.objectContaining({ method: "POST", credentials: "same-origin" }),
    );

    const cancelled = await saveExportFile(new Blob(["SELECT 1;"]), "stevedb.sql");
    expect(cancelled).toEqual({ status: "cancelled", fileName: "stevedb.sql" });
    expect(formatExportFeedback(cancelled)).toBeNull();

    await expect(saveExportFile(new Blob(["SELECT 1;"]), "stevedb.sql")).rejects.toThrow("磁盘空间不足");
  });

  it("uses browser showSaveFilePicker when available and handles saved, AbortError, and NotAllowedError fallback", async () => {
    const written: Blob[] = [];
    const close = vi.fn(async () => undefined);
    const pickerMock = vi.fn()
      .mockResolvedValueOnce({
        name: "renamed.sql",
        createWritable: async () => ({
          write: async (blob: Blob) => { written.push(blob); },
          close,
        }),
      })
      .mockRejectedValueOnce(Object.assign(new Error("user cancelled"), { name: "AbortError" }))
      .mockRejectedValueOnce(Object.assign(new Error("gesture expired"), { name: "NotAllowedError" }));

    const { clicked } = stubDomEnv({ desktop: false, showSaveFilePicker: pickerMock });
    expect(isDesktopWebView()).toBe(false);

    const saved = await saveExportFile(new Blob(["SELECT 42;"]), "stevedb.sql");
    expect(saved).toEqual({ status: "saved", fileName: "renamed.sql" });
    expect(written).toHaveLength(1);
    expect(close).toHaveBeenCalledTimes(1);
    expect(clicked).toHaveLength(0);

    const cancelled = await saveExportFile(new Blob(["SELECT 42;"]), "stevedb.sql");
    expect(cancelled).toEqual({ status: "cancelled", fileName: "stevedb.sql" });
    expect(clicked).toHaveLength(0);

    const fallback = await saveExportFile(new Blob(["SELECT 42;"]), "stevedb.sql");
    expect(fallback).toEqual({ status: "downloaded", fileName: "stevedb.sql" });
    expect(clicked).toHaveLength(1);
    expect(clicked[0]?.download).toBe("stevedb.sql");
  });

  it("falls back to anchor download in standard browsers and formats objective copy", async () => {
    const { clicked } = stubDomEnv({ desktop: false });
    const result = await saveExportFile(new Blob(["# note"]), "note.md");
    expect(result).toEqual({ status: "downloaded", fileName: "note.md" });
    expect(clicked).toHaveLength(1);
    expect(clicked[0]?.download).toBe("note.md");

    const fb = formatExportFeedback(result);
    expect(fb).toEqual({ message: "已开始下载 note.md，请在浏览器下载列表查看" });
  });

  it("formats desktop saved feedback with reveal action and routes desktop attachment/account helpers", async () => {
    stubDomEnv({ desktop: true });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        saved: true,
        cancelled: false,
        path: "/Users/alice/Downloads/notes-export-2026-12-23.zip",
        fileName: "notes-export-2026-12-23.zip",
        revealToken: "tok-acc",
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        saved: true,
        cancelled: false,
        path: "/Users/alice/Downloads/spec.pdf",
        fileName: "spec.pdf",
        revealToken: "tok-file",
      }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const feedback = formatExportFeedback({
      status: "saved",
      fileName: "stevedb.sql",
      path: "/Users/alice/Downloads/stevedb.sql",
      revealToken: "tok-reveal",
    });
    expect(feedback?.message).toBe("已保存到 /Users/alice/Downloads/stevedb.sql");
    expect(feedback?.action?.label).toBe("打开所在文件夹");
    feedback?.action?.onClick();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      "/api/admin/desktop-export/reveal",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ token: "tok-reveal" }),
      }),
    );

    const acc = await saveDesktopAccountExport();
    expect(acc.status).toBe("saved");
    expect(acc.path).toBe("/Users/alice/Downloads/notes-export-2026-12-23.zip");

    const fileRes = await downloadHrefFile("/api/files/personal?path=files%2Fspec.pdf&download=1", "spec.pdf");
    expect(fileRes.status).toBe("saved");
    expect(fetchMock).toHaveBeenNthCalledWith(
      3,
      "/api/admin/desktop-export/file",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ scope: "personal", path: "files/spec.pdf", name: "spec.pdf" }),
      }),
    );

    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ error: "文件已删除" }), { status: 404 })));
    await expect(revealExportedFile({ token: "expired" })).rejects.toThrow("文件已删除");
  });
});
