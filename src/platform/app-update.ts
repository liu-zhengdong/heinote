import {
  getAndroidHostInfo,
  supportsAndroidSelfUpdate,
  type AndroidUpdateStage,
} from "./android-bridge";
import {
  compareSemver,
  createAndroidUpdateRunner,
  fetchAndroidManifest,
  isAndroidShellUpgradeNeeded,
  type AndroidManualCheckResult,
} from "./android-update";

export type { AndroidManualCheckResult } from "./android-update";
export type AppUpdateSource = "server" | "sw" | "chunk" | "desktop" | "android" | null;
export type DesktopUpdateMode = "hot_update" | "installer" | null;

export interface DesktopUpdatePayload {
  managed?: boolean;
  state?: string;
  available?: boolean;
  latestVersion?: string;
  mode?: string;
  staged?: boolean;
  error?: string;
}

export interface AppUpdateState {
  available: boolean;
  dismissed: boolean;
  currentVersion: string;
  currentBuildId: string;
  latestVersion: string;
  latestBuildId: string;
  source: AppUpdateSource;
  desktopMode: DesktopUpdateMode;
  desktopStaged: boolean;
  desktopState: string;
  androidStage: AndroidUpdateStage;
  androidProgress: number | null;
  androidError: string;
}

const MIN_CHECK_INTERVAL_MS = 60_000;
const POLL_INTERVAL_MS = 5 * 60_000;
const SW_CHECK_INTERVAL_MS = 5 * 60_000;
const BOOT_FALLBACK_CHECK_MS = 5_000;
const DESKTOP_FOLLOWUP_CHECK_MS = 18_000;
const DESKTOP_DOWNLOADING_POLL_MS = 5_000;
const DESKTOP_RELOAD_POLL_MS = 800;
const DESKTOP_HOT_RELOAD_TIMEOUT_MS = 45_000;
const DESKTOP_INSTALLER_RELOAD_TIMEOUT_MS = 120_000;
const FLUSH_TIMEOUT_MS = 1_500;
const SW_RELOAD_FALLBACK_MS = 1_200;

function readClientMeta(name: string): string {
  if (typeof document === "undefined" || typeof document.querySelector !== "function") return "";
  const raw = document.querySelector(`meta[name="${name}"]`)?.getAttribute("content")?.trim() ?? "";
  if (!raw || raw.startsWith("__")) return "";
  return raw;
}

function buildInitialState(overrides?: { version?: string; buildId?: string }): AppUpdateState {
  const currentVersion = overrides?.version !== undefined ? overrides.version.trim() : readClientMeta("heinote-version");
  const currentBuildId = overrides?.buildId !== undefined ? overrides.buildId.trim() : readClientMeta("heinote-build");
  return {
    available: false,
    dismissed: false,
    currentVersion,
    currentBuildId,
    latestVersion: "",
    latestBuildId: "",
    source: null,
    desktopMode: null,
    desktopStaged: false,
    desktopState: "",
    androidStage: "",
    androidProgress: null,
    androidError: "",
  };
}

let currentState: AppUpdateState = buildInitialState();
const listeners = new Set<() => void>();

let swUpdater: (() => Promise<unknown>) | null = null;
let waitingRegistration: ServiceWorkerRegistration | null = null;
let dismissedKey: string | null = null;
let dismissedSwWorker: ServiceWorker | null = null;
let adoptNextVersionIntoDismiss = false;
let swUpdatedForKey: string | null = null;
let lastCheckedAt = 0;
let lastSwCheckedAt = 0;
type VersionCheckOutcome = "changed" | "current" | "unknown";
let inFlightCheck: Promise<VersionCheckOutcome> | null = null;
let silentlyActivatedWorkers = new WeakSet<ServiceWorker>();

let monitorRefs = 0;
let stopMonitorListeners: (() => void) | null = null;
let bootTimer: ReturnType<typeof setTimeout> | undefined;
let desktopFollowUpTimer: ReturnType<typeof setTimeout> | undefined;
let desktopFollowUpDone = false;
let pollTimer: ReturnType<typeof setInterval> | undefined;
let androidBootChecked = false;
let androidManifestVerifiedKey: string | null = null;
let androidTargetFingerprint = "";
const androidRunner = createAndroidUpdateRunner((patch) => updateState(patch));

