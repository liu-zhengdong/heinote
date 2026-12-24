//go:build windows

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

	psScript := strings.Join([]string{
		`[Console]::OutputEncoding = [System.Text.Encoding]::UTF8`,
		`Add-Type -AssemblyName System.Windows.Forms`,
		`[System.Windows.Forms.Application]::EnableVisualStyles()`,
		`$dlg = New-Object System.Windows.Forms.OpenFileDialog`,
		`$dlg.Title = '选择本地 Markdown 文件'`,
		`$dlg.Filter = 'Markdown 文件 (*.md;*.markdown)|*.md;*.markdown|所有文件 (*.*)|*.*'`,
		`$dlg.Multiselect = $true`,
		`$owner = New-Object System.Windows.Forms.Form`,
		`$owner.TopMost = $true`,
		`$owner.StartPosition = 'CenterScreen'`,
		`$owner.ShowInTaskbar = $false`,
		`$result = $dlg.ShowDialog($owner)`,
		`$owner.Dispose()`,
		`if ($result -eq [System.Windows.Forms.DialogResult]::OK) { foreach ($f in $dlg.FileNames) { [Console]::WriteLine($f) } }`,
	}, "; ")

	cmd := exec.CommandContext(ctx, "powershell.exe", "-NoProfile", "-NonInteractive", "-STA", "-Command", psScript)
	hideConsoleWindow(cmd)
	out, err := cmd.Output()
	if err != nil {
		if ctx.Err() == context.DeadlineExceeded {
			return nil, true, nil
		}
		return nil, false, fmt.Errorf("打开文件选择器失败：%v", err)
	}
	raw := strings.TrimSpace(string(out))
	if raw == "" {
		return nil, true, nil
	}
	lines := strings.Split(strings.ReplaceAll(raw, "\r\n", "\n"), "\n")
	var paths []string
	for _, line := range lines {
		p := strings.TrimSpace(line)
		if p != "" {
			paths = append(paths, p)
		}
	}
	return paths, len(paths) == 0, nil
}
