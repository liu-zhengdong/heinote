import type { DatabaseSync } from "node:sqlite";

const hasTable = (db: DatabaseSync, table: string): boolean =>
  Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table));

const hasColumn = (db: DatabaseSync, table: string, column: string): boolean =>
  (db.prepare("SELECT name FROM pragma_table_info(?) WHERE name=?").all(table, column) as Array<{ name: string }>).length > 0;

export const WEBHOOKS_DDL = `
  CREATE TABLE IF NOT EXISTS webhook_deliveries(
    id TEXT PRIMARY KEY,
    token_id TEXT NOT NULL REFERENCES tokens(id) ON DELETE CASCADE,
    event_type TEXT NOT NULL,
    scope TEXT NOT NULL DEFAULT '',
    page_id TEXT NOT NULL DEFAULT '',
    message_id TEXT,
    target_url TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at INTEGER NOT NULL DEFAULT 0,
    http_status INTEGER,
    duration_ms INTEGER,
    error_message TEXT,
    response_excerpt TEXT,
    created_at TEXT NOT NULL,
    completed_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_due ON webhook_deliveries(status, next_attempt_at);
  CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_token ON webhook_deliveries(token_id, created_at DESC);
`;

const TOKEN_WEBHOOK_COLUMNS: ReadonlyArray<[string, string]> = [
  ["webhook_url", "TEXT"],
  ["webhook_secret", "TEXT"],
  ["webhook_events", "TEXT NOT NULL DEFAULT '[\"chat.mention\"]'"],
  ["webhook_enabled", "INTEGER NOT NULL DEFAULT 0"],
  ["webhook_shared_trigger", "INTEGER NOT NULL DEFAULT 1"],
  ["webhook_fail_count", "INTEGER NOT NULL DEFAULT 0"],
  ["webhook_paused_reason", "TEXT"],
  ["webhook_last_status", "INTEGER"],
  ["webhook_last_at", "TEXT"],
];

const AUTH_REQUEST_WEBHOOK_COLUMNS: ReadonlyArray<[string, string]> = [
  ["webhook_url", "TEXT"],
  ["webhook_events", "TEXT"],
  ["granted_webhook_secret", "TEXT"],
];

/** ITEM-81: add token-scoped webhook configuration columns, auth-request webhook
 *  declaration fields, and the SQLite `webhook_deliveries` queue & audit log. */
export default {
  version: 14,
  description: "支持 Agent 令牌 Webhook 配置、授权声明与异步投递日志表（webhook_deliveries）",
  migrate(db: DatabaseSync) {
    if (hasTable(db, "tokens")) {
      for (const [col, def] of TOKEN_WEBHOOK_COLUMNS) {
        if (!hasColumn(db, "tokens", col)) {
          db.exec(`ALTER TABLE tokens ADD COLUMN ${col} ${def}`);
        }
      }
    }
    if (hasTable(db, "agent_auth_requests")) {
      for (const [col, def] of AUTH_REQUEST_WEBHOOK_COLUMNS) {
        if (!hasColumn(db, "agent_auth_requests", col)) {
          db.exec(`ALTER TABLE agent_auth_requests ADD COLUMN ${col} ${def}`);
        }
      }
    }
    db.exec(WEBHOOKS_DDL);
  },
};
