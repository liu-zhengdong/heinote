import type { DatabaseSync } from "node:sqlite";

const hasTable = (db: DatabaseSync, table: string): boolean =>
  Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table));

const hasColumn = (db: DatabaseSync, table: string, column: string): boolean =>
  (db.prepare("SELECT name FROM pragma_table_info(?) WHERE name=?").all(table, column) as Array<{ name: string }>).length > 0;

/** ITEM-84-1: add explicit opt-in `admin_read` flag on `tokens` so site admins
 *  can grant selected Agent/CLI tokens read-only access to `/api/v1/admin/*`. */
export default {
  version: 16,
  description: "为 Agent 令牌增加只读运维数据权限标记（tokens.admin_read，ITEM-84-1）",
  migrate(db: DatabaseSync) {
    if (hasTable(db, "tokens") && !hasColumn(db, "tokens", "admin_read")) {
      db.exec("ALTER TABLE tokens ADD COLUMN admin_read INTEGER NOT NULL DEFAULT 0");
    }
  },
};
