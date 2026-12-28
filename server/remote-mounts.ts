import type { Express } from "express";
import { z } from "zod";
import { parseHttpOrigin } from "./peer-auth.ts";
import {
  MOUNT_TOKEN_PREFIX,
  createMountTicketStore,
  isAllowedCorsOrigin,
  isMountAccessiblePath,
  isMountTokenHeader,
  mapRemoteMountRow,
  nowIso,
  parseBody,
  requireBrowserUser,
  resolveMountActor,
  resolveMountSocketActor,
  resolveMountSocketCredentials,
  revokeGrantsForMember,
  revokeGrantsForSpace,
  selfOrigin,
  type MountAuthRuntime,
  type MountGrantDto,
  type MountJoinRequestDto,
  type MountLinkDto,
  type MountSpaceKind,
  type RemoteMountRecordDto,
  type RemoteMountsContext,
  type RemoteMountsManager,
} from "./remote-mounts-auth.ts";
import { attachHostMountRoutes } from "./remote-mounts-host.ts";
import { fail, id, type Row, type Store } from "./store.ts";

/** ITEM-89: Cross-instance remote space / knowledge base / database mounting.
 *
 *  Zero server-to-server HTTP calls:
 *  - Instance B (host) remains the single source of truth for space content,
 *    OT collaboration, permissions, and attachments (`server/remote-mounts-host.ts`).
 *  - Instance B issues space-scoped, origin-bound `hm_` mount grants after an
 *    offline-verified Ed25519 Browser Messenger handshake (`server/remote-mounts-auth.ts`).
 *  - Instance A (mounter) stores only lightweight `remote_mounts` pointers here;
 *    A's browser connects directly to B with Bearer `hm_` auth + short-lived
 *    WS/media tickets. */

export {
  MOUNT_TOKEN_PREFIX,
  isMountAccessiblePath,
  type MountGrantDto,
  type MountJoinRequestDto,
  type MountLinkDto,
  type MountSpaceKind,
  type RemoteMountRecordDto,
  type RemoteMountsContext,
  type RemoteMountsManager,
};

const saveRemoteMountSchema = z.object({
  remoteOrigin: z.string().trim().min(1).max(512),
  remoteSpaceId: z.string().trim().min(1).max(256),
  remoteRootPageId: z.string().trim().min(1).max(256).nullable().optional(),
  spaceName: z.string().trim().min(1).max(200),
  spaceKind: z.enum(["knowledge_base", "database", "space"]).default("space"),
  remoteRole: z.enum(["owner", "admin", "editor", "viewer"]).default("editor"),
  remoteUserId: z.string().trim().min(1).max(256),
  mountToken: z.string().trim().min(16).max(256),
  allowAgent: z.boolean().optional().default(false),
}).strict();

const patchRemoteMountSchema = z.object({
  spaceName: z.string().trim().min(1).max(200).optional(),
  remoteRole: z.enum(["owner", "admin", "editor", "viewer"]).optional(),
  remoteRootPageId: z.string().trim().min(1).max(256).nullable().optional(),
  spaceKind: z.enum(["knowledge_base", "database", "space"]).optional(),
  allowAgent: z.boolean().optional(),
}).strict();

type SaveRemoteMountInput = z.infer<typeof saveRemoteMountSchema>;

