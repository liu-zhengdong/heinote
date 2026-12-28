import type { IncomingMessage } from "node:http";
import type { Express, Request } from "express";
import { z } from "zod";
import type { SpaceRole } from "../src/core/types.ts";
import type { SocketCredentials } from "./collaboration-socket.ts";
import { fail, hash, id, secret, type Actor, type Row, type Store, type User } from "./store.ts";

/** ITEM-89: Cross-instance remote mount identity, grant persistence, short-lived
 *  WS/media ticket store, space metadata detection, and strict path allowlists. */

export type { SpaceRole };

export const MOUNT_TOKEN_PREFIX = "hm_";
export const MOUNT_BROWSER_COOKIE = "notes_mount_browser";
export const FLOW_TTL_MS = 10 * 60 * 1000;
export const REQUEST_TTL_MS = 14 * 86_400_000;
const WS_TICKET_TTL_MS = 2 * 60 * 1000;
const MEDIA_TICKET_TTL_MS = 15 * 60 * 1000;
const MAX_TICKETS = 20_000;

export type MountSpaceKind = "knowledge_base" | "database" | "space";

export interface MountLinkDto {
  id: string;
  token: string;
  spaceId: string;
  rootPageId: string | null;
  spaceName: string;
  spaceKind: MountSpaceKind;
  defaultRole: "editor" | "viewer";
  requireApproval: boolean;
  allowAgent: boolean;
  enabled: boolean;
  mountPath: string;
  createdAt: string;
  updatedAt: string;
}

export interface MountGrantDto {
  id: string;
  spaceId: string;
  userId: string;
  handle: string;
  displayName: string;
  avatarUrl: string | null;
  peerOrigin: string;
  role: SpaceRole;
  allowAgent: boolean;
  createdAt: string;
  lastUsedAt: string | null;
}

export interface MountJoinRequestDto {
  id: string;
  linkId: string;
  spaceId: string;
  spaceName: string;
  spaceKind: MountSpaceKind;
  peerOrigin: string;
  requester: {
    id: string;
    handle: string;
    displayName: string;
    avatarUrl: string | null;
  };
  note: string;
  createdAt: string;
  expiresAt: string;
}

export interface RemoteMountRecordDto {
  id: string;
  remoteOrigin: string;
  remoteSpaceId: string;
  remoteRootPageId: string | null;
  spaceName: string;
  spaceKind: MountSpaceKind;
  remoteRole: SpaceRole;
  remoteUserId: string;
  allowAgent: boolean;
  createdAt: string;
  updatedAt: string;
  mountToken?: string;
}

export interface ActiveMountGrant {
  id: string;
  spaceId: string;
  userId: string;
  peerOrigin: string;
  role: SpaceRole;
  allowAgent: boolean;
}

interface MountTicketEntry {
  kind: "ws" | "media";
  grantId: string;
  spaceId: string;
  userId: string;
  peerOrigin: string;
  expires: number;
  used?: boolean;
}

export interface MountTicketBundle {
  wsTicket: string;
  mediaTicket: string;
  expiresAt: string;
}

export interface MountTicketStore {
  mint(grant: { id: string; spaceId: string; userId: string; peerOrigin: string }): MountTicketBundle;
  getMediaTicket(rawTicket: string): MountTicketEntry | undefined;
  consumeWsTicket(rawTicket: string): MountTicketEntry | undefined;
  clearForGrant(grantId: string): void;
  clearForMember(spaceId: string, userId: string): void;
}

export interface MountAuthRuntime {
  store: Store;
  ticketStore: MountTicketStore;
  now: () => number;
}

export interface RemoteMountsContext {
  store: Store;
  actor: (req: Request) => Actor;
  sessionUser: (req: Request) => User | undefined;
  publicUrl?: string;
  secure: boolean;
  now?: () => number;
}

export interface RemoteMountsManager {
  isMountTokenHeader(authHeader: string | undefined): boolean;
  isAllowedCorsOrigin(origin: string | undefined): boolean;
  isMountAccessiblePath(path: string, method: string): boolean;
  resolveMountActor(req: Request): Actor | undefined;
  resolveMountSocketCredentials(req: IncomingMessage): SocketCredentials | undefined;
  resolveMountSocketActor(creds: SocketCredentials): Actor;
  revokeGrantsForMember(spaceId: string, userId: string): void;
  revokeGrantsForSpace(spaceId: string): void;
  attach(app: Express): void;
}

