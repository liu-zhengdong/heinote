import type { Express, Request, Response } from "express";
import { z } from "zod";
import { spaceSummary } from "./knowledge-bases.ts";
import { parseHttpOrigin, upsertPeerUser, verifyPeerAssertion } from "./peer-auth.ts";
import { BoundedRateLimiter, clientIpFromRequest } from "./rate-limit.ts";
import {
  FLOW_TTL_MS,
  MOUNT_BROWSER_COOKIE,
  REQUEST_TTL_MS,
  detectSpaceKindAndRoot,
  issueGrantForMember,
  listGrantsForSpace,
  listPendingRequestsForOwner,
  loadActiveGrantById,
  mapLinkRow,
  nowIso,
  parseBody,
  requireBrowserUser,
  revokeGrantsForSpace,
  selfOrigin,
  type ActiveMountGrant,
  type MountAuthRuntime,
  type MountLinkDto,
  type MountSpaceKind,
  type RemoteMountsContext,
  type SpaceRole,
} from "./remote-mounts-auth.ts";
import { fail, hash, id, secret, type Actor, type Row, type Store, type User } from "./store.ts";
import { transferPageTree } from "./tree-transfer.ts";

/** ITEM-89: Host-side (Instance B) HTTP routes for mount link administration,
 *  Ed25519 Browser Messenger handshake, join approvals, and `hm_` runtime endpoints. */

const MAX_FLOWS = 1000;

interface PendingMountFlow {
  browserHash: string;
  aud: string;
  peerOrigin: string;
  linkToken: string;
  note: string;
  expires: number;
}

export interface HostMountRoutesDeps {
  ctx: RemoteMountsContext;
  rt: MountAuthRuntime;
}

const upsertMountLinkSchema = z.object({
  spaceId: z.string().trim().min(1).max(256).optional(),
  pageId: z.string().trim().min(1).max(256).optional(),
  defaultRole: z.enum(["editor", "viewer"]).optional(),
  requireApproval: z.boolean().optional(),
  allowAgent: z.boolean().optional(),
  enabled: z.boolean().optional(),
  rotateToken: z.boolean().optional(),
}).strict().refine((v) => Boolean(v.spaceId || v.pageId), "请提供 spaceId 或 pageId。");

const mountStartSchema = z.object({
  linkToken: z.string().trim().min(8).max(128),
  peerUrl: z.string().trim().min(1).max(512),
  note: z.string().trim().max(200).optional().default(""),
}).strict();

const mountCompleteSchema = z.object({
  assertion: z.string().trim().min(32).max(120_000),
}).strict();

const resolveMountJoinSchema = z.object({
  decision: z.enum(["approve", "reject"]),
  role: z.enum(["editor", "viewer"]).optional().default("editor"),
}).strict();

const revokeSelfSchema = z.object({
  leave: z.boolean().optional().default(true),
}).strict();

type UpsertMountLinkInput = z.infer<typeof upsertMountLinkSchema>;
type ResolveMountJoinInput = z.infer<typeof resolveMountJoinSchema>;

interface MountLinkTarget {
  spaceId: string;
  rootPageId: string | null;
  spaceKind: MountSpaceKind;
  promoted: boolean;
}

const mountCookieValue = (req: Request): string | undefined =>
  /(?:^|;\s*)notes_mount_browser=([A-Za-z0-9_-]{20,128})(?:;|$)/.exec(req.headers.cookie ?? "")?.[1];

const withMountUrl = (origin: string, link: MountLinkDto) => ({ ...link, mountUrl: `${origin}${link.mountPath}` });

