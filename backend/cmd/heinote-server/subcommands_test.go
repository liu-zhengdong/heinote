package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
	"testing"

	"github.com/liu-zhengdong/heinote/backend/internal/site"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

func TestRunBackupCopiesDBAndAttachmentsAndRejectsOfflineAttachments(t *testing.T) {
	dataDir := t.TempDir()
	st, err := store.Open(dataDir)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	hash, size, err := st.Files.WriteBlob(bytes.NewReader([]byte("attachment-data")), 1024)
	if err != nil {
		t.Fatalf("WriteBlob: %v", err)
	}
	if _, err := st.DB.Exec(
		`INSERT INTO files(scope,path,type,size,hash) VALUES('user:u1','a.txt','text/plain',?,?)`,
		size, hash,
	); err != nil {
		t.Fatalf("insert files: %v", err)
	}
	_ = st.Close()

	t.Setenv("DATA_DIR", dataDir)

	// 1. Healthy backup succeeds and contains both notes.sqlite and the indexed blob.
	okDest := filepath.Join(t.TempDir(), "snap-ok")
	if err := runBackup(okDest); err != nil {
		t.Fatalf("healthy runBackup failed: %v", err)
	}
	got, err := os.ReadFile(filepath.Join(okDest, "attachments", hash[:2], hash))
	if err != nil || string(got) != "attachment-data" {
		t.Fatalf("backed up blob mismatch: got=%q err=%v", string(got), err)
	}

	// 2. Empty attachments dir (simulating unmounted NAS mountpoint) must fail and publish nothing.
	attDir := filepath.Join(dataDir, "attachments")
	attSaved := filepath.Join(dataDir, "attachments-saved")
	if err := os.Rename(attDir, attSaved); err != nil {
		t.Fatalf("rename attachments: %v", err)
	}
	if err := os.MkdirAll(attDir, 0o700); err != nil {
		t.Fatalf("mkdir empty mountpoint: %v", err)
	}
	emptyDest := filepath.Join(t.TempDir(), "snap-empty-mount")
	if err := runBackup(emptyDest); err == nil {
		t.Fatal("expected runBackup to fail when attachments dir is missing indexed blob")
	}
	if _, err := os.Stat(emptyDest); !os.IsNotExist(err) {
		t.Fatalf("backup destination must not exist after failed runBackup, err=%v", err)
	}

	// 3. Offline/absent attachments dir must fail and publish nothing.
	if err := os.RemoveAll(attDir); err != nil {
		t.Fatalf("remove attachments: %v", err)
	}
	offlineDest := filepath.Join(t.TempDir(), "snap-offline")
	if err := runBackup(offlineDest); err == nil {
		t.Fatal("expected runBackup to fail when attachments dir is absent/offline")
	}
	if _, err := os.Stat(offlineDest); !os.IsNotExist(err) {
		t.Fatalf("backup destination must not exist after offline runBackup, err=%v", err)
	}
}

func TestPureGoApplyUpdateWithoutRepoOrNode(t *testing.T) {
	dataDir := t.TempDir()
	st, err := store.Open(dataDir)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	_ = st.Close()

	// Build a minimal pure-Go runtime tar.gz archive.
	archivePath := filepath.Join(t.TempDir(), "heinote-runtime-v9.9.9.tar.gz")
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)
	files := map[string]string{
		"runtime-manifest.json": `{"name":"heinote","version":"9.9.9","files":["heinote-server","dist/index.html"]}`,
		"heinote-server":        "#!/bin/sh\nexit 0\n",
		"dist/index.html":       "<!doctype html><html></html>",
	}
	for name, body := range files {
		hdr := &tar.Header{Name: name, Mode: 0o644, Size: int64(len(body))}
		if err := tw.WriteHeader(hdr); err != nil {
			t.Fatal(err)
		}
		if _, err := tw.Write([]byte(body)); err != nil {
			t.Fatal(err)
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := gz.Close(); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(archivePath, buf.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(buf.Bytes())

	t.Setenv("HEINOTE_DATA_DIR", dataDir)
	t.Setenv("HEINOTE_UPDATE_LOCAL_ARCHIVE", archivePath)
	t.Setenv("HEINOTE_UPDATE_SHA256", hex.EncodeToString(sum[:]))
	t.Setenv("HEINOTE_UPDATE_TAG", "v9.9.9")
	t.Setenv("HEINOTE_UPDATE_TEST_MODE", "no-restart")

	if err := site.RunUpdateRunnerFromEnv(true); err != nil {
		t.Fatalf("RunUpdateRunnerFromEnv(preBackup=true): %v", err)
	}
	gotState := site.ReadUpdateState(dataDir)
	if gotState.Status != "applied" || gotState.Version != "v9.9.9" {
		t.Fatalf("unexpected state: %+v", gotState)
	}
	link, err := os.Readlink(filepath.Join(dataDir, "current"))
	if err != nil || link != filepath.Join(dataDir, "versions", "v9.9.9") {
		t.Fatalf("unexpected current symlink: link=%q err=%v", link, err)
	}
	info, err := os.Stat(filepath.Join(link, "heinote-server"))
	if err != nil || info.Mode()&0o111 == 0 {
		t.Fatalf("expected heinote-server to be executable, info=%v err=%v", info, err)
	}
	logs, err := os.ReadDir(filepath.Join(dataDir, "update-log"))
	if err != nil {
		t.Fatal(err)
	}
	hasPreBackup := false
	for _, e := range logs {
		if len(e.Name()) > 17 && e.Name()[:17] == "notes-pre-update-" {
			hasPreBackup = true
		}
	}
	if !hasPreBackup {
		t.Fatal("expected pre-update backup snapshot to be created")
	}
}
