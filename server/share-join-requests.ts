import type { Express, Request } from "express";
import { z } from "zod";
import { fail, id, type Actor, type Row, type Store, type User } from "./store.ts";
import { transferPageTree } from "./tree-transfer.ts";

const REQUEST_TTL_MS = 14 * 86_400_000;
const CREATE_WINDOW_MS = 10 * 60_000;
const CREATE_PER_USER = 20;
const MAX_PENDING_PER_OWNER = 200;

const createJoinSchema = z.object({
  note: z.string().trim().max(200).optional().default(""),
}).strict();

const resolveJoinSchema = z.object({
  decision: z.enum(["approve", "reject"]),
  role: z.enum(["editor", "viewer"]).default("editor"),
}).strict();

interface JoinRequestRow extends Row {
  id: string;
  share_id: string;
  owner_id: string;
  page_id: string;
  requester_id: string;
  note: string;
  status: "pending" | "approved" | "rejected" | "cancelled" | "revoked";
  granted_role: string | null;
  resolved_by: string | null;
  created_at: string;
  expires: number;
  resolved_at: string | null;
}

export interface OwnerJoinRequestDto {
  id: string;
  shareId: string;
  pageId: string;
  pageTitle: string;
  pageIcon: string;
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

export interface ViewerJoinRequestDto {
  id: string;
  status: "pending" | "rejected";
  note: string;
  createdAt: string;
  expiresAt: string;
  resolvedAt: string | null;
}

const nowIso = () => new Date().toISOString();

const parse = <T>(schema: z.ZodType<T>, value: unknown): T => {
  const result = schema.safeParse(value);
  if (!result.success) fail(400, result.error.issues[0]?.message ?? "请求参数无效。", "bad_request");
  return result.data;
};

const windowFor = (log: Map<string, number[]>, key: string, now: number): number[] => {
  const kept = (log.get(key) ?? []).filter((at) => now - at < CREATE_WINDOW_MS);
  log.set(key, kept);
  return kept;
};

/** Live pending join requests addressed to `ownerId`, ignoring shares or pages
 *  that are trashed, purging, missing, or inside a knowledge base. */
export function pendingJoinRequestsForOwner(store: Store, ownerId: string, pageId?: string): OwnerJoinRequestDto[] {
  const owner = store.userById(ownerId);
  if (!owner) return [];
  const ownerActor: Actor = { user: owner };
  const rows = (pageId
    ? store.all(
        `SELECT r.* FROM share_join_requests r
         JOIN shares s ON s.id = r.share_id
         WHERE r.owner_id=? AND r.page_id=? AND r.status='pending' AND r.expires>?
         ORDER BY r.created_at DESC`,
        ownerId,
        pageId,
        Date.now(),
      )
    : store.all(
        `SELECT r.* FROM share_join_requests r
         JOIN shares s ON s.id = r.share_id
         WHERE r.owner_id=? AND r.status='pending' AND r.expires>?
         ORDER BY r.created_at DESC`,
        ownerId,
        Date.now(),
      )) as JoinRequestRow[];

  const result: OwnerJoinRequestDto[] = [];
  for (const row of rows) {
    let found;
    try {
      found = store.page(ownerActor, String(row.page_id));
    } catch {
      continue;
    }
    const trash = store.pageTrashState(found.scope, found.page.id);
    if (trash.archived || trash.purging || store.knowledgeBases.get(found.scope)) continue;
    if (!found.scope.startsWith("user:") && store.role(ownerActor, found.scope) !== "owner") continue;
    const requester = store.userById(String(row.requester_id));
    if (!requester) continue;
    result.push({
      id: String(row.id),
      shareId: String(row.share_id),
      pageId: String(row.page_id),
      pageTitle: found.page.title.trim() || "Untitled",
      pageIcon: found.page.icon || "",
      requester: {
        id: requester.id,
        handle: requester.handle,
        displayName: requester.displayName,
        avatarUrl: requester.avatarUrl,
      },
      note: String(row.note ?? ""),
      createdAt: String(row.created_at),
      expiresAt: new Date(Number(row.expires)).toISOString(),
    });
  }
  return result;
}

/** Public-share viewer status derived from the optional browser session. */
export function viewerStateForPublicShare(
  store: Store,
  shareRow: Row,
  actualScope: string,
  viewerUser: User | undefined,
): {
  user: { id: string; handle: string; displayName: string; avatarUrl: string | null } | null;
  membership: "none" | "owner" | "admin" | "editor" | "viewer";
  joinRequest: ViewerJoinRequestDto | null;
} {
  if (!viewerUser) return { user: null, membership: "none", joinRequest: null };
  const ownerId = String(shareRow.user_id);
  const pageId = String(shareRow.page_id);
  let membership: "none" | "owner" | "admin" | "editor" | "viewer" = "none";
  if (viewerUser.id === ownerId) {
    membership = "owner";
  } else if (!actualScope.startsWith("user:")) {
    const row = store.one("SELECT role FROM members WHERE space_id=? AND user_id=?", actualScope, viewerUser.id);
    if (row) membership = String(row.role) as "owner" | "admin" | "editor" | "viewer";
  }

  let joinRequest: ViewerJoinRequestDto | null = null;
  if (membership === "none") {
    const latest = store.one(
      `SELECT * FROM share_join_requests
       WHERE requester_id=? AND owner_id=? AND page_id=?
       ORDER BY created_at DESC LIMIT 1`,
      viewerUser.id,
      ownerId,
      pageId,
    ) as JoinRequestRow | undefined;
    if (latest) {
      const now = Date.now();
      if (latest.status === "pending" && Number(latest.expires) > now) {
        joinRequest = {
          id: String(latest.id),
          status: "pending",
          note: String(latest.note ?? ""),
          createdAt: String(latest.created_at),
          expiresAt: new Date(Number(latest.expires)).toISOString(),
          resolvedAt: null,
        };
      } else if (
        latest.status === "rejected"
        && latest.resolved_at
        && Date.parse(String(latest.resolved_at)) > now - 30 * 86_400_000
      ) {
        joinRequest = {
          id: String(latest.id),
          status: "rejected",
          note: String(latest.note ?? ""),
          createdAt: String(latest.created_at),
          expiresAt: new Date(Number(latest.expires)).toISOString(),
          resolvedAt: String(latest.resolved_at),
        };
      }
    }
  }

  return {
    user: {
      id: viewerUser.id,
      handle: viewerUser.handle,
      displayName: viewerUser.displayName,
      avatarUrl: viewerUser.avatarUrl,
    },
    membership,
    joinRequest,
  };
}

export function attachShareJoinRequests(
  app: Express,
  {
    store,
    actor,
    sessionUser,
    notifyOwner,
    notifyRequester,
  }: {
    store: Store;
    actor: (req: Request) => Actor;
    sessionUser: (req: Request) => User | undefined;
    notifyOwner: (userId: string, event?: { kind: "created" | "updated"; request?: OwnerJoinRequestDto }) => void;
    notifyRequester: (
      userId: string,
      detail: { requestId: string; decision: "approve" | "reject"; pageId: string; pageTitle: string; spaceId?: string; role?: string },
    ) => void;
  },
): void {
  const browserActor = (req: Request): Actor => {
    const who = actor(req);
    if (who.tokenAccess !== undefined) fail(403, "公开分享审批使用浏览器登录会话。", "forbidden");
    return who;
  };
  const browserUser = (req: Request): User => {
    if (req.headers.authorization) fail(403, "加入申请使用浏览器登录会话。", "forbidden");
    const user = sessionUser(req);
    if (!user) fail(401, "请先登录。", "unauthorized");
    return user;
  };

  const createLog = new Map<string, number[]>();

  app.post("/api/public/:token/join-requests", (req, res) => {
    const requester = browserUser(req);
    const token = String(req.params.token ?? "");
    const input = parse(createJoinSchema, req.body ?? {});

    const { owner, root, scope } = store.shareTree(token);
    const share = store.shareByKey(token);
    if (!share) fail(404, "分享链接已失效。", "not_found");
    if (String(share.presentation ?? "share") === "site" || Number(share.allow_join ?? 1) === 0) {
      fail(403, "该公开链接未开放加入共建。", "join_disabled");
    }

    if (requester.id === owner.id) {
      res.json({ status: "already_member", role: "owner", pageId: root.id });
      return;
    }
    if (!scope.startsWith("user:")) {
      const existingMember = store.one("SELECT role FROM members WHERE space_id=? AND user_id=?", scope, requester.id);
      if (existingMember) {
        res.json({ status: "already_member", role: String(existingMember.role), pageId: root.id });
        return;
      }
    }

    const existing = store.one(
      `SELECT * FROM share_join_requests
       WHERE requester_id=? AND owner_id=? AND page_id=? AND status='pending' AND expires>?
       ORDER BY created_at DESC LIMIT 1`,
      requester.id,
      owner.id,
      root.id,
      Date.now(),
    ) as JoinRequestRow | undefined;

    if (existing) {
      let currentNote = String(existing.note ?? "");
      if (input.note && input.note !== currentNote) {
        store.db.prepare("UPDATE share_join_requests SET note=? WHERE id=?").run(input.note, String(existing.id));
        currentNote = input.note;
        notifyOwner(owner.id, { kind: "updated" });
      }
      res.json({
        status: "pending",
        created: false,
        request: {
          id: String(existing.id),
          status: "pending",
          note: currentNote,
          createdAt: String(existing.created_at),
          expiresAt: new Date(Number(existing.expires)).toISOString(),
          resolvedAt: null,
        } satisfies ViewerJoinRequestDto,
      });
      return;
    }

    const nowMs = Date.now();
    if (windowFor(createLog, requester.id, nowMs).length >= CREATE_PER_USER) {
      fail(429, "申请过于频繁，请稍后再试。", "rate_limited");
    }
    const ownerPendingCount = Number(
      store.one(
        "SELECT COUNT(*) AS n FROM share_join_requests WHERE owner_id=? AND status='pending' AND expires>?",
        owner.id,
        nowMs,
      )?.n ?? 0,
    );
    if (ownerPendingCount >= MAX_PENDING_PER_OWNER) {
      fail(429, "页面拥有者待处理申请过多，请稍后再试。", "rate_limited");
    }

    const requestId = id();
    const createdAt = nowIso();
    const expires = nowMs + REQUEST_TTL_MS;

    const createdResult = store.transaction(() => {
      const duplicate = store.one(
        `SELECT * FROM share_join_requests
         WHERE requester_id=? AND owner_id=? AND page_id=? AND status='pending' AND expires>?
         ORDER BY created_at DESC LIMIT 1`,
        requester.id,
        owner.id,
        root.id,
        nowMs,
      ) as JoinRequestRow | undefined;
      if (duplicate) return { created: false as const, row: duplicate };
      store.db.prepare(
        `INSERT INTO share_join_requests(id,share_id,owner_id,page_id,requester_id,note,status,created_at,expires)
         VALUES(?,?,?,?,?,?,'pending',?,?)`,
      ).run(requestId, String(share.id), owner.id, root.id, requester.id, input.note, createdAt, expires);
      return {
        created: true as const,
        row: store.one("SELECT * FROM share_join_requests WHERE id=?", requestId) as JoinRequestRow,
      };
    });

    if (createdResult.created) {
      windowFor(createLog, requester.id, nowMs).push(nowMs);
      const ownerDto: OwnerJoinRequestDto = {
        id: requestId,
        shareId: String(share.id),
        pageId: root.id,
        pageTitle: root.title.trim() || "Untitled",
        pageIcon: root.icon || "",
        requester: {
          id: requester.id,
          handle: requester.handle,
          displayName: requester.displayName,
          avatarUrl: requester.avatarUrl,
        },
        note: input.note,
        createdAt,
        expiresAt: new Date(expires).toISOString(),
      };
      notifyOwner(owner.id, { kind: "created", request: ownerDto });
    }

    const row = createdResult.row;
    res.status(createdResult.created ? 201 : 200).json({
      status: "pending",
      created: createdResult.created,
      request: {
        id: String(row.id),
        status: "pending",
        note: String(row.note ?? ""),
        createdAt: String(row.created_at),
        expiresAt: new Date(Number(row.expires)).toISOString(),
        resolvedAt: null,
      } satisfies ViewerJoinRequestDto,
    });
  });

  app.delete("/api/public/:token/join-requests/mine", (req, res) => {
    const requester = browserUser(req);
    const token = String(req.params.token ?? "");
    const share = store.shareByKey(token);
    if (!share) fail(404, "分享链接已失效。", "not_found");
    const info = store.db.prepare(
      `UPDATE share_join_requests
       SET status='cancelled', resolved_at=?
       WHERE requester_id=? AND owner_id=? AND page_id=? AND status='pending'`,
    ).run(nowIso(), requester.id, String(share.user_id), String(share.page_id));
    if (Number(info.changes) > 0) notifyOwner(String(share.user_id), { kind: "updated" });
    res.json({ ok: true });
  });

  app.get("/api/shares/join-requests", (req, res) => {
    const who = browserActor(req);
    const pageId = typeof req.query.pageId === "string" && req.query.pageId ? req.query.pageId : undefined;
    res.json(pendingJoinRequestsForOwner(store, who.user.id, pageId));
  });

  app.post("/api/shares/join-requests/:id/resolve", (req, res) => {
    const who = browserActor(req);
    const requestId = String(req.params.id ?? "");
    const input = parse(resolveJoinSchema, req.body ?? {});

    let outcome: {
      status: "approved" | "rejected";
      id: string;
      pageId: string;
      pageTitle: string;
      requesterId: string;
      spaceId?: string;
      role?: "editor" | "viewer";
      promoted?: boolean;
      notifyPermission?: boolean;
    };

    try {
      outcome = store.bulkTransaction(() => {
        const row = store.one(
          "SELECT * FROM share_join_requests WHERE id=? AND owner_id=?",
          requestId,
          who.user.id,
        ) as JoinRequestRow | undefined;
        if (!row) fail(404, "加入申请不存在。", "not_found");
        if (row.status !== "pending") fail(409, "该申请已被处理。", "conflict");
        if (Number(row.expires) <= Date.now()) fail(410, "该申请已过期。", "gone");

        const requester = store.userById(String(row.requester_id));
        if (!requester) fail(404, "申请人账号不存在。", "not_found");

        const pageId = String(row.page_id);
        let found;
        try {
          found = store.page(who, pageId);
        } catch {
          if (input.decision === "approve") {
            store.db.prepare("UPDATE share_join_requests SET status='revoked', resolved_by=?, resolved_at=? WHERE id=?").run(who.user.id, nowIso(), requestId);
            fail(409, "页面已不存在，无法批准。", "conflict");
          }
          found = undefined;
        }

        const pageTitle = found?.page.title.trim() || "Untitled";
        const resolvedAt = nowIso();

        if (input.decision === "reject") {
          store.db.prepare(
            "UPDATE share_join_requests SET status='rejected', resolved_by=?, resolved_at=? WHERE id=?",
          ).run(who.user.id, resolvedAt, requestId);
          return {
            status: "rejected" as const,
            id: requestId,
            pageId,
            pageTitle,
            requesterId: requester.id,
          };
        }

        const trash = store.pageTrashState(found!.scope, found!.page.id);
        if (trash.archived || trash.purging || store.knowledgeBases.get(found!.scope)) {
          store.db.prepare("UPDATE share_join_requests SET status='revoked', resolved_by=?, resolved_at=? WHERE id=?").run(who.user.id, resolvedAt, requestId);
          fail(409, "页面在回收站中或不可共享，无法批准。", "conflict");
        }

        let spaceId = found!.scope;
        let promoted = false;
        if (found!.scope === `user:${who.user.id}`) {
          spaceId = id();
          const spaceName = `小黑笔记 · ${pageTitle}`;
          store.db.prepare("INSERT INTO spaces(id,name,owner_id) VALUES(?,?,?)").run(spaceId, spaceName, who.user.id);
          store.db.prepare("INSERT INTO members(space_id,user_id,role) VALUES(?,?,?)").run(spaceId, who.user.id, "owner");
          transferPageTree(store, who, found!.page.id, { action: "share", spaceId });
          promoted = true;
        } else if (store.role(who, found!.scope) !== "owner") {
          fail(403, "只有所有者可以批准加入该页面所在空间。", "forbidden");
        }

        store.db.prepare(
          "INSERT INTO members(space_id,user_id,role) VALUES(?,?,?) ON CONFLICT(space_id,user_id) DO NOTHING",
        ).run(spaceId, requester.id, input.role);
        store.db.prepare(
          "UPDATE invitations SET status='accepted' WHERE space_id=? AND user_id=? AND status='pending'",
        ).run(spaceId, requester.id);
        store.db.prepare(
          `UPDATE share_join_requests
           SET status='approved', granted_role=?, resolved_by=?, resolved_at=?
           WHERE owner_id=? AND requester_id=? AND page_id=? AND status='pending'`,
        ).run(input.role, who.user.id, resolvedAt, who.user.id, requester.id, pageId);

        return {
          status: "approved" as const,
          id: requestId,
          pageId,
          pageTitle,
          requesterId: requester.id,
          spaceId,
          role: input.role,
          promoted,
          notifyPermission: true,
        };
      });
    } catch (error) {
      // Persist revoked status outside a rolled-back approval attempt when target vanished/trashed.
      if (input.decision === "approve") {
        const current = store.one("SELECT status, page_id FROM share_join_requests WHERE id=? AND owner_id=?", requestId, who.user.id);
        if (current && current.status === "pending") {
          let broken = false;
          try {
            const check = store.page(who, String(current.page_id));
            const trash = store.pageTrashState(check.scope, check.page.id);
            if (trash.archived || trash.purging || store.knowledgeBases.get(check.scope)) broken = true;
          } catch {
            broken = true;
          }
          if (broken) {
            store.db.prepare("UPDATE share_join_requests SET status='revoked', resolved_by=?, resolved_at=? WHERE id=?")
              .run(who.user.id, nowIso(), requestId);
            notifyOwner(who.user.id, { kind: "updated" });
          }
        }
      }
      throw error;
    }

    if (outcome.notifyPermission && outcome.spaceId) {
      store.collaboration.notifyPermissionChange({ scope: outcome.spaceId, userId: outcome.requesterId });
    }
    notifyOwner(who.user.id, { kind: "updated" });
    notifyRequester(outcome.requesterId, {
      requestId: outcome.id,
      decision: input.decision,
      pageId: outcome.pageId,
      pageTitle: outcome.pageTitle,
      spaceId: outcome.spaceId,
      role: outcome.role,
    });

    res.json({
      status: outcome.status,
      id: outcome.id,
      pageId: outcome.pageId,
      ...(outcome.spaceId ? { spaceId: outcome.spaceId, role: outcome.role, promoted: outcome.promoted } : {}),
    });
  });
}
