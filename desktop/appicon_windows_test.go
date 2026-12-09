//go:build windows

package main

import (
	"os"
	"strings"
	"testing"
	"unsafe"

	"golang.org/x/sys/windows"
)

type testIconInfo struct {
	FIcon    int32
	XHotspot uint32
	YHotspot uint32
	HbmMask  windows.Handle
	HbmColor windows.Handle
}

type testBitmap struct {
	BmType       int32
	BmWidth      int32
	BmHeight     int32
	BmWidthBytes int32
	BmPlanes     uint16
	BmBitsPixel  uint16
	BmBits       uintptr
}

func inspectHICONSize(t *testing.T, h windows.Handle) (int32, int32, uint16) {
	t.Helper()
	gdi32 := windows.NewLazySystemDLL("gdi32.dll")
	procGetIconInfo := user32.NewProc("GetIconInfo")
	procGetObjectW := gdi32.NewProc("GetObjectW")
	procDeleteObject := gdi32.NewProc("DeleteObject")

	var ii testIconInfo
	ok, _, err := procGetIconInfo.Call(uintptr(h), uintptr(unsafe.Pointer(&ii)))
	if ok == 0 {
		t.Fatalf("GetIconInfo failed: %v", err)
	}
	defer func() {
		if ii.HbmColor != 0 {
			procDeleteObject.Call(uintptr(ii.HbmColor))
		}
		if ii.HbmMask != 0 {
			procDeleteObject.Call(uintptr(ii.HbmMask))
		}
	}()
	if ii.HbmColor == 0 {
		t.Fatalf("expected color bitmap on HICON")
	}
	var bm testBitmap
	res, _, err := procGetObjectW.Call(uintptr(ii.HbmColor), unsafe.Sizeof(bm), uintptr(unsafe.Pointer(&bm)))
	if res == 0 {
		t.Fatalf("GetObjectW failed: %v", err)
	}
	return bm.BmWidth, bm.BmHeight, bm.BmBitsPixel
}

func TestCreateHICONFromEmbeddedTrayICO(t *testing.T) {
	bigIcon, err := createHICONFromICO(trayIconBytes, appIconBigDesiredPx)
	if err != nil {
		t.Fatalf("createHICONFromICO(big): %v", err)
	}
	defer destroyHICON(bigIcon)

	w, h, bpp := inspectHICONSize(t, bigIcon)
	if w != appIconBigDesiredPx || h != appIconBigDesiredPx || bpp != 32 {
		t.Fatalf("unexpected big icon dimensions: %dx%dx%d", w, h, bpp)
	}

	smallIcon, err := createHICONFromICO(trayIconBytes, appIconSmallDesiredPx)
	if err != nil {
		t.Fatalf("createHICONFromICO(small): %v", err)
	}
	defer destroyHICON(smallIcon)

	sw, sh, sbpp := inspectHICONSize(t, smallIcon)
	if sw != appIconSmallDesiredPx || sh != appIconSmallDesiredPx || sbpp != 32 {
		t.Fatalf("unexpected small icon dimensions: %dx%dx%d", sw, sh, sbpp)
	}
}

func TestQueryProcessCommandLineSelf(t *testing.T) {
	cmdLine, ok := queryProcessCommandLine(uint32(os.Getpid()))
	if !ok || strings.TrimSpace(cmdLine) == "" {
		t.Fatalf("queryProcessCommandLine(self) failed: ok=%v cmd=%q", ok, cmdLine)
	}
	if !strings.Contains(strings.ToLower(cmdLine), ".test") {
		t.Fatalf("expected test binary name in command line, got %q", cmdLine)
	}
}

func TestApplyHighResIconToWindowIdempotentAndRecovers(t *testing.T) {
	bigIcon, err := createHICONFromICO(trayIconBytes, appIconBigDesiredPx)
	if err != nil {
		t.Fatalf("create bigIcon: %v", err)
	}
	defer destroyHICON(bigIcon)

	smallIcon, err := createHICONFromICO(trayIconBytes, appIconSmallDesiredPx)
	if err != nil {
		t.Fatalf("create smallIcon: %v", err)
	}
	defer destroyHICON(smallIcon)

	lowResIcon, err := createHICONFromICO(trayIconBytes, 16)
	if err != nil {
		t.Fatalf("create lowResIcon: %v", err)
	}
	defer destroyHICON(lowResIcon)

	// Create a hidden static window owned by this test process to exercise real WM_GETICON/WM_SETICON.
	procCreateWindowExW := user32.NewProc("CreateWindowExW")
	procDestroyWindow := user32.NewProc("DestroyWindow")
	cls, _ := windows.UTF16PtrFromString("STATIC")
	title, _ := windows.UTF16PtrFromString("HeiNoteIconTest")
	hwndRaw, _, createErr := procCreateWindowExW.Call(
		0,
		uintptr(unsafe.Pointer(cls)),
		uintptr(unsafe.Pointer(title)),
		0,
		0, 0, 100, 100,
		0, 0, 0, 0,
	)
	if hwndRaw == 0 {
		t.Fatalf("CreateWindowExW failed: %v", createErr)
	}
	hwnd := windows.Handle(hwndRaw)
	defer procDestroyWindow.Call(hwndRaw)

	// First application replaces unset icons.
	if !applyHighResIconToWindow(hwnd, bigIcon, smallIcon) {
		t.Fatalf("expected first applyHighResIconToWindow to report changed=true")
	}
	if got, ok := sendWindowMessageTimeout(hwnd, wmGetIcon, iconBig, 0); !ok || windows.Handle(got) != bigIcon {
		t.Fatalf("expected ICON_BIG=%v, got %v (ok=%v)", bigIcon, got, ok)
	}
	if got, ok := sendWindowMessageTimeout(hwnd, wmGetIcon, iconSmall, 0); !ok || windows.Handle(got) != smallIcon {
		t.Fatalf("expected ICON_SMALL=%v, got %v (ok=%v)", smallIcon, got, ok)
	}

	// Second call is a no-op once icons match.
	if applyHighResIconToWindow(hwnd, bigIcon, smallIcon) {
		t.Fatalf("expected idempotent second call to report changed=false")
	}

	// Simulate Chromium overwriting ICON_BIG with a 16x16 favicon; guardian must restore bigIcon.
	sendWindowMessageTimeout(hwnd, wmSetIcon, iconBig, uintptr(lowResIcon))
	if !applyHighResIconToWindow(hwnd, bigIcon, smallIcon) {
		t.Fatalf("expected recovery after Chromium overwrite to report changed=true")
	}
	if got, ok := sendWindowMessageTimeout(hwnd, wmGetIcon, iconBig, 0); !ok || windows.Handle(got) != bigIcon {
		t.Fatalf("expected restored ICON_BIG=%v, got %v (ok=%v)", bigIcon, got, ok)
	}
}
