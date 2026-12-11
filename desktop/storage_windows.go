//go:build windows

package main

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

var procGetDiskFreeSpaceExW = kernel32.NewProc("GetDiskFreeSpaceExW")

func volumeFreeBytes(path string) (int64, error) {
	ptr, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return -1, err
	}
	var freeBytesAvailable uint64
	var totalBytes uint64
	var totalFreeBytes uint64
	r1, _, callErr := procGetDiskFreeSpaceExW.Call(
		uintptr(unsafe.Pointer(ptr)),
		uintptr(unsafe.Pointer(&freeBytesAvailable)),
		uintptr(unsafe.Pointer(&totalBytes)),
		uintptr(unsafe.Pointer(&totalFreeBytes)),
	)
	if r1 == 0 {
		return -1, callErr
	}
	return int64(freeBytesAvailable), nil
}

func pickFolderDialog(initialDir string) DesktopStoragePickResult {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()

	// Use Windows Forms FolderBrowserDialog in an STA PowerShell process with
	// UTF-8 stdout so Chinese paths round-trip cleanly without CGo.
	psScript := strings.Join([]string{
		`[Console]::OutputEncoding = [System.Text.Encoding]::UTF8`,
		`Add-Type -AssemblyName System.Windows.Forms`,
		`[System.Windows.Forms.Application]::EnableVisualStyles()`,
		`$dlg = New-Object System.Windows.Forms.FolderBrowserDialog`,
		`$dlg.Description = '选择小黑笔记数据存储目录'`,
		`$dlg.UseDescriptionForTitle = $true`,
		`$dlg.ShowNewFolderButton = $true`,
		`if ($env:HEINOTE_PICK_INITIAL -and (Test-Path -LiteralPath $env:HEINOTE_PICK_INITIAL)) { $dlg.SelectedPath = $env:HEINOTE_PICK_INITIAL }`,
		`$owner = New-Object System.Windows.Forms.Form`,
		`$owner.TopMost = $true`,
		`$owner.StartPosition = 'CenterScreen'`,
		`$owner.ShowInTaskbar = $false`,
		`$result = $dlg.ShowDialog($owner)`,
		`$owner.Dispose()`,
		`if ($result -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Write($dlg.SelectedPath) }`,
	}, "; ")

	cmd := exec.CommandContext(ctx, "powershell.exe", "-NoProfile", "-NonInteractive", "-STA", "-Command", psScript)
	hideConsoleWindow(cmd)
	env := append([]string{}, os.Environ()...)
	if strings.TrimSpace(initialDir) != "" {
		env = setEnv(env, "HEINOTE_PICK_INITIAL", initialDir)
	}
	cmd.Env = env

	out, err := cmd.Output()
	if err != nil {
		if ctx.Err() == context.DeadlineExceeded {
			return DesktopStoragePickResult{Cancelled: true}
		}
		return DesktopStoragePickResult{Error: fmt.Sprintf("打开文件夹选择器失败：%v", err)}
	}
	return BuildPickResult(string(out))
}
