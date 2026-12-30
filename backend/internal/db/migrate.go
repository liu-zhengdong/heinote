package db

import (
	"database/sql"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"

	_ "modernc.org/sqlite"
)

const snapshotsKept = 3

var snapshotNamePattern = regexp.MustCompile(`^notes-pre-migration-\d+-.*\.sqlite$`)

// Migration mutates an open database inside the runner's transaction.
type Migration struct {
	Version     int
	Description string
	Migrate     func(tx *sql.Tx) error
}

// Open opens notes.sqlite inside dataDir with standard WAL/FK/timeout pragmas.
func Open(dataDir string) (*sql.DB, error) {
	dir, err := filepath.Abs(dataDir)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	dbPath := filepath.Join(dir, "notes.sqlite")
	dsn := fmt.Sprintf("file:%s?_pragma=journal_mode(WAL)&_pragma=foreign_keys(1)&_pragma=busy_timeout(5000)", dbPath)
	sqlDB, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, err
	}
	sqlDB.SetMaxOpenConns(1)
	sqlDB.SetMaxIdleConns(1)
	if err := sqlDB.Ping(); err != nil {
		_ = sqlDB.Close()
		return nil, err
	}
	return sqlDB, nil
}

// InitSchema initializes all tables, triggers, indexes, and stamps PRAGMA user_version
// on a fresh database (matching server/store.ts constructor).
func InitSchema(sqlDB *sql.DB) error {
	hadUsers, err := hasTableDB(sqlDB, "users")
	if err != nil {
		return err
	}
	firstPass := CoreDDL + "\n" + PurgeQueueDDL + "\n" + DeltaDDL + "\n" + DeltaTriggers
	if _, err := sqlDB.Exec(firstPass); err != nil {
		return fmt.Errorf("init core ddl: %w", err)
	}
	var version int
	if err := sqlDB.QueryRow("PRAGMA user_version").Scan(&version); err != nil {
		return err
	}
	if version == 0 && !hadUsers {
		if _, err := sqlDB.Exec(fmt.Sprintf("PRAGMA user_version=%d", LatestVersion)); err != nil {
			return err
		}
	} else if version != LatestVersion {
		return fmt.Errorf("数据库版本 %d 与本应用版本 %d 不一致：请先通过 migrateDatabase 完成迁移。", version, LatestVersion)
	}

	secondPass := strings.Join([]string{
		SemanticCollabDDL,
		MCPOAuthDDL,
		ShareJoinRequestsDDL,
		PageChatDDL,
		WebhooksDDL,
		AdminGovernanceDDL,
		AgentEventsDDL,
		PeerIdentityDDL,
		PublicShareSiteIndexDDL,
		RemoteMountsDDL,
		AppConnectionsDDL,
		AgentRunnersDDL,
		ScopeUsageDDL,
		ScopeUsageTriggers,
		SearchIndexDDL,
		SearchIndexTriggers,
	}, "\n")
	if _, err := sqlDB.Exec(secondPass); err != nil {
		return fmt.Errorf("init feature ddl: %w", err)
	}

	var hasUsage, hasRecords int
	_ = sqlDB.QueryRow("SELECT EXISTS(SELECT 1 FROM scope_usage LIMIT 1)").Scan(&hasUsage)
	_ = sqlDB.QueryRow("SELECT EXISTS(SELECT 1 FROM records LIMIT 1)").Scan(&hasRecords)
	if hasUsage == 0 && hasRecords == 1 {
		if err := RebuildScopeUsageDB(sqlDB); err != nil {
			return err
		}
	}
	// Seed default quota settings just like Quotas constructor.
	for _, kv := range [][2]string{
		{"personalStorageGB", "5"},
		{"teamStorageGB", "10"},
		{"teamCreation", "5"},
	} {
		if _, err := sqlDB.Exec("INSERT OR IGNORE INTO site_settings(key,value) VALUES(?,?)", kv[0], kv[1]); err != nil {
			return err
		}
	}
	return nil
}

// MigrateDatabase applies pending schema migrations 002..023 to notes.sqlite in dataDir.
func MigrateDatabase(dataDir string) error {
	return MigrateDatabaseWith(dataDir, Migrations())
}

