import type { DatabaseSync } from "node:sqlite";

const hasTable = (db: DatabaseSync, table: string): boolean =>
  Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table));

const hasColumn = (db: DatabaseSync, table: string, column: string): boolean =>
  (db.prepare("SELECT name FROM pragma_table_info(?) WHERE name=?").all(table, column) as Array<{ name: string }>).length > 0;

export const PAGE_CHAT_DDL = `
  CREATE TABLE IF NOT EXISTS page_messages(
    id TEXT PRIMARY KEY,
    scope TEXT NOT NULL,
    page_id TEXT NOT NULL,
    author_user_id TEXT NOT NULL,
    author_token_id TEXT,
    author_name TEXT NOT NULL,
    author_avatar TEXT,
    source TEXT NOT NULL DEFAULT 'workspace',
    body TEXT NOT NULL DEFAULT '',
    mentions_json TEXT NOT NULL DEFAULT '[]',
    attachments_json TEXT NOT NULL DEFAULT '[]',
    reply_to_id TEXT,
    quote_block_id TEXT,
    quote_preview TEXT,
    quote_snapshot_json TEXT,
    pinned INTEGER NOT NULL DEFAULT 0,
    pinned_at TEXT,
    pinned_by TEXT,
    edited_at TEXT,
    agent_hop INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_page_messages_scope_page_created ON page_messages(scope, page_id, created_at, id);
  CREATE INDEX IF NOT EXISTS idx_page_messages_scope_page_pinned ON page_messages(scope, page_id, pinned, pinned_at);
  CREATE INDEX IF NOT EXISTS idx_page_messages_scope_created ON page_messages(scope, created_at);

  CREATE TABLE IF NOT EXISTS page_message_reactions(
    message_id TEXT NOT NULL REFERENCES page_messages(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL,
    emoji TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY(message_id, user_id, emoji)
  );
  CREATE INDEX IF NOT EXISTS idx_page_message_reactions_msg ON page_message_reactions(message_id);

  CREATE TABLE IF NOT EXISTS page_chat_reads(
    user_id TEXT NOT NULL,
    scope TEXT NOT NULL,
    page_id TEXT NOT NULL,
    last_read_at TEXT NOT NULL,
    last_read_message_id TEXT,
    PRIMARY KEY(user_id, scope, page_id)
  );
  CREATE INDEX IF NOT EXISTS idx_page_chat_reads_user ON page_chat_reads(user_id, scope);
`;

/** ITEM-80: per-page chat room tables (messages, emoji reactions, per-user read
 *  watermarks) and per-link `chat_mode` on `shares` ('open'|'readonly'|'hidden'). */
export default {
  version: 12,
  description: "新增页面聊天室表（page_messages / reactions / reads）及 shares.chat_mode",
  migrate(db: DatabaseSync) {
    if (hasTable(db, "shares") && !hasColumn(db, "shares", "chat_mode")) {
      db.exec("ALTER TABLE shares ADD COLUMN chat_mode TEXT NOT NULL DEFAULT 'open'");
    }
    db.exec(PAGE_CHAT_DDL);
  },
};
