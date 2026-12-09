//go:build darwin

package main

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
)

func resolveEnclosingAppBundle(exePath string) string {
	cur := filepath.Clean(exePath)
	for {
		if strings.HasSuffix(strings.ToLower(cur), ".app") {
			return cur
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			return ""
		}
		cur = parent
	}
}

func isDirWritable(dir string) bool {
	f, err := os.CreateTemp(dir, ".heinote-write-check-*")
	if err != nil {
		return false
	}
	name := f.Name()
	_ = f.Close()
	_ = os.Remove(name)
	return true
}

// LaunchSilentInstaller mounts the downloaded DMG, waits for the current
// launcher process to exit, atomically swaps the .app bundle, and relaunches.
// If the app is not inside a writable .app bundle, it opens the DMG directly.
func LaunchSilentInstaller(installerPath string) error {
	cleanPath := filepath.Clean(strings.TrimSpace(installerPath))
	if cleanPath == "" || !fileExists(cleanPath) {
		return fmt.Errorf("installer not found: %s", installerPath)
	}

	exe, err := os.Executable()
	if err == nil {
		if resolved, symErr := filepath.EvalSymlinks(exe); symErr == nil {
			exe = resolved
		}
	}
	appBundle := resolveEnclosingAppBundle(exe)
	if appBundle == "" || !isDirWritable(filepath.Dir(appBundle)) {
		return exec.Command("open", cleanPath).Start()
	}

	script := `
set -eu
OLD_PID="$1"
DMG_PATH="$2"
APP_PATH="$3"

i=0
while kill -0 "$OLD_PID" 2>/dev/null && [ "$i" -lt 60 ]; do
  sleep 0.25
  i=$((i + 1))
done

MNT="$(mktemp -d /tmp/heinote-dmg-XXXXXX)"
cleanup() {
  hdiutil detach "$MNT" -force >/dev/null 2>&1 || true
  rmdir "$MNT" >/dev/null 2>&1 || true
}
trap cleanup EXIT

hdiutil attach -nobrowse -readonly -mountpoint "$MNT" "$DMG_PATH" >/dev/null
SRC_APP="$MNT/HeiNote.app"
if [ ! -x "$SRC_APP/Contents/MacOS/HeiNote" ]; then
  open "$DMG_PATH"
  exit 1
fi

BACKUP="${APP_PATH}.old"
rm -rf "$BACKUP"
mv "$APP_PATH" "$BACKUP"
if ditto "$SRC_APP" "$APP_PATH"; then
  rm -rf "$BACKUP"
  open -n "$APP_PATH"
else
  rm -rf "$APP_PATH"
  mv "$BACKUP" "$APP_PATH"
  open "$DMG_PATH"
  exit 1
fi
`
	cmd := exec.Command("/bin/sh", "-c", script, "_", strconv.Itoa(os.Getpid()), cleanPath, appBundle)
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("start macOS installer helper: %w", err)
	}
	go func() { _ = cmd.Wait() }()
	return nil
}
