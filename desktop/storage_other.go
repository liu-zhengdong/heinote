//go:build !darwin && !windows

package main

import (
	"context"
	"os/exec"
	"strings"
	"time"
)

func pickFolderDialog(initialDir string) DesktopStoragePickResult {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()

	if zenity, err := exec.LookPath("zenity"); err == nil {
		args := []string{"--file-selection", "--directory", "--title=选择小黑笔记数据存储目录"}
		if strings.TrimSpace(initialDir) != "" {
			args = append(args, "--filename="+initialDir+"/")
		}
		out, runErr := exec.CommandContext(ctx, zenity, args...).Output()
		if runErr != nil {
			return DesktopStoragePickResult{Cancelled: true}
		}
		return BuildPickResult(string(out))
	}
	if kdialog, err := exec.LookPath("kdialog"); err == nil {
		args := []string{"--getexistingdirectory", initialDir, "--title", "选择小黑笔记数据存储目录"}
		out, runErr := exec.CommandContext(ctx, kdialog, args...).Output()
		if runErr != nil {
			return DesktopStoragePickResult{Cancelled: true}
		}
		return BuildPickResult(string(out))
	}
	return DesktopStoragePickResult{Error: "当前系统不支持弹窗选目录，请直接输入目标文件夹路径。"}
}