// MigrateDatabaseWith runs a custom migration chain (used by tests).
func MigrateDatabaseWith(dataDir string, migrations []Migration) error {
	for i, m := range migrations {
		expected := i + 2
		if m.Version != expected {
			return fmt.Errorf("数据库迁移链不完整：期望迁移版本 %d，实际为 %d（%s）。", expected, m.Version, m.Description)
		}
	}
	latest := 1
	for _, m := range migrations {
		if m.Version > latest {
			latest = m.Version
		}
	}
	dir, err := filepath.Abs(dataDir)
	if err != nil {
		return err
	}
	sqlDB, err := Open(dir)
	if err != nil {
		return err
	}
	defer sqlDB.Close()

	var version int
	if err := sqlDB.QueryRow("PRAGMA user_version").Scan(&version); err != nil {
		return err
	}
	if version == 0 {
		var hasAny int
		if err := sqlDB.QueryRow("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' LIMIT 1)").Scan(&hasAny); err != nil {
			return err
		}
		if hasAny == 0 {
			return nil // fresh DB: InitSchema creates baseline and stamps LatestVersion
		}
		version = 1
	}
	if version > latest {
		return fmt.Errorf("数据库版本 %d 高于本应用支持的版本 %d：数据库来自更新版本。请升级应用，或以最近的数据库快照替换 notes.sqlite（同时删除 -wal 与 -shm 侧文件）。", version, latest)
	}

	var pending []Migration
	for _, m := range migrations {
		if m.Version > version {
			pending = append(pending, m)
		}
	}
	if len(pending) == 0 {
		return nil
	}
	if err := snapshotBeforeMigration(sqlDB, dir, version); err != nil {
		return err
	}
	for _, m := range pending {
		tx, err := sqlDB.Begin()
		if err != nil {
			return err
		}
		if err := m.Migrate(tx); err != nil {
			_ = tx.Rollback()
			return fmt.Errorf("数据库迁移 %d（%s）失败，已回滚该迁移：%w", m.Version, m.Description, err)
		}
		if _, err := tx.Exec(fmt.Sprintf("PRAGMA user_version=%d", m.Version)); err != nil {
			_ = tx.Rollback()
			return fmt.Errorf("数据库迁移 %d（%s）失败，已回滚该迁移：%w", m.Version, m.Description, err)
		}
		if err := tx.Commit(); err != nil {
			return fmt.Errorf("数据库迁移 %d（%s）提交失败：%w", m.Version, m.Description, err)
		}
	}
	return nil
}

func snapshotBeforeMigration(sqlDB *sql.DB, dataDir string, fromVersion int) error {
	logDir := filepath.Join(dataDir, "update-log")
	if err := os.MkdirAll(logDir, 0o700); err != nil {
		return err
	}
	stamp := strings.NewReplacer(":", "-", ".", "-").Replace(time.Now().UTC().Format("2006-01-02T15:04:05.000Z"))
	target := filepath.Join(logDir, fmt.Sprintf("notes-pre-migration-%d-%s.sqlite", fromVersion, stamp))
	escaped := strings.ReplaceAll(target, "'", "''")
	if _, err := sqlDB.Exec(fmt.Sprintf("VACUUM INTO '%s'", escaped)); err != nil {
		return fmt.Errorf("迁移前数据库快照失败：%w", err)
	}
	entries, err := os.ReadDir(logDir)
	if err == nil {
		var snaps []string
		for _, e := range entries {
			if snapshotNamePattern.MatchString(e.Name()) {
				snaps = append(snaps, e.Name())
			}
		}
		sort.Strings(snaps)
		if len(snaps) > snapshotsKept {
			for _, stale := range snaps[:len(snaps)-snapshotsKept] {
				_ = os.Remove(filepath.Join(logDir, stale))
			}
		}
	}
	return nil
}

func hasTableDB(sqlDB *sql.DB, table string) (bool, error) {
	var exists int
	err := sqlDB.QueryRow("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?)", table).Scan(&exists)
	return exists == 1, err
}

func hasTableTx(tx *sql.Tx, table string) (bool, error) {
	var exists int
	err := tx.QueryRow("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?)", table).Scan(&exists)
	return exists == 1, err
}