export const nowIso = (ts: number): string => new Date(ts).toISOString();

export const parseBody = <T>(schema: z.ZodType<T>, value: unknown): T => {
  const result = schema.safeParse(value);
  if (!result.success) fail(400, result.error.issues[0]?.message ?? "请求参数无效。", "bad_request");
  return result.data;
};

export const selfOrigin = (publicUrl: string | undefined, req: Request): string =>
  publicUrl ? new URL(publicUrl).origin : `${req.protocol}://${req.get("host") ?? ""}`;

export const requireBrowserUser = (ctx: RemoteMountsContext, req: Request): User => {
  if (req.headers.authorization) fail(403, "此操作仅支持浏览器登录会话。", "forbidden");
  const user = ctx.sessionUser(req);
  if (!user) fail(401, "请先登录。", "unauthorized");
  return user;
};

export const isMountTokenHeader = (authHeader: string | undefined): boolean =>
  Boolean(authHeader && /^Bearer (.+)$/.exec(authHeader)?.[1]?.startsWith(MOUNT_TOKEN_PREFIX));

const MEDIA_TICKET_PATTERNS = [
  /^\/api\/files\/[^/]+\/?$/,
  /^\/api\/account\/avatars\/[^/]+\/[^/]+\/?$/,
  /^\/api\/tokens\/[^/]+\/avatar\/[^/]+\/?$/,
];

export const isMediaTicketPath = (path: string, method: string): boolean =>
  (method === "GET" || method === "HEAD") && MEDIA_TICKET_PATTERNS.some((re) => re.test(path));

/** Strict route allowlist for `hm_` cross-instance mount tokens.
 *  Never grants access to admin, account settings, auth, tokens, shares,
 *  KB admin mutations, memos, todos, imports, or other spaces. */
const MOUNT_ROUTE_ALLOWLIST: ReadonlyArray<{ test: (path: string) => boolean; methods?: readonly string[] }> = [
  { test: (p) => p === "/api/mount/bootstrap", methods: ["GET"] },
  { test: (p) => p === "/api/mount/ticket" || p === "/api/mount/revoke", methods: ["POST"] },
  { test: (p) => p === "/api/records/locate", methods: ["GET"] },
  { test: (p) => p === "/api/records/batch", methods: ["POST"] },
  { test: (p) => /^\/api\/records\/[^/]+\/[^/]+\/?$/.test(p), methods: ["GET"] },
  { test: (p) => /^\/api\/records\/[^/]+\/[^/]+\/[^/]+\/?$/.test(p), methods: ["POST"] },
  { test: (p) => /^\/api\/collaboration\/[^/]+\/[^/]+(?:\/ops)?\/?$/.test(p), methods: ["GET"] },
  { test: (p) => /^\/api\/pages\/[^/]+\/purge\/?$/.test(p), methods: ["POST"] },
  { test: (p) => /^\/api\/spaces\/[^/]+\/roster\/?$/.test(p), methods: ["GET"] },
  { test: (p) => /^\/api\/spaces\/[^/]+\/presence\/?$/.test(p), methods: ["GET", "POST"] },
  { test: (p) => /^\/api\/spaces\/[^/]+\/leave\/?$/.test(p), methods: ["POST"] },
  { test: (p) => /^\/api\/files\/uploads(?:\/[^/]+(?:\/(?:parts\/\d+|complete))?)?\/?$/.test(p) },
  { test: (p) => p === "/api/files/clone", methods: ["POST"] },
  { test: (p) => /^\/api\/files\/[^/]+\/list\/?$/.test(p), methods: ["GET"] },
  { test: (p) => /^\/api\/files\/[^/]+\/?$/.test(p), methods: ["GET", "PUT", "HEAD"] },
  { test: (p) => /^\/api\/account\/avatars\/[^/]+\/[^/]+\/?$/.test(p), methods: ["GET", "HEAD"] },
  { test: (p) => /^\/api\/tokens\/[^/]+\/avatar\/[^/]+\/?$/.test(p), methods: ["GET", "HEAD"] },
  { test: (p) => /^\/api\/v1\/pages\/[^/]+(?:\/.*)?$/.test(p) },
  { test: (p) => /^\/api\/v1\/databases\/[^/]+(?:\/.*)?$/.test(p) },
  { test: (p) => p === "/api/v1/search" || p === "/api/v1/agents" || p === "/api/v1/chat/unread", methods: ["GET"] },
  { test: (p) => /^\/api\/v1\/files(?:\/.*)?$/.test(p) },
];

