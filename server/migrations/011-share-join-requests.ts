import type { DatabaseSync } from "node:sqlite";

const hasTable = (db: DatabaseSync, table: string): boolean =>
  Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table));

const hasColumn = (db: DatabaseSync, table: string, column: string): boolean =>
  (db.prepare("SELECT name FROM pragma_table_info(?) WHERE name=?").all(table, column) as Array<{ name: string }>).length > 0;

export const SHARE_JOIN_REQUESTS_DDL = `
  CREATE TABLE IF NOT EXISTS share_join_requests(
    id TEXT PRIMARY KEY,
    share_id TEXT NOT NULL,
    owner_id TEXT NOT NULL REFERENCES users(id),
    page_id TEXT NOT NULL,
    requester_id TEXT NOT NULL REFERENCES users(id),
    note TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending',
    granted_role TEXT,
    resolved_by TEXT REFERENCES users(id),
    created_at TEXT NOT NULL,
    expires INTEGER NOT NULL,
    resolved_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_share_join_owner_status ON share_join_requests(owner_id, status);
  CREATE INDEX IF NOT EXISTS idx_share_join_requester_page ON share_join_requests(requester_id, page_id, status);
  CREATE INDEX IF NOT EXISTS idx_share_join_share ON share_join_requests(share_id, status);
`;

/** ITEM-78: per-link `allow_join` flag on `shares` and `share_join_requests`
 *  table for reader-initiated collaboration requests from public share links. */
export default {
  version: 11,
  description: "shares 增加 allow_join 并新增 share_join_requests 表",
  migrate(db: DatabaseSync) {
    if (hasTable(db, "shares") && !hasColumn(db, "shares", "allow_join")) {
      db.exec("ALTER TABLE shares ADD COLUMN allow_join INTEGER NOT NULL DEFAULT 1");
    }
    db.exec(SHARE_JOIN_REQUESTS_DDL);
  },
};