func hasColumnTx(tx *sql.Tx, table, column string) (bool, error) {
	var exists int
	err := tx.QueryRow("SELECT EXISTS(SELECT 1 FROM pragma_table_info(?) WHERE name=?)", table, column).Scan(&exists)
	return exists == 1, err
}

func addColumnIfMissing(tx *sql.Tx, table, col, colDef string) error {
	ok, err := hasColumnTx(tx, table, col)
	if err != nil || ok {
		return err
	}
	_, err = tx.Exec(fmt.Sprintf("ALTER TABLE %s ADD COLUMN %s %s", table, col, colDef))
	return err
}

// RebuildScopeUsageDB recomputes scope_usage from records outside a transaction.
func RebuildScopeUsageDB(sqlDB *sql.DB) error {
	if _, err := sqlDB.Exec(ScopeUsageDDL); err != nil {
		return err
	}
	if _, err := sqlDB.Exec("DELETE FROM scope_usage"); err != nil {
		return err
	}
	ok, err := hasTableDB(sqlDB, "records")
	if err != nil || !ok {
		return err
	}
	_, err = sqlDB.Exec(`
		INSERT INTO scope_usage(scope, records_bytes, docs_bytes, archives_bytes)
		SELECT scope, COALESCE(SUM(LENGTH(value)), 0), 0, 0 FROM records GROUP BY scope
	`)
	return err
}

func rebuildScopeUsageTx(tx *sql.Tx) error {
	if _, err := tx.Exec(ScopeUsageDDL); err != nil {
		return err
	}
	if _, err := tx.Exec("DELETE FROM scope_usage"); err != nil {
		return err
	}
	ok, err := hasTableTx(tx, "records")
	if err != nil || !ok {
		return err
	}
	_, err = tx.Exec(`
		INSERT INTO scope_usage(scope, records_bytes, docs_bytes, archives_bytes)
		SELECT scope, COALESCE(SUM(LENGTH(value)), 0), 0, 0 FROM records GROUP BY scope
	`)
	return err
}

func addColumnsIfTableExists(tx *sql.Tx, table string, cols ...[2]string) error {
	ok, err := hasTableTx(tx, table)
	if err != nil || !ok {
		return err
	}
	for _, col := range cols {
		if err := addColumnIfMissing(tx, table, col[0], col[1]); err != nil {
			return err
		}
	}
	return nil
}

func execMigrationDDL(ddl string) func(*sql.Tx) error {
	return func(tx *sql.Tx) error {
		_, err := tx.Exec(ddl)
		return err
	}
}

func migrateV3Quotas(tx *sql.Tx) error {
	for _, col := range [][2]string{
		{"created_at", "TEXT"},
		{"storage_limit", "INTEGER"},
		{"team_creation_limit", "INTEGER"},
	} {
		if err := addColumnIfMissing(tx, "users", col[0], col[1]); err != nil {
			return err
		}
	}
	if err := addColumnsIfTableExists(tx, "knowledge_bases", [2]string{"storage_limit", "INTEGER"}); err != nil {
		return err
	}
	if _, err := tx.Exec("CREATE TABLE IF NOT EXISTS site_settings(key TEXT PRIMARY KEY, value TEXT NOT NULL)"); err != nil {
		return err
	}
	for _, kv := range [][2]string{
		{"personalStorageGB", "5"},
		{"teamStorageGB", "10"},
		{"teamCreation", "5"},
	} {
		if _, err := tx.Exec("INSERT OR IGNORE INTO site_settings VALUES(?,?)", kv[0], kv[1]); err != nil {
			return err
		}
	}
	return nil
}

func migrateV7Embed(tx *sql.Tx) error {
	if err := addColumnsIfTableExists(tx, "tokens", [2]string{"embed", "INTEGER NOT NULL DEFAULT 0"}); err != nil {
		return err
	}
	return addColumnsIfTableExists(tx, "sessions",
		[2]string{"token_id", "TEXT"},
		[2]string{"embed_origin", "TEXT"},
	)
}