export function isMountAccessiblePath(path: string, method: string): boolean {
  const m = method.toUpperCase();
  return MOUNT_ROUTE_ALLOWLIST.some((rule) => (!rule.methods || rule.methods.includes(m)) && rule.test(path));
}

export function detectSpaceKindAndRoot(
  store: Store,
  spaceId: string,
): { spaceKind: MountSpaceKind; rootPageId: string | null; spaceName: string } {
  const space = store.one("SELECT name FROM spaces WHERE id=?", spaceId);
  const spaceName = space ? String(space.name) : "共享空间";
  const kb = store.knowledgeBases.get(spaceId);
  if (kb) return { spaceKind: "knowledge_base", rootPageId: kb.homePageId, spaceName };

  const rows = store.all("SELECT id, value FROM records WHERE scope=? AND collection='pages' ORDER BY id ASC", spaceId);
  const roots: Array<{ id: string; kind: string; title: string; archived: boolean }> = [];
  for (const row of rows) {
    try {
      const value = JSON.parse(String(row.value)) as Record<string, unknown>;
      if (value.share_space_id === spaceId) {
        roots.push({
          id: String(row.id),
          kind: String(value.kind ?? "document"),
          title: String(value.title ?? "").trim(),
          archived: Boolean(value.archived_at),
        });
      }
    } catch { /* ignore malformed */ }
  }
  const primary = roots.find((r) => !r.archived) ?? roots[0];
  if (!primary) return { spaceKind: "space", rootPageId: null, spaceName };
  return {
    spaceKind: primary.kind === "database" ? "database" : "space",
    rootPageId: primary.id,
    spaceName: primary.title || spaceName,
  };
}

