const CONTROL_OR_INVALID_ID = /[\s\u0000-\u001f\u007f/\\?#]/;
const ALLOWED_ACTIONS = new Set(["memo", "todo", "new"]);
const MAX_ID_LENGTH = 256;

export type DeepLinkScheme = "heinote" | "web+heinote";
export type DeepLinkAction = "memo" | "todo" | "new";

export interface DeepLinkTarget {
  pageId?: string;
  chatId?: string;
  action?: DeepLinkAction;
}

/** Validates and trims a single HeiNote page or chat identifier. */
export function sanitizeDeepLinkId(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_ID_LENGTH || CONTROL_OR_INVALID_ID.test(trimmed)) {
    return null;
  }
  return trimmed;
}

function decodeSegment(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

function buildPageRoute(pageId: string, chatId: string | null): string {
  const params = new URLSearchParams();
  params.set("page", pageId);
  if (chatId) params.set("chat", chatId);
  return `/?${params.toString()}`;
}

/**
 * Parses a `heinote://` or `web+heinote://` deep link into a canonical in-app
 * relative route (`/?page=...`, `/?action=...`, `/admin`, or `/`).
 * Returns `null` for unsupported schemes, commands, or invalid identifiers.
 */
export function parseDeepLinkToRoute(raw: string): string | null {
  if (typeof raw !== "string" || /[\u0000-\u001f\u007f]/.test(raw)) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }

  const protocol = url.protocol.toLowerCase();
  if (protocol !== "heinote:" && protocol !== "web+heinote:") {
    return null;
  }
  if (url.username || url.password || url.port || url.hash) {
    return null;
  }

  const host = url.hostname.toLowerCase();
  const rawHost = url.host;
  if (rawHost.includes(":")) {
    return null;
  }
  const segments = url.pathname.split("/").filter(Boolean);
  const command = host || (segments[0]?.toLowerCase() ?? "");
  const rest = host ? segments : segments.slice(1);

  const hasPageParam = url.searchParams.has("page");
  const hasChatParam = url.searchParams.has("chat");
  const hasActionParam = url.searchParams.has("action");

  let chatId: string | null = null;
  if (hasChatParam) {
    chatId = sanitizeDeepLinkId(url.searchParams.get("chat"));
    if (!chatId) return null;
  }

  if (command === "page") {
    if (rest.length !== 1 || hasPageParam || hasActionParam) return null;
    const decoded = decodeSegment(rest[0]);
    const pageId = sanitizeDeepLinkId(decoded);
    if (!pageId) return null;
    return buildPageRoute(pageId, chatId);
  }

  if (rest.length > 0) {
    return null;
  }

  if (command === "memos" || command === "memo") {
    if (hasPageParam || hasChatParam || hasActionParam) return null;
    return "/?action=memo";
  }

  if (command === "todos" || command === "todo") {
    if (hasPageParam || hasChatParam || hasActionParam) return null;
    return "/?action=todo";
  }

  if (command === "new") {
    if (hasPageParam || hasChatParam || hasActionParam) return null;
    return "/?action=new";
  }

  if (command === "admin") {
    if (hasPageParam || hasChatParam || hasActionParam) return null;
    return "/admin";
  }

  if (command !== "" && command !== "open") {
    return null;
  }

  if (hasPageParam && hasActionParam) {
    return null;
  }

  if (hasPageParam) {
    const pageId = sanitizeDeepLinkId(url.searchParams.get("page"));
    if (!pageId) return null;
    return buildPageRoute(pageId, chatId);
  }

  if (hasChatParam) {
    return null;
  }

  if (hasActionParam) {
    const action = (url.searchParams.get("action") ?? "").trim().toLowerCase();
    if (!ALLOWED_ACTIONS.has(action)) return null;
    return `/?action=${action}`;
  }

  return "/";
}

/**
 * Resolves an incoming relative route or same-origin URL (including PWA
 * `protocol_handlers` `/?protocol=...` payloads) into a safe in-app route.
 */
export function resolveIncomingAppRoute(rawUrlOrPath: string, currentOrigin?: string): string | null {
  if (typeof rawUrlOrPath !== "string" || /[\u0000-\u001f\u007f]/.test(rawUrlOrPath)) return null;
  const trimmed = rawUrlOrPath.trim();
  if (!trimmed) return null;

  let expectedOrigin: string | null = null;
  if (currentOrigin) {
    try {
      expectedOrigin = new URL(currentOrigin).origin;
    } catch {
      return null;
    }
  }

  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed);
  let url: URL;
  if (hasScheme) {
    try {
      url = new URL(trimmed);
    } catch {
      return null;
    }
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password) {
      return null;
    }
    if (expectedOrigin && url.origin !== expectedOrigin) {
      return null;
    }
  } else {
    if (!trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.startsWith("/\\")) {
      return null;
    }
    try {
      url = new URL(trimmed, expectedOrigin ?? "http://heinote.local");
    } catch {
      return null;
    }
    if (expectedOrigin && url.origin !== expectedOrigin) {
      return null;
    }
  }

  if (url.searchParams.has("protocol")) {
    const rawProtocol = url.searchParams.get("protocol") ?? "";
    return parseDeepLinkToRoute(rawProtocol) ?? "/";
  }

  const normalized = `${url.pathname}${url.search}${url.hash}`;
  if (!normalized.startsWith("/") || normalized.startsWith("//")) {
    return null;
  }
  return normalized;
}

/** Builds a canonical `heinote://` or `web+heinote://` deep link for a target. */
export function buildDeepLink(scheme: DeepLinkScheme, target: DeepLinkTarget = {}): string {
  const pageId = sanitizeDeepLinkId(target.pageId);
  if (pageId) {
    const params = new URLSearchParams();
    params.set("page", pageId);
    const chatId = sanitizeDeepLinkId(target.chatId);
    if (chatId) params.set("chat", chatId);
    return `${scheme}://open?${params.toString()}`;
  }
  if (target.action === "memo") return `${scheme}://memos`;
  if (target.action === "todo") return `${scheme}://todos`;
  if (target.action === "new") return `${scheme}://new`;
  return `${scheme}://open`;
}
