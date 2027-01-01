/** Thin JS <-> Kotlin bridge for the HeiNote Android native shell.
 *  Safe zero-cost no-op in regular browsers and Wails desktop webviews. */
import type { SharedFilePayload, SharedPayload } from "./pwa";

export interface AndroidHostInfo {
  appVersion: string;
  versionCode: number;
  shellFingerprint?: string;
  supportsSelfUpdate?: boolean;
  sdkInt: number;
  deviceModel: string;
  serverUrl: string;
  safeInsetTop?: number;
  safeInsetBottom?: number;
}

export type AndroidUpdateStage =
  | ""
  | "checking"
  | "downloading"
  | "verifying"
  | "permission_required"
  | "installing"
  | "error";

export interface AndroidSharedFileMeta {
  token: string;
  name: string;
  mimeType: string;
  size: number;
}

export type AndroidNativeEvent =
  | { type: "qr_result"; value?: string; error?: string; cancelled?: boolean }
  | { type: "share"; text?: string; subject?: string; files?: AndroidSharedFileMeta[] }
  | { type: "file_save_result"; requestId: string; saved?: boolean; path?: string; error?: string }
  | { type: "insets_changed"; top: number; bottom: number }
  | {
      type: "app_update_state";
      stage: Exclude<AndroidUpdateStage, "">;
      version?: string;
      progress?: number;
      error?: string;
    };

export interface AndroidDownloadResult {
  saved: boolean;
  path?: string;
  error?: string;
}

export interface HeiNoteAndroidNative {
  getInfo(): string;
  setSystemBars(bgColorHex: string, isDark: boolean): void;
  openServerSwitcher(): void;
  openQrScanner(): void;
  startAppUpdate?(): void;
  drainPendingEvents(): string;
  readSharedFileChunk(token: string, offset: number, length: number): string;
  releaseSharedFile(token: string): void;
  beginFileSave(requestId: string, filename: string, mimeType: string): void;
  writeFileChunk(requestId: string, base64Chunk: string): void;
  finishFileSave(requestId: string): void;
}

type AndroidWindow = Window & {
  __heinoteAndroid?: HeiNoteAndroidNative;
  __heinoteAndroidEvent?: (rawJson: string) => void;
  __heinoteAndroidBack?: () => boolean;
};

const FILE_CHUNK_BYTES = 256 * 1024;
const FILE_SAVE_TIMEOUT_MS = 45_000;

const eventListeners = new Set<(ev: AndroidNativeEvent) => void>();
const pendingFileSaves = new Map<
  string,
  { resolve: (res: AndroidDownloadResult) => void; timer: ReturnType<typeof setTimeout> }
>();
let hooksInstalled = false;
let reqSeq = 0;

function getAndroidWindow(): AndroidWindow | null {
  return typeof window !== "undefined" ? (window as AndroidWindow) : null;
}

function getNativeBridge(): HeiNoteAndroidNative | null {
  const win = getAndroidWindow();
  const bridge = win?.__heinoteAndroid;
  return bridge && typeof bridge.getInfo === "function" ? bridge : null;
}

function parseJsonSafe<T>(raw: string): T | null {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export function isAndroidApp(): boolean {
  return getNativeBridge() !== null;
}

export function getAndroidHostInfo(): AndroidHostInfo | null {
  const bridge = getNativeBridge();
  if (!bridge) return null;
  return parseJsonSafe<AndroidHostInfo>(bridge.getInfo());
}

export function applyAndroidSafeInsets(topDp: number, bottomDp: number): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  if (!root) return;
  root.style.setProperty("--android-safe-top", `${Math.max(0, Math.round(topDp))}px`);
  root.style.setProperty("--android-safe-bottom", `${Math.max(0, Math.round(bottomDp))}px`);
}

export function syncAndroidSystemBars(theme: "light" | "dark", bgColorHex: string): void {
  const bridge = getNativeBridge();
  if (!bridge) return;
  try {
    bridge.setSystemBars(bgColorHex, theme === "dark");
  } catch {
    // Ignore bridge errors on older WebView builds.
  }
}

export function openAndroidServerSwitcher(): boolean {
  const bridge = getNativeBridge();
  if (!bridge) return false;
  try {
    bridge.openServerSwitcher();
    return true;
  } catch {
    return false;
  }
}

export function openAndroidQrScanner(): boolean {
  const bridge = getNativeBridge();
  if (!bridge) return false;
  ensureAndroidBridgeReady();
  try {
    bridge.openQrScanner();
    return true;
  } catch {
    return false;
  }
}

export function supportsAndroidSelfUpdate(): boolean {
  const bridge = getNativeBridge();
  return Boolean(bridge && typeof bridge.startAppUpdate === "function");
}

export function startAndroidAppUpdate(): boolean {
  const bridge = getNativeBridge();
  if (!bridge || typeof bridge.startAppUpdate !== "function") return false;
  ensureAndroidBridgeReady();
  try {
    bridge.startAppUpdate();
    return true;
  } catch {
    return false;
  }
}

function dispatchEvent(ev: AndroidNativeEvent): void {
  if (ev.type === "insets_changed") {
    applyAndroidSafeInsets(ev.top, ev.bottom);
  } else if (ev.type === "file_save_result") {
    const pending = pendingFileSaves.get(ev.requestId);
    if (pending) {
      clearTimeout(pending.timer);
      pendingFileSaves.delete(ev.requestId);
      pending.resolve({
        saved: Boolean(ev.saved),
        ...(ev.path ? { path: ev.path } : {}),
        ...(ev.error ? { error: ev.error } : {}),
      });
    }
  }
  for (const listener of eventListeners) {
    try {
      listener(ev);
    } catch {
      // Keep event fan-out isolated.
    }
  }
}