export function mapLinkRow(store: Store, row: Row): MountLinkDto {
  const spaceId = String(row.space_id);
  const detected = detectSpaceKindAndRoot(store, spaceId);
  const token = String(row.token);
  return {
    id: String(row.id),
    token,
    spaceId,
    rootPageId: row.root_page_id ? String(row.root_page_id) : detected.rootPageId,
    spaceName: detected.spaceName,
    spaceKind: String(row.space_kind || detected.spaceKind) as MountSpaceKind,
    defaultRole: row.default_role === "viewer" ? "viewer" : "editor",
    requireApproval: Number(row.require_approval) !== 0,
    allowAgent: Number(row.allow_agent) !== 0,
    enabled: Number(row.enabled) !== 0,
    mountPath: `/m/${token}`,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function mapRemoteMountRow(row: Row, includeToken: boolean): RemoteMountRecordDto {
  const base: RemoteMountRecordDto = {
    id: String(row.id),
    remoteOrigin: String(row.remote_origin),
    remoteSpaceId: String(row.remote_space_id),
    remoteRootPageId: row.remote_root_page_id ? String(row.remote_root_page_id) : null,
    spaceName: String(row.space_name),
    spaceKind: String(row.space_kind) as MountSpaceKind,
    remoteRole: String(row.remote_role) as SpaceRole,
    remoteUserId: String(row.remote_user_id),
    allowAgent: Number(row.allow_agent) !== 0,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
  if (includeToken) base.mountToken = String(row.mount_token);
  return base;
}

export function createMountTicketStore(now: () => number): MountTicketStore {
  const tickets = new Map<string, MountTicketEntry>();

  const prune = () => {
    const ts = now();
    for (const [k, entry] of tickets) {
      if (entry.expires <= ts || entry.used) tickets.delete(k);
    }
  };

  return {
    mint(grant) {
      prune();
      if (tickets.size >= MAX_TICKETS) {
        const drop = tickets.size - MAX_TICKETS + 2;
        let removed = 0;
        for (const key of tickets.keys()) {
          tickets.delete(key);
          if (++removed >= drop) break;
        }
      }
      const ts = now();
      const wsTicket = secret();
      const mediaTicket = secret();
      const base = { grantId: grant.id, spaceId: grant.spaceId, userId: grant.userId, peerOrigin: grant.peerOrigin };
      tickets.set(hash(wsTicket), { ...base, kind: "ws", expires: ts + WS_TICKET_TTL_MS });
      const mediaExpires = ts + MEDIA_TICKET_TTL_MS;
      tickets.set(hash(mediaTicket), { ...base, kind: "media", expires: mediaExpires });
      return { wsTicket, mediaTicket, expiresAt: nowIso(mediaExpires) };
    },
    getMediaTicket(rawTicket) {
      const entry = tickets.get(hash(rawTicket));
      return entry && entry.kind === "media" && entry.expires > now() ? entry : undefined;
    },
    consumeWsTicket(rawTicket) {
      const key = hash(rawTicket);
      const entry = tickets.get(key);
      if (!entry || entry.kind !== "ws" || entry.used || entry.expires <= now()) return undefined;
      entry.used = true;
      tickets.delete(key);
      return entry;
    },
    clearForGrant(grantId) {
      for (const [k, entry] of tickets) {
        if (entry.grantId === grantId) tickets.delete(k);
      }
    },
    clearForMember(spaceId, userId) {
      for (const [k, entry] of tickets) {
        if (entry.spaceId === spaceId && entry.userId === userId) tickets.delete(k);
      }
    },
  };
}

const ACTIVE_GRANT_SELECT = `SELECT g.id, g.space_id, g.user_id, g.peer_origin, g.allow_agent, m.role
  FROM mount_grants g
  JOIN members m ON m.space_id = g.space_id AND m.user_id = g.user_id`;

function mapActiveGrantRow(row: Row | undefined): ActiveMountGrant | undefined {
  if (!row) return undefined;
  return {
    id: String(row.id),
    spaceId: String(row.space_id),
    userId: String(row.user_id),
    peerOrigin: String(row.peer_origin),
    role: String(row.role) as SpaceRole,
    allowAgent: Number(row.allow_agent) !== 0,
  };
}

export function loadActiveGrantById(store: Store, grantId: string): ActiveMountGrant | undefined {
  return mapActiveGrantRow(store.one(`${ACTIVE_GRANT_SELECT} WHERE g.id=? AND g.revoked_at IS NULL`, grantId));
}

export function loadActiveGrantByToken(store: Store, rawToken: string): ActiveMountGrant | undefined {
  return mapActiveGrantRow(store.one(`${ACTIVE_GRANT_SELECT} WHERE g.token_hash=? AND g.revoked_at IS NULL`, hash(rawToken)));
}

function requireGrantOrClearTickets(rt: MountAuthRuntime, grantId: string): ActiveMountGrant {
  const grant = loadActiveGrantById(rt.store, grantId);
  if (!grant) {
    rt.ticketStore.clearForGrant(grantId);
    fail(401, "远程挂载凭证已失效或被撤销。", "mount_revoked");
  }
  return grant;
}

export function buildMountActor(store: Store, grant: ActiveMountGrant, readOnlyOverride = false): Actor {
  const user = store.userById(grant.userId);
  if (!user) fail(401, "挂载身份不存在。", "unauthorized");
  if (store.isUserDisabled(user.id)) fail(403, "此账号已被管理员停用。", "account_disabled");
  return {
    user,
    tokenAccess: readOnlyOverride || grant.role === "viewer" ? "read" : "write",
    tokenAllowedScopes: [grant.spaceId],
    mountGrantId: grant.id,
    mountSpaceId: grant.spaceId,
    mountPeerOrigin: grant.peerOrigin,
  };
}

export function isAllowedCorsOrigin(store: Store, origin: string | undefined): boolean {
  if (!origin) return false;
  // Allow known peer origins (including recently revoked grants) to read CORS
  // error responses such as 401 mount_revoked rather than opaque network errors.
  return Boolean(store.one("SELECT 1 FROM mount_grants WHERE peer_origin=? LIMIT 1", origin));
}

export function resolveMountActor(rt: MountAuthRuntime, req: Request): Actor | undefined {
  if (req.headers.authorization && isMountTokenHeader(req.headers.authorization)) {
    const rawToken = /^Bearer (.+)$/.exec(req.headers.authorization)?.[1] ?? "";
    const grant = loadActiveGrantByToken(rt.store, rawToken);
    if (!grant) fail(401, "远程挂载凭证已失效或被撤销。", "mount_revoked");
    const reqOrigin = req.get("origin");
    if (reqOrigin && reqOrigin !== grant.peerOrigin) {
      fail(403, "挂载来源站点与授权来源不匹配。", "origin_mismatch");
    }
    if (!isMountAccessiblePath(req.path, req.method)) {
      fail(403, "远程挂载凭证不可访问此接口。", "forbidden");
    }
    rt.store.db.prepare("UPDATE mount_grants SET last_used_at=? WHERE id=?").run(nowIso(rt.now()), grant.id);
    return buildMountActor(rt.store, grant);
  }

  const rawTicket = typeof req.query.mount_ticket === "string" ? req.query.mount_ticket.trim() : "";
  if (rawTicket && isMediaTicketPath(req.path, req.method)) {
    const entry = rt.ticketStore.getMediaTicket(rawTicket);
    if (!entry) fail(401, "媒体访问票据已过期。", "mount_ticket_expired");
    const reqOrigin = req.get("origin");
    if (reqOrigin && reqOrigin !== entry.peerOrigin) {
      fail(403, "媒体票据来源不匹配。", "origin_mismatch");
    }
    return buildMountActor(rt.store, requireGrantOrClearTickets(rt, entry.grantId), true);
  }

  return undefined;
}

export function resolveMountSocketCredentials(rt: MountAuthRuntime, req: IncomingMessage): SocketCredentials | undefined {
  const parsedUrl = new URL(req.url ?? "", "http://localhost");
  const rawTicket = parsedUrl.searchParams.get("mount_ticket")?.trim();
  if (!rawTicket) return undefined;
  const entry = rt.ticketStore.consumeWsTicket(rawTicket);
  if (!entry) fail(401, "实时连接票据无效或已过期。", "mount_ticket_expired");
  const reqOrigin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
  if (reqOrigin && reqOrigin !== entry.peerOrigin) {
    fail(403, "实时连接来源与挂载授权不匹配。", "origin_mismatch");
  }
  const grant = requireGrantOrClearTickets(rt, entry.grantId);
  return {
    userId: grant.userId,
    mountGrantId: grant.id,
    mountSpaceId: grant.spaceId,
    mountPeerOrigin: grant.peerOrigin,
  };
}

export function resolveMountSocketActor(rt: MountAuthRuntime, creds: SocketCredentials): Actor {
  if (!creds.mountGrantId) fail(401, "挂载实时会话无效。", "unauthorized");
  return buildMountActor(rt.store, requireGrantOrClearTickets(rt, creds.mountGrantId));
}

export function revokeGrantsForMember(rt: MountAuthRuntime, spaceId: string, userId: string): void {
  rt.store.db
    .prepare("UPDATE mount_grants SET revoked_at=? WHERE space_id=? AND user_id=? AND revoked_at IS NULL")
    .run(nowIso(rt.now()), spaceId, userId);
  rt.ticketStore.clearForMember(spaceId, userId);
}

export function revokeGrantsForSpace(rt: MountAuthRuntime, spaceId: string): void {
  const grants = rt.store.all("SELECT id, user_id FROM mount_grants WHERE space_id=? AND revoked_at IS NULL", spaceId);
  rt.store.db
    .prepare("UPDATE mount_grants SET revoked_at=? WHERE space_id=? AND revoked_at IS NULL")
    .run(nowIso(rt.now()), spaceId);
  for (const row of grants) rt.ticketStore.clearForGrant(String(row.id));
  rt.store.collaboration.notifyPermissionChange({ scope: spaceId });
}

export function listGrantsForSpace(store: Store, spaceId: string): MountGrantDto[] {
  const rows = store.all(
    `SELECT g.id, g.space_id, g.user_id, g.peer_origin, g.allow_agent, g.created_at, g.last_used_at, m.role
     FROM mount_grants g
     JOIN members m ON m.space_id = g.space_id AND m.user_id = g.user_id
     WHERE g.space_id=? AND g.revoked_at IS NULL
     ORDER BY g.created_at DESC`,
    spaceId,
  );
  const out: MountGrantDto[] = [];
  for (const row of rows) {
    const user = store.userById(String(row.user_id));
    if (!user) continue;
    out.push({
      id: String(row.id),
      spaceId: String(row.space_id),
      userId: user.id,
      handle: user.handle,
      displayName: user.displayName,
      avatarUrl: user.avatarUrl ?? null,
      peerOrigin: String(row.peer_origin),
      role: String(row.role) as SpaceRole,
      allowAgent: Number(row.allow_agent) !== 0,
      createdAt: String(row.created_at),
      lastUsedAt: row.last_used_at ? String(row.last_used_at) : null,
    });
  }
  return out;
}

export function listPendingRequestsForOwner(
  store: Store,
  now: () => number,
  ownerId: string,
  spaceId?: string,
): MountJoinRequestDto[] {
  const ts = now();
  const rows = spaceId
    ? store.all(
        `SELECT r.* FROM mount_join_requests r
         JOIN space_mount_links l ON l.id = r.link_id
         WHERE r.space_id=? AND r.status='pending' AND r.expires>? AND l.enabled=1
         ORDER BY r.created_at DESC`,
        spaceId,
        ts,
      )
    : store.all(
        `SELECT r.* FROM mount_join_requests r
         JOIN space_mount_links l ON l.id = r.link_id
         JOIN members m ON m.space_id = r.space_id AND m.user_id=? AND m.role IN ('owner', 'admin')
         WHERE r.status='pending' AND r.expires>? AND l.enabled=1
         ORDER BY r.created_at DESC`,
        ownerId,
        ts,
      );
  const result: MountJoinRequestDto[] = [];
  for (const row of rows) {
    const requester = store.userById(String(row.requester_id));
    if (!requester) continue;
    const detected = detectSpaceKindAndRoot(store, String(row.space_id));
    result.push({
      id: String(row.id),
      linkId: String(row.link_id),
      spaceId: String(row.space_id),
      spaceName: detected.spaceName,
      spaceKind: detected.spaceKind,
      peerOrigin: String(row.peer_origin),
      requester: {
        id: requester.id,
        handle: requester.handle,
        displayName: requester.displayName,
        avatarUrl: requester.avatarUrl ?? null,
      },
      note: String(row.note ?? ""),
      createdAt: String(row.created_at),
      expiresAt: nowIso(Number(row.expires)),
    });
  }
  return result;
}

export function issueGrantForMember(
  rt: MountAuthRuntime,
  params: {
    link: Row;
    userId: string;
    peerOrigin: string;
    pubKeyHash: string;
    role: SpaceRole;
    selfOriginUrl: string;
  },
) {
  const { store, ticketStore, now } = rt;
  const { link, userId, peerOrigin, pubKeyHash, role, selfOriginUrl } = params;
  const spaceId = String(link.space_id);
  const grantId = id();
  const rawToken = `${MOUNT_TOKEN_PREFIX}${secret()}`;
  const ts = nowIso(now());
  const allowAgent = Number(link.allow_agent ?? 0) !== 0;

  store.transaction(() => {
    const prior = store.all(
      "SELECT id FROM mount_grants WHERE space_id=? AND user_id=? AND peer_origin=? AND revoked_at IS NULL",
      spaceId,
      userId,
      peerOrigin,
    );
    if (prior.length) {
      store.db
        .prepare("UPDATE mount_grants SET revoked_at=? WHERE space_id=? AND user_id=? AND peer_origin=? AND revoked_at IS NULL")
        .run(ts, spaceId, userId, peerOrigin);
      for (const p of prior) ticketStore.clearForGrant(String(p.id));
    }
    store.db
      .prepare(
        `INSERT INTO mount_grants(id, token_hash, link_id, space_id, user_id, peer_origin, peer_public_key_hash, allow_agent, created_at)
         VALUES(?,?,?,?,?,?,?,?,?)`,
      )
      .run(grantId, hash(rawToken), String(link.id), spaceId, userId, peerOrigin, pubKeyHash, allowAgent ? 1 : 0, ts);
    store.db
      .prepare(
        `UPDATE mount_join_requests
         SET status='approved', granted_role=?, resolved_at=?
         WHERE space_id=? AND requester_id=? AND status='pending'`,
      )
      .run(role === "viewer" ? "viewer" : "editor", ts, spaceId, userId);
  });

  const detected = detectSpaceKindAndRoot(store, spaceId);
  const payload = {
    v: 1,
    remoteOrigin: selfOriginUrl,
    remoteSpaceId: spaceId,
    remoteRootPageId: link.root_page_id ? String(link.root_page_id) : detected.rootPageId,
    spaceName: detected.spaceName,
    spaceKind: String(link.space_kind || detected.spaceKind) as MountSpaceKind,
    remoteRole: role,
    remoteUserId: userId,
    allowAgent,
    mountToken: rawToken,
  };
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  return {
    grantId,
    mount: payload,
    redirectUrl: `${peerOrigin}/?mount_complete=1#grant=${encoded}`,
  };
}
