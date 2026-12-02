export type AppUpdateSource = "server" | "sw" | "chunk" | null;

export interface AppUpdateState {
  available: boolean;
  dismissed: boolean;
  currentVersion: string;
  currentBuildId: string;
  latestVersion: string;
  latestBuildId: string;
  source: AppUpdateSource;
}

const MIN_CHECK_INTERVAL_MS = 60_000;
const POLL_INTERVAL_MS = 5 * 60_000;
const SW_CHECK_INTERVAL_MS = 5 * 60_000;
const BOOT_FALLBACK_CHECK_MS = 5_000;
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
let inFlightCheck: Promise<boolean> | null = null;

let monitorRefs = 0;
let stopMonitorListeners: (() => void) | null = null;
let bootTimer: ReturnType<typeof setTimeout> | undefined;
let pollTimer: ReturnType<typeof setInterval> | undefined;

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
  });
  return true;
}

export function reportServiceWorkerUpdate(registration: ServiceWorkerRegistration): void {
  waitingRegistration = registration;
  const waiting = registration.waiting ?? null;
  if (waiting && dismissedSwWorker === waiting) return;

  if (currentState.available && currentState.dismissed && currentState.source === "server") {
    void checkForAppUpdate({ force: true });
    return;
  }

  updateState({
    available: true,
    dismissed: false,
    source: currentState.source ?? "sw",
  });

  if (!currentState.latestVersion) {
    void checkForAppUpdate({ force: true });
  }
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

export async function checkForAppUpdate(options?: { force?: boolean; checkSw?: boolean }): Promise<boolean> {
  if (typeof fetch !== "function") return false;
  if (typeof navigator !== "undefined" && navigator.onLine === false) return false;

  const now = Date.now();
  if (!options?.force && lastCheckedAt > 0 && now - lastCheckedAt < MIN_CHECK_INTERVAL_MS) {
    return false;
  }

  if (options?.checkSw && swUpdater && (options.force || now - lastSwCheckedAt >= SW_CHECK_INTERVAL_MS)) {
    lastSwCheckedAt = now;
    void swUpdater().catch(() => undefined);
  }

  if (inFlightCheck) return inFlightCheck;

  inFlightCheck = (async () => {
    try {
      const response = await fetch("/api/version", {
        cache: "no-store",
        credentials: "same-origin",
        headers: { Accept: "application/json" },
      });
      lastCheckedAt = Date.now();
      if (!response.ok) return false;
      const payload = (await response.json()) as { version?: unknown; buildId?: unknown };
      return reportServerVersion({
        version: typeof payload?.version === "string" ? payload.version : "",
        buildId: typeof payload?.buildId === "string" ? payload.buildId : "",
      });
    } catch {
      return false;
    } finally {
      inFlightCheck = null;
      adoptNextVersionIntoDismiss = false;
    }
  })();

  return inFlightCheck;
}

export function dismissAppUpdate(): void {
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
  currentState = buildInitialState(initial);
}
