package store

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"

	"github.com/liu-zhengdong/heinote/backend/internal/db"
)

func TestFileStoreReconcileFailsClosedOnUnreadableFilesTable(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	st, err := Open(dir)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	hash, size, err := st.Files.WriteBlob(bytes.NewReader([]byte("precious attachment bytes")), 1024)
	if err != nil {
		t.Fatalf("WriteBlob: %v", err)
	}
	if _, err := st.DB.Exec(
		`INSERT INTO files(scope,path,type,size,hash) VALUES('user:u1','doc.txt','text/plain',?,?)`,
		size, hash,
	); err != nil {
		t.Fatalf("insert files row: %v", err)
	}
	blobPath := st.Files.BlobPath(hash)
	if _, err := os.Stat(blobPath); err != nil {
		t.Fatalf("blob missing before reopen: %v", err)
	}

	// Corrupt the files table page in SQLite so SELECT DISTINCT hash FROM files fails.
	var rootPage, pageSize int
	if err := st.DB.QueryRow(`SELECT rootpage FROM sqlite_master WHERE type='table' AND name='files'`).Scan(&rootPage); err != nil {
		t.Fatalf("rootpage: %v", err)
	}
	if err := st.DB.QueryRow(`PRAGMA page_size`).Scan(&pageSize); err != nil {
		t.Fatalf("page_size: %v", err)
	}
	if _, err := st.DB.Exec(`PRAGMA wal_checkpoint(TRUNCATE)`); err != nil {
		t.Fatalf("checkpoint: %v", err)
	}
	_ = st.Close()

	dbPath := filepath.Join(dir, "notes.sqlite")
	raw, err := os.ReadFile(dbPath)
	if err != nil {
		t.Fatalf("read db: %v", err)
	}
	off := (rootPage - 1) * pageSize
	if off < 0 || off+pageSize > len(raw) {
		t.Fatalf("unexpected page offset %d/%d", off, len(raw))
	}
	for i := off; i < off+pageSize; i++ {
		raw[i] = 0xFF
	}
	if err := os.WriteFile(dbPath, raw, 0o600); err != nil {
		t.Fatalf("write corrupt db: %v", err)
	}

	sqlDB, err := db.Open(dir)
	if err != nil {
		t.Fatalf("reopen raw sqlite: %v", err)
	}
	defer sqlDB.Close()

	if _, err := NewFileStore(sqlDB, dir); err == nil {
		t.Fatal("expected NewFileStore to fail when files table is unreadable")
	}
	got, err := os.ReadFile(blobPath)
	if err != nil {
		t.Fatalf("valid attachment was deleted on DB read failure: %v", err)
	}
	if string(got) != "precious attachment bytes" {
		t.Fatalf("unexpected blob contents: %q", string(got))
	}
}

func TestFileStoreReconcileRemovesUnindexedOrphansAndKeepsIndexed(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	st, err := Open(dir)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	keptHash, keptSize, err := st.Files.WriteBlob(bytes.NewReader([]byte("kept")), 1024)
	if err != nil {
		t.Fatalf("WriteBlob kept: %v", err)
	}
	orphanHash, _, err := st.Files.WriteBlob(bytes.NewReader([]byte("orphan")), 1024)
	if err != nil {
		t.Fatalf("WriteBlob orphan: %v", err)
	}
	if _, err := st.DB.Exec(
		`INSERT INTO files(scope,path,type,size,hash) VALUES('user:u1','kept.txt','text/plain',?,?)`,
		keptSize, keptHash,
	); err != nil {
		t.Fatalf("insert files row: %v", err)
	}
	keptPath := st.Files.BlobPath(keptHash)
	orphanPath := st.Files.BlobPath(orphanHash)
	_ = st.Close()

	reopened, err := Open(dir)
	if err != nil {
		t.Fatalf("reopen healthy store: %v", err)
	}
	defer reopened.Close()

	if _, err := os.Stat(keptPath); err != nil {
		t.Fatalf("indexed blob missing after reconcile: %v", err)
	}
	if _, err := os.Stat(orphanPath); !os.IsNotExist(err) {
		t.Fatalf("expected unindexed orphan to be removed, stat err=%v", err)
	}
}
