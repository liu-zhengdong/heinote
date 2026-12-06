export type ChatBadgeScope = "all" | "mentions" | "off";
export type SystemNotificationPermission = NotificationPermission | "unsupported";

export interface DesktopAlertState {
  badgeScope: ChatBadgeScope;
  systemNotificationsEnabled: boolean;
  notificationPermission: SystemNotificationPermission;
  supportsAppBadge: boolean;
}

export interface SystemNotificationOptions {
  title: string;
  body: string;
  icon?: string | null;
  tag?: string;
  url?: string;
  onClick?: () => void;
}

const BADGE_SCOPE_KEY = "heinote:chat-badge-scope";
const SYSTEM_NOTIFICATIONS_KEY = "heinote:chat-desktop-notifications";
const BASE_TITLE = "小黑笔记";
const BASE_FAVICON_URL = "/brand/heinote-icon-64.png";
const DEFAULT_NOTIFICATION_ICON = "/brand/heinote-icon-192.png";

interface SavedIconLink {
  el: HTMLLinkElement;
  href: string;
  type: string;
  sizes: string;
}

const listeners = new Set<() => void>();
let savedIconLinks: SavedIconLink[] | null = null;
let cachedBaseIcon: HTMLImageElement | null = null;
let cachedBaseIconPromise: Promise<HTMLImageElement | null> | null = null;
const badgedIconCache = new Map<string, string>();
let faviconSeq = 0;

function readStorage(key: string): string | null {
  if (typeof localStorage === "undefined") return null;
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(key, value);
  } catch {
    // Ignore quota or privacy-mode storage errors.
  }
}

function readBadgeScope(): ChatBadgeScope {
  const raw = readStorage(BADGE_SCOPE_KEY);
  if (raw === "all" || raw === "mentions" || raw === "off") return raw;
  return "all";
}

function readNotificationPermission(): SystemNotificationPermission {
  if (typeof Notification === "undefined") return "unsupported";
  return Notification.permission;
}

function detectAppBadgeSupport(): boolean {
  if (typeof navigator === "undefined") return false;
  return typeof (navigator as Navigator & { setAppBadge?: unknown }).setAppBadge === "function";
}

function readSystemNotificationsEnabled(permission: SystemNotificationPermission): boolean {
  if (permission !== "granted") return false;
  const raw = readStorage(SYSTEM_NOTIFICATIONS_KEY);
  if (raw === "0") return false;
  if (raw === "1") return true;
  // If browser permission is already granted and user has not explicitly opted out, enable by default.
  return true;
}

function computeState(): DesktopAlertState {
  const notificationPermission = readNotificationPermission();
  return {
    badgeScope: readBadgeScope(),
    systemNotificationsEnabled: readSystemNotificationsEnabled(notificationPermission),
    notificationPermission,
    supportsAppBadge: detectAppBadgeSupport(),
  };
}

let currentState: DesktopAlertState = computeState();

function updateState(next: DesktopAlertState): void {
  if (
    next.badgeScope === currentState.badgeScope
    && next.systemNotificationsEnabled === currentState.systemNotificationsEnabled
    && next.notificationPermission === currentState.notificationPermission
    && next.supportsAppBadge === currentState.supportsAppBadge
  ) {
    return;
  }
  currentState = next;
  for (const listener of listeners) listener();
}

export function getDesktopAlertState(): DesktopAlertState {
  return currentState;
}

