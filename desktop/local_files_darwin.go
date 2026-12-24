//go:build darwin

package main

import (
	"context"
	"encoding/base64"
	"fmt"
	"os/exec"
	"strings"
	"time"
)

func encodeBase64(b []byte) string {
	return base64.StdEncoding.EncodeToString(b)
}

func pickMarkdownFilesDialog() ([]string, bool, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()

	script := `set chosen to choose file with prompt "选择本地 Markdown 文件" of type {"md", "markdown", "net.daringfireball.markdown", "public.plain-text"} with multiple selections allowed
set out to ""
repeat with f in chosen
  set out to out & (POSIX path of f) & linefeed
end repeat
return out`

	cmd := exec.CommandContext(ctx, "osascript", "-e", script)
	out, err := cmd.Output()
	if err != nil {
		if exitErr, ok := err.(*exec.ExitError); ok {
			if strings.Contains(string(exitErr.Stderr), "User canceled") || strings.Contains(string(exitErr.Stderr), "-128") {
				return nil, true, nil
			}
		}
		return nil, false, fmt.Errorf("打开文件选择器失败：%v", err)
	}
	raw := strings.TrimSpace(string(out))
	if raw == "" {
		return nil, true, nil
	}
	var paths []string
	for _, line := range strings.Split(raw, "\n") {
		if p := strings.TrimSpace(line); p != "" {
			paths = append(paths, p)
		}
	}
	return paths, len(paths) == 0, nil
}
