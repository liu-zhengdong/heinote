//go:build !darwin && !windows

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

	cmd := exec.CommandContext(ctx, "zenity", "--file-selection", "--multiple", "--separator=\n", "--title=选择本地 Markdown 文件", "--file-filter=Markdown | *.md *.markdown")
	out, err := cmd.Output()
	if err != nil {
		if exitErr, ok := err.(*exec.ExitError); ok && exitErr.ExitCode() == 1 {
			return nil, true, nil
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