function updateState(patch: Partial<AppUpdateState>): void {
  const next: AppUpdateState = { ...currentState, ...patch };
  if (
    next.available === currentState.available
    && next.dismissed === currentState.dismissed
    && next.currentVersion === currentState.currentVersion
    && next.currentBuildId === currentState.currentBuildId
    && next.latestVersion === currentState.latestVersion
    && next.latestBuildId === currentState.latestBuildId
    && next.source === currentState.source
    && next.desktopMode === currentState.desktopMode
    && next.desktopStaged === currentState.desktopStaged
    && next.desktopState === currentState.desktopState
    && next.androidStage === currentState.androidStage
    && next.androidProgress === currentState.androidProgress
    && next.androidError === currentState.androidError
  ) {
    return;
  }
  currentState = next;
  for (const listener of [...listeners]) listener();
}

export function getAppUpdateState(): AppUpdateState {
  return currentState;
}

export function subscribeAppUpdateState(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function registerServiceWorkerUpdater(updater: (() => Promise<unknown>) | null): void {
  swUpdater = updater;
}

export function reportServerVersion(info: { version?: string; buildId?: string }): boolean {
  const nextVersion = typeof info.version === "string" ? info.version.trim() : "";
  const nextBuildId = typeof info.buildId === "string" ? info.buildId.trim() : "";
  if (nextBuildId === "dev" || (!nextVersion && !nextBuildId)) return false;

  lastCheckedAt = Date.now();

  if (!currentState.currentBuildId && !currentState.currentVersion) {
    updateState({ currentVersion: nextVersion, currentBuildId: nextBuildId });
    return false;
  }

  const buildMismatch = Boolean(
    currentState.currentBuildId && nextBuildId && nextBuildId !== currentState.currentBuildId,
  );
  const versionMismatch = Boolean(
    currentState.currentVersion && nextVersion && nextVersion !== currentState.currentVersion,
  );
  if (!buildMismatch && !versionMismatch) return false;

  const updateKey = `${nextVersion}|${nextBuildId}`;
  if (adoptNextVersionIntoDismiss) {
    dismissedKey = updateKey;
    adoptNextVersionIntoDismiss = false;
  }

  if (swUpdatedForKey !== updateKey) {
    swUpdatedForKey = updateKey;
    lastSwCheckedAt = Date.now();
    void swUpdater?.().catch(() => undefined);
  }

  updateState({
    available: true,
    dismissed: dismissedKey === updateKey,
    latestVersion: nextVersion,
    latestBuildId: nextBuildId,
    source: "server",
    desktopMode: null,
    desktopStaged: false,
    desktopState: "",
    androidStage: "",
    androidProgress: null,
    androidError: "",
  });
  return true;
}

function normalizeDesktopMode(raw: unknown): DesktopUpdateMode {
  if (raw === "installer") return "installer";
  if (raw === "hot_update") return "hot_update";
  return null;
}

function scheduleDesktopFollowUp(delayMs: number): void {
  if (monitorRefs === 0 || desktopFollowUpTimer !== undefined) return;
  desktopFollowUpTimer = setTimeout(() => {
    desktopFollowUpTimer = undefined;
    if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
    void checkForAppUpdate({ force: true });
  }, delayMs);
}

export function reportDesktopUpdate(info: DesktopUpdatePayload | null | undefined): boolean {
  if (!info || info.managed === false) return false;
  const state = typeof info.state === "string" ? info.state.trim() : "";
  const latestVersion = typeof info.latestVersion === "string" ? info.latestVersion.trim().replace(/^v/i, "") : "";
  const mode = normalizeDesktopMode(info.mode) ?? "hot_update";
  const staged = Boolean(info.staged);

  if (state === "checking" || state === "downloading") {
    scheduleDesktopFollowUp(DESKTOP_DOWNLOADING_POLL_MS);
  } else if (state === "idle" && !info.available && !desktopFollowUpDone) {
    // Go desktop launcher runs its initial background check 10s after boot.
    desktopFollowUpDone = true;
    scheduleDesktopFollowUp(DESKTOP_FOLLOWUP_CHECK_MS);
  }

  // Never override an active server/sw/chunk reload prompt with desktop state.
  if (currentState.available && currentState.source && currentState.source !== "desktop" && currentState.source !== "android") {
    return false;
  }

  if (info.available && latestVersion && latestVersion !== currentState.currentVersion.replace(/^v/i, "")) {
    // Only surface once hot update is pre-downloaded (or requires launcher installer,
    // or failed pre-download and is ready for on-demand click).
    if (state === "downloading" && !staged && mode === "hot_update") {
      return false;
    }
    const updateKey = `desktop|${latestVersion}`;
    updateState({
      available: true,
      dismissed: dismissedKey === updateKey,
      latestVersion,
      latestBuildId: "",
      source: "desktop",
      desktopMode: mode,
      desktopStaged: staged,
      desktopState: state || "ready",
    });
    return true;
  }

  if (currentState.source === "desktop") {
    updateState({
      available: false,
      dismissed: false,
      latestVersion: "",
      latestBuildId: "",
      source: null,
      desktopMode: null,
      desktopStaged: false,
      desktopState: state,
    });
  }
  return false;
}

async function checkAndroidShellFromVersion(serverVersion: string, serverFingerprint: string): Promise<boolean> {
  androidBootChecked = true;
  // Never override an active web/sw/chunk/desktop update prompt.
  if (currentState.available && currentState.source && currentState.source !== "android") {
    return false;
  }
  const { needed, nextVersion, nextFingerprint } = isAndroidShellUpgradeNeeded(serverVersion, serverFingerprint);
  if (!needed) {
    if (currentState.source === "android") {
      updateState({
        available: false,
        dismissed: false,
        latestVersion: "",
        latestBuildId: "",
        source: null,
        androidStage: "",
        androidProgress: null,
        androidError: "",
      });
    }
    return false;
  }

  const verifyKey = `${nextVersion}|${nextFingerprint}`;
  if (androidManifestVerifiedKey !== verifyKey) {
    const manifest = await fetchAndroidManifest();
    if (!manifest.ok) return false;
    androidManifestVerifiedKey = verifyKey;
  }

  androidRunner.ensureSubscribed();
  androidTargetFingerprint = nextFingerprint;
  const dismissKey = `android|${nextVersion}|${nextFingerprint}`;
  updateState({
    available: true,
    dismissed: dismissedKey === dismissKey,
    latestVersion: nextVersion,
    latestBuildId: "",
    source: "android",
    desktopMode: null,
    desktopStaged: false,
    desktopState: "",
  });
  return true;
}

export async function checkAndroidAppUpdateManual(): Promise<AndroidManualCheckResult> {
  const hostInfo = getAndroidHostInfo();
  const currentVersion = (hostInfo?.appVersion || "").trim().replace(/^v/i, "");
  const currentFp = (hostInfo?.shellFingerprint || "").trim().toLowerCase();
  const canSelfUpdate = supportsAndroidSelfUpdate();

  const manifest = await fetchAndroidManifest();
  if (!manifest.ok) {
    return {
      status: "unavailable",
      currentVersion,
      latestVersion: "",
      supportsSelfUpdate: canSelfUpdate,
      message: manifest.message,
    };
  }

  const newer = Boolean(currentVersion && compareSemver(manifest.version, currentVersion) > 0);
  if (!newer) {
    return {
      status: "up_to_date",
      currentVersion,
      latestVersion: manifest.version,
      supportsSelfUpdate: canSelfUpdate,
      message: `当前 v${currentVersion || manifest.version} 已是最新 Android 客户端。`,
    };
  }

  if (currentFp && manifest.shellFingerprint && currentFp === manifest.shellFingerprint) {
    return {
      status: "shell_unchanged",
      currentVersion,
      latestVersion: manifest.version,
      supportsSelfUpdate: canSelfUpdate,
      downloadUrl: manifest.downloadUrl,
      message: `当前原生壳已是最新（界面和功能已自动同步至 v${manifest.version}），无需重装 APK。`,
    };
  }

  return {
    status: "update_available",
    currentVersion,
    latestVersion: manifest.version,
    supportsSelfUpdate: canSelfUpdate,
    downloadUrl: manifest.downloadUrl,
    message: canSelfUpdate
      ? `发现新版 Android 客户端 v${manifest.version}，可一键下载校验并安装。`
      : `发现新版 Android 客户端 v${manifest.version}，当前版本需先下载安装一次以启用应用内自动更新。`,
  };
}

export function triggerAndroidAppUpdate(): Promise<void> {
  return androidRunner.trigger();
}

function activateWaitingServiceWorkerSilently(registration?: ServiceWorkerRegistration | null): void {
  const reg = registration ?? waitingRegistration;
  if (!reg) return;
  if (waitingRegistration === reg) {
    waitingRegistration = null;
  }
  const waiting = reg.waiting ?? null;
  if (!waiting || silentlyActivatedWorkers.has(waiting)) return;
  silentlyActivatedWorkers.add(waiting);
  try {
    waiting.postMessage({ type: "SKIP_WAITING" });
  } catch {
    // Ignore errors if the waiting worker already transitioned.
  }
}

export function reportServiceWorkerUpdate(registration: ServiceWorkerRegistration): void {
  waitingRegistration = registration;
  const waiting = registration.waiting ?? null;
  if (waiting && dismissedSwWorker === waiting) return;

  if (currentState.available && currentState.dismissed && currentState.source === "server") {
    void checkForAppUpdate({ force: true });
    return;
  }

  // If a real server/chunk update is already surfaced, keep it as-is; the waiting
  // SW will be activated when the user confirms reload.
  if (currentState.available && currentState.source && currentState.source !== "sw" && currentState.source !== "desktop" && currentState.source !== "android") {
    if (!currentState.latestVersion) {
      void checkForAppUpdate({ force: true });
    }
    return;
  }

  // Verify against /api/version before surfacing a bare SW-only prompt:
  // after a deployment, a network-first navigation already loads the latest HTML
  // while the previous SW still controls the tab, causing the new SW to enter
  // `waiting` even though the page is already up to date.
  const canVerifyWithServer =
    typeof fetch === "function"
    && (typeof navigator === "undefined" || navigator.onLine !== false);

  if (!canVerifyWithServer) {
    updateState({
      available: true,
      dismissed: false,
      source: currentState.source ?? "sw",
    });
    return;
  }

  void runVersionCheck({ force: true }).then((outcome) => {
    if (waitingRegistration !== registration) return;
    if (outcome === "changed") return;
    if (outcome === "current") {
      activateWaitingServiceWorkerSilently(registration);
      return;
    }
    // Verification failed (offline / transient error / dev / no baseline):
    // fall back to surfacing the waiting SW so it isn't silently stuck.
    if (waiting && dismissedSwWorker === waiting) return;
    if (currentState.available && currentState.source && currentState.source !== "sw") return;
    updateState({
      available: true,
      dismissed: false,
      source: currentState.source ?? "sw",
    });
  });
}

export function reportStaleChunk(): void {
  dismissedKey = null;
  dismissedSwWorker = null;
  adoptNextVersionIntoDismiss = false;
  updateState({
    available: true,
    dismissed: false,
    source: currentState.source ?? "chunk",
  });
  void checkForAppUpdate({ force: true });
}

async function runVersionCheck(options?: { force?: boolean; checkSw?: boolean }): Promise<VersionCheckOutcome> {
  if (typeof fetch !== "function") return "unknown";
  if (typeof navigator !== "undefined" && navigator.onLine === false) return "unknown";

  const now = Date.now();
  const needsInitialAndroidCheck = supportsAndroidSelfUpdate() && !androidBootChecked;
  if (!options?.force && !needsInitialAndroidCheck && lastCheckedAt > 0 && now - lastCheckedAt < MIN_CHECK_INTERVAL_MS) {
    return "unknown";
  }

  if (options?.checkSw && swUpdater && (options.force || now - lastSwCheckedAt >= SW_CHECK_INTERVAL_MS)) {
    lastSwCheckedAt = now;
    void swUpdater().catch(() => undefined);
  }

  if (inFlightCheck) return inFlightCheck;

  inFlightCheck = (async (): Promise<VersionCheckOutcome> => {
    try {
      const response = await fetch("/api/version", {
        cache: "no-store",
        credentials: "same-origin",
        headers: { Accept: "application/json" },
      });
      lastCheckedAt = Date.now();
      if (!response.ok) return "unknown";
      const payload = (await response.json()) as {
        version?: unknown;
        buildId?: unknown;
        desktopUpdate?: DesktopUpdatePayload;
        androidShellFingerprint?: unknown;
      };
      const nextVersion = typeof payload?.version === "string" ? payload.version.trim() : "";
      const nextBuildId = typeof payload?.buildId === "string" ? payload.buildId.trim() : "";
      const nextAndroidShell = typeof payload?.androidShellFingerprint === "string"
        ? payload.androidShellFingerprint.trim()
        : "";
      const hadBaseline = Boolean(currentState.currentVersion || currentState.currentBuildId);
      const serverChanged = reportServerVersion({
        version: nextVersion,
        buildId: nextBuildId,
      });
      if (serverChanged) return "changed";
      const desktopChanged = reportDesktopUpdate(payload?.desktopUpdate);
      if (desktopChanged) return "changed";
      const androidChanged = await checkAndroidShellFromVersion(nextVersion, nextAndroidShell);
      if (androidChanged) return "changed";
      if (hadBaseline && nextBuildId !== "dev" && (nextVersion || nextBuildId)) {
        if (currentState.source === "sw") {
          updateState({
            available: false,
            dismissed: false,
            latestVersion: "",
            latestBuildId: "",
            source: null,
            desktopMode: null,
            desktopStaged: false,
            desktopState: "",
          });
          activateWaitingServiceWorkerSilently();
        }
        return "current";
      }
      return "unknown";
    } catch {
      return "unknown";
    } finally {
      inFlightCheck = null;
      adoptNextVersionIntoDismiss = false;
    }
  })();

  return inFlightCheck;
}

export async function checkForAppUpdate(options?: { force?: boolean; checkSw?: boolean }): Promise<boolean> {
  return (await runVersionCheck(options)) === "changed";
}

export function dismissAppUpdate(): void {
  if (currentState.source === "desktop" && currentState.latestVersion) {
    dismissedKey = `desktop|${currentState.latestVersion}`;
    updateState({ dismissed: true });
    return;
  }
  if (currentState.source === "android" && currentState.latestVersion) {
    dismissedKey = `android|${currentState.latestVersion}|${androidTargetFingerprint}`;
    updateState({ dismissed: true });
    return;
  }
  const hasServerIdentity = Boolean(currentState.latestVersion || currentState.latestBuildId);
  dismissedKey = hasServerIdentity
    ? `${currentState.latestVersion}|${currentState.latestBuildId}`
    : (currentState.source ?? "sw");
  dismissedSwWorker = waitingRegistration?.waiting ?? null;
  adoptNextVersionIntoDismiss = !hasServerIdentity && currentState.source === "sw" && inFlightCheck !== null;
  updateState({ dismissed: true });
}

async function safeFlush(flush: () => Promise<unknown>): Promise<void> {
  try {
    await flush();
  } catch {
    // Never block reload if flush fails.
  }
}

async function probeVersionMeta(): Promise<{
  version: string;
  desktopUpdate?: DesktopUpdatePayload;
} | null> {
  try {
    const response = await fetch("/api/version", {
      cache: "no-store",
      signal: AbortSignal.timeout(5000),
      credentials: "same-origin",
      headers: { Accept: "application/json" },
    });
    if (!response.ok) return null;
    const payload = (await response.json()) as {
      version?: unknown;
      desktopUpdate?: DesktopUpdatePayload;
    };
    return {
      version: typeof payload?.version === "string" ? payload.version.trim() : "",
      desktopUpdate: payload?.desktopUpdate,
    };
  } catch {
    return null;
  }
}

async function applyDesktopAppUpdate(): Promise<void> {
  const before = await probeVersionMeta();
  const mode = currentState.desktopMode;
  const response = await fetch("/api/admin/desktop-update/apply", {
    method: "POST",
    credentials: "same-origin",
    headers: { Accept: "application/json" },
  });
  if (!response.ok && response.status !== 409) {
    let message = `发起桌面端更新失败（HTTP ${response.status}）`;
    try {
      const errBody = (await response.json()) as { error?: unknown; message?: unknown };
      if (typeof errBody?.error === "string" && errBody.error.trim()) message = errBody.error.trim();
      else if (typeof errBody?.message === "string" && errBody.message.trim()) message = errBody.message.trim();
    } catch {
      // keep default message
    }
    throw new Error(message);
  }

  const timeoutMs = mode === "installer" ? DESKTOP_INSTALLER_RELOAD_TIMEOUT_MS : DESKTOP_HOT_RELOAD_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  const prevVersion = before?.version || currentState.currentVersion;

  while (Date.now() < deadline) {
    await new Promise<void>((resolve) => setTimeout(resolve, DESKTOP_RELOAD_POLL_MS));
    const probed = await probeVersionMeta();
    if (!probed) continue;
    if (probed.desktopUpdate?.state === "error") {
      throw new Error(probed.desktopUpdate.error || "桌面端更新失败，请查看运行日志");
    }
    if (prevVersion && probed.version && probed.version !== prevVersion) {
      window.location.reload();
      return;
    }
  }
  throw new Error("更新等待超时，请稍后刷新页面或查看托盘菜单状态。");
}

export async function applyAppUpdate(flush?: () => Promise<unknown>): Promise<void> {
  if (flush) {
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      safeFlush(flush),
      new Promise<void>((resolve) => {
        timeoutId = setTimeout(resolve, FLUSH_TIMEOUT_MS);
      }),
    ]).finally(() => {
      if (timeoutId !== undefined) clearTimeout(timeoutId);
    });
  }

  if (typeof window === "undefined") return;

  if (currentState.source === "desktop") {
    await applyDesktopAppUpdate();
    return;
  }

  if (currentState.source === "android") {
    await triggerAndroidAppUpdate();
    return;
  }

  const waiting = waitingRegistration?.waiting;
  if (waiting && typeof navigator !== "undefined" && "serviceWorker" in navigator) {
    let reloaded = false;
    let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
    const reloadOnce = () => {
      if (reloaded) return;
      reloaded = true;
      if (fallbackTimer !== undefined) clearTimeout(fallbackTimer);
      window.location.reload();
    };
    navigator.serviceWorker.addEventListener("controllerchange", reloadOnce, { once: true });
    fallbackTimer = setTimeout(reloadOnce, SW_RELOAD_FALLBACK_MS);
    try {
      waiting.postMessage({ type: "SKIP_WAITING" });
    } catch {
      reloadOnce();
    }
    return;
  }

  window.location.reload();
}

