import type { ChangelogCategory, ChangelogRelease } from "./changelog-content.ts";
import { fail } from "./store.ts";

export type DesktopUpdateMode = "hot_update" | "installer";
export type DesktopUpdateLifecycle =
  | "idle"
  | "checking"
  | "downloading"
  | "ready"
  | "installer_required"
  | "applying"
  | "error";

export interface DesktopUpdateStatus {
  managed: boolean;
  currentVersion: string;
  launcherVersion: string;
  state: DesktopUpdateLifecycle;
  available: boolean;
  latestVersion?: string;
  mode?: DesktopUpdateMode;
  staged: boolean;
  error?: string;
}

export interface DesktopUpdateBridge {
  readonly enabled: boolean;
  getStatus(): Promise<DesktopUpdateStatus | null>;
  getStagedChangelog(): Promise<ChangelogRelease[] | null>;
  triggerCheck(): Promise<DesktopUpdateStatus>;
  triggerApply(): Promise<{ status: DesktopUpdateStatus; httpStatus: number }>;
}

const VALID_CATEGORIES = new Set<ChangelogCategory>(["feature", "improvement", "fix"]);

function normalizeControlBase(raw: string | undefined): string {
  const trimmed = String(raw ?? "").trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:") return "";
    if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost" && parsed.hostname !== "[::1]") {
      return "";
    }
    return parsed.origin;
  } catch {
    return "";
  }
}

function sanitizeReleases(raw: unknown): ChangelogRelease[] | null {
  const list = Array.isArray(raw)
    ? raw
    : (raw && typeof raw === "object" && Array.isArray((raw as { releases?: unknown }).releases))
      ? (raw as { releases: unknown[] }).releases
      : null;
  if (!list) return null;
  const out: ChangelogRelease[] = [];
  for (const entry of list) {
    if (!entry || typeof entry !== "object") continue;
    const obj = entry as { version?: unknown; date?: unknown; items?: unknown };
    const version = typeof obj.version === "string" ? obj.version.trim().replace(/^v/i, "") : "";
    if (!version || !Array.isArray(obj.items)) continue;
    const items = obj.items
      .filter((item): item is { category: ChangelogCategory; text: string } => {
        if (!item || typeof item !== "object") return false;
        const candidate = item as { category?: unknown; text?: unknown };
        return typeof candidate.category === "string"
          && VALID_CATEGORIES.has(candidate.category as ChangelogCategory)
          && typeof candidate.text === "string"
          && candidate.text.trim().length > 0;
      })
      .map((item) => ({ category: item.category, text: item.text.trim() }));
    out.push({
      version,
      date: typeof obj.date === "string" ? obj.date.trim() : "",
      items,
    });
  }
  return out;
}

export function createDesktopUpdateBridge(options: {
  controlUrl?: string;
  secret?: string;
}): DesktopUpdateBridge {
  const base = normalizeControlBase(options.controlUrl);
  const secret = String(options.secret ?? "").trim();
  const enabled = Boolean(base && secret.length >= 16);

  const requestControl = async (path: string, method: "GET" | "POST", timeoutMs: number): Promise<globalThis.Response> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(`${base}${path}`, {
        method,
        headers: {
          "X-Desktop-Secret": secret,
          Accept: "application/json",
        },
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  };

  if (!enabled) {
    return {
      enabled: false,
      getStatus: async () => null,
      getStagedChangelog: async () => null,
      triggerCheck: async () => fail(409, "当前运行环境不是受桌面启动器托管的实例。", "desktop_update_unavailable"),
      triggerApply: async () => fail(409, "当前运行环境不是受桌面启动器托管的实例。", "desktop_update_unavailable"),
    };
  }

  return {
    enabled: true,
    async getStatus(): Promise<DesktopUpdateStatus | null> {
      try {
        const res = await requestControl("/desktop/update/status", "GET", 1500);
        if (!res.ok) return null;
        return (await res.json()) as DesktopUpdateStatus;
      } catch {
        return null;
      }
    },
    async getStagedChangelog(): Promise<ChangelogRelease[] | null> {
      try {
        const res = await requestControl("/desktop/update/changelog", "GET", 1500);
        if (res.status !== 200) return null;
        return sanitizeReleases(await res.json());
      } catch {
        return null;
      }
    },
    async triggerCheck(): Promise<DesktopUpdateStatus> {
      try {
        const res = await requestControl("/desktop/update/check", "POST", 5000);
        if (!res.ok) {
          fail(502, `桌面启动器返回 HTTP ${res.status}。`, "desktop_control_error");
        }
        return (await res.json()) as DesktopUpdateStatus;
      } catch (error) {
        if (error && typeof error === "object" && "status" in error) throw error;
        fail(503, "无法连接桌面启动器控制服务，请稍后重试。", "desktop_control_unreachable");
      }
    },
    async triggerApply(): Promise<{ status: DesktopUpdateStatus; httpStatus: number }> {
      try {
        const res = await requestControl("/desktop/update/apply", "POST", 5000);
        if (res.status === 409) {
          const payload = (await res.json().catch(() => null)) as DesktopUpdateStatus | null;
          return {
            status: payload ?? {
              managed: true,
              currentVersion: "",
              launcherVersion: "",
              state: "applying",
              available: true,
              staged: false,
            },
            httpStatus: 409,
          };
        }
        if (!res.ok) {
          fail(502, `桌面启动器返回 HTTP ${res.status}。`, "desktop_control_error");
        }
        return {
          status: (await res.json()) as DesktopUpdateStatus,
          httpStatus: res.status,
        };
      } catch (error) {
        if (error && typeof error === "object" && "status" in error) throw error;
        fail(503, "无法连接桌面启动器控制服务，请稍后重试。", "desktop_control_unreachable");
      }
    },
  };
}
