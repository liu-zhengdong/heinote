export type ShareOriginSource = "public_url" | "request" | "lan" | "loopback_only";

export interface ShareOriginInfo {
  shareOrigin: string | null;
  shareOriginSource?: ShareOriginSource;
  lanOrigins?: string[];
}

let currentShareOriginInfo: ShareOriginInfo | null = null;
const shareOriginListeners = new Set<() => void>();

function sameShareOriginInfo(a: ShareOriginInfo | null, b: ShareOriginInfo | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.shareOrigin !== b.shareOrigin || a.shareOriginSource !== b.shareOriginSource) return false;
  const la = a.lanOrigins ?? [];
  const lb = b.lanOrigins ?? [];
  return la.length === lb.length && la.every((v, i) => v === lb[i]);
}

function notifyShareOriginListeners(): void {
  for (const listener of [...shareOriginListeners]) listener();
}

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

/** Records the shareable origin resolved by the server (`/api/session` or collab handshake). */
export function setShareOriginInfo(info?: Partial<ShareOriginInfo> | null): void {
  if (!info) {
    if (currentShareOriginInfo !== null) {
      currentShareOriginInfo = null;
      notifyShareOriginListeners();
    }
    return;
  }
  const hasOriginField = "shareOrigin" in info || "shareOriginSource" in info || "lanOrigins" in info;
  if (!hasOriginField) return;
  const next: ShareOriginInfo = {
    shareOrigin: trimOrigin(info.shareOrigin),
    shareOriginSource: info.shareOriginSource,
    lanOrigins: Array.isArray(info.lanOrigins)
      ? info.lanOrigins.map((item) => trimOrigin(item)).filter((item): item is string => Boolean(item))
      : [],
  };
  if (sameShareOriginInfo(currentShareOriginInfo, next)) return;
  currentShareOriginInfo = next;
  notifyShareOriginListeners();
}

export function getShareOriginInfo(): ShareOriginInfo | null {
  return currentShareOriginInfo;
}

export function subscribeShareOriginInfo(listener: () => void): () => void {
  shareOriginListeners.add(listener);
  return () => {
    shareOriginListeners.delete(listener);
  };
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