function stopMonitor(): void {
  stopMonitorListeners?.();
  stopMonitorListeners = null;
  if (bootTimer !== undefined) {
    clearTimeout(bootTimer);
    bootTimer = undefined;
  }
  if (desktopFollowUpTimer !== undefined) {
    clearTimeout(desktopFollowUpTimer);
    desktopFollowUpTimer = undefined;
  }
  if (pollTimer !== undefined) {
    clearInterval(pollTimer);
    pollTimer = undefined;
  }
}

export function startAppUpdateMonitor(): () => void {
  if (
    typeof window === "undefined"
    || typeof document === "undefined"
    || (import.meta as ImportMeta & { env?: { DEV?: boolean } }).env?.DEV
  ) {
    return () => {};
  }

  monitorRefs += 1;
  if (monitorRefs === 1) {
    const onVisibilityChange = () => {
      if (document.visibilityState !== "visible") return;
      if (currentState.available && !currentState.dismissed) return;
      void checkForAppUpdate({ checkSw: true });
    };
    const onOnline = () => {
      void checkForAppUpdate({ force: true, checkSw: true });
    };
    const onPreloadError = () => {
      reportStaleChunk();
    };

    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("online", onOnline);
    window.addEventListener("vite:preloadError", onPreloadError);

    stopMonitorListeners = () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("online", onOnline);
      window.removeEventListener("vite:preloadError", onPreloadError);
    };

    bootTimer = setTimeout(() => {
      bootTimer = undefined;
      if (document.visibilityState !== "visible") return;
      if (currentState.available && !currentState.dismissed) return;
      void checkForAppUpdate();
    }, BOOT_FALLBACK_CHECK_MS);

    pollTimer = setInterval(() => {
      if (document.visibilityState !== "visible") return;
      if (currentState.available && !currentState.dismissed) return;
      void checkForAppUpdate({ checkSw: true });
    }, POLL_INTERVAL_MS);
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    monitorRefs = Math.max(0, monitorRefs - 1);
    if (monitorRefs === 0) stopMonitor();
  };
}

export function __resetAppUpdateForTests(initial?: { version?: string; buildId?: string }): void {
  stopMonitor();
  monitorRefs = 0;
  listeners.clear();
  swUpdater = null;
  waitingRegistration = null;
  dismissedKey = null;
  dismissedSwWorker = null;
  adoptNextVersionIntoDismiss = false;
  swUpdatedForKey = null;
  lastCheckedAt = 0;
  lastSwCheckedAt = 0;
  inFlightCheck = null;
  silentlyActivatedWorkers = new WeakSet<ServiceWorker>();
  desktopFollowUpDone = false;
  androidBootChecked = false;
  androidManifestVerifiedKey = null;
  androidTargetFingerprint = "";
  androidRunner.reset();
  currentState = buildInitialState(initial);
}
