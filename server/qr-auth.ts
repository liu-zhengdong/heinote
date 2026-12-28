import { randomBytes } from "node:crypto";
import type { Express, Request, Response } from "express";
import { z } from "zod";
import type { LoginMethod } from "./desktop-auth.ts";
import { BoundedRateLimiter, clientIpFromRequest } from "./rate-limit.ts";
import type { EmbedService } from "./server-middleware.ts";
import { fail, hash, id, type Store, type User } from "./store.ts";

export const DEFAULT_QR_LOGIN_TTL_MS = 2 * 60_000;
const REDEEMED_STATUS_KEEP_MS = 60_000;
const MAX_TICKETS = 256;
const MAX_PENDING_PER_USER = 3;

interface QrLoginTicket {
  id: string;
  codeHash: string;
  userId: string;
  expiresAt: number;
  status: "pending" | "redeemed";
  statusExpiresAt: number;
}

export interface QrAuthDeps {
  store: Store;
  sessionUser: (req: Request) => User | undefined;
  establish: (req: Request, res: Response, userId: string, method?: LoginMethod) => void;
  embed: EmbedService;
  qrLoginTtlMs?: number;
}

const redeemBodySchema = z.object({
  code: z.string().trim().min(16).max(128).regex(/^[A-Za-z0-9_-]+$/),
}).strict();

function requireHumanSession(deps: QrAuthDeps, req: Request): User {
  if (deps.embed.resolve(req)) fail(403, "嵌入会话不可生成扫码登录凭证。", "forbidden");
  if (req.headers.authorization) fail(403, "仅浏览器登录会话可生成扫码登录凭证。", "forbidden");
  const user = deps.sessionUser(req);
  if (!user) fail(401, "请先登录。", "unauthorized");
  return user;
}

/**
 * Short-lived, single-use QR login tickets.
 * Raw codes are never stored in memory (SHA-256 hashed) and are carried in
 * URL fragments (`/#qr_login=<code>`) so they never hit HTTP logs or referrers.
 */
export function attachQrAuthRoutes(app: Express, deps: QrAuthDeps): { revokeUserTickets: (userId: string) => void } {
  const ttlMs = Math.max(50, deps.qrLoginTtlMs ?? DEFAULT_QR_LOGIN_TTL_MS);
  const byCodeHash = new Map<string, QrLoginTicket>();
  const byTicketId = new Map<string, QrLoginTicket>();
  const createLimiter = new BoundedRateLimiter({ windowMs: 10 * 60_000, max: 30 });
  const redeemLimiter = new BoundedRateLimiter({ windowMs: 10 * 60_000, max: 30 });

  const removeTicket = (ticket: QrLoginTicket) => {
    byCodeHash.delete(ticket.codeHash);
    byTicketId.delete(ticket.id);
  };

  const prune = (now: number) => {
    for (const ticket of byTicketId.values()) {
      const dead = ticket.status === "pending" ? ticket.expiresAt <= now : ticket.statusExpiresAt <= now;
      if (dead) removeTicket(ticket);
    }
    while (byTicketId.size >= MAX_TICKETS) {
      const oldest = byTicketId.values().next().value;
      if (!oldest) break;
      removeTicket(oldest);
    }
  };

  const revokeUserTickets = (userId: string) => {
    for (const ticket of byTicketId.values()) {
      if (ticket.userId === userId && ticket.status === "pending") {
        removeTicket(ticket);
      }
    }
  };

  app.post("/api/auth/qr/create", (req, res) => {
    const user = requireHumanSession(deps, req);
    createLimiter.consume(user.id, "生成登录二维码过于频繁，请稍后再试。");
    const now = Date.now();
    prune(now);

    const userPending: QrLoginTicket[] = [];
    for (const ticket of byTicketId.values()) {
      if (ticket.userId === user.id && ticket.status === "pending") userPending.push(ticket);
    }
    while (userPending.length >= MAX_PENDING_PER_USER) {
      const oldest = userPending.shift();
      if (oldest) removeTicket(oldest);
    }

    const code = randomBytes(24).toString("base64url");
    const ticket: QrLoginTicket = {
      id: id(),
      codeHash: hash(code),
      userId: user.id,
      expiresAt: now + ttlMs,
      status: "pending",
      statusExpiresAt: now + ttlMs,
    };
    byCodeHash.set(ticket.codeHash, ticket);
    byTicketId.set(ticket.id, ticket);

    res.status(201).json({
      ticketId: ticket.id,
      code,
      expiresAt: new Date(ticket.expiresAt).toISOString(),
      expiresInMs: ttlMs,
    });
  });

  app.get("/api/auth/qr/status/:ticketId", (req, res) => {
    const user = requireHumanSession(deps, req);
    const now = Date.now();
    prune(now);
    const ticket = byTicketId.get(String(req.params.ticketId ?? ""));
    if (!ticket || ticket.userId !== user.id) {
      res.json({ status: "expired" as const });
      return;
    }
    if (ticket.status === "redeemed") {
      res.json({ status: "redeemed" as const });
      return;
    }
    res.json({
      status: "pending" as const,
      expiresAt: new Date(ticket.expiresAt).toISOString(),
    });
  });

  app.delete("/api/auth/qr/:ticketId", (req, res) => {
    const user = requireHumanSession(deps, req);
    const ticket = byTicketId.get(String(req.params.ticketId ?? ""));
    if (ticket && ticket.userId === user.id) removeTicket(ticket);
    res.json({ ok: true });
  });

  app.post("/api/auth/qr/redeem", (req, res) => {
    redeemLimiter.consume(clientIpFromRequest(req), "扫码登录尝试过于频繁，请稍后再试。");
    const parsed = redeemBodySchema.safeParse(req.body);
    if (!parsed.success) {
      fail(401, "登录二维码无效或格式不正确，请在电脑端刷新后重扫。", "qr_login_invalid");
    }
    const now = Date.now();
    const codeHash = hash(parsed.data.code);
    const ticket = byCodeHash.get(codeHash);
    // Single-use atomic removal before any further checks.
    if (ticket) byCodeHash.delete(codeHash);
    if (!ticket || ticket.status !== "pending" || ticket.expiresAt <= now) {
      if (ticket) byTicketId.delete(ticket.id);
      fail(401, "登录二维码已失效或已被使用，请在电脑端刷新后重扫。", "qr_login_invalid");
    }

    const user = deps.store.userById(ticket.userId);
    if (!user) {
      byTicketId.delete(ticket.id);
      fail(401, "登录二维码已失效，请在电脑端刷新后重扫。", "qr_login_invalid");
    }
    if (deps.store.isUserDisabled(user.id)) {
      byTicketId.delete(ticket.id);
      fail(403, "此账号已被管理员停用，请联系站点管理员。", "account_disabled");
    }

    ticket.status = "redeemed";
    ticket.statusExpiresAt = now + REDEEMED_STATUS_KEEP_MS;
    deps.establish(req, res, user.id, "qr");
    res.json({ user });
  });

  return { revokeUserTickets };
}
