package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestResolveDataDir(t *testing.T) {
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

func writeStorageStubServer(t *testing.T, failWhenDirContains string) (string, ServerLayout) {
	t.Helper()
	nodeBin, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node binary not on PATH")
	}
	appDir := filepath.Join(t.TempDir(), "app")
	if err := os.MkdirAll(filepath.Join(appDir, "server"), 0o755); err != nil {
		t.Fatal(err)
	}
	stub := `
import http from "node:http";
import fs from "node:fs";
import path from "node:path";

const port = Number(process.env.PORT);
const host = process.env.HOST || "127.0.0.1";
const dataDir = process.env.DATA_DIR || "";
const failMarker = ` + "`" + failWhenDirContains + "`" + `;
if (failMarker && dataDir.includes(failMarker)) {
  process.stderr.write("simulated boot failure on target dir\n");
  process.exit(2);
}

fs.writeFileSync(path.join(dataDir, "active-dir.txt"), dataDir);

const server = http.createServer((req, res) => {
  if (req.url === "/api/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: "ok", dataDir }));
    return;
  }
  res.writeHead(404);
  res.end();
});
server.listen(port, host);

const shutdown = () => {
  server.close(() => process.exit(0));
};
if (process.env.HEINOTE_EXIT_ON_STDIN_EOF === "1") {
  process.stdin.resume();
  process.stdin.once("end", shutdown);
  process.stdin.once("close", shutdown);
}
process.once("SIGTERM", shutdown);
`
	entry := filepath.Join(appDir, "server", "index.mjs")
	if err := os.WriteFile(entry, []byte(stub), 0o644); err != nil {
		t.Fatal(err)
	}
	return nodeBin, ServerLayout{NodeBin: nodeBin, AppDir: appDir, Entrypoint: entry}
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

func TestDesktopStorageMigrationHappyPathAndReturnToDefault(t *testing.T) {
	baseDir := t.TempDir()
	_, layout := writeStorageStubServer(t, "")

	defaultData := dataDirPath(baseDir)
	if err := os.MkdirAll(filepath.Join(defaultData, "attachments"), 0o755); err != nil {
		t.Fatal(err)
	}
	sqliteContent := []byte("sqlite-payload-v1-test")
	attContent := []byte("attachment-binary-payload-123456")
	if err := os.WriteFile(filepath.Join(defaultData, "notes.sqlite"), sqliteContent, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(defaultData, "attachments", "photo.bin"), attContent, 0o644); err != nil {
		t.Fatal(err)
	}

	cfg := DefaultConfig()
	cfg.Host = "127.0.0.1"
	cfg.Port = 39240
	if err := SaveConfig(baseDir, cfg); err != nil {
		t.Fatal(err)
	}

	mgr := NewServerManager(baseDir, layout, nil)
	app := &DesktopApp{
		baseDir:   baseDir,
		cfg:       cfg,
		activeApp: ActiveApp{Version: "0.1.108", AppDir: layout.AppDir, Source: "bundled"},
		layout:    layout,
		server:    mgr,
		stopCh:    make(chan struct{}),
	}
	ctrl, err := StartDesktopControlServer(DesktopControlHandlers{
		GetSecret:        app.server.DesktopSecret,
		GetStorageStatus: app.desktopStorageStatus,
		InspectStorage:   app.inspectStorageFromUI,
		MigrateStorage:   app.triggerStorageMigrateFromUI,
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		ctrl.Close()
		mgr.Stop()
	})
	mgr.SetControlURL(ctrl.URL())

	if _, err := mgr.Start(cfg); err != nil {
		t.Fatalf("initial server start failed: %v", err)
	}

	// Trigger migration via DesktopControlServer HTTP endpoint to cover full HTTP contract.
	targetDir := filepath.Join(t.TempDir(), "HeiNoteData")
	body, _ := json.Marshal(map[string]string{"targetDir": targetDir})
	req, _ := http.NewRequest(http.MethodPost, ctrl.URL()+"/desktop/storage/migrate", bytes.NewReader(body))
	req.Header.Set("X-Desktop-Secret", mgr.DesktopSecret())
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("migrate HTTP request failed: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("expected 202 Accepted, got %d", resp.StatusCode)
	}

	finalStatus := waitForMigrationDone(t, app)
	if finalStatus.State != "idle" || finalStatus.Error != "" {
		t.Fatalf("expected idle success after migration, got %+v", finalStatus)
	}
	if !samePath(finalStatus.CurrentDir, targetDir) || !finalStatus.IsCustom {
		t.Fatalf("expected custom currentDir %q, got %+v", targetDir, finalStatus)
	}

	// Verify data files copied intact.
	gotSQLite, err := os.ReadFile(filepath.Join(targetDir, "notes.sqlite"))
	if err != nil || !bytes.Equal(gotSQLite, sqliteContent) {
		t.Fatalf("copied notes.sqlite mismatch: err=%v got=%q", err, string(gotSQLite))
	}
	gotAtt, err := os.ReadFile(filepath.Join(targetDir, "attachments", "photo.bin"))
	if err != nil || !bytes.Equal(gotAtt, attContent) {
		t.Fatalf("copied attachment mismatch: err=%v got=%q", err, string(gotAtt))
	}
	activeMarker, err := os.ReadFile(filepath.Join(targetDir, "active-dir.txt"))
	if err != nil || !samePath(string(activeMarker), targetDir) {
		t.Fatalf("server should have booted with target DATA_DIR, got %q (err=%v)", string(activeMarker), err)
	}

	// Verify old default directory was automatically cleaned up.
	if _, err := os.Stat(defaultData); !os.IsNotExist(err) {
		t.Fatalf("expected old data dir %q to be removed, stat err=%v", defaultData, err)
	}

	// Verify desktop.json persisted custom DataDir.
	savedCfg, err := LoadConfig(baseDir)
	if err != nil || !samePath(savedCfg.DataDir, targetDir) {
		t.Fatalf("expected saved config dataDir %q, got %+v (err=%v)", targetDir, savedCfg, err)
	}

	// Migrate back to default path -> cfg.DataDir should reset to empty & IsCustom == false.
	_, code := app.triggerStorageMigrateFromUI(defaultData)
	if code != http.StatusAccepted {
		t.Fatalf("expected 202 when migrating back to default, got %d", code)
	}
	backStatus := waitForMigrationDone(t, app)
	if backStatus.State != "idle" || backStatus.IsCustom || !samePath(backStatus.CurrentDir, defaultData) {
		t.Fatalf("expected clean return to default dir, got %+v", backStatus)
	}
	savedBack, _ := LoadConfig(baseDir)
	if savedBack.DataDir != "" {
		t.Fatalf("expected saved DataDir to be empty when back on default, got %q", savedBack.DataDir)
	}
	if _, err := os.Stat(targetDir); !os.IsNotExist(err) {
		t.Fatalf("expected previous custom dir to be cleaned up, stat err=%v", err)
	}
}

func TestDesktopStorageMigrationRollsBackOnBootFailure(t *testing.T) {
	baseDir := t.TempDir()
	_, layout := writeStorageStubServer(t, "boom-target")

	defaultData := dataDirPath(baseDir)
	if err := os.MkdirAll(defaultData, 0o755); err != nil {
		t.Fatal(err)
	}
	sqliteContent := []byte("important-user-notes")
	if err := os.WriteFile(filepath.Join(defaultData, "notes.sqlite"), sqliteContent, 0o644); err != nil {
		t.Fatal(err)
	}

	cfg := DefaultConfig()
	cfg.Host = "127.0.0.1"
	cfg.Port = 39260
	if err := SaveConfig(baseDir, cfg); err != nil {
		t.Fatal(err)
	}

	mgr := NewServerManager(baseDir, layout, nil)
	t.Cleanup(func() { mgr.Stop() })
	app := &DesktopApp{
		baseDir:   baseDir,
		cfg:       cfg,
		activeApp: ActiveApp{Version: "0.1.108", AppDir: layout.AppDir, Source: "bundled"},
		layout:    layout,
		server:    mgr,
		stopCh:    make(chan struct{}),
	}

	if _, err := mgr.Start(cfg); err != nil {
		t.Fatalf("initial start failed: %v", err)
	}

	failTarget := filepath.Join(t.TempDir(), "boom-target")
	_, code := app.triggerStorageMigrateFromUI(failTarget)
	if code != http.StatusAccepted {
		t.Fatalf("expected 202, got %d", code)
	}

	st := waitForMigrationDone(t, app)
	if st.State != "error" || !strings.Contains(st.Error, "已自动回滚") {
		t.Fatalf("expected rolled-back error state, got %+v", st)
	}
	if !samePath(st.CurrentDir, defaultData) {
		t.Fatalf("currentDir should remain on old dir %q, got %q", defaultData, st.CurrentDir)
	}

	// Original data must remain completely intact.
	gotSQLite, err := os.ReadFile(filepath.Join(defaultData, "notes.sqlite"))
	if err != nil || !bytes.Equal(gotSQLite, sqliteContent) {
		t.Fatalf("original notes.sqlite must be untouched after rollback: err=%v", err)
	}
	// Partial failed target directory must be cleaned up.
	if _, err := os.Stat(failTarget); !os.IsNotExist(err) {
		t.Fatalf("failed target dir %q should be cleaned up, stat err=%v", failTarget, err)
	}
	// Server must be running again on the old dir.
	running, _, _ := mgr.Status()
	if !running {
		t.Fatalf("server should be running again after rollback")
	}
	savedCfg, _ := LoadConfig(baseDir)
	if savedCfg.DataDir != "" {
		t.Fatalf("desktop.json should be rolled back to default, got %q", savedCfg.DataDir)
	}
}
