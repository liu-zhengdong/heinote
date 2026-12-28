/** Unified file save/download layer across Wails Desktop WebView, Android WebView,
 *  File System Access API browsers, and standard `<a download>` browsers. */
import { isAndroidApp, saveAndroidExportBlob } from "./android-bridge";

export interface ExportSaveResult {
  status: "saved" | "downloaded" | "cancelled";
  fileName: string;
  path?: string;
  revealToken?: string;
}

export interface ExportFeedbackAction {
  label: string;
  onClick(): void;
}

export interface ExportFeedback {
  message: string;
  action?: ExportFeedbackAction;
}

interface SaveFilePickerHandleLike {
  name?: string;
  createWritable(): Promise<{
    write(data: Blob): Promise<void>;
    close(): Promise<void>;
    abort?(): Promise<void>;
  }>;
}

type ShowSaveFilePickerFn = (options?: { suggestedName?: string }) => Promise<SaveFilePickerHandleLike>;

interface DesktopExportApiResponse {
  saved?: boolean;
  cancelled?: boolean;
  path?: string;
  fileName?: string;
  revealToken?: string;
  error?: string;
}

export function isDesktopWebView(): boolean {
  if (typeof window === "undefined" || typeof document === "undefined") return false;
  return Boolean(
    window.__HEINOTE_DESKTOP__
    || window.__HEINOTE_DESKTOP_SHELL__ === "wails"
    || document.documentElement?.dataset.desktopShell === "wails",
  );
}

function getBrowserSaveFilePicker(): ShowSaveFilePickerFn | null {
  if (typeof window === "undefined") return null;
  const candidate = (window as Window & { showSaveFilePicker?: ShowSaveFilePickerFn }).showSaveFilePicker;
  if (typeof candidate !== "function") return null;
  try {
    if (window.self !== window.top) return null;
  } catch {
    return null;
  }
  // Headless WebDriver Chromium exposes a native picker stub that always rejects
  // with AbortError (no interactive OS dialog), whereas `<a download>` routes
  // cleanly through Chromium's download manager. Allow explicit test mocks.
  if (
    typeof navigator !== "undefined"
    && navigator.webdriver
    && Function.prototype.toString.call(candidate).includes("[native code]")
  ) {
    return null;
  }
  return candidate;
}

function triggerAnchorDownload(href: string, name: string): void {
  const link = document.createElement("a");
  link.href = href;
  link.download = name;
  link.rel = "noopener";
  document.body.append(link);
  link.click();
  link.remove();
}

function triggerBlobAnchorDownload(body: Blob, name: string): ExportSaveResult {
  const url = URL.createObjectURL(body);
  triggerAnchorDownload(url, name);
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
  return { status: "downloaded", fileName: name };
}

async function parseDesktopExportResponse(res: Response, fallbackName: string): Promise<ExportSaveResult> {
  const payload = (await res.json().catch(() => null)) as DesktopExportApiResponse | null;
  if (!res.ok) {
    throw new Error(payload?.error || `导出保存失败（HTTP ${res.status}）`);
  }
  if (payload?.cancelled) {
    return { status: "cancelled", fileName: fallbackName };
  }
  return {
    status: "saved",
    fileName: payload?.fileName || fallbackName,
    ...(payload?.path ? { path: payload.path } : {}),
    ...(payload?.revealToken ? { revealToken: payload.revealToken } : {}),
  };
}

/** Saves an in-memory Blob using the best available channel:
 *  1. Desktop WebView -> native OS Save As dialog via the local desktop server
 *  2. Browser with `showSaveFilePicker` -> native browser save picker
 *  3. Standard browser fallback -> `<a download>` */
export async function saveExportFile(body: Blob, name: string): Promise<ExportSaveResult> {
  if (isDesktopWebView()) {
    const res = await fetch(`/api/admin/desktop-export/save?name=${encodeURIComponent(name)}`, {
      method: "POST",
      credentials: "same-origin",
      headers: {
        "Content-Type": body.type || "application/octet-stream",
        "X-File-Name": encodeURIComponent(name),
      },
      body,
    });
    return parseDesktopExportResponse(res, name);
  }

  if (isAndroidApp()) {
    const res = await saveAndroidExportBlob(body, name);
    if (!res.saved) throw new Error(res.error || "保存文件失败");
    return { status: "saved", fileName: name, ...(res.path ? { path: res.path } : {}) };
  }

  const picker = getBrowserSaveFilePicker();
  if (picker) {
    try {
      const handle = await picker({ suggestedName: name });
      const writable = await handle.createWritable();
      try {
        await writable.write(body);
        await writable.close();
      } catch (writeError) {
        await writable.abort?.().catch(() => undefined);
        throw writeError;
      }
      return { status: "saved", fileName: handle.name || name };
    } catch (error) {
      const errName = error && typeof error === "object" && "name" in error ? String((error as { name?: unknown }).name) : "";
      if (errName === "AbortError") {
        return { status: "cancelled", fileName: name };
      }
      if (errName !== "NotAllowedError" && errName !== "SecurityError") {
        throw error;
      }
    }
  }

  return triggerBlobAnchorDownload(body, name);
}