export function ensureAndroidBridgeReady(): boolean {
  const bridge = getNativeBridge();
  const win = getAndroidWindow();
  if (!bridge || !win) return false;
  if (hooksInstalled) return true;
  hooksInstalled = true;

  win.__heinoteAndroidEvent = (rawJson: string) => {
    const ev = parseJsonSafe<AndroidNativeEvent>(rawJson);
    if (ev) dispatchEvent(ev);
  };

  const info = getAndroidHostInfo();
  if (info && (typeof info.safeInsetTop === "number" || typeof info.safeInsetBottom === "number")) {
    applyAndroidSafeInsets(info.safeInsetTop ?? 0, info.safeInsetBottom ?? 0);
  }

  const drained = parseJsonSafe<AndroidNativeEvent[]>(bridge.drainPendingEvents());
  if (Array.isArray(drained)) {
    for (const ev of drained) dispatchEvent(ev);
  }
  return true;
}

export function subscribeAndroidEvents(listener: (ev: AndroidNativeEvent) => void): () => void {
  eventListeners.add(listener);
  ensureAndroidBridgeReady();
  return () => {
    eventListeners.delete(listener);
  };
}

export function setAndroidBackHandler(handler: (() => boolean) | null): () => void {
  const win = getAndroidWindow();
  if (!win) return () => {};
  win.__heinoteAndroidBack = handler ?? undefined;
  return () => {
    if (win.__heinoteAndroidBack === handler) {
      win.__heinoteAndroidBack = undefined;
    }
  };
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    const slice = bytes.subarray(i, i + step);
    let part = "";
    for (let j = 0; j < slice.length; j += 1) part += String.fromCharCode(slice[j]);
    binary += part;
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(b64);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/** Streams a Blob in 256 KiB Base64 chunks into Android MediaStore Download/HeiNote/. */
export async function saveAndroidExportBlob(body: Blob, fileName: string): Promise<AndroidDownloadResult> {
  const bridge = getNativeBridge();
  if (!bridge) return { saved: false, error: "Android bridge unavailable" };
  ensureAndroidBridgeReady();

  const requestId = `dl_${Date.now().toString(36)}_${++reqSeq}`;
  const buffer = new Uint8Array(await body.arrayBuffer());
  const mime = body.type || "application/octet-stream";

  return new Promise<AndroidDownloadResult>((resolve) => {
    const timer = setTimeout(() => {
      pendingFileSaves.delete(requestId);
      resolve({ saved: false, error: "保存文件超时" });
    }, FILE_SAVE_TIMEOUT_MS);

    pendingFileSaves.set(requestId, { resolve, timer });
    try {
      bridge.beginFileSave(requestId, fileName, mime);
      for (let offset = 0; offset < buffer.length; offset += FILE_CHUNK_BYTES) {
        const chunk = buffer.subarray(offset, Math.min(buffer.length, offset + FILE_CHUNK_BYTES));
        bridge.writeFileChunk(requestId, bytesToBase64(chunk));
      }
      bridge.finishFileSave(requestId);
    } catch (err) {
      clearTimeout(timer);
      pendingFileSaves.delete(requestId);
      resolve({ saved: false, error: err instanceof Error ? err.message : "保存文件失败" });
    }
  });
}

/** Materializes staged files from an Android ACTION_SEND share event into a standard SharedPayload. */
export function materializeAndroidShare(ev: Extract<AndroidNativeEvent, { type: "share" }>): SharedPayload | null {
  const bridge = getNativeBridge();
  const files: SharedFilePayload[] = [];
  if (bridge && Array.isArray(ev.files)) {
    for (const meta of ev.files) {
      if (!meta?.token) continue;
      try {
        const parts: BlobPart[] = [];
        for (let offset = 0; offset < meta.size; offset += FILE_CHUNK_BYTES) {
          const b64 = bridge.readSharedFileChunk(meta.token, offset, FILE_CHUNK_BYTES);
          if (!b64) break;
          parts.push(base64ToBytes(b64));
        }
        const blob = new Blob(parts, { type: meta.mimeType || "application/octet-stream" });
        if (blob.size > 0) {
          files.push({ name: meta.name || "shared-file", type: meta.mimeType || blob.type, blob });
        }
      } finally {
        try {
          bridge.releaseSharedFile(meta.token);
        } catch {
          // Ignore release failures.
        }
      }
    }
  }
  const title = (ev.subject ?? "").trim();
  const rawText = (ev.text ?? "").trim();
  const isPureUrl = /^https?:\/\/\S+$/i.test(rawText);
  const text = isPureUrl ? "" : rawText;
  const url = isPureUrl ? rawText : "";
  if (!title && !text && !url && files.length === 0) return null;
  return { title, text, url, files, receivedAt: Date.now() };
}

export function __resetAndroidBridgeForTests(): void {
  hooksInstalled = false;
  reqSeq = 0;
  eventListeners.clear();
  for (const item of pendingFileSaves.values()) clearTimeout(item.timer);
  pendingFileSaves.clear();
  const win = getAndroidWindow();
  if (win) {
    win.__heinoteAndroidEvent = undefined;
    win.__heinoteAndroidBack = undefined;
  }
}
