import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "./http";
import {
  __resetPwaForTests,
  clearCachedSpaces,
  clearOfflineSession,
  consumePendingShare,
  formatSharedText,
  getPwaState,
  initPwaInstallListeners,
  isNetworkError,
  readCachedSpaces,
  readOfflineSession,
  registerPwaServiceWorker,
  syncThemeColor,
  THEME_COLORS,
  triggerPwaInstall,
  writeCachedSpaces,
  writeOfflineSession,
} from "./pwa";

describe("platform/pwa", () => {
  const storage = new Map<string, string>();
  const windowListeners = new Map<string, Array<(event: Event) => void>>();

  beforeEach(() => {
    storage.clear();
    windowListeners.clear();
    __resetPwaForTests();

    vi.stubGlobal("localStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => { storage.set(key, value); },
      removeItem: (key: string) => { storage.delete(key); },
      key: (index: number) => Array.from(storage.keys())[index] ?? null,
      get length() { return storage.size; },
    });

    vi.stubGlobal("window", {
      matchMedia: () => ({
        matches: false,
        addEventListener: () => {},
        removeEventListener: () => {},
      }),
      navigator: { onLine: true, userAgent: "Mozilla/5.0" },
      addEventListener: (type: string, handler: (event: Event) => void) => {
        const list = windowListeners.get(type) ?? [];
        list.push(handler);
        windowListeners.set(type, list);
      },
      removeEventListener: () => {},
      location: { href: "https://notes.example/" },
      isSecureContext: true,
    });
    vi.stubGlobal("navigator", { onLine: true, userAgent: "Mozilla/5.0" });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reads and writes whitelisted offline session snapshots without credentials", () => {
    const userWithExtra = {
      id: "u1",
      handle: "alice",
      displayName: "Alice",
      avatarUrl: "/api/avatars/u1",
      siteRole: "admin" as const,
      passwordHash: "secret-should-not-persist",
      token: "notes_secret",
    };

    writeOfflineSession(userWithExtra);
    const raw = JSON.parse(storage.get("heinote:offline-session") ?? "{}") as Record<string, unknown>;
    expect(Object.keys(raw).sort()).toEqual(["avatarUrl", "displayName", "handle", "id", "siteRole"]);
    expect(readOfflineSession()).toEqual({
      id: "u1",
      handle: "alice",
      displayName: "Alice",
      avatarUrl: "/api/avatars/u1",
      siteRole: "admin",
    });

    clearOfflineSession();
    expect(readOfflineSession()).toBeNull();
  });

  it("caches and clears per-user spaces independently", () => {
    writeCachedSpaces("u1", [{
      spaceId: "kb-1",
      name: "团队知识库",
      role: "editor",
      canInvite: false,
      canManageRoles: false,
      canRemoveMembers: false,
      canLeave: true,
    }]);
    writeCachedSpaces("u2", [{
      spaceId: "kb-2",
      name: "另一个库",
      role: "viewer",
      canInvite: false,
      canManageRoles: false,
      canRemoveMembers: false,
      canLeave: true,
    }]);

    expect(readCachedSpaces("u1")?.map((s) => s.spaceId)).toEqual(["kb-1"]);
    clearCachedSpaces("u1");
    expect(readCachedSpaces("u1")).toBeNull();
    expect(readCachedSpaces("u2")?.map((s) => s.spaceId)).toEqual(["kb-2"]);
  });

  it("distinguishes network failures from server ApiError responses", () => {
    expect(isNetworkError(new ApiError("未登录", 401, "unauthorized"))).toBe(false);
    expect(isNetworkError(new ApiError("禁止访问", 403, "forbidden"))).toBe(false);
    expect(isNetworkError(new TypeError("Failed to fetch"))).toBe(true);
    expect(isNetworkError(new Error("Load failed"))).toBe(true);
  });

  it("syncs single meta[name=theme-color] element cleanly", () => {
    const first = { name: "theme-color", content: "#ffffff", removeAttribute: vi.fn(), remove: vi.fn() };
    const second = { name: "theme-color", content: "#1b1c1f", removeAttribute: vi.fn(), remove: vi.fn() };
    vi.stubGlobal("document", {
      querySelectorAll: () => [first, second],
    });

    syncThemeColor("dark");
    expect(first.removeAttribute).toHaveBeenCalledWith("media");
    expect(first.content).toBe(THEME_COLORS.dark);
    expect(second.remove).toHaveBeenCalledTimes(1);

    syncThemeColor("light");
    expect(first.content).toBe(THEME_COLORS.light);
  });

  it("formats shared text and deduplicates url already inside text", async () => {
    expect(formatSharedText({
      title: "文章标题",
      text: "推荐阅读 https://example.com/a",
      url: "https://example.com/a",
    })).toBe("文章标题\n推荐阅读 https://example.com/a");

    expect(formatSharedText({
      title: "文章标题",
      text: "文章标题",
      url: "https://example.com/a",
    })).toBe("文章标题\nhttps://example.com/a");

    const fallback = await consumePendingShare(new URLSearchParams("title=Hello&url=https://example.com"));
    expect(fallback?.title).toBe("Hello");
    expect(fallback?.url).toBe("https://example.com");
  });

  it("handles beforeinstallprompt once and resets availability after prompt", async () => {
    initPwaInstallListeners();
    expect(getPwaState().canPromptInstall).toBe(false);

    const promptSpy = vi.fn().mockResolvedValue(undefined);
    const fakeEvent = {
      preventDefault: vi.fn(),
      prompt: promptSpy,
      userChoice: Promise.resolve({ outcome: "accepted" as const }),
    };

    for (const handler of windowListeners.get("beforeinstallprompt") ?? []) {
      handler(fakeEvent as unknown as Event);
    }

    expect(fakeEvent.preventDefault).toHaveBeenCalledTimes(1);
    expect(getPwaState().canPromptInstall).toBe(true);

    const result = await triggerPwaInstall();
    expect(result).toEqual({ outcome: "accepted" });
    expect(promptSpy).toHaveBeenCalledTimes(1);
    expect(getPwaState().canPromptInstall).toBe(false);
    expect(getPwaState().installed).toBe(true);

    // Single-use prompt cannot fire twice without a fresh event.
    expect(await triggerPwaInstall()).toEqual({ outcome: "unavailable" });
  });

  it("skips SW registration and clears stale shell caches in desktop WebView while preserving browser PWA", async () => {
    const unregister = vi.fn().mockResolvedValue(true);
    const register = vi.fn().mockResolvedValue({
      update: vi.fn(),
      addEventListener: vi.fn(),
    });
    const deleteCache = vi.fn().mockResolvedValue(true);
    vi.stubGlobal("document", { documentElement: { dataset: {} } });
    vi.stubGlobal("caches", {
      keys: vi.fn().mockResolvedValue(["heinote-shell-v1", "typst-runtime-v1"]),
      delete: deleteCache,
    });
    vi.stubGlobal("navigator", {
      onLine: true,
      userAgent: "Mozilla/5.0",
      serviceWorker: {
        register,
        getRegistrations: vi.fn().mockResolvedValue([{ unregister }]),
      },
    });

    // Desktop WebView: never register /sw.js, unregister stale SWs, delete only heinote-shell-* caches.
    (window as unknown as Record<string, unknown>).__HEINOTE_DESKTOP_SHELL__ = "wails";
    expect(await registerPwaServiceWorker({ dev: false })).toBeNull();
    expect(register).not.toHaveBeenCalled();
    expect(unregister).toHaveBeenCalledTimes(1);
    expect(deleteCache).toHaveBeenCalledTimes(1);
    expect(deleteCache).toHaveBeenCalledWith("heinote-shell-v1");

    // Normal browser in secure context: registers /sw.js as usual.
    delete (window as unknown as Record<string, unknown>).__HEINOTE_DESKTOP_SHELL__;
    __resetPwaForTests();
    const reg = await registerPwaServiceWorker({ dev: false });
    expect(reg).not.toBeNull();
    expect(register).toHaveBeenCalledWith("/sw.js", { scope: "/" });

    // Late desktop-bridge-ready event still cleans up any racing SW registration.
    (window as unknown as Record<string, unknown>).__HEINOTE_DESKTOP_SHELL__ = "wails";
    for (const handler of windowListeners.get("heinote:desktop-bridge-ready") ?? []) {
      handler(new Event("heinote:desktop-bridge-ready"));
    }
    await vi.waitFor(() => {
      expect(unregister).toHaveBeenCalledTimes(2);
    });
  });
});
