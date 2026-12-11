//go:build darwin

package main

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"time"
)

func pickFolderDialog(initialDir string) DesktopStoragePickResult {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()

	script := `POSIX path of (choose folder with prompt "选择小黑笔记数据存储目录")`
	if strings.TrimSpace(initialDir) != "" {
		if info, err := os.Stat(initialDir); err == nil && info.IsDir() {
			escaped := strings.ReplaceAll(initialDir, `\`, `\\`)
			escaped = strings.ReplaceAll(escaped, `"`, `\"`)
			script = fmt.Sprintf(`POSIX path of (choose folder with prompt "选择小黑笔记数据存储目录" default location (POSIX file "%s"))`, escaped)
		}
	}

	cmd := exec.CommandContext(ctx, "osascript", "-e", script)
	out, err := cmd.CombinedOutput()
	if err != nil {
		msg := strings.TrimSpace(string(out))
		if strings.Contains(msg, "-128") || strings.Contains(strings.ToLower(msg), "user canceled") {
			return DesktopStoragePickResult{Cancelled: true}
		}
		if ctx.Err() == context.DeadlineExceeded {
			return DesktopStoragePickResult{Cancelled: true}
		}
		return DesktopStoragePickResult{Error: fmt.Sprintf("打开文件夹选择器失败：%s", msg)}
	}
	return BuildPickResult(string(out))
}