function resolveOrPromoteMountTarget(store: Store, who: Actor, input: UpsertMountLinkInput): MountLinkTarget {
  if (!input.spaceId && input.pageId) {
    const found = store.page(who, input.pageId);
    if (found.page.kind === "memo" || found.page.kind === "todo") {
      fail(403, "闪念与待办不支持跨实例挂载协作。", "forbidden");
    }
    const trash = store.pageTrashState(found.scope, found.page.id);
    if (trash.archived || trash.purging) {
      fail(409, "回收站中的页面无法开启跨实例挂载。", "conflict");
    }
    if (found.scope === `user:${who.user.id}`) {
      const spaceId = id();
      const title = found.page.title.trim() || "Untitled";
      store.db.prepare("INSERT INTO spaces(id,name,owner_id) VALUES(?,?,?)").run(spaceId, title, who.user.id);
      store.db.prepare("INSERT INTO members(space_id,user_id,role) VALUES(?,?,?)").run(spaceId, who.user.id, "owner");
      transferPageTree(store, who, found.page.id, { action: "share", spaceId });
      return {
        spaceId,
        rootPageId: found.page.id,
        spaceKind: found.page.kind === "database" ? "database" : "space",
        promoted: true,
      };
    }
    const spaceId = found.scope;
    store.manage(who, spaceId);
    const kb = store.knowledgeBases.get(spaceId);
    if (kb?.archived) fail(409, "已归档的知识库无法开启跨实例挂载。", "conflict");
    return {
      spaceId,
      rootPageId: kb ? kb.homePageId : found.page.id,
      spaceKind: kb ? "knowledge_base" : found.page.kind === "database" ? "database" : "space",
      promoted: false,
    };
  }

  const spaceId = input.spaceId ?? "";
  store.manage(who, spaceId);
  const kb = store.knowledgeBases.get(spaceId);
  if (kb?.archived) fail(409, "已归档的知识库无法开启跨实例挂载。", "conflict");
  const detected = detectSpaceKindAndRoot(store, spaceId);
  return { spaceId, rootPageId: detected.rootPageId, spaceKind: detected.spaceKind, promoted: false };
}

