package db

import (
	"database/sql"
	"fmt"
	"testing"
)

func TestQueryInChunks(t *testing.T) {
	t.Parallel()

	sqlDB, err := Open(t.TempDir())
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	defer sqlDB.Close()

	if _, err := sqlDB.Exec("CREATE TABLE items(scope TEXT NOT NULL, id TEXT PRIMARY KEY, n INTEGER NOT NULL)"); err != nil {
		t.Fatalf("create table: %v", err)
	}

	const total = InChunkSize*2 + 5
	ids := make([]string, total)
	tx, err := sqlDB.Begin()
	if err != nil {
		t.Fatalf("begin tx: %v", err)
	}
	for i := range total {
		id := fmt.Sprintf("id-%04d", i)
		ids[i] = id
		if _, err := tx.Exec("INSERT INTO items(scope, id, n) VALUES(?,?,?)", "s1", id, i); err != nil {
			t.Fatalf("insert %d: %v", i, err)
		}
	}
	if err := tx.Commit(); err != nil {
		t.Fatalf("commit: %v", err)
	}

	// Empty input must be a no-op.
	called := 0
	if err := QueryInChunks(sqlDB, "SELECT id FROM items WHERE id IN (", ")", nil, nil, nil, func(*sql.Rows) error {
		called++
		return nil
	}); err != nil || called != 0 {
		t.Fatalf("empty chunk query: err=%v called=%d", err, called)
	}

	// Multi-chunk input (> 2 * InChunkSize) with both prefix and suffix args.
	got := make(map[string]int, total)
	if err := QueryInChunks(
		sqlDB,
		"SELECT id, n FROM items WHERE scope=? AND id IN (",
		") AND n >= ?",
		[]any{"s1"},
		ids,
		[]any{0},
		func(rows *sql.Rows) error {
			var id string
			var n int
			if err := rows.Scan(&id, &n); err != nil {
				return err
			}
			got[id] = n
			return nil
		},
	); err != nil {
		t.Fatalf("multi-chunk query: %v", err)
	}
	if len(got) != total {
		t.Fatalf("got %d rows, want %d", len(got), total)
	}
}
