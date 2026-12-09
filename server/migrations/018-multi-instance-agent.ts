import type { DatabaseSync } from "node:sqlite";

const hasTable = (db: DatabaseSync, table: string): boolean =>
  Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table));

const hasColumn = (db: DatabaseSync, table: string, column: string): boolean =>
  (db.prepare("SELECT name FROM pragma_table_info(?) WHERE name=?").all(table, column) as Array<{ name: string }>).length > 0;

export const PEER_IDENTITY_DDL = `
  CREATE TABLE IF NOT EXISTS user_identity_keys(
    user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    public_key TEXT NOT NULL,
    private_key TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS peer_identities(
    public_key_hash TEXT PRIMARY KEY,
    public_key TEXT NOT NULL,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    issuer_origin TEXT NOT NULL,
    remote_handle TEXT NOT NULL,
    created_at TEXT NOT NULL,
    last_login_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_peer_identities_user ON peer_identities(user_id);
`;

/** ITEM-86: multi-instance Agent profile carry-over, per-token allowed_scopes
 *  whitelist, page chat agent_hop anti-loop counter, and cross-instance
 *  Ed25519 peer identity tables. */
export default {
  version: 18,
  description: "支持多实例 Agent 档案捎带、令牌空间白名单、聊天室防互触发跳数与跨实例 Ed25519 身份表（ITEM-86）",
  migrate(db: DatabaseSync) {
    if (hasTable(db, "tokens") && !hasColumn(db, "tokens", "allowed_scopes")) {
      db.exec("ALTER TABLE tokens ADD COLUMN allowed_scopes TEXT");
    }
    if (hasTable(db, "agent_auth_requests")) {
      if (!hasColumn(db, "agent_auth_requests", "display_name")) {
        db.exec("ALTER TABLE agent_auth_requests ADD COLUMN display_name TEXT");
      }
      if (!hasColumn(db, "agent_auth_requests", "avatar")) {
        db.exec("ALTER TABLE agent_auth_requests ADD COLUMN avatar TEXT");
      }
      if (!hasColumn(db, "agent_auth_requests", "avatar_data")) {
        db.exec("ALTER TABLE agent_auth_requests ADD COLUMN avatar_data TEXT");
      }
      if (!hasColumn(db, "agent_auth_requests", "requested_scopes")) {
        db.exec("ALTER TABLE agent_auth_requests ADD COLUMN requested_scopes TEXT");
      }
    }
    if (hasTable(db, "page_messages") && !hasColumn(db, "page_messages", "agent_hop")) {
      db.exec("ALTER TABLE page_messages ADD COLUMN agent_hop INTEGER NOT NULL DEFAULT 0");
    }
    db.exec(PEER_IDENTITY_DDL);
  },
};
