import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  __resetDesktopAlertsForTests,
  formatBadgeLabel,
  getDesktopAlertState,
  isWindowInBackground,
  refreshNotificationPermission,
  requestSystemNotificationPermission,
  resolveChatBadgeCount,
  setChatBadgeScope,
  setSystemNotificationsEnabled,
  showSystemNotification,
  subscribeDesktopAlertState,
  syncAppBadge,
  syncDocumentTitleBadge,
  syncFaviconBadge,
  syncUnreadIndicators,
} from "./desktop-alerts";

describe("platform/desktop-alerts", () => {
  const storage = new Map<string, string>();
  let mockPermission: NotificationPermission = "default";
  let requestPermissionMock = vi.fn<() => Promise<NotificationPermission>>();
  let notificationCtorSpy = vi.fn<(title: string, options: NotificationOptions | undefined, instance: unknown) => void>();
  let setAppBadgeMock = vi.fn<(contents?: number) => Promise<void>>();
  let clearAppBadgeMock = vi.fn<() => Promise<void>>();

  beforeEach(() => {
    storage.clear();
    mockPermission = "default";
    requestPermissionMock = vi.fn<() => Promise<NotificationPermission>>(async () => {
      mockPermission = "granted";
      return mockPermission;
    });
    notificationCtorSpy = vi.fn<(title: string, options: NotificationOptions | undefined, instance: unknown) => void>();
    setAppBadgeMock = vi.fn<(contents?: number) => Promise<void>>(async () => undefined);
    clearAppBadgeMock = vi.fn<() => Promise<void>>(async () => undefined);

    vi.stubGlobal("localStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => { storage.set(key, value); },
      removeItem: (key: string) => { storage.delete(key); },
      key: (index: number) => Array.from(storage.keys())[index] ?? null,
      get length() { return storage.size; },
    });

    class FakeNotification {
      static get permission(): NotificationPermission {
        return mockPermission;
      }
      static requestPermission = () => requestPermissionMock();
      title: string;
      options: NotificationOptions | undefined;
      onclick: (() => void) | null = null;
      close = vi.fn();
      constructor(title: string, options?: NotificationOptions) {
        this.title = title;
        this.options = options;
        notificationCtorSpy(title, options, this);
      }
    }

    vi.stubGlobal("Notification", FakeNotification);
    vi.stubGlobal("navigator", {
      setAppBadge: setAppBadgeMock,
      clearAppBadge: clearAppBadgeMock,
    });
    vi.stubGlobal("window", {
      focus: vi.fn(),
    });
    vi.stubGlobal("document", {
      title: "小黑笔记",
      hidden: false,
      hasFocus: () => true,
      querySelectorAll: () => [],
      head: null,
      createElement: () => ({}),
    });

    __resetDesktopAlertsForTests();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("formats badge labels across boundary and invalid values", () => {
    expect(formatBadgeLabel(-3)).toBe("");
    expect(formatBadgeLabel(0)).toBe("");
    expect(formatBadgeLabel(Number.NaN)).toBe("");
    expect(formatBadgeLabel(Number.POSITIVE_INFINITY)).toBe("");
    expect(formatBadgeLabel(1)).toBe("1");
    expect(formatBadgeLabel(9.8)).toBe("9");
    expect(formatBadgeLabel(99)).toBe("99");
    expect(formatBadgeLabel(100)).toBe("99+");
    expect(formatBadgeLabel(420)).toBe("99+");
  });

  it("resolves badge counts according to selected badge scope", () => {
    const summary = { totalUnread: 7, totalMentions: 2 };
    expect(resolveChatBadgeCount(summary, "all")).toBe(7);
    expect(resolveChatBadgeCount(summary, "mentions")).toBe(2);
    expect(resolveChatBadgeCount(summary, "off")).toBe(0);
    expect(resolveChatBadgeCount({ totalUnread: -1, totalMentions: Number.NaN }, "all")).toBe(0);
    expect(resolveChatBadgeCount({ totalUnread: 5, totalMentions: -2 }, "mentions")).toBe(0);
  });

  it("persists badge scope and notifies subscribers", () => {
    const listener = vi.fn();
    const stop = subscribeDesktopAlertState(listener);

    expect(getDesktopAlertState().badgeScope).toBe("all");
    setChatBadgeScope("mentions");
    expect(getDesktopAlertState().badgeScope).toBe("mentions");
    expect(storage.get("heinote:chat-badge-scope")).toBe("mentions");
    expect(listener).toHaveBeenCalledTimes(1);

    setChatBadgeScope("mentions");
    expect(listener).toHaveBeenCalledTimes(1);
    stop();
  });

  it("syncs PWA app badge via setAppBadge and clearAppBadge (with fallback)", () => {
    syncAppBadge(4);
    expect(setAppBadgeMock).toHaveBeenCalledWith(4);

    syncAppBadge(0);
    expect(clearAppBadgeMock).toHaveBeenCalledTimes(1);

    vi.stubGlobal("navigator", { setAppBadge: setAppBadgeMock });
    syncAppBadge(0);
    expect(setAppBadgeMock).toHaveBeenLastCalledWith(0);
  });

  it("updates and restores document.title with unread count", () => {
    syncDocumentTitleBadge(3);
    expect(document.title).toBe("(3) 小黑笔记");

    syncDocumentTitleBadge(120);
    expect(document.title).toBe("(99+) 小黑笔记");

    syncDocumentTitleBadge(0);
    expect(document.title).toBe("小黑笔记");
  });

  it("renders a badged favicon and restores original icon links when cleared", async () => {
    const attrs = new Map<string, string>([
      ["href", "/brand/favicon.ico"],
      ["sizes", "any"],
    ]);
    const fakeLink = {
      isConnected: true,
      getAttribute: (name: string) => attrs.get(name) ?? null,
      setAttribute: (name: string, value: string) => { attrs.set(name, value); },
      removeAttribute: (name: string) => { attrs.delete(name); },
    };
    const drawImage = vi.fn();
    const fillText = vi.fn();
    const fakeCtx = {
      drawImage,
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      arcTo: vi.fn(),
      closePath: vi.fn(),
      fill: vi.fn(),
      stroke: vi.fn(),
      fillText,
      fillStyle: "",
      strokeStyle: "",
      lineWidth: 0,
      textAlign: "",
      textBaseline: "",
      font: "",
    };

    vi.stubGlobal("Image", class FakeImage {
      crossOrigin = "";
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_value: string) {
        queueMicrotask(() => this.onload?.());
      }
    });
    vi.stubGlobal("document", {
      title: "小黑笔记",
      hidden: false,
      hasFocus: () => true,
      querySelectorAll: () => [fakeLink],
      createElement: (tag: string) => {
        if (tag === "canvas") {
          return {
            width: 0,
            height: 0,
            getContext: () => fakeCtx,
            toDataURL: () => "data:image/png;base64,BADGE_ICON",
          };
        }
        return {};
      },
    });
    __resetDesktopAlertsForTests();

    syncFaviconBadge(5);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(attrs.get("href")).toBe("data:image/png;base64,BADGE_ICON");
    expect(attrs.get("type")).toBe("image/png");
    expect(attrs.has("sizes")).toBe(false);
    expect(drawImage).toHaveBeenCalledTimes(1);
    expect(fillText).toHaveBeenCalledWith("5", expect.any(Number), expect.any(Number));

    syncFaviconBadge(0);
    expect(attrs.get("href")).toBe("/brand/favicon.ico");
    expect(attrs.get("sizes")).toBe("any");
    expect(attrs.has("type")).toBe(false);
  });

  it("cancels stale async favicon render if unread count drops to zero before icon loads", async () => {
    const attrs = new Map<string, string>([["href", "/brand/favicon.ico"]]);
    const fakeLink = {
      isConnected: true,
      getAttribute: (name: string) => attrs.get(name) ?? null,
      setAttribute: (name: string, value: string) => { attrs.set(name, value); },
      removeAttribute: (name: string) => { attrs.delete(name); },
    };
    const pendingLoads: Array<() => void> = [];
    vi.stubGlobal("Image", class DelayedImage {
      crossOrigin = "";
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_value: string) {
        pendingLoads.push(() => this.onload?.());
      }
    });
    vi.stubGlobal("document", {
      title: "小黑笔记",
      hidden: false,
      hasFocus: () => true,
      querySelectorAll: () => [fakeLink],
      createElement: () => ({
        width: 0,
        height: 0,
        getContext: () => ({
          drawImage: vi.fn(),
          beginPath: vi.fn(),
          moveTo: vi.fn(),
          arcTo: vi.fn(),
          closePath: vi.fn(),
          fill: vi.fn(),
          stroke: vi.fn(),
          fillText: vi.fn(),
        }),
        toDataURL: () => "data:image/png;base64,STALE",
      }),
    });
    __resetDesktopAlertsForTests();

    syncFaviconBadge(2);
    syncFaviconBadge(0);
    for (const run of pendingLoads) run();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(attrs.get("href")).toBe("/brand/favicon.ico");
  });

  it("handles notification permission requests, toggles, and refreshes", async () => {
    expect(getDesktopAlertState().notificationPermission).toBe("default");
    expect(getDesktopAlertState().systemNotificationsEnabled).toBe(false);

    const permission = await requestSystemNotificationPermission();
    expect(permission).toBe("granted");
    expect(getDesktopAlertState().systemNotificationsEnabled).toBe(true);

    setSystemNotificationsEnabled(false);
    expect(getDesktopAlertState().systemNotificationsEnabled).toBe(false);
    expect(storage.get("heinote:chat-desktop-notifications")).toBe("0");

    mockPermission = "denied";
    expect(refreshNotificationPermission()).toBe("denied");
    expect(getDesktopAlertState().systemNotificationsEnabled).toBe(false);
  });

  it("shows system notifications with click handler and falls back to SW when constructor throws", async () => {
    mockPermission = "granted";
    refreshNotificationPermission();

    const onClick = vi.fn();
    const created = showSystemNotification({
      title: "张三 提到了你",
      body: "快来看这份文档",
      icon: "/api/avatars/u1",
      tag: "heinote-chat-m1",
      url: "/?page=p1&chat=m1",
      onClick,
    });
    expect(created).not.toBeNull();
    expect(notificationCtorSpy).toHaveBeenCalledWith(
      "张三 提到了你",
      expect.objectContaining({
        body: "快来看这份文档",
        icon: "/api/avatars/u1",
        tag: "heinote-chat-m1",
      }),
      created,
    );

    created?.onclick?.(new Event("click"));
    expect(window.focus).toHaveBeenCalledTimes(1);
    expect(onClick).toHaveBeenCalledTimes(1);

    // Simulate Android Chrome disallowing direct `new Notification()`
    const showNotification = vi.fn(async () => undefined);
    vi.stubGlobal("Notification", class ThrowingNotification {
      static permission: NotificationPermission = "granted";
      constructor() {
        throw new TypeError("Illegal constructor");
      }
    });
    vi.stubGlobal("navigator", {
      serviceWorker: {
        getRegistration: async () => ({ showNotification }),
      },
    });
    const fallback = showSystemNotification({
      title: "李四 回复了你",
      body: "收到",
      url: "/?page=p2&chat=m2",
    });
    expect(fallback).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(showNotification).toHaveBeenCalledWith(
      "李四 回复了你",
      expect.objectContaining({
        body: "收到",
        data: { url: "/?page=p2&chat=m2" },
      }),
    );
  });

  it("detects background window state via hidden and hasFocus", () => {
    expect(isWindowInBackground()).toBe(false);

    vi.stubGlobal("document", { hidden: false, hasFocus: () => false, title: "小黑笔记", querySelectorAll: () => [] });
    expect(isWindowInBackground()).toBe(true);

    vi.stubGlobal("document", { hidden: true, hasFocus: () => true, title: "小黑笔记", querySelectorAll: () => [] });
    expect(isWindowInBackground()).toBe(true);
  });

  it("syncUnreadIndicators updates app badge and title together", () => {
    syncUnreadIndicators(6);
    expect(setAppBadgeMock).toHaveBeenCalledWith(6);
    expect(document.title).toBe("(6) 小黑笔记");

    syncUnreadIndicators(0);
    expect(clearAppBadgeMock).toHaveBeenCalledTimes(1);
    expect(document.title).toBe("小黑笔记");
  });
});
