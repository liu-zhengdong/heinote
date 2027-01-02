package db

import (
	"database/sql"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestFreshInitAndSQLiteFeatures(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	if err := MigrateDatabase(dir); err != nil {
		t.Fatalf("MigrateDatabase fresh: %v", err)
	}
	sqlDB, err := Open(dir)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer sqlDB.Close()

	if err := InitSchema(sqlDB); err != nil {
		t.Fatalf("InitSchema: %v", err)
	}

	var version int
	if err := sqlDB.QueryRow("PRAGMA user_version").Scan(&version); err != nil {
		t.Fatalf("PRAGMA user_version: %v", err)
	}
	if version != LatestVersion {
		t.Fatalf("expected user_version=%d, got %d", LatestVersion, version)
	}

	// Verify record delta triggers, scope_usage triggers, and group_concat ORDER BY.
	if _, err := sqlDB.Exec(`INSERT INTO records(scope,collection,id,value) VALUES('user:u1','pages','p2','{"id":"p2","kind":"document"}'),('user:u1','pages','p1','{"id":"p1","kind":"document"}')`); err != nil {
		t.Fatalf("insert records: %v", err)
	}
	var seq int
	if err := sqlDB.QueryRow(`SELECT seq FROM record_seq WHERE scope='user:u1' AND collection='pages'`).Scan(&seq); err != nil || seq != 2 {
		t.Fatalf("expected record_seq=2, got seq=%d err=%v", seq, err)
	}
	var bytes int
	if err := sqlDB.QueryRow(`SELECT records_bytes FROM scope_usage WHERE scope='user:u1'`).Scan(&bytes); err != nil || bytes <= 0 {
		t.Fatalf("expected scope_usage records_bytes>0, got %d err=%v", bytes, err)
	}
	var rawJSON string
	if err := sqlDB.QueryRow(`SELECT '[' || coalesce(group_concat('{"id":' || json_quote(id) || ',"value":' || value || '}', ',' ORDER BY id), '') || ']' FROM records WHERE scope='user:u1' AND collection='pages'`).Scan(&rawJSON); err != nil {
		t.Fatalf("group_concat ORDER BY: %v", err)
	}
	if rawJSON != `[{"id":"p1","value":{"id":"p1","kind":"document"}},{"id":"p2","value":{"id":"p2","kind":"document"}}]` {
		t.Fatalf("unexpected rawJSON: %s", rawJSON)
	}

	// Verify FTS5 trigram case_sensitive 1 virtual table + trigger sync.
	if _, err := sqlDB.Exec(`INSERT INTO search_blocks(scope,record_id,page_id,block_id,folded_text,file_name_folded) VALUES('user:u1','2_p1_b1','p1','b1','hello 小黑笔记 world','')`); err != nil {
		t.Fatalf("insert search_blocks: %v", err)
	}
	var matched string
	if err := sqlDB.QueryRow(`SELECT b.block_id FROM search_blocks_fts f JOIN search_blocks b ON b.rowid=f.rowid WHERE search_blocks_fts MATCH '"小黑笔"'`).Scan(&matched); err != nil || matched != "b1" {
		t.Fatalf("expected FTS5 trigram match b1, got %q err=%v", matched, err)
	}
}

func TestLegacyV1MigrationToV23(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	sqlDB, err := Open(dir)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	_, err = sqlDB.Exec(`
		CREATE TABLE users(id TEXT PRIMARY KEY, handle TEXT UNIQUE NOT NULL, display_name TEXT NOT NULL, password TEXT NOT NULL, site_role TEXT NOT NULL);
		CREATE TABLE sessions(hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), expires INTEGER NOT NULL);
		CREATE TABLE spaces(id TEXT PRIMARY KEY, name TEXT NOT NULL, owner_id TEXT NOT NULL REFERENCES users(id));
		CREATE TABLE members(space_id TEXT NOT NULL, user_id TEXT NOT NULL, role TEXT NOT NULL, PRIMARY KEY(space_id,user_id));
		CREATE TABLE records(scope TEXT NOT NULL, collection TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(scope,collection,id));
		CREATE TABLE tokens(id TEXT PRIMARY KEY, hash TEXT UNIQUE NOT NULL, user_id TEXT NOT NULL, name TEXT NOT NULL, access TEXT NOT NULL, created_at TEXT NOT NULL, last_used_at TEXT);
		CREATE TABLE shares(id TEXT PRIMARY KEY, token TEXT UNIQUE NOT NULL, user_id TEXT NOT NULL, scope TEXT NOT NULL, page_id TEXT NOT NULL, created_at TEXT NOT NULL);
		CREATE TABLE requests(user_id TEXT NOT NULL, request_id TEXT NOT NULL, digest TEXT NOT NULL, result TEXT NOT NULL, PRIMARY KEY(user_id,request_id));
		CREATE TABLE files(scope TEXT NOT NULL, path TEXT NOT NULL, type TEXT NOT NULL, size INTEGER NOT NULL, hash TEXT NOT NULL, PRIMARY KEY(scope,path));
		INSERT INTO users(id,handle,display_name,password,site_role) VALUES('u1','alice','Alice','salt:deadbeef','admin');
		INSERT INTO records(scope,collection,id,value) VALUES('user:u1','pages','p1','{"id":"p1"}');
	`)
	_ = sqlDB.Close()
	if err != nil {
		t.Fatalf("seed legacy v1: %v", err)
	}

	if err := MigrateDatabase(dir); err != nil {
		t.Fatalf("MigrateDatabase legacy v1->23: %v", err)
	}
	// Verify pre-migration snapshot was created.
	entries, err := os.ReadDir(filepath.Join(dir, "update-log"))
	if err != nil || len(entries) != 1 {
		t.Fatalf("expected 1 pre-migration snapshot, got entries=%d err=%v", len(entries), err)
	}

	sqlDB, err = Open(dir)
	if err != nil {
		t.Fatalf("reopen: %v", err)
	}
	defer sqlDB.Close()
	if err := InitSchema(sqlDB); err != nil {
		t.Fatalf("InitSchema after migration: %v", err)
	}
	var version int
	if err := sqlDB.QueryRow("PRAGMA user_version").Scan(&version); err != nil || version != LatestVersion {
		t.Fatalf("expected version %d, got %d err=%v", LatestVersion, version, err)
	}
}

func seedMinimalV1DB(t *testing.T, dir string, userVersion int) {
	t.Helper()
	sqlDB, err := Open(dir)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer sqlDB.Close()
	if _, err := sqlDB.Exec(`
		CREATE TABLE users(id TEXT PRIMARY KEY, handle TEXT UNIQUE NOT NULL, display_name TEXT NOT NULL, password TEXT NOT NULL, site_role TEXT NOT NULL);
		CREATE TABLE sessions(hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires INTEGER NOT NULL);
		CREATE TABLE files(scope TEXT NOT NULL, path TEXT NOT NULL, type TEXT NOT NULL, size INTEGER NOT NULL, hash TEXT NOT NULL, PRIMARY KEY(scope,path));
		INSERT INTO users(id,handle,display_name,password,site_role) VALUES('u1','alice','Alice','hash','admin');
	`); err != nil {
		t.Fatalf("seed v1: %v", err)
	}
	if _, err := sqlDB.Exec(`PRAGMA user_version=` + string(rune('0'+userVersion))); err != nil && userVersion < 10 {
		t.Fatalf("set user_version: %v", err)
	}
}

func TestMigrateIdempotentNoExtraSnapshot(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	seedMinimalV1DB(t, dir, 1)

	if err := MigrateDatabase(dir); err != nil {
		t.Fatalf("first migrate: %v", err)
	}
	if err := MigrateDatabase(dir); err != nil {
		t.Fatalf("second migrate: %v", err)
	}
	entries, err := os.ReadDir(filepath.Join(dir, "update-log"))
	if err != nil || len(entries) != 1 {
		t.Fatalf("expected exactly 1 snapshot after idempotent re-run, got %d err=%v", len(entries), err)
	}
}

func TestMigrateFailureRollsBackAndKeepsRestorableSnapshot(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	seedMinimalV1DB(t, dir, 1)

	broken := []Migration{
		{
			Version:     2,
			Description: "intentional failure",
			Migrate: func(tx *sql.Tx) error {
				if _, err := tx.Exec(`ALTER TABLE users ADD COLUMN probe TEXT`); err != nil {
					return err
				}
				_, err := tx.Exec(`ALTER TABLE users ADD COLUMN probe TEXT`)
				return err
			},
		},
	}
	err := MigrateDatabaseWith(dir, broken)
	if err == nil || !strings.Contains(err.Error(), "2") {
		t.Fatalf("expected migration 2 error, got %v", err)
	}

	sqlDB, err := Open(dir)
	if err != nil {
		t.Fatalf("reopen: %v", err)
	}
	defer sqlDB.Close()
	var version int
	if err := sqlDB.QueryRow(`PRAGMA user_version`).Scan(&version); err != nil || version != 1 {
		t.Fatalf("expected user_version to stay 1 after rollback, got %d err=%v", version, err)
	}
	rows, err := sqlDB.Query(`PRAGMA table_info(users)`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	for rows.Next() {
		var cid, notnull, pk int
		var name, typ string
		var dflt sql.NullString
		if err := rows.Scan(&cid, &name, &typ, &notnull, &dflt, &pk); err != nil {
			t.Fatal(err)
		}
		if name == "probe" {
			t.Fatal("failed migration column was not rolled back")
		}
	}

	entries, err := os.ReadDir(filepath.Join(dir, "update-log"))
	if err != nil || len(entries) != 1 {
		t.Fatalf("expected 1 pre-migration snapshot, got %d err=%v", len(entries), err)
	}
	snapDB, err := sql.Open("sqlite", filepath.Join(dir, "update-log", entries[0].Name())+"?mode=ro")
	if err != nil {
		t.Fatalf("open snapshot: %v", err)
	}
	defer snapDB.Close()
	var handle string
	if err := snapDB.QueryRow(`SELECT handle FROM users WHERE id='u1'`).Scan(&handle); err != nil || handle != "alice" {
		t.Fatalf("snapshot not restorable: handle=%q err=%v", handle, err)
	}
}

func TestMigrateRejectsGapAndFutureVersion(t *testing.T) {
	t.Parallel()
	// 1. Non-contiguous migration list (skipping version 2) must be rejected.
	gapDir := t.TempDir()
	seedMinimalV1DB(t, gapDir, 1)
	gapped := []Migration{
		{Version: 3, Description: "gap", Migrate: func(tx *sql.Tx) error { return nil }},
	}
	if err := MigrateDatabaseWith(gapDir, gapped); err == nil {
		t.Fatal("expected non-contiguous migration list to fail")
	}

	// 2. Database stamped with future version > LatestVersion must be refused untouched.
	futureDir := t.TempDir()
	sqlDB, err := Open(futureDir)
	if err != nil {
		t.Fatalf("Open futureDir: %v", err)
	}
	if _, err := sqlDB.Exec(`CREATE TABLE users(id TEXT PRIMARY KEY); PRAGMA user_version=999;`); err != nil {
		t.Fatal(err)
	}
	_ = sqlDB.Close()

	if err := MigrateDatabase(futureDir); err == nil {
		t.Fatal("expected MigrateDatabase to refuse future user_version=999")
	}
	if _, err := os.Stat(filepath.Join(futureDir, "update-log")); !os.IsNotExist(err) {
		t.Fatalf("future version refusal must not create snapshots, err=%v", err)
	}
}