func migrateV8ScopeUsage(tx *sql.Tx) error {
	if ok, err := hasTableTx(tx, "records"); err != nil {
		return err
	} else if ok {
		if _, err := tx.Exec("CREATE INDEX IF NOT EXISTS records_parent ON records(scope,collection,json_extract(value,'$.parent_id'))"); err != nil {
			return err
		}
	}
	if err := addColumnsIfTableExists(tx, "files", [2]string{"created_at", "TEXT"}); err != nil {
		return err
	}
	if ok, err := hasTableTx(tx, "requests"); err != nil {
		return err
	} else if ok {
		had, err := hasColumnTx(tx, "requests", "created_at")
		if err != nil {
			return err
		}
		if !had {
			if _, err := tx.Exec("ALTER TABLE requests ADD COLUMN created_at TEXT"); err != nil {
				return err
			}
			if _, err := tx.Exec("UPDATE requests SET created_at=? WHERE created_at IS NULL", time.Now().UTC().Format("2006-01-02T15:04:05.000Z")); err != nil {
				return err
			}
		}
	}
	if ok, err := hasTableTx(tx, "record_seq"); err != nil {
		return err
	} else if ok {
		had, err := hasColumnTx(tx, "record_seq", "pruned_before")
		if err != nil {
			return err
		}
		if !had {
			if _, err := tx.Exec("ALTER TABLE record_seq ADD COLUMN pruned_before INTEGER NOT NULL DEFAULT 0"); err != nil {
				return err
			}
			hasRec, _ := hasTableTx(tx, "records")
			hasChg, _ := hasTableTx(tx, "record_changes")
			if hasRec && hasChg {
				if _, err := tx.Exec(DeltaTriggers); err != nil {
					return err
				}
			}
		}
	}
	return rebuildScopeUsageTx(tx)
}

func migrateV9SemanticCollab(tx *sql.Tx) error {
	_, err := tx.Exec(`
		DROP TRIGGER IF EXISTS collaboration_insert;
		DROP TRIGGER IF EXISTS collaboration_update;
		DROP TRIGGER IF EXISTS collaboration_delete;
		DROP TRIGGER IF EXISTS scope_usage_docs_insert;
		DROP TRIGGER IF EXISTS scope_usage_docs_update;
		DROP TRIGGER IF EXISTS scope_usage_docs_delete;
		DROP TRIGGER IF EXISTS scope_usage_archives_insert;
		DROP TRIGGER IF EXISTS scope_usage_archives_update;
		DROP TRIGGER IF EXISTS scope_usage_archives_delete;
		DROP TABLE IF EXISTS collaboration_documents;
		DROP TABLE IF EXISTS collaboration_archives;
		DROP TABLE IF EXISTS collaboration_dirty;
	` + SemanticCollabDDL + ScopeUsageDDL)
	if err != nil {
		return err
	}
	if err := rebuildScopeUsageTx(tx); err != nil {
		return err
	}
	if ok, err := hasTableTx(tx, "records"); err != nil {
		return err
	} else if ok {
		if _, err := tx.Exec(ScopeUsageTriggers); err != nil {
			return err
		}
	}
	return nil
}

func migrateV14Webhooks(tx *sql.Tx) error {
	if err := addColumnsIfTableExists(tx, "tokens",
		[2]string{"webhook_url", "TEXT"},
		[2]string{"webhook_secret", "TEXT"},
		[2]string{"webhook_events", `TEXT NOT NULL DEFAULT '["chat.mention"]'`},
		[2]string{"webhook_enabled", "INTEGER NOT NULL DEFAULT 0"},
		[2]string{"webhook_shared_trigger", "INTEGER NOT NULL DEFAULT 1"},
		[2]string{"webhook_fail_count", "INTEGER NOT NULL DEFAULT 0"},
		[2]string{"webhook_paused_reason", "TEXT"},
		[2]string{"webhook_last_status", "INTEGER"},
		[2]string{"webhook_last_at", "TEXT"},
	); err != nil {
		return err
	}
	if err := addColumnsIfTableExists(tx, "agent_auth_requests",
		[2]string{"webhook_url", "TEXT"},
		[2]string{"webhook_events", "TEXT"},
		[2]string{"granted_webhook_secret", "TEXT"},
	); err != nil {
		return err
	}
	_, err := tx.Exec(WebhooksDDL)
	return err
}

