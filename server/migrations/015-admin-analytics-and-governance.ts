import type { DatabaseSync } from "node:sqlite";

const hasTable = (db: DatabaseSync, table: string): boolean =>
  Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table));

const hasColumn = (db: DatabaseSync, table: string, column: string): boolean =>
  (db.prepare("SELECT name FROM pragma_table_info(?) WHERE name=?").all(table, column) as Array<{ name: string }>).length > 0;

export const ADMIN_GOVERNANCE_DDL = `
  CREATE TABLE IF NOT EXISTS login_events(
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    method TEXT NOT NULL,
    ip TEXT NOT NULL DEFAULT '',
    user_agent TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_login_events_user ON login_events(user_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_login_events_created ON login_events(created_at DESC);

  CREATE TABLE IF NOT EXISTS user_daily_activity(
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    day TEXT NOT NULL,
    web_hits INTEGER NOT NULL DEFAULT 0,
    agent_hits INTEGER NOT NULL DEFAULT 0,
    last_at TEXT NOT NULL,
    PRIMARY KEY(user_id, day)
  );
  CREATE INDEX IF NOT EXISTS idx_user_daily_activity_day ON user_daily_activity(day);

  CREATE TABLE IF NOT EXISTS admin_audit_logs(
    id TEXT PRIMARY KEY,
    actor_id TEXT NOT NULL,
    actor_handle TEXT NOT NULL,
    action TEXT NOT NULL,
    target_type TEXT NOT NULL,
    target_id TEXT NOT NULL,
    target_label TEXT NOT NULL DEFAULT '',
    detail TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_admin_audit_logs_created ON admin_audit_logs(created_at DESC);
`;

const USER_ADMIN_COLUMNS: ReadonlyArray<[string, string]> = [
  ["disabled", "INTEGER NOT NULL DEFAULT 0"],
  ["disabled_at", "TEXT"],
  ["last_login_at", "TEXT"],
  ["last_active_at", "TEXT"],
];

const SESSION_ADMIN_COLUMNS: ReadonlyArray<[string, string]> = [
  ["created_at", "TEXT"],
  ["last_seen_at", "TEXT"],
  ["user_agent", "TEXT"],
];

/** ITEM-84: user governance status, login/activity telemetry, session metadata,
 *  and admin audit log tables. */
export default {
  version: 15,
  description: "支持账号停用状态、登录与日活采集、会话元数据与管理员审计日志（ITEM-84）",
  migrate(db: DatabaseSync) {
    if (hasTable(db, "users")) {
      for (const [col, def] of USER_ADMIN_COLUMNS) {
        if (!hasColumn(db, "users", col)) {
          db.exec(`ALTER TABLE users ADD COLUMN ${col} ${def}`);
        }
      }
    }
    if (hasTable(db, "sessions")) {
      for (const [col, def] of SESSION_ADMIN_COLUMNS) {
        if (!hasColumn(db, "sessions", col)) {
          db.exec(`ALTER TABLE sessions ADD COLUMN ${col} ${def}`);
        }
      }
    }
    db.exec(ADMIN_GOVERNANCE_DDL);
  },
};
