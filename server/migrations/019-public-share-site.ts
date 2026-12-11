import type { DatabaseSync } from "node:sqlite";

const hasTable = (db: DatabaseSync, table: string): boolean =>
  Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table));

const hasColumn = (db: DatabaseSync, table: string, column: string): boolean =>
  (db.prepare("SELECT name FROM pragma_table_info(?) WHERE name=?").all(table, column) as Array<{ name: string }>).length > 0;

export const PUBLIC_SHARE_SITE_INDEX_DDL = `
  CREATE UNIQUE INDEX IF NOT EXISTS idx_shares_slug ON shares(slug) WHERE slug IS NOT NULL;
`;

/** Public share custom slug and site presentation mode (`share` | `site`). */
export default {
  version: 19,
  description: "shares 增加自定义短链 slug 与展示模式 presentation",
  migrate(db: DatabaseSync) {
    if (hasTable(db, "shares")) {
      if (!hasColumn(db, "shares", "slug")) {
        db.exec("ALTER TABLE shares ADD COLUMN slug TEXT");
      }
      if (!hasColumn(db, "shares", "presentation")) {
        db.exec("ALTER TABLE shares ADD COLUMN presentation TEXT NOT NULL DEFAULT 'share'");
      }
      db.exec(PUBLIC_SHARE_SITE_INDEX_DDL);
    }
  },
};