func migrateV15AdminGovernance(tx *sql.Tx) error {
	if err := addColumnsIfTableExists(tx, "users",
		[2]string{"disabled", "INTEGER NOT NULL DEFAULT 0"},
		[2]string{"disabled_at", "TEXT"},
		[2]string{"last_login_at", "TEXT"},
		[2]string{"last_active_at", "TEXT"},
	); err != nil {
		return err
	}
	if err := addColumnsIfTableExists(tx, "sessions",
		[2]string{"created_at", "TEXT"},
		[2]string{"last_seen_at", "TEXT"},
		[2]string{"user_agent", "TEXT"},
	); err != nil {
		return err
	}
	_, err := tx.Exec(AdminGovernanceDDL)
	return err
}

func migrateV18PeerAndScopes(tx *sql.Tx) error {
	if err := addColumnsIfTableExists(tx, "tokens", [2]string{"allowed_scopes", "TEXT"}); err != nil {
		return err
	}
	if err := addColumnsIfTableExists(tx, "agent_auth_requests",
		[2]string{"display_name", "TEXT"},
		[2]string{"avatar", "TEXT"},
		[2]string{"avatar_data", "TEXT"},
		[2]string{"requested_scopes", "TEXT"},
	); err != nil {
		return err
	}
	if err := addColumnsIfTableExists(tx, "page_messages", [2]string{"agent_hop", "INTEGER NOT NULL DEFAULT 0"}); err != nil {
		return err
	}
	_, err := tx.Exec(PeerIdentityDDL)
	return err
}

func migrateV19PublicShareSite(tx *sql.Tx) error {
	ok, err := hasTableTx(tx, "shares")
	if err != nil || !ok {
		return err
	}
	if err := addColumnIfMissing(tx, "shares", "slug", "TEXT"); err != nil {
		return err
	}
	if err := addColumnIfMissing(tx, "shares", "presentation", "TEXT NOT NULL DEFAULT 'share'"); err != nil {
		return err
	}
	_, err = tx.Exec(PublicShareSiteIndexDDL)
	return err
}

func migrateV23DeviceAuth(tx *sql.Tx) error {
	if ok, err := hasTableTx(tx, "tokens"); err != nil {
		return err
	} else if ok {
		if err := addColumnIfMissing(tx, "tokens", "device_id", "TEXT"); err != nil {
			return err
		}
		if err := addColumnIfMissing(tx, "tokens", "device_name", "TEXT"); err != nil {
			return err
		}
		if _, err := tx.Exec("CREATE INDEX IF NOT EXISTS idx_tokens_device ON tokens(user_id, device_id)"); err != nil {
			return err
		}
	}
	return addColumnsIfTableExists(tx, "agent_auth_requests",
		[2]string{"device_id", "TEXT"},
		[2]string{"device_name", "TEXT"},
	)
}

