//go:build windows

package main

import (
	"unsafe"

	"golang.org/x/sys/windows"
)

const swRestore = 9

var (
	procIsIconic            = user32.NewProc("IsIconic")
	procShowWindow          = user32.NewProc("ShowWindow")
	procBringWindowToTop    = user32.NewProc("BringWindowToTop")
	procSetForegroundWindow = user32.NewProc("SetForegroundWindow")
	procGetForegroundWindow = user32.NewProc("GetForegroundWindow")
	procAttachThreadInput   = user32.NewProc("AttachThreadInput")
	procGetCurrentThreadId  = kernel32.NewProc("GetCurrentThreadId")
)

func findExistingAppWindows(profileDir string) []topWindowInfo {
	if profileDir == "" {
		return nil
	}
	wins := listVisibleChromiumTopWindows()
	var matched []topWindowInfo
	for _, w := range wins {
		cmdLine, ok := queryProcessCommandLine(w.pid)
		if !ok || !commandLineMatchesProfileDir(cmdLine, profileDir) {
			continue
		}
		matched = append(matched, w)
	}
	return matched
}

func hasExistingAppWindow(profileDir string) bool {
	return len(findExistingAppWindows(profileDir)) > 0
}

func focusExistingAppWindow(profileDir string) bool {
	wins := findExistingAppWindows(profileDir)
	if len(wins) == 0 {
		return false
	}
	hwnd := wins[0].hwnd
	iconic, _, _ := procIsIconic.Call(uintptr(hwnd))
	if iconic != 0 {
		procShowWindow.Call(uintptr(hwnd), uintptr(swRestore))
	}
	procBringWindowToTop.Call(uintptr(hwnd))
	ok, _, _ := procSetForegroundWindow.Call(uintptr(hwnd))
	if ok == 0 {
		fg, _, _ := procGetForegroundWindow.Call()
		var fgTID uintptr
		if fg != 0 {
			fgTID, _, _ = procGetWindowThreadProcessId.Call(fg, 0)
		}
		targetTID, _, _ := procGetWindowThreadProcessId.Call(uintptr(hwnd), 0)
		curTID, _, _ := procGetCurrentThreadId.Call()
		if fgTID != 0 && fgTID != curTID {
			procAttachThreadInput.Call(curTID, fgTID, 1)
			defer procAttachThreadInput.Call(curTID, fgTID, 0)
		}
		if targetTID != 0 && targetTID != curTID && targetTID != fgTID {
			procAttachThreadInput.Call(curTID, targetTID, 1)
			defer procAttachThreadInput.Call(curTID, targetTID, 0)
		}
		procBringWindowToTop.Call(uintptr(hwnd))
		procSetForegroundWindow.Call(uintptr(hwnd))
	}
	return true
}

func installNativeOpenHandlers(_ func(string), _ func(string)) {}

// Keep unsafe referenced cleanly if future window helpers need pointer casts.
var _ = unsafe.Sizeof(windows.Handle(0))