function upsertSpaceMountLink(
  store: Store,
  who: Actor,
  target: MountLinkTarget,
  input: UpsertMountLinkInput,
  ts: string,
): Row {
  const existing = store.one("SELECT * FROM space_mount_links WHERE space_id=?", target.spaceId);
  if (existing) {
    const nextToken = input.rotateToken ? secret() : String(existing.token);
    const nextRole = input.defaultRole ?? (existing.default_role === "viewer" ? "viewer" : "editor");
    const nextApproval = input.requireApproval !== undefined ? (input.requireApproval ? 1 : 0) : Number(existing.require_approval);
    const nextAllowAgent = input.allowAgent !== undefined ? (input.allowAgent ? 1 : 0) : Number(existing.allow_agent);
    const nextEnabled = input.enabled !== undefined ? (input.enabled ? 1 : 0) : Number(existing.enabled);
    const nextRoot = target.rootPageId ?? (existing.root_page_id ? String(existing.root_page_id) : null);
    store.db
      .prepare(
        `UPDATE space_mount_links
         SET token=?, root_page_id=?, space_kind=?, default_role=?, require_approval=?, allow_agent=?, enabled=?, updated_at=?
         WHERE id=?`,
      )
      .run(nextToken, nextRoot, target.spaceKind, nextRole, nextApproval, nextAllowAgent, nextEnabled, ts, String(existing.id));
    return store.one("SELECT * FROM space_mount_links WHERE id=?", String(existing.id))!;
  }

  const linkId = id();
  const token = secret();
  store.db
    .prepare(
      `INSERT INTO space_mount_links(id, token, space_id, root_page_id, space_kind, created_by, default_role, require_approval, allow_agent, enabled, created_at, updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      linkId,
      token,
      target.spaceId,
      target.rootPageId,
      target.spaceKind,
      who.user.id,
      input.defaultRole ?? "editor",
      input.requireApproval === false ? 0 : 1,
      input.allowAgent ? 1 : 0,
      input.enabled === false ? 0 : 1,
      ts,
      ts,
    );
  return store.one("SELECT * FROM space_mount_links WHERE id=?", linkId)!;
}

function resolveMountJoinRequest(
  store: Store,
  user: User,
  requestId: string,
  input: ResolveMountJoinInput,
  nowTs: number,
) {
  const who: Actor = { user };
  return store.transaction(() => {
    const row = store.one("SELECT * FROM mount_join_requests WHERE id=?", requestId);
    if (!row) fail(404, "挂载申请不存在。", "not_found");
    const spaceId = String(row.space_id);
    store.manage(who, spaceId);
    if (row.status !== "pending") fail(409, "该挂载申请已被处理。", "conflict");
    if (Number(row.expires) <= nowTs) fail(410, "该挂载申请已过期。", "gone");
    const ts = nowIso(nowTs);

    if (input.decision === "reject") {
      store.db
        .prepare("UPDATE mount_join_requests SET status='rejected', resolved_by=?, resolved_at=? WHERE id=?")
        .run(user.id, ts, requestId);
      return { status: "rejected" as const, spaceId, requesterId: String(row.requester_id) };
    }

    const kb = store.knowledgeBases.get(spaceId);
    if (kb?.archived) fail(409, "知识库已归档，无法批准加入。", "conflict");
    store.db
      .prepare("INSERT INTO members(space_id, user_id, role) VALUES(?,?,?) ON CONFLICT(space_id, user_id) DO NOTHING")
      .run(spaceId, String(row.requester_id), input.role);
    store.db
      .prepare(
        "UPDATE mount_join_requests SET status='approved', granted_role=?, resolved_by=?, resolved_at=? WHERE space_id=? AND requester_id=? AND status='pending'",
      )
      .run(input.role, user.id, ts, spaceId, String(row.requester_id));
    return { status: "approved" as const, spaceId, requesterId: String(row.requester_id), role: input.role };
  });
}

function attachHostLinkRoutes(app: Express, { ctx, rt }: HostMountRoutesDeps): void {
  const { store, now } = rt;

  app.get("/api/v1/mount-links", (req, res) => {
    const who = ctx.actor(req);
    if (who.mountGrantId) fail(403, "远程挂载凭证不可管理挂载链接。", "forbidden");
    const spaceParam = typeof req.query.space === "string" ? req.query.space.trim() : "";
    const pageParam = typeof req.query.page === "string" ? req.query.page.trim() : "";

    let targetSpaceId = spaceParam;
    if (!targetSpaceId && pageParam) {
      const found = store.page(who, pageParam);
      if (found.scope.startsWith("user:")) {
        res.json({ link: null, spaceId: null, grants: [], pendingRequests: [] });
        return;
      }
      targetSpaceId = found.scope;
    }

    const origin = selfOrigin(ctx.publicUrl, req);
    if (targetSpaceId) {
      store.manage(who, targetSpaceId);
      const row = store.one("SELECT * FROM space_mount_links WHERE space_id=?", targetSpaceId);
      res.json({
        link: row ? withMountUrl(origin, mapLinkRow(store, row)) : null,
        spaceId: targetSpaceId,
        grants: listGrantsForSpace(store, targetSpaceId),
        pendingRequests: listPendingRequestsForOwner(store, now, who.user.id, targetSpaceId),
      });
      return;
    }

    const rows = store.all(
      `SELECT l.* FROM space_mount_links l
       JOIN members m ON m.space_id = l.space_id AND m.user_id=? AND m.role IN ('owner', 'admin')
       ORDER BY l.updated_at DESC`,
      who.user.id,
    );
    res.json({ links: rows.map((row) => withMountUrl(origin, mapLinkRow(store, row))) });
  });

  app.post("/api/v1/mount-links", (req, res) => {
    const who = ctx.actor(req);
    if (who.mountGrantId) fail(403, "远程挂载凭证不可创建挂载链接。", "forbidden");
    if (who.tokenAccess === "read") fail(403, "只读令牌不能创建或修改挂载链接。", "read_only");
    const input = parseBody(upsertMountLinkSchema, req.body ?? {});

    const { target, row } = store.bulkTransaction(() => {
      const resolved = resolveOrPromoteMountTarget(store, who, input);
      const saved = upsertSpaceMountLink(store, who, resolved, input, nowIso(now()));
      return { target: resolved, row: saved };
    });

    if (target.promoted) {
      store.collaboration.notifyPermissionChange({ scope: target.spaceId, userId: who.user.id });
    }
    const origin = selfOrigin(ctx.publicUrl, req);
    res.status(201).json({
      link: withMountUrl(origin, mapLinkRow(store, row)),
      spaceId: target.spaceId,
      promoted: target.promoted,
      grants: listGrantsForSpace(store, target.spaceId),
      pendingRequests: listPendingRequestsForOwner(store, now, who.user.id, target.spaceId),
    });
  });

  app.delete("/api/v1/mount-links/:id", (req, res) => {
    const who = ctx.actor(req);
    if (who.mountGrantId) fail(403, "远程挂载凭证不可删除挂载链接。", "forbidden");
    if (who.tokenAccess === "read") fail(403, "只读令牌不能删除挂载链接。", "read_only");
    const link = store.one("SELECT * FROM space_mount_links WHERE id=?", String(req.params.id ?? ""));
    if (!link) fail(404, "挂载链接不存在。", "not_found");
    const spaceId = String(link.space_id);
    store.manage(who, spaceId);
    const revokeAll = req.query.revokeGrants === "1" || req.query.revokeGrants === "true";
    store.transaction(() => {
      store.db.prepare("DELETE FROM space_mount_links WHERE id=?").run(String(link.id));
    });
    if (revokeAll) revokeGrantsForSpace(rt, spaceId);
    res.json({ ok: true });
  });
}

function attachHostApprovalRoutes(app: Express, { ctx, rt }: HostMountRoutesDeps): void {
  const { store, ticketStore, now } = rt;

  app.delete("/api/mount-links/grants/:grantId", (req, res) => {
    const user = requireBrowserUser(ctx, req);
    const grant = store.one("SELECT * FROM mount_grants WHERE id=?", String(req.params.grantId ?? ""));
    if (!grant) fail(404, "挂载授权不存在。", "not_found");
    const spaceId = String(grant.space_id);
    store.manage({ user }, spaceId);
    const targetUserId = String(grant.user_id);
    store.db.prepare("UPDATE mount_grants SET revoked_at=? WHERE id=?").run(nowIso(now()), String(grant.id));
    ticketStore.clearForGrant(String(grant.id));
    store.collaboration.notifyPermissionChange({ scope: spaceId, userId: targetUserId });
    res.json({ ok: true });
  });

  app.get("/api/mount-links/join-requests", (req, res) => {
    const user = requireBrowserUser(ctx, req);
    const spaceId = typeof req.query.space === "string" ? req.query.space.trim() : undefined;
    if (spaceId) store.manage({ user }, spaceId);
    res.json({ requests: listPendingRequestsForOwner(store, now, user.id, spaceId) });
  });

  app.post("/api/mount-links/join-requests/:id/resolve", (req, res) => {
    const user = requireBrowserUser(ctx, req);
    const requestId = String(req.params.id ?? "");
    const input = parseBody(resolveMountJoinSchema, req.body ?? {});
    const outcome = resolveMountJoinRequest(store, user, requestId, input, now());
    if (outcome.status === "approved") {
      store.collaboration.notifyPermissionChange({ scope: outcome.spaceId, userId: outcome.requesterId });
    }
    res.json(outcome);
  });
}

function recordPendingJoinRequest(
  store: Store,
  params: {
    linkId: string;
    spaceId: string;
    ownerId: string;
    userId: string;
    peerOrigin: string;
    pubKeyHash: string;
    note: string;
    ts: number;
  },
): string {
  const { linkId, spaceId, ownerId, userId, peerOrigin, pubKeyHash, note, ts } = params;
  const existingReq = store.one(
    `SELECT * FROM mount_join_requests
     WHERE space_id=? AND requester_id=? AND status='pending' AND expires>?
     ORDER BY created_at DESC LIMIT 1`,
    spaceId,
    userId,
    ts,
  );
  if (existingReq) {
    const requestId = String(existingReq.id);
    if (note && note !== String(existingReq.note ?? "")) {
      store.db.prepare("UPDATE mount_join_requests SET note=?, peer_origin=? WHERE id=?").run(note, peerOrigin, requestId);
    }
    return requestId;
  }
  const requestId = id();
  store.db
    .prepare(
      `INSERT INTO mount_join_requests(id, link_id, space_id, owner_id, requester_id, peer_origin, peer_public_key_hash, note, status, created_at, expires)
       VALUES(?,?,?,?,?,?,?,?,'pending',?,?)`,
    )
    .run(requestId, linkId, spaceId, ownerId, userId, peerOrigin, pubKeyHash, note, nowIso(ts), ts + REQUEST_TTL_MS);
  return requestId;
}

async function completeMountHandshake(
  req: Request,
  res: Response,
  deps: HostMountRoutesDeps,
  flows: Map<string, PendingMountFlow>,
  completeLimiter: BoundedRateLimiter,
): Promise<void> {
  const { ctx, rt } = deps;
  const { store, now } = rt;
  completeLimiter.consume(clientIpFromRequest(req), "跨实例挂载验证过于频繁，请稍后重试。");
  const input = parseBody(mountCompleteSchema, req.body ?? {});
  const ts = now();
  const expectedAud = selfOrigin(ctx.publicUrl, req);
  const { payload, pubKeyHash } = verifyPeerAssertion(input.assertion, expectedAud, ts);

  const browser = mountCookieValue(req);
  const flowKey = hash(payload.nonce);
  const flow = flows.get(flowKey);
  if (!flow || !browser || flow.browserHash !== hash(browser)) {
    fail(403, "挂载会话已失效或浏览器不匹配，请重新发起挂载。", "invalid_request");
  }
  flows.delete(flowKey);
  if (flow.expires <= ts || flow.aud !== expectedAud) {
    fail(400, "挂载请求已过期，请重新发起。", "expired");
  }
  if (payload.iss !== flow.peerOrigin) {
    fail(403, "身份签发站点与发起挂载的实例地址不一致。", "origin_mismatch");
  }

  const link = store.one("SELECT * FROM space_mount_links WHERE token=?", flow.linkToken);
  if (!link || Number(link.enabled) === 0) fail(404, "挂载链接已关闭或失效。", "not_found");
  const spaceId = String(link.space_id);
  const space = store.one("SELECT id, name, owner_id FROM spaces WHERE id=?", spaceId);
  if (!space) fail(404, "目标空间不存在。", "not_found");
  if (store.knowledgeBases.get(spaceId)?.archived) fail(409, "该知识库已归档，无法挂载。", "conflict");

  const { userId } = await upsertPeerUser(store, { payload, pubKeyHash, ts, allowProvision: true });
  res.clearCookie(MOUNT_BROWSER_COOKIE, { path: "/api/mount" });

  const existingMember = store.one("SELECT role FROM members WHERE space_id=? AND user_id=?", spaceId, userId);
  const requireApproval = Number(link.require_approval) !== 0;
  if (existingMember || !requireApproval) {
    const effectiveRole: SpaceRole = existingMember
      ? (String(existingMember.role) as SpaceRole)
      : (link.default_role === "viewer" ? "viewer" : "editor");
    if (!existingMember) {
      store.db
        .prepare("INSERT INTO members(space_id, user_id, role) VALUES(?,?,?) ON CONFLICT DO NOTHING")
        .run(spaceId, userId, effectiveRole);
      store.collaboration.notifyPermissionChange({ scope: spaceId, userId });
    }
    const issued = issueGrantForMember(rt, {
      link,
      userId,
      peerOrigin: payload.iss,
      pubKeyHash,
      role: effectiveRole,
      selfOriginUrl: expectedAud,
    });
    res.json({ status: "granted", redirectUrl: issued.redirectUrl, mount: issued.mount });
    return;
  }

  const requestId = recordPendingJoinRequest(store, {
    linkId: String(link.id),
    spaceId,
    ownerId: String(space.owner_id),
    userId,
    peerOrigin: payload.iss,
    pubKeyHash,
    note: flow.note,
    ts,
  });
  store.collaboration.notifyPermissionChange({ scope: spaceId });
  const detected = detectSpaceKindAndRoot(store, spaceId);
  res.json({
    status: "pending",
    requestId,
    spaceName: detected.spaceName,
    linkToken: flow.linkToken,
    peerOrigin: payload.iss,
  });
}

function attachHostHandshakeRoutes(app: Express, deps: HostMountRoutesDeps): void {
  const { ctx, rt } = deps;
  const { store, now } = rt;
  const flows = new Map<string, PendingMountFlow>();
  const startLimiter = new BoundedRateLimiter({ windowMs: FLOW_TTL_MS, max: 40 });
  const completeLimiter = new BoundedRateLimiter({ windowMs: FLOW_TTL_MS, max: 40 });

  app.get("/api/public/mount/:token", (req, res) => {
    const token = String(req.params.token ?? "").trim();
    const row = store.one("SELECT * FROM space_mount_links WHERE token=?", token);
    if (!row) fail(404, "挂载链接不存在或已失效。", "not_found");
    const spaceId = String(row.space_id);
    const space = store.one("SELECT id, name, owner_id FROM spaces WHERE id=?", spaceId);
    if (!space) fail(404, "挂载空间已不存在。", "not_found");
    const kb = store.knowledgeBases.get(spaceId);
    const owner = store.userById(String(space.owner_id));
    const detected = detectSpaceKindAndRoot(store, spaceId);
    res.json({
      token,
      spaceId,
      spaceName: detected.spaceName,
      spaceKind: String(row.space_kind || detected.spaceKind) as MountSpaceKind,
      defaultRole: row.default_role === "viewer" ? "viewer" : "editor",
      requireApproval: Number(row.require_approval) !== 0,
      allowAgent: Number(row.allow_agent) !== 0,
      enabled: Number(row.enabled) !== 0 && !kb?.archived,
      archived: Boolean(kb?.archived),
      origin: selfOrigin(ctx.publicUrl, req),
      owner: owner
        ? { displayName: owner.displayName, handle: owner.handle, avatarUrl: owner.avatarUrl ?? null }
        : null,
    });
  });

  app.post("/api/mount/start", (req, res) => {
    startLimiter.consume(clientIpFromRequest(req), "跨实例挂载请求过于频繁，请稍后重试。");
    const input = parseBody(mountStartSchema, req.body ?? {});
    const link = store.one("SELECT * FROM space_mount_links WHERE token=?", input.linkToken);
    if (!link || Number(link.enabled) === 0) fail(404, "挂载链接不存在或已关闭。", "not_found");
    const spaceId = String(link.space_id);
    if (store.knowledgeBases.get(spaceId)?.archived) fail(409, "该知识库已归档，暂不支持挂载。", "conflict");

    const peerOrigin = parseHttpOrigin(input.peerUrl, "小黑笔记实例地址");
    const aud = selfOrigin(ctx.publicUrl, req);
    if (peerOrigin === aud) {
      fail(400, "不能挂载当前站点自身，请填写你的另一个小黑笔记实例地址。", "same_origin");
    }

    const ts = now();
    for (const [k, flow] of flows) {
      if (flow.expires <= ts) flows.delete(k);
    }
    if (flows.size >= MAX_FLOWS) fail(429, "挂载握手请求过多，请稍后重试。", "rate_limited");

    const browser = mountCookieValue(req) ?? secret();
    const nonce = secret();
    flows.set(hash(nonce), {
      browserHash: hash(browser),
      aud,
      peerOrigin,
      linkToken: input.linkToken,
      note: input.note,
      expires: ts + FLOW_TTL_MS,
    });

    res.cookie(MOUNT_BROWSER_COOKIE, browser, {
      httpOnly: true,
      sameSite: "lax",
      secure: ctx.secure,
      maxAge: FLOW_TTL_MS,
      path: "/api/mount",
    });

    const redirect = new URL(peerOrigin);
    redirect.searchParams.set("peer_handoff", "1");
    redirect.searchParams.set("mode", "mount");
    redirect.searchParams.set("aud", aud);
    redirect.searchParams.set("nonce", nonce);
    redirect.searchParams.set("return_to", `${aud}/?mount_callback=1`);
    res.json({ redirectUrl: redirect.toString(), peerOrigin, aud });
  });

  app.post("/api/mount/complete", (req, res) => completeMountHandshake(req, res, deps, flows, completeLimiter));
}

function requireActiveMountGrant(store: Store, who: Actor): ActiveMountGrant {
  if (!who.mountGrantId || !who.mountSpaceId || !who.mountPeerOrigin) {
    fail(403, "需要有效的跨实例挂载凭证。", "forbidden");
  }
  const grant = loadActiveGrantById(store, who.mountGrantId);
  if (!grant) fail(401, "远程挂载凭证已失效或被撤销。", "mount_revoked");
  return grant;
}

function attachHostRuntimeRoutes(app: Express, { ctx, rt }: HostMountRoutesDeps): void {
  const { store, ticketStore, now } = rt;

  app.get("/api/mount/bootstrap", (req, res) => {
    const grant = requireActiveMountGrant(store, ctx.actor(req));
    const spaceRow = store.one("SELECT * FROM spaces WHERE id=?", grant.spaceId);
    if (!spaceRow) fail(404, "空间不存在。", "not_found");
    const summary = spaceSummary(store, { ...spaceRow, role: grant.role });
    const detected = detectSpaceKindAndRoot(store, grant.spaceId);
    const link = store.one("SELECT root_page_id, space_kind FROM space_mount_links WHERE space_id=?", grant.spaceId);
    const ticketBundle = ticketStore.mint(grant);
    res.json({
      space: summary,
      remoteUserId: grant.userId,
      rootPageId: link?.root_page_id ? String(link.root_page_id) : detected.rootPageId,
      spaceName: detected.spaceName,
      spaceKind: (link?.space_kind ? String(link.space_kind) : detected.spaceKind) as MountSpaceKind,
      allowAgent: grant.allowAgent,
      wsTicket: ticketBundle.wsTicket,
      mediaTicket: ticketBundle.mediaTicket,
      ticketExpiresAt: ticketBundle.expiresAt,
    });
  });

  app.post("/api/mount/ticket", (req, res) => {
    const grant = requireActiveMountGrant(store, ctx.actor(req));
    res.json(ticketStore.mint(grant));
  });

  app.post("/api/mount/revoke", (req, res) => {
    const who = ctx.actor(req);
    if (!who.mountGrantId || !who.mountSpaceId) {
      fail(403, "需要有效的跨实例挂载凭证。", "forbidden");
    }
    const input = parseBody(revokeSelfSchema, req.body ?? {});
    const grantId = who.mountGrantId;
    const spaceId = who.mountSpaceId;
    store.transaction(() => {
      store.db.prepare("UPDATE mount_grants SET revoked_at=? WHERE id=?").run(nowIso(now()), grantId);
      if (input.leave) {
        const member = store.one("SELECT role FROM members WHERE space_id=? AND user_id=?", spaceId, who.user.id);
        if (member && member.role !== "owner") {
          store.db.prepare("DELETE FROM members WHERE space_id=? AND user_id=?").run(spaceId, who.user.id);
        }
      }
    });
    ticketStore.clearForGrant(grantId);
    store.collaboration.notifyPermissionChange({ scope: spaceId, userId: who.user.id });
    res.json({ ok: true });
  });
}

export function attachHostMountRoutes(app: Express, deps: HostMountRoutesDeps): void {
  attachHostLinkRoutes(app, deps);
  attachHostApprovalRoutes(app, deps);
  attachHostHandshakeRoutes(app, deps);
  attachHostRuntimeRoutes(app, deps);
}
