import { timingSafeEqual } from "node:crypto";
import type { Express, Request, Response } from "express";
import { z } from "zod";
import { newPage } from "../src/core/block-tree.ts";
import { isImageType } from "../src/core/files.ts";
import { MENTION_CHAR } from "../src/core/inline-content.ts";
import { markdownInlineToContent } from "../src/core/inline-markdown.ts";
import { prepareMarkdownPage } from "../src/core/markdown-import.ts";
import type { InlineContent, StoredFile } from "../src/core/types.ts";
import { fail, hash, id, secret, type Actor, type Store, type User } from "./store.ts";

const TICKET_TTL_MS = 60_000;
const SETUP_GRANT_TTL_MS = 15 * 60_000;
const MAX_PENDING_ENTRIES = 128;
const SETUP_COOKIE = "notes_desktop_setup";
const OWNER_SETTING_KEY = "desktopOwnerUserId";

export type LoginMethod = "password" | "github" | "register" | "desktop" | "peer" | "qr";

export interface DesktopAuthDeps {
  store: Store;
  desktopSecret?: string;
  secure: boolean;
  establish(req: Request, res: Response, userId: string, method?: LoginMethod): void;
  navigateLocalClients?: (userId: string, path: string) => number;
}

export interface DesktopAuthController {
  readonly enabled: boolean;
  ownerUserId(): string | undefined;
  hasSetupGrant(req: Request): boolean;
  isFirstUserAllowed(req: Request): boolean;
  clearSetupCookie(res: Response): void;
}

interface PendingEntry {
  expires: number;
  next?: string;
}

const MAX_DESKTOP_MARKDOWN_CHARS = 2_000_000;
const MAX_DESKTOP_ATTACHMENTS = 32;
const MAX_DESKTOP_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const WIKI_IMAGE_EMBED = /!\[\[([^\]|\n]+?)(?:\|[^\]\n]*)?\]\]/g;

function safeDesktopNextPath(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512) return undefined;
  if (!trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.startsWith("/\\") || /[\r\n]/.test(trimmed)) return undefined;
  return trimmed;
}

function sanitizeAttachmentFileName(name: string): string {
  const cleaned = name.replace(/^.*[\\/]/, "").replace(/[^\w.\-\u4e00-\u9fff]+/g, "_").replace(/^_+/, "").slice(0, 120);
  return cleaned || "image.png";
}

function normalizeAttachmentRef(raw: string): string {
  const cleaned = raw.trim().replace(/^<|>$/g, "").replace(/\\/g, "/");
  try {
    return decodeURIComponent(cleaned).replace(/^\.\//, "");
  } catch {
    return cleaned.replace(/^\.\//, "");
  }
}

export function isLoopbackAddress(remoteAddress: string | undefined): boolean {
  if (!remoteAddress) return false;
  const addr = remoteAddress.trim().toLowerCase();
  return addr === "127.0.0.1"
    || addr === "::1"
    || addr === "::ffff:127.0.0.1"
    || addr.startsWith("127.");
}

export function deriveDesktopHandle(displayName: string): string {
  const ascii = displayName
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/[-_.]+$/, "")
    .slice(0, 40);
  if (ascii.length >= 2 && /^[a-z0-9][a-z0-9_.-]{1,39}$/.test(ascii)) {
    return ascii;
  }
  return "owner";
}

function readCookie(req: Request, name: string): string | undefined {
  const header = req.headers.cookie ?? "";
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    if (part.slice(0, idx).trim() === name) {
      return part.slice(idx + 1).trim();
    }
  }
  return undefined;
}

function secretsEqual(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length || a.length === 0) return false;
  return timingSafeEqual(a, b);
}

