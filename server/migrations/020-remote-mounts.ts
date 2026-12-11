import type { DatabaseSync } from "node:sqlite";

export const REMOTE_MOUNTS_DDL = `
  CREATE TABLE IF NOT EXISTS space_mount_links(
    id TEXT PRIMARY KEY,
    token TEXT UNIQUE NOT NULL,
    space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    root_page_id TEXT,
    space_kind TEXT NOT NULL DEFAULT 'space' CHECK(space_kind IN ('knowledge_base', 'database', 'space')),
    created_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    default_role TEXT NOT NULL DEFAULT 'editor' CHECK(default_role IN ('editor', 'viewer')),
    require_approval INTEGER NOT NULL DEFAULT 1 CHECK(require_approval IN (0, 1)),
    allow_agent INTEGER NOT NULL DEFAULT 0 CHECK(allow_agent IN (0, 1)),
    enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_space_mount_links_space ON space_mount_links(space_id);

  CREATE TABLE IF NOT EXISTS mount_join_requests(
    id TEXT PRIMARY KEY,
    link_id TEXT NOT NULL REFERENCES space_mount_links(id) ON DELETE CASCADE,
    space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    requester_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    peer_origin TEXT NOT NULL,
    peer_public_key_hash TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'approved', 'rejected', 'cancelled', 'revoked')),
    granted_role TEXT CHECK(granted_role IN ('editor', 'viewer')),
    resolved_by TEXT REFERENCES users(id),
    created_at TEXT NOT NULL,
    expires INTEGER NOT NULL,
    resolved_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_mount_join_requests_owner ON mount_join_requests(owner_id, status);
  CREATE INDEX IF NOT EXISTS idx_mount_join_requests_space ON mount_join_requests(space_id, status);

  CREATE TABLE IF NOT EXISTS mount_grants(
    id TEXT PRIMARY KEY,
    token_hash TEXT UNIQUE NOT NULL,
    link_id TEXT REFERENCES space_mount_links(id) ON DELETE SET NULL,
    space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    peer_origin TEXT NOT NULL,
    peer_public_key_hash TEXT NOT NULL,
    allow_agent INTEGER NOT NULL DEFAULT 0 CHECK(allow_agent IN (0, 1)),
    created_at TEXT NOT NULL,
    last_used_at TEXT,
    revoked_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_mount_grants_space_user ON mount_grants(space_id, user_id);
  CREATE INDEX IF NOT EXISTS idx_mount_grants_peer_origin ON mount_grants(peer_origin, revoked_at);

  CREATE TABLE IF NOT EXISTS remote_mounts(
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    remote_origin TEXT NOT NULL,
    remote_space_id TEXT NOT NULL,
    remote_root_page_id TEXT,
    space_name TEXT NOT NULL,
    space_kind TEXT NOT NULL DEFAULT 'space' CHECK(space_kind IN ('knowledge_base', 'database', 'space')),
    remote_role TEXT NOT NULL DEFAULT 'editor' CHECK(remote_role IN ('owner', 'admin', 'editor', 'viewer')),
    remote_user_id TEXT NOT NULL,
    mount_token TEXT NOT NULL,
    allow_agent INTEGER NOT NULL DEFAULT 0 CHECK(allow_agent IN (0, 1)),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(user_id, remote_origin, remote_space_id)
  );
  CREATE INDEX IF NOT EXISTS idx_remote_mounts_user ON remote_mounts(user_id);
`;

/** ITEM-89: Cross-instance space/KB/database mount links, grants, join requests, and local remote_mounts pointers. */
export default {
  version: 20,
  description: "支持跨实例空间挂载协作（space_mount_links / mount_join_requests / mount_grants / remote_mounts）",
  migrate(db: DatabaseSync) {
    db.exec(REMOTE_MOUNTS_DDL);
  },
};
