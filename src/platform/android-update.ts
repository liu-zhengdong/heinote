import {
  getAndroidHostInfo,
  startAndroidAppUpdate,
  subscribeAndroidEvents,
  supportsAndroidSelfUpdate,
  type AndroidNativeEvent,
  type AndroidUpdateStage,
} from "./android-bridge";

export interface AndroidManualCheckResult {
  status: "up_to_date" | "shell_unchanged" | "update_available" | "unavailable";
  currentVersion: string;
  latestVersion: string;
  supportsSelfUpdate: boolean;
  downloadUrl?: string;
  message: string;
}

const SHA256_RE = /^[0-9a-f]{64}$/i;

export function compareSemver(aRaw: string, bRaw: string): number {
  const parse = (raw: string) => {
    const clean = raw.trim().replace(/^v/i, "");
    const [core, pre = ""] = clean.split("-", 2);
    const parts = core.split(".").map((n) => Number.parseInt(n, 10));
    if (parts.length < 3 || parts.some((n) => !Number.isFinite(n) || n < 0)) return null;
    return { major: parts[0], minor: parts[1], patch: parts[2], pre };
  };
  const a = parse(aRaw);
  const b = parse(bRaw);
  if (!a || !b) return 0;
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (a.pre === b.pre) return 0;
  if (!a.pre) return 1;
  if (!b.pre) return -1;
  return a.pre.localeCompare(b.pre, undefined, { numeric: true });
}

export async function fetchAndroidManifest(): Promise<
  | { ok: true; version: string; shellFingerprint: string; sha256: string; downloadUrl: string }
  | { ok: false; message: string }
> {
  if (typeof fetch !== "function") return { ok: false, message: "当前环境不支持网络检查" };
  try {
    const response = await fetch("/api/android/manifest", {
      cache: "no-store",
      credentials: "same-origin",
      headers: { Accept: "application/json" },
    });
    if (!response.ok) {
      let message = `检查更新失败（HTTP ${response.status}）`;
      try {
        const body = (await response.json()) as { error?: unknown; message?: unknown };
        if (typeof body.error === "string" && body.error.trim()) message = body.error.trim();
        else if (typeof body.message === "string" && body.message.trim()) message = body.message.trim();
      } catch {
        // keep default message
      }
      return { ok: false, message };
    }
    const payload = (await response.json()) as {
      version?: unknown;
      shellFingerprint?: unknown;
      sha256?: unknown;
      downloadUrl?: unknown;
    };
    const version = typeof payload.version === "string" ? payload.version.trim().replace(/^v/i, "") : "";
    const shellFingerprint = typeof payload.shellFingerprint === "string" ? payload.shellFingerprint.trim().toLowerCase() : "";
    const sha256 = typeof payload.sha256 === "string" ? payload.sha256.trim().toLowerCase() : "";
    const downloadUrl = typeof payload.downloadUrl === "string" && payload.downloadUrl.startsWith("/")
      ? payload.downloadUrl
      : "/api/android/download";
    if (!version || !SHA256_RE.test(sha256)) {
      return { ok: false, message: "服务端返回了无效的安装包校验清单" };
    }
    return { ok: true, version, shellFingerprint, sha256, downloadUrl };
  } catch {
    return { ok: false, message: "无法连接当前服务器检查更新" };
  }
}

export function isAndroidShellUpgradeNeeded(serverVersion: string, serverFingerprint: string): {
  needed: boolean;
  nextVersion: string;
  nextFingerprint: string;
} {
  const hostInfo = getAndroidHostInfo();
  const nextVersion = serverVersion.trim().replace(/^v/i, "");
  const nextFingerprint = serverFingerprint.trim().toLowerCase();
  if (!hostInfo || !supportsAndroidSelfUpdate()) {
    return { needed: false, nextVersion, nextFingerprint };
  }
  const appVer = (hostInfo.appVersion || "").trim().replace(/^v/i, "");
  const appFp = (hostInfo.shellFingerprint || "").trim().toLowerCase();
  return {
    needed: Boolean(appFp && nextFingerprint && appFp !== nextFingerprint && appVer && nextVersion && compareSemver(nextVersion, appVer) > 0),
    nextVersion,
    nextFingerprint,
  };
}

export function formatAndroidUpdateProgressLabel(stage: AndroidUpdateStage, progress: number | null): string {
  if (stage === "checking") return "检查中…";
  if (stage === "verifying") return "校验中…";
  if (stage === "permission_required") return "等待授权…";
  return progress !== null ? `下载中 ${progress}%` : "下载中…";
}

export function createAndroidUpdateRunner(onState: (patch: {
  androidStage: AndroidUpdateStage;
  androidProgress: number | null;
  androidError: string;
}) => void) {
  let unsub: (() => void) | null = null;
  let lastProgress: number | null = null;
  let pending: { promise: Promise<void>; resolve: () => void; reject: (err: Error) => void } | null = null;

  const ensureSubscribed = () => {
    if (unsub || !supportsAndroidSelfUpdate()) return;
    unsub = subscribeAndroidEvents((ev: AndroidNativeEvent) => {
      if (ev.type !== "app_update_state") return;
      const progress = typeof ev.progress === "number" && Number.isFinite(ev.progress)
        ? Math.max(0, Math.min(100, Math.round(ev.progress)))
        : lastProgress;
      const nextProgress = ev.stage === "checking" || ev.stage === "error" ? null : progress;
      lastProgress = nextProgress;
      const error = ev.stage === "error" ? (ev.error || "更新下载失败") : "";
      onState({ androidStage: ev.stage, androidProgress: nextProgress, androidError: error });
      if (!pending) return;
      if (ev.stage === "installing" || ev.stage === "permission_required") {
        const cur = pending;
        pending = null;
        cur.resolve();
      } else if (ev.stage === "error") {
        const cur = pending;
        pending = null;
        cur.reject(new Error(error));
      }
    });
  };

  const trigger = (): Promise<void> => {
    if (!supportsAndroidSelfUpdate()) {
      return Promise.reject(new Error("当前客户端版本不支持应用内自动更新，请先手动下载安装新版 APK。"));
    }
    ensureSubscribed();
    if (pending) {
      startAndroidAppUpdate();
      return pending.promise;
    }
    lastProgress = null;
    onState({ androidStage: "checking", androidProgress: null, androidError: "" });
    let resolveFn!: () => void;
    let rejectFn!: (err: Error) => void;
    const promise = new Promise<void>((resolve, reject) => {
      resolveFn = resolve;
      rejectFn = reject;
    });
    pending = { promise, resolve: resolveFn, reject: rejectFn };
    if (!startAndroidAppUpdate()) {
      pending = null;
      const err = new Error("无法调起 Android 原生更新器");
      onState({ androidStage: "error", androidProgress: null, androidError: err.message });
      return Promise.reject(err);
    }
    return promise;
  };

  const reset = () => {
    unsub?.();
    unsub = null;
    lastProgress = null;
    pending = null;
  };

  return { ensureSubscribed, trigger, reset };
}