function pruneExpired(map: Map<string, PendingEntry>, now: number): void {
  for (const [key, entry] of map) {
    if (entry.expires <= now) map.delete(key);
  }
  while (map.size > MAX_PENDING_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export const desktopMarkdownImportSchema = z.object({
  fileName: z.string().trim().min(1).max(255),
  markdown: z.string().max(MAX_DESKTOP_MARKDOWN_CHARS),
  attachments: z.array(z.object({
    ref: z.string().trim().min(1).max(512),
    name: z.string().trim().min(1).max(255),
    type: z.string().trim().min(1).max(120),
    dataBase64: z.string().min(1),
  })).max(MAX_DESKTOP_ATTACHMENTS).optional(),
}).strict();

export function importDesktopMarkdownToPersonal(
  store: Store,
  owner: User,
  rawBody: unknown,
): { pageId: string; title: string; path: string } {
  const input = desktopMarkdownImportSchema.parse(rawBody);
  const who: Actor = { user: owner };
  const scope = `user:${owner.id}`;
  const storedByRef = new Map<string, StoredFile>();
  for (const item of input.attachments ?? []) {
    if (!isImageType(item.type)) continue;
    const bytes = Buffer.from(item.dataBase64, "base64");
    if (!bytes.length || bytes.length > MAX_DESKTOP_ATTACHMENT_BYTES) continue;
    const safeName = sanitizeAttachmentFileName(item.name);
    const storedPath = `files/${id()}-${safeName}`;
    if (!store.files.write(scope, storedPath, item.type, bytes)) continue;
    const stored: StoredFile = {
      path: storedPath,
      owner: owner.id,
      name: item.name.slice(0, 255),
      size: bytes.length,
      type: item.type,
    };
    storedByRef.set(item.ref.trim(), stored);
    storedByRef.set(normalizeAttachmentRef(item.ref), stored);
  }

  // Rewrite Obsidian-style `![[img.png]]` into standard Markdown images when
  // the referenced local image was supplied alongside the file.
  const normalizedMarkdown = storedByRef.size
    ? input.markdown.replace(WIKI_IMAGE_EMBED, (whole, target: string) => {
        const hit = storedByRef.get(target.trim()) ?? storedByRef.get(normalizeAttachmentRef(target));
        return hit ? `![${hit.name}](${target.trim()})` : whole;
      })
    : input.markdown;

  const lookupAttachment = (href: string): StoredFile | undefined =>
    storedByRef.get(href.trim()) ?? storedByRef.get(normalizeAttachmentRef(href));

  const inline = (text: string): InlineContent =>
    markdownInlineToContent(text, {
      resolveImage(_alt, href) {
        const file = lookupAttachment(href);
        if (!file) return null;
        return [{ text: MENTION_CHAR, mention: { kind: "image", file } }];
      },
    });

  const prepared = prepareMarkdownPage(input.fileName, normalizedMarkdown, id, {
    inline,
  });

  const created = store.transaction(() => {
    const page = newPage(id(), "document", null, { author: owner.id, now: new Date().toISOString() }, id());
    page.title = prepared.title;
    page.block_tree = prepared.blockTree;
    store.savePage(scope, page, who, "从本地 Markdown 文件导入");
    return { pageId: page.id, title: page.title };
  });

  return {
    pageId: created.pageId,
    title: created.title,
    path: `/?page=${encodeURIComponent(created.pageId)}`,
  };
}

export function attachDesktopAuth(app: Express, deps: DesktopAuthDeps): DesktopAuthController {
  const expectedSecret = deps.desktopSecret?.trim() || "";
  const enabled = expectedSecret.length >= 16;
  const launchTickets = new Map<string, PendingEntry>();
  const setupGrants = new Map<string, PendingEntry>();

  const clearSetupCookie = (res: Response) => {
    res.clearCookie(SETUP_COOKIE, { path: "/", httpOnly: true, sameSite: "lax", secure: deps.secure });
  };

  const hasUsers = (): boolean => Boolean(deps.store.one("SELECT id FROM users LIMIT 1"));

  const resolveDesktopOwner = (): User | undefined => {
    const saved = deps.store.one("SELECT value FROM site_settings WHERE key=?", OWNER_SETTING_KEY);
    if (saved?.value) {
      const row = deps.store.one(
        "SELECT * FROM users WHERE id=? AND site_role='admin' AND COALESCE(disabled,0)=0",
        String(saved.value),
      );
      if (row) return deps.store.user(row);
    }
    const adminRow = deps.store.one(
      "SELECT * FROM users WHERE site_role='admin' AND COALESCE(disabled,0)=0 ORDER BY created_at ASC, rowid ASC LIMIT 1",
    );
    return adminRow ? deps.store.user(adminRow) : undefined;
  };

  const readValidSetupGrantKey = (req: Request): string | undefined => {
    if (!enabled) return undefined;
    const raw = readCookie(req, SETUP_COOKIE);
    if (!raw) return undefined;
    const key = hash(raw);
    const entry = setupGrants.get(key);
    if (!entry) return undefined;
    if (entry.expires <= Date.now()) {
      setupGrants.delete(key);
      return undefined;
    }
    return key;
  };

  const hasSetupGrant = (req: Request): boolean => {
    if (!enabled || hasUsers()) return false;
    return Boolean(readValidSetupGrantKey(req));
  };

  const isFirstUserAllowed = (req: Request): boolean => {
    if (!enabled) return true;
    return Boolean(readValidSetupGrantKey(req)) || isLoopbackAddress(req.socket.remoteAddress);
  };

  if (!enabled) {
    return {
      enabled: false,
      ownerUserId: () => undefined,
      hasSetupGrant: () => false,
      isFirstUserAllowed: () => true,
      clearSetupCookie,
    };
  }

  // Called exclusively by the local Go desktop launcher over loopback to mint
  // a short-lived single-use browser entry ticket.
  app.post("/api/auth/desktop/ticket", (req, res) => {
    if (!isLoopbackAddress(req.socket.remoteAddress)) {
      fail(403, "仅限本机桌面启动器调用。", "forbidden");
    }
    const provided = typeof req.headers["x-desktop-secret"] === "string"
      ? req.headers["x-desktop-secret"].trim()
      : "";
    if (!secretsEqual(provided, expectedSecret)) {
      fail(403, "桌面启动凭证无效。", "forbidden");
    }
    const next = safeDesktopNextPath((req.body as Record<string, unknown> | undefined)?.next);
    const now = Date.now();
    pruneExpired(launchTickets, now);
    const ticket = secret();
    launchTickets.set(hash(ticket), { expires: now + TICKET_TTL_MS, ...(next ? { next } : {}) });
    res.status(201).json({ ticket, expiresInMs: TICKET_TTL_MS });
  });

  // Called exclusively by the local Go desktop launcher over loopback to reuse
  // an already-open local desktop window by navigating it in-place via WS.
  app.post("/api/auth/desktop/navigate", (req, res) => {
    if (!isLoopbackAddress(req.socket.remoteAddress)) {
      fail(403, "仅限本机桌面启动器调用。", "forbidden");
    }
    const provided = typeof req.headers["x-desktop-secret"] === "string"
      ? req.headers["x-desktop-secret"].trim()
      : "";
    if (!secretsEqual(provided, expectedSecret)) {
      fail(403, "桌面启动凭证无效。", "forbidden");
    }
    if (req.body !== undefined && (typeof req.body !== "object" || req.body === null || Array.isArray(req.body))) {
      fail(400, "导航请求格式无效。", "bad_request");
    }
    const rawPath = (req.body as Record<string, unknown> | undefined)?.path;
    let targetPath = "";
    if (rawPath !== undefined && rawPath !== null && rawPath !== "") {
      const validated = safeDesktopNextPath(rawPath);
      if (!validated) {
        fail(400, "导航路径无效。", "bad_request");
      }
      targetPath = validated;
    }
    const owner = resolveDesktopOwner();
    if (!owner) {
      res.status(200).json({ delivered: 0, path: targetPath, reason: "setup_required" });
      return;
    }
    const delivered = deps.navigateLocalClients?.(owner.id, targetPath) ?? 0;
    res.status(200).json({ delivered, path: targetPath });
  });

  // Called exclusively by the local Go desktop launcher when the user opens a
  // local `.md` file with HeiNote: imports it directly as a new personal note
  // (along with any referenced relative local images) and returns its route.
  app.post("/api/auth/desktop/import-markdown", (req, res) => {
    if (!isLoopbackAddress(req.socket.remoteAddress)) {
      fail(403, "仅限本机桌面启动器调用。", "forbidden");
    }
    const provided = typeof req.headers["x-desktop-secret"] === "string"
      ? req.headers["x-desktop-secret"].trim()
      : "";
    if (!secretsEqual(provided, expectedSecret)) {
      fail(403, "桌面启动凭证无效。", "forbidden");
    }
    const owner = resolveDesktopOwner();
    if (!owner) {
      fail(409, "请先完成小黑笔记首次初始化。", "desktop_setup_required");
    }
    const created = importDesktopMarkdownToPersonal(deps.store, owner, req.body);
    res.status(201).json(created);
  });

  // Top-level browser navigation target opened by the desktop launcher.
  // Consumes the one-time ticket, signs in the existing admin or grants
  // first-run name-only onboarding, and redirects to the requested page or "/".
  app.get("/api/auth/desktop/enter", (req, res) => {
    const rawTicket = typeof req.query.ticket === "string" ? req.query.ticket.trim() : "";
    const ticketKey = rawTicket ? hash(rawTicket) : "";
    const entry = ticketKey ? launchTickets.get(ticketKey) : undefined;
    if (ticketKey) launchTickets.delete(ticketKey);
    if (!entry || entry.expires <= Date.now()) {
      res.redirect(302, "/");
      return;
    }

    const owner = resolveDesktopOwner();
    if (owner) {
      clearSetupCookie(res);
      deps.establish(req, res, owner.id, "desktop");
      res.redirect(302, entry.next || "/");
      return;
    }

    if (!hasUsers()) {
      const now = Date.now();
      pruneExpired(setupGrants, now);
      const grantToken = secret();
      setupGrants.set(hash(grantToken), { expires: now + SETUP_GRANT_TTL_MS });
      res.cookie(SETUP_COOKIE, grantToken, {
        httpOnly: true,
        sameSite: "lax",
        secure: deps.secure,
        maxAge: SETUP_GRANT_TTL_MS,
        path: "/",
      });
    }
    res.redirect(302, "/");
  });

  // Completes first-run desktop setup by creating a passwordless admin account
  // using only the user's display name.
  app.post("/api/auth/desktop/setup", (req, res) => {
    const grantKey = readValidSetupGrantKey(req);
    if (!grantKey) {
      clearSetupCookie(res);
      fail(403, "本机首次初始化凭证已过期，请从桌面端重新打开小黑笔记。", "desktop_setup_required");
    }
    const input = z.object({ displayName: z.string().trim().min(1).max(100) }).strict().parse(req.body);
    const userId = id();
    const derivedHandle = deriveDesktopHandle(input.displayName);
    const nowIso = new Date().toISOString();

    deps.store.transaction(() => {
      if (deps.store.one("SELECT id FROM users LIMIT 1")) {
        fail(409, "账号已初始化，请直接登录。", "already_initialized");
      }
      // Empty password means passwordless account (same convention as GitHub-only accounts);
      // remote password login is rejected until the user explicitly sets a password in Settings.
      deps.store.db.prepare(
        "INSERT INTO users(id,handle,display_name,password,site_role,created_at) VALUES(?,?,?,?,?,?)",
      ).run(userId, derivedHandle, input.displayName, "", "admin", nowIso);
      deps.store.db.prepare(
        "INSERT OR REPLACE INTO site_settings(key,value) VALUES(?,?)",
      ).run(OWNER_SETTING_KEY, userId);
    });

    setupGrants.delete(grantKey);
    clearSetupCookie(res);
    deps.establish(req, res, userId, "desktop");
    res.status(201).json({ user: deps.store.userById(userId), hasPassword: false });
  });

  return {
    enabled: true,
    ownerUserId: () => resolveDesktopOwner()?.id,
    hasSetupGrant,
    isFirstUserAllowed,
    clearSetupCookie,
  };
}