export function subscribeDesktopAlertState(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function refreshNotificationPermission(): SystemNotificationPermission {
  const next = computeState();
  updateState(next);
  return next.notificationPermission;
}

export function setChatBadgeScope(scope: ChatBadgeScope): void {
  writeStorage(BADGE_SCOPE_KEY, scope);
  updateState({ ...currentState, badgeScope: scope });
}

export function setSystemNotificationsEnabled(enabled: boolean): void {
  writeStorage(SYSTEM_NOTIFICATIONS_KEY, enabled ? "1" : "0");
  const permission = readNotificationPermission();
  updateState({
    ...currentState,
    notificationPermission: permission,
    systemNotificationsEnabled: enabled && permission === "granted",
  });
}

export async function requestSystemNotificationPermission(): Promise<SystemNotificationPermission> {
  if (typeof Notification === "undefined") {
    refreshNotificationPermission();
    return "unsupported";
  }
  try {
    const permission = await Notification.requestPermission();
    if (permission === "granted") {
      writeStorage(SYSTEM_NOTIFICATIONS_KEY, "1");
    }
    updateState({
      ...currentState,
      notificationPermission: permission,
      systemNotificationsEnabled: permission === "granted",
    });
    return permission;
  } catch {
    return refreshNotificationPermission();
  }
}

export function resolveChatBadgeCount(
  summary: { totalUnread: number; totalMentions: number },
  scope: ChatBadgeScope,
): number {
  if (scope === "off") return 0;
  const raw = scope === "mentions" ? summary.totalMentions : summary.totalUnread;
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  return Math.floor(raw);
}

export function formatBadgeLabel(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return "";
  const whole = Math.floor(count);
  return whole > 99 ? "99+" : String(whole);
}

/** Update the OS-level PWA icon badge (macOS Dock, Windows Taskbar, iOS Home Screen). */
export function syncAppBadge(count: number): void {
  if (typeof navigator === "undefined") return;
  const nav = navigator as Navigator & {
    setAppBadge?: (contents?: number) => Promise<void>;
    clearAppBadge?: () => Promise<void>;
  };
  const whole = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
  try {
    if (whole > 0) {
      void nav.setAppBadge?.(whole)?.catch(() => undefined);
    } else if (typeof nav.clearAppBadge === "function") {
      void nav.clearAppBadge().catch(() => undefined);
    } else if (typeof nav.setAppBadge === "function") {
      void nav.setAppBadge(0).catch(() => undefined);
    }
  } catch {
    // Ignore browsers that reject Badging API outside standalone/secure contexts.
  }
}

/** Reflect unread count in the browser tab title, e.g. "(3) 小黑笔记". */
export function syncDocumentTitleBadge(count: number, baseTitle = BASE_TITLE): void {
  if (typeof document === "undefined") return;
  const label = formatBadgeLabel(count);
  document.title = label ? `(${label}) ${baseTitle}` : baseTitle;
}

function captureIconLinks(): SavedIconLink[] {
  if (typeof document === "undefined") return [];
  if (savedIconLinks && savedIconLinks.every((item) => item.el.isConnected)) {
    return savedIconLinks;
  }
  const nodes = Array.from(document.querySelectorAll<HTMLLinkElement>('link[rel="icon"]'));
  if (nodes.length === 0 && document.head) {
    const link = document.createElement("link");
    link.rel = "icon";
    link.type = "image/png";
    link.href = BASE_FAVICON_URL;
    document.head.appendChild(link);
    nodes.push(link);
  }
  savedIconLinks = nodes.map((el) => ({
    el,
    href: el.getAttribute("href") ?? BASE_FAVICON_URL,
    type: el.getAttribute("type") ?? "",
    sizes: el.getAttribute("sizes") ?? "",
  }));
  return savedIconLinks;
}

function restoreIconLinks(): void {
  if (!savedIconLinks) return;
  for (const item of savedIconLinks) {
    if (!item.el.isConnected) continue;
    item.el.setAttribute("href", item.href);
    if (item.type) item.el.setAttribute("type", item.type);
    else item.el.removeAttribute("type");
    if (item.sizes) item.el.setAttribute("sizes", item.sizes);
    else item.el.removeAttribute("sizes");
  }
}

function applyIconDataUrl(dataUrl: string): void {
  const links = captureIconLinks();
  for (const item of links) {
    item.el.setAttribute("href", dataUrl);
    item.el.setAttribute("type", "image/png");
    item.el.removeAttribute("sizes");
  }
}

function loadBaseFavicon(): Promise<HTMLImageElement | null> {
  if (cachedBaseIcon) return Promise.resolve(cachedBaseIcon);
  if (cachedBaseIconPromise) return cachedBaseIconPromise;
  if (typeof Image === "undefined") return Promise.resolve(null);
  cachedBaseIconPromise = new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      cachedBaseIcon = img;
      resolve(img);
    };
    img.onerror = () => {
      cachedBaseIconPromise = null;
      resolve(null);
    };
    img.src = BASE_FAVICON_URL;
  });
  return cachedBaseIconPromise;
}

function drawRoundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
): void {
  const r = Math.min(radius, width / 2, height / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + width, y, x + width, y + height, r);
  ctx.arcTo(x + width, y + height, x, y + height, r);
  ctx.arcTo(x, y + height, x, y, r);
  ctx.arcTo(x, y, x + width, y, r);
  ctx.closePath();
}

