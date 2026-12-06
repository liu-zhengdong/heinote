import type { DatabaseSync } from "node:sqlite";

const hasTable = (db: DatabaseSync, table: string): boolean =>
  Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table));

const hasColumn = (db: DatabaseSync, table: string, column: string): boolean =>
  (db.prepare("SELECT name FROM pragma_table_info(?) WHERE name=?").all(table, column) as Array<{ name: string }>).length > 0;

/** Store lightweight self-contained quote snapshots directly on chat messages
 *  so edited or deleted quoted paragraphs remain readable forever without
 *  consuming page history version quotas. */
export default {
  version: 13,
  description: "为聊天消息新增轻量引用原文快照字段 quote_snapshot_json",
  migrate(db: DatabaseSync) {
    if (hasTable(db, "page_messages") && !hasColumn(db, "page_messages", "quote_snapshot_json")) {
      db.exec("ALTER TABLE page_messages ADD COLUMN quote_snapshot_json TEXT");
    }
  },
};
