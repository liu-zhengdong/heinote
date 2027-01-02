package main

import (
	"bytes"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestResolveDataDir(t *testing.T) {
	t.Parallel()
	baseDir := t.TempDir()
	def := filepath.Join(baseDir, "data")

	cfg := DefaultConfig()
	if got := ResolveDataDir(baseDir, cfg); got != def {
		t.Fatalf("expected default %q, got %q", def, got)
	}

	// Relative path must fall back to default.
	cfg.DataDir = "relative/path"
	if got := ResolveDataDir(baseDir, cfg); got != def {
		t.Fatalf("relative path should fall back to default %q, got %q", def, got)
	}

	custom := filepath.Join(t.TempDir(), "custom-data")
	cfg.DataDir = custom
	if got := ResolveDataDir(baseDir, cfg); got != filepath.Clean(custom) {
		t.Fatalf("expected custom %q, got %q", custom, got)
	}
}

func TestValidateTargetDataDir(t *testing.T) {
	// serial: mutates package-level OS hooks
	root := t.TempDir()
	curDir := filepath.Join(root, "current-data")
	if err := os.MkdirAll(filepath.Join(curDir, "attachments"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(curDir, "notes.sqlite"), bytes.Repeat([]byte("a"), 4096), 0o644); err != nil {
		t.Fatal(err)
	}

	// 1. Empty & relative paths rejected.
	if res := ValidateTargetDataDir(curDir, ""); res.Valid {
		t.Fatalf("empty path should be invalid")
	}
	if res := ValidateTargetDataDir(curDir, "sub/dir"); res.Valid {
		t.Fatalf("relative path should be invalid")
	}

	// 2. Filesystem root rejected with suggested child dir.
	fsRoot := "/"
	if runtime.GOOS == "windows" {
		fsRoot = filepath.VolumeName(root) + `\`
	}
	rootRes := ValidateTargetDataDir(curDir, fsRoot)
	if rootRes.Valid || rootRes.SuggestedDir == "" {
		t.Fatalf("filesystem root should be invalid with suggestion, got %+v", rootRes)
	}

	// 3. Same path & nested paths rejected.
	if res := ValidateTargetDataDir(curDir, curDir); res.Valid {
		t.Fatalf("same path should be invalid")
	}
	if res := ValidateTargetDataDir(curDir, filepath.Join(curDir, "nested")); res.Valid {
		t.Fatalf("child path should be invalid")
	}
	if res := ValidateTargetDataDir(curDir, root); res.Valid {
		t.Fatalf("parent path containing currentDir should be invalid")
	}

	// 4. Existing file rejected.
	fileTarget := filepath.Join(root, "plain-file.txt")
	if err := os.WriteFile(fileTarget, []byte("hi"), 0o644); err != nil {
		t.Fatal(err)
	}
	if res := ValidateTargetDataDir(curDir, fileTarget); res.Valid {
		t.Fatalf("file target should be invalid")
	}

	// 5. Existing non-empty directory rejected with suggested subdirectory.
	nonEmptyDir := filepath.Join(root, "non-empty")
	if err := os.MkdirAll(nonEmptyDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(nonEmptyDir, "other.txt"), []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	nonEmptyRes := ValidateTargetDataDir(curDir, nonEmptyDir)
	if nonEmptyRes.Valid || !nonEmptyRes.NonEmpty || nonEmptyRes.SuggestedDir == "" {
		t.Fatalf("non-empty dir should fail with suggestion, got %+v", nonEmptyRes)
	}

	// 6. Existing empty directory succeeds.
	emptyDir := filepath.Join(root, "empty-target")
	if err := os.MkdirAll(emptyDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if res := ValidateTargetDataDir(curDir, emptyDir); !res.Valid {
		t.Fatalf("empty dir should be valid, got %+v", res)
	}

	// 7. Non-existent directory with writable ancestor succeeds.
	newDir := filepath.Join(root, "brand-new", "HeiNoteData")
	if res := ValidateTargetDataDir(curDir, newDir); !res.Valid {
		t.Fatalf("non-existent nested target under writable root should be valid, got %+v", res)
	}

	// 8. Insufficient disk space rejected cleanly.
	origFreeFn := getVolumeFreeBytes
	getVolumeFreeBytes = func(_ string) (int64, error) { return 1024, nil }
	t.Cleanup(func() { getVolumeFreeBytes = origFreeFn })
	lowSpaceRes := ValidateTargetDataDir(curDir, newDir)
	if lowSpaceRes.Valid || !strings.Contains(lowSpaceRes.Reason, "空间不足") {
		t.Fatalf("low disk space should fail with clear reason, got %+v", lowSpaceRes)
	}
}

func waitForMigrationDone(t *testing.T, app *DesktopApp) DesktopStorageStatus {
	t.Helper()
	deadline := time.Now().Add(15 * time.Second)
	for time.Now().Before(deadline) {
		st := app.desktopStorageStatus()
		if st.State != "migrating" {
			return st
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for storage migration to finish")
	return DesktopStorageStatus{}
}