function saveRemoteMountPointer(
  store: Store,
  userId: string,
  origin: string,
  input: SaveRemoteMountInput,
  ts: string,
): Row {
  return store.transaction(() => {
    const existing = store.one(
      "SELECT id FROM remote_mounts WHERE user_id=? AND remote_origin=? AND remote_space_id=?",
      userId,
      origin,
      input.remoteSpaceId,
    );
    if (existing) {
      store.db
        .prepare(
          `UPDATE remote_mounts
           SET remote_root_page_id=?, space_name=?, space_kind=?, remote_role=?, remote_user_id=?, mount_token=?, allow_agent=?, updated_at=?
           WHERE id=?`,
        )
        .run(
          input.remoteRootPageId ?? null,
          input.spaceName,
          input.spaceKind,
          input.remoteRole,
          input.remoteUserId,
          input.mountToken,
          input.allowAgent ? 1 : 0,
          ts,
          String(existing.id),
        );
      return store.one("SELECT * FROM remote_mounts WHERE id=?", String(existing.id))!;
    }
    const mountId = id();
    store.db
      .prepare(
        `INSERT INTO remote_mounts(id, user_id, remote_origin, remote_space_id, remote_root_page_id, space_name, space_kind, remote_role, remote_user_id, mount_token, allow_agent, created_at, updated_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        mountId,
        userId,
        origin,
        input.remoteSpaceId,
        input.remoteRootPageId ?? null,
        input.spaceName,
        input.spaceKind,
        input.remoteRole,
        input.remoteUserId,
        input.mountToken,
        input.allowAgent ? 1 : 0,
        ts,
        ts,
      );
    return store.one("SELECT * FROM remote_mounts WHERE id=?", mountId)!;
  });
}

function deleteRemoteMountPointer(store: Store, userId: string, mountId: string): void {
  const existing = store.one("SELECT id FROM remote_mounts WHERE id=? AND user_id=?", mountId, userId);
  if (!existing) fail(404, "远程挂载不存在。", "not_found");
  store.db.prepare("DELETE FROM remote_mounts WHERE id=? AND user_id=?").run(mountId, userId);
  store.collaboration.notifyPermissionChange({ userId });
}

function attachMounterPointerRoutes(app: Express, ctx: RemoteMountsContext, now: () => number): void {
  const { store } = ctx;

  /* A-side: User's mounted remote spaces pointer store */
  app.get("/api/remote-mounts", (req, res) => {
    const user = requireBrowserUser(ctx, req);
    const rows = store.all("SELECT * FROM remote_mounts WHERE user_id=? ORDER BY created_at ASC", user.id);
    res.json({ mounts: rows.map((row) => mapRemoteMountRow(row, true)) });
  });

  app.post("/api/remote-mounts", (req, res) => {
    const user = requireBrowserUser(ctx, req);
    const input = parseBody(saveRemoteMountSchema, req.body ?? {});
    const origin = parseHttpOrigin(input.remoteOrigin, "远程实例地址");
    if (origin === selfOrigin(ctx.publicUrl, req)) {
      fail(400, "不能挂载当前实例自身。", "same_origin");
    }
    if (!input.mountToken.startsWith(MOUNT_TOKEN_PREFIX)) {
      fail(400, "挂载凭证格式无效。", "bad_request");
    }
    const saved = saveRemoteMountPointer(store, user.id, origin, input, nowIso(now()));
    store.collaboration.notifyPermissionChange({ userId: user.id });
    res.status(201).json({ mount: mapRemoteMountRow(saved, true) });
  });

  app.patch("/api/remote-mounts/:id", (req, res) => {
    const user = requireBrowserUser(ctx, req);
    const mountId = String(req.params.id ?? "");
    const input = parseBody(patchRemoteMountSchema, req.body ?? {});
    const existing = store.one("SELECT * FROM remote_mounts WHERE id=? AND user_id=?", mountId, user.id);
    if (!existing) fail(404, "远程挂载不存在。", "not_found");
    store.db
      .prepare(
        `UPDATE remote_mounts
         SET space_name=?, remote_role=?, remote_root_page_id=?, space_kind=?, allow_agent=?, updated_at=?
         WHERE id=?`,
      )
      .run(
        input.spaceName ?? String(existing.space_name),
        input.remoteRole ?? String(existing.remote_role),
        input.remoteRootPageId !== undefined
          ? input.remoteRootPageId
          : (existing.remote_root_page_id ? String(existing.remote_root_page_id) : null),
        input.spaceKind ?? String(existing.space_kind),
        input.allowAgent !== undefined ? (input.allowAgent ? 1 : 0) : Number(existing.allow_agent),
        nowIso(now()),
        mountId,
      );
    const updated = store.one("SELECT * FROM remote_mounts WHERE id=?", mountId)!;
    res.json({ mount: mapRemoteMountRow(updated, true) });
  });

  app.delete("/api/remote-mounts/:id", (req, res) => {
    const user = requireBrowserUser(ctx, req);
    deleteRemoteMountPointer(store, user.id, String(req.params.id ?? ""));
    res.json({ ok: true });
  });

  /* A-side: Agent / CLI metadata API (never leaks mount_token!) */
  app.get("/api/v1/remote-mounts", (req, res) => {
    const who = ctx.actor(req);
    if (who.mountGrantId) fail(403, "远程挂载凭证不可读取挂载列表。", "forbidden");
    const rows = store.all("SELECT * FROM remote_mounts WHERE user_id=? ORDER BY created_at ASC", who.user.id);
    res.json({ mounts: rows.map((row) => mapRemoteMountRow(row, false)) });
  });

  app.delete("/api/v1/remote-mounts/:id", (req, res) => {
    const who = ctx.actor(req);
    if (who.mountGrantId) fail(403, "远程挂载凭证不可卸载其他挂载。", "forbidden");
    if (who.tokenAccess === "read") fail(403, "只读令牌不能卸载远程空间。", "read_only");
    deleteRemoteMountPointer(store, who.user.id, String(req.params.id ?? ""));
    res.json({ ok: true });
  });
}

export function createRemoteMounts(ctx: RemoteMountsContext): RemoteMountsManager {
  const now = ctx.now ?? Date.now;
  const rt: MountAuthRuntime = { store: ctx.store, ticketStore: createMountTicketStore(now), now };

  return {
    isMountTokenHeader,
    isAllowedCorsOrigin: (origin) => isAllowedCorsOrigin(rt.store, origin),
    isMountAccessiblePath,
    resolveMountActor: (req) => resolveMountActor(rt, req),
    resolveMountSocketCredentials: (req) => resolveMountSocketCredentials(rt, req),
    resolveMountSocketActor: (creds) => resolveMountSocketActor(rt, creds),
    revokeGrantsForMember: (spaceId, userId) => revokeGrantsForMember(rt, spaceId, userId),
    revokeGrantsForSpace: (spaceId) => revokeGrantsForSpace(rt, spaceId),
    attach(app: Express): void {
      attachHostMountRoutes(app, { ctx, rt });
      attachMounterPointerRoutes(app, ctx, now);
    },
  };
}