/** Desktop-only: streams the full account export ZIP directly from the local backend to disk. */
export async function saveDesktopAccountExport(options: { space?: string } = {}): Promise<ExportSaveResult> {
  const res = await fetch("/api/admin/desktop-export/account", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(options.space ? { space: options.space } : {}),
  });
  return parseDesktopExportResponse(res, "notes-export.zip");
}

/** Desktop-only: streams an authorized stored attachment directly from disk to a user-chosen path. */
export async function saveDesktopStoredFile(params: {
  scope?: string;
  path: string;
  name?: string;
}): Promise<ExportSaveResult> {
  const fallbackName = params.name || params.path.split("/").at(-1) || "attachment";
  const res = await fetch("/api/admin/desktop-export/file", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      scope: params.scope || "personal",
      path: params.path,
      ...(params.name ? { name: params.name } : {}),
    }),
  });
  return parseDesktopExportResponse(res, fallbackName);
}

function parseStoredFileHref(href: string): { scope: string; path: string } | null {
  try {
    const base = typeof window !== "undefined" ? window.location.origin : "http://127.0.0.1";
    const parsed = new URL(href, base);
    if (typeof window !== "undefined" && parsed.origin !== window.location.origin) return null;
    const match = /^\/api\/files\/([^/]+)$/.exec(parsed.pathname);
    const filePath = parsed.searchParams.get("path");
    if (!match || !filePath) return null;
    return { scope: decodeURIComponent(match[1]), path: filePath };
  } catch {
    return null;
  }
}

/** Downloads a file referenced by URL (or stored file descriptor), routing Desktop WebView
 *  through the native Save As backend so WKWebView never silently swallows the download. */
export async function downloadHrefFile(
  href: string,
  fileName: string,
  stored?: { scope?: string; path: string },
): Promise<ExportSaveResult> {
  if (isDesktopWebView()) {
    const isPublicShare = href.includes("/api/public/");
    if (stored?.path && !isPublicShare) {
      return saveDesktopStoredFile({ scope: stored.scope, path: stored.path, name: fileName });
    }
    const parsed = parseStoredFileHref(href);
    if (parsed) {
      return saveDesktopStoredFile({ scope: parsed.scope, path: parsed.path, name: fileName });
    }
    const res = await fetch(href, { credentials: "same-origin" });
    if (!res.ok) throw new Error(`下载文件失败（HTTP ${res.status}）`);
    return saveExportFile(await res.blob(), fileName);
  }
  if (isAndroidApp()) {
    const res = await fetch(href, { credentials: "same-origin" });
    if (!res.ok) throw new Error(`下载文件失败（HTTP ${res.status}）`);
    return saveExportFile(await res.blob(), fileName);
  }
  triggerAnchorDownload(href, fileName);
  return { status: "downloaded", fileName };
}

/** Reveals an exported file in Finder / Explorer using the server-issued allowlist token. */
export async function revealExportedFile(target: { token?: string; path?: string }): Promise<void> {
  const res = await fetch("/api/admin/desktop-export/reveal", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(target),
  });
  if (!res.ok) {
    const payload = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Error(payload?.error || "无法打开所在文件夹");
  }
}

/** Formats honest user feedback for an export result (returns null when cancelled). */
export function formatExportFeedback(
  result: ExportSaveResult,
  options: { detail?: string; onRevealError?: (message: string) => void } = {},
): ExportFeedback | null {
  if (result.status === "cancelled") return null;
  const suffix = options.detail ? `（${options.detail}）` : "";
  if (result.status === "saved") {
    const message = result.path
      ? `已保存到 ${result.path}${suffix}`
      : `已保存 ${result.fileName}${suffix}`;
    const revealToken = result.revealToken;
    const action: ExportFeedbackAction | undefined = revealToken
      ? {
          label: "打开所在文件夹",
          onClick: () => {
            void revealExportedFile({ token: revealToken }).catch((reason) => {
              options.onRevealError?.(reason instanceof Error ? reason.message : "无法打开所在文件夹");
            });
          },
        }
      : undefined;
    return { message, ...(action ? { action } : {}) };
  }
  return { message: `已开始下载 ${result.fileName}${suffix}，请在浏览器下载列表查看` };
}
