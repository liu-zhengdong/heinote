package db

import (
	"os"
	"path/filepath"
	"testing"
)

func TestFreshInitAndSQLiteFeatures(t *testing.T) {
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