// Migrations returns the full 002..023 migration chain matching server/migrations/.
func Migrations() []Migration {
	return []Migration{
		{
			Version:     2,
			Description: "tokens 增加 display_name 与 avatar 列",
			Migrate: func(tx *sql.Tx) error {
				return addColumnsIfTableExists(tx, "tokens", [2]string{"display_name", "TEXT"}, [2]string{"avatar", "TEXT"})
			},
		},
		{Version: 3, Description: "users/knowledge_bases 限额列与 site_settings 默认值", Migrate: migrateV3Quotas},
		{
			Version:     4,
			Description: "agent_auth_requests 表：Agent 令牌授权请求",
			Migrate: execMigrationDDL(`CREATE TABLE IF NOT EXISTS agent_auth_requests(
				id TEXT PRIMARY KEY,
				name TEXT NOT NULL,
				access TEXT NOT NULL,
				ip TEXT NOT NULL DEFAULT '',
				status TEXT NOT NULL DEFAULT 'pending',
				user_id TEXT REFERENCES users(id),
				token_id TEXT REFERENCES tokens(id),
				granted_token TEXT,
				created_at TEXT NOT NULL,
				expires INTEGER NOT NULL,
				resolved_at TEXT
			);
			CREATE INDEX IF NOT EXISTS idx_agent_auth_requests_status ON agent_auth_requests(status);`),
		},
		{
			Version:     5,
			Description: "record_seq/record_changes 表与触发器：集合增量同步",
			Migrate: execMigrationDDL(`CREATE TABLE IF NOT EXISTS records(scope TEXT NOT NULL, collection TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(scope,collection,id));
				CREATE INDEX IF NOT EXISTS records_page ON records(scope,collection,json_extract(value,'$.page'));` + "\n" + DeltaDDL + "\n" + DeltaTriggers),
		},
		{Version: 6, Description: "purge_queue 表：后台分片永久删除子树", Migrate: execMigrationDDL(PurgeQueueDDL)},
		{Version: 7, Description: "tokens.embed 嵌入能力位与 sessions 的嵌入会话字段", Migrate: migrateV7Embed},
		{Version: 8, Description: "records_parent 索引、scope_usage 配额汇总表与回收元数据列", Migrate: migrateV8ScopeUsage},
		{Version: 9, Description: "零依赖中心权威语义协作表与单真相配额清理", Migrate: migrateV9SemanticCollab},
		{Version: 10, Description: "OAuth 2.1 远程 MCP 授权表（客户端、授权请求、授权码与刷新令牌）", Migrate: execMigrationDDL(MCPOAuthDDL)},
		{
			Version:     11,
			Description: "shares 增加 allow_join 并新增 share_join_requests 表",
			Migrate: func(tx *sql.Tx) error {
				if err := addColumnsIfTableExists(tx, "shares", [2]string{"allow_join", "INTEGER NOT NULL DEFAULT 1"}); err != nil {
					return err
				}
				_, err := tx.Exec(ShareJoinRequestsDDL)
				return err
			},
		},
		{
			Version:     12,
			Description: "新增页面聊天室表（page_messages / reactions / reads）及 shares.chat_mode",
			Migrate: func(tx *sql.Tx) error {
				if err := addColumnsIfTableExists(tx, "shares", [2]string{"chat_mode", "TEXT NOT NULL DEFAULT 'open'"}); err != nil {
					return err
				}
				_, err := tx.Exec(PageChatDDL)
				return err
			},
		},
		{
			Version:     13,
			Description: "为聊天消息新增轻量引用原文快照字段 quote_snapshot_json",
			Migrate: func(tx *sql.Tx) error {
				return addColumnsIfTableExists(tx, "page_messages", [2]string{"quote_snapshot_json", "TEXT"})
			},
		},
		{Version: 14, Description: "支持 Agent 令牌 Webhook 配置、授权声明与异步投递日志表（webhook_deliveries）", Migrate: migrateV14Webhooks},
		{Version: 15, Description: "支持账号停用状态、登录与日活采集、会话元数据与管理员审计日志（ITEM-84）", Migrate: migrateV15AdminGovernance},
		{
			Version:     16,
			Description: "为 Agent 令牌增加只读运维数据权限标记（tokens.admin_read，ITEM-84-1）",
			Migrate: func(tx *sql.Tx) error {
				return addColumnsIfTableExists(tx, "tokens", [2]string{"admin_read", "INTEGER NOT NULL DEFAULT 0"})
			},
		},
		{Version: 17, Description: "新增持久化 Agent 事件日志表（agent_events）以支持跨重启 SSE 游标续接与多类业务事件订阅", Migrate: execMigrationDDL(AgentEventsDDL)},
		{Version: 18, Description: "支持多实例 Agent 档案捎带、令牌空间白名单、聊天室防互触发跳数与跨实例 Ed25519 身份表（ITEM-86）", Migrate: migrateV18PeerAndScopes},
		{Version: 19, Description: "shares 增加自定义短链 slug 与展示模式 presentation", Migrate: migrateV19PublicShareSite},
		{Version: 20, Description: "支持跨实例空间挂载协作（space_mount_links / mount_join_requests / mount_grants / remote_mounts）", Migrate: execMigrationDDL(RemoteMountsDDL)},
		{Version: 21, Description: "add app_connections and app_sync_jobs tables", Migrate: execMigrationDDL(AppConnectionsDDL)},
		{Version: 22, Description: "add runner_agents table for local CLI agent relay", Migrate: execMigrationDDL(AgentRunnersDDL)},
		{Version: 23, Description: "add device_id and device_name columns to tokens and agent_auth_requests for first-class device authorization", Migrate: migrateV23DeviceAuth},
	}
}