function renderBadgedFaviconDataUrl(label: string, baseIcon: HTMLImageElement | null): string | null {
  const cached = badgedIconCache.get(label);
  if (cached) return cached;
  if (typeof document === "undefined") return null;

  const canvas = document.createElement("canvas");
  canvas.width = 64;
  canvas.height = 64;
  const ctx = canvas.getContext?.("2d");
  if (!ctx) return null;

  if (baseIcon) {
    ctx.drawImage(baseIcon, 0, 0, 64, 64);
  } else {
    drawRoundedRectPath(ctx, 2, 2, 60, 60, 14);
    ctx.fillStyle = "#191919";
    ctx.fill();
  }

  // Draw a high-contrast red circle/pill with crisp white digits for 16x16 browser tab legibility.
  const isSingle = label.length === 1;
  const isDouble = label.length === 2;
  const badgeHeight = isSingle ? 38 : isDouble ? 36 : 34;
  const badgeWidth = isSingle ? 38 : isDouble ? 48 : 54;
  const x = 62 - badgeWidth;
  const y = 2;
  const radius = badgeHeight / 2;

  drawRoundedRectPath(ctx, x, y, badgeWidth, badgeHeight, radius);
  ctx.fillStyle = "#e53935";
  ctx.fill();
  ctx.lineWidth = 3;
  ctx.strokeStyle = "#ffffff";
  ctx.stroke();

  ctx.fillStyle = "#ffffff";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.font = `700 ${isSingle ? 25 : isDouble ? 22 : 18}px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
  ctx.fillText(label, x + badgeWidth / 2, y + badgeHeight / 2 + 1);

  try {
    const dataUrl = canvas.toDataURL("image/png");
    if (dataUrl) badgedIconCache.set(label, dataUrl);
    return dataUrl || null;
  } catch {
    return null;
  }
}

/** Draw a red circle + white number badge onto the browser tab favicon. */
export function syncFaviconBadge(count: number): void {
  if (typeof document === "undefined") return;
  const seq = ++faviconSeq;
  const label = formatBadgeLabel(count);
  if (!label) {
    restoreIconLinks();
    return;
  }

  const cached = badgedIconCache.get(label);
  if (cached) {
    applyIconDataUrl(cached);
    return;
  }

  void loadBaseFavicon().then((img) => {
    if (seq !== faviconSeq) return;
    const dataUrl = renderBadgedFaviconDataUrl(label, img);
    if (dataUrl) applyIconDataUrl(dataUrl);
  });
}

/** Synchronize PWA app icon badge, browser tab title, and tab favicon with the unread count. */
export function syncUnreadIndicators(count: number): void {
  syncAppBadge(count);
  syncDocumentTitleBadge(count);
  syncFaviconBadge(count);
}

/** Returns true when the tab/PWA window is hidden or does not currently have OS focus. */
export function isWindowInBackground(): boolean {
  if (typeof document === "undefined") return false;
  if (document.hidden) return true;
  if (typeof document.hasFocus === "function") return !document.hasFocus();
  return false;
}

/** Display an OS-level desktop notification (falling back to Service Worker on mobile browsers). */
export function showSystemNotification(options: SystemNotificationOptions): Notification | null {
  if (typeof Notification === "undefined" || Notification.permission !== "granted") return null;
  const icon = options.icon || DEFAULT_NOTIFICATION_ICON;
  const payload: NotificationOptions = {
    body: options.body,
    icon,
    badge: BASE_FAVICON_URL,
    tag: options.tag,
    data: options.url ? { url: options.url } : undefined,
  };

  try {
    const notification = new Notification(options.title, payload);
    notification.onclick = () => {
      if (typeof window !== "undefined") window.focus?.();
      notification.close();
      options.onClick?.();
    };
    return notification;
  } catch {
    // Some mobile browsers (e.g. Android Chrome) disallow direct `new Notification()` and require SW.
    if (typeof navigator !== "undefined" && "serviceWorker" in navigator) {
      void navigator.serviceWorker.getRegistration?.().then((registration) => {
        if (!registration || typeof registration.showNotification !== "function") return;
        return registration.showNotification(options.title, payload);
      }).catch(() => undefined);
    }
    return null;
  }
}

export function __resetDesktopAlertsForTests(): void {
  listeners.clear();
  savedIconLinks = null;
  cachedBaseIcon = null;
  cachedBaseIconPromise = null;
  badgedIconCache.clear();
  faviconSeq = 0;
  currentState = computeState();
}
