export type ShareOriginSource = "public_url" | "request" | "lan" | "loopback_only";

export interface ShareOriginInfo {
  shareOrigin: string | null;
  shareOriginSource?: ShareOriginSource;
  lanOrigins?: string[];
}

let currentShareOriginInfo: ShareOriginInfo | null = null;

function trimOrigin(raw: string | null | undefined): string | null {
  const value = (raw ?? "").trim();
  if (!value) return null;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export function isLoopbackOrigin(origin: string | null | undefined): boolean {
  const normalized = trimOrigin(origin);
  if (!normalized) return true;
  try {
    const host = new URL(normalized).hostname.toLowerCase();
    return host === "localhost"
      || host.endsWith(".localhost")
      || host === "::1"
      || host === "[::1]"
      || host === "0.0.0.0"
      || /^127(?:\.\d{1,3}){3}$/.test(host);
  } catch {
    return true;
  }
}

/** Records the shareable origin resolved by the server (`/api/session`). */
export function setShareOriginInfo(info?: Partial<ShareOriginInfo> | null): void {
  if (!info) {
    currentShareOriginInfo = null;
    return;
  }
  const hasOriginField = "shareOrigin" in info || "shareOriginSource" in info || "lanOrigins" in info;
  if (!hasOriginField) return;
  currentShareOriginInfo = {
    shareOrigin: trimOrigin(info.shareOrigin),
    shareOriginSource: info.shareOriginSource,
    lanOrigins: Array.isArray(info.lanOrigins)
      ? info.lanOrigins.map((item) => trimOrigin(item)).filter((item): item is string => Boolean(item))
      : [],
  };
}

export function getShareOriginInfo(): ShareOriginInfo | null {
  return currentShareOriginInfo;
}

/**
 * Returns the origin to use for shareable links so users opening the app on
 * `127.0.0.1` / `localhost` share reachable LAN / PUBLIC_URL addresses instead.
 */
export function resolveShareOrigin(fallbackOrigin?: string): string {
  const browserOrigin = fallbackOrigin ?? (typeof window !== "undefined" ? window.location.origin : "");
  const serverOrigin = currentShareOriginInfo?.shareOrigin;
  if (serverOrigin) return serverOrigin;
  return browserOrigin;
}

/** True when no reachable LAN/public origin exists and links will only work on this machine. */
export function isLoopbackOnlyShareOrigin(fallbackOrigin?: string): boolean {
  const resolved = resolveShareOrigin(fallbackOrigin);
  return currentShareOriginInfo?.shareOriginSource === "loopback_only" || isLoopbackOrigin(resolved);
}

/** Resolves a relative or absolute share path against the shareable origin. */
export function buildShareUrl(pathOrUrl: string, fallbackOrigin?: string): string {
  const origin = resolveShareOrigin(fallbackOrigin);
  if (!origin) return pathOrUrl;
  try {
    const target = new URL(pathOrUrl, origin);
    if (isLoopbackOrigin(target.origin) && !isLoopbackOrigin(origin)) {
      return `${origin}${target.pathname}${target.search}${target.hash}`;
    }
    return target.href;
  } catch {
    return pathOrUrl;
  }
}
