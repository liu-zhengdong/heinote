//go:build windows

package main

import (
	"fmt"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	wmGetIcon = 0x007F
	wmSetIcon = 0x0080

	iconSmall = 0
	iconBig   = 1

	gwOwner = 4

	smtoAbortIfHung = 0x0002

	processCommandLineInformation = 60

	statusInfoLengthMismatch = 0xC0000004
	statusBufferTooSmall     = 0xC0000023
	statusBufferOverflow     = 0x80000005

	// 128px native PNG entry from tray.ico keeps taskbar and Alt+Tab crisp
	// across 100%-200% DPI scaling; 32px native entry keeps the title bar icon
	// sharp on both standard and HiDPI displays.
	appIconBigDesiredPx   = 128
	appIconSmallDesiredPx = 32
)

var (
	ntdll                        = windows.NewLazySystemDLL("ntdll.dll")
	procNtQueryInfoProcess       = ntdll.NewProc("NtQueryInformationProcess")
	procCreateIconFromResourceEx = user32.NewProc("CreateIconFromResourceEx")
	procDestroyIcon              = user32.NewProc("DestroyIcon")
	procEnumWindows              = user32.NewProc("EnumWindows")
	procIsWindowVisible          = user32.NewProc("IsWindowVisible")
	procGetWindow                = user32.NewProc("GetWindow")
	procGetWindowTextLengthW     = user32.NewProc("GetWindowTextLengthW")
	procGetClassNameW            = user32.NewProc("GetClassNameW")
	procGetWindowThreadProcessId = user32.NewProc("GetWindowThreadProcessId")
	procSendMessageTimeoutW      = user32.NewProc("SendMessageTimeoutW")
)

type ntUnicodeString struct {
	Length        uint16
	MaximumLength uint16
	Buffer        *uint16
}

type topWindowInfo struct {
	hwnd windows.Handle
	pid  uint32
}

var (
	enumWindowsMu   sync.Mutex
	enumWindowsList []topWindowInfo
	enumWindowsCB   = syscall.NewCallback(enumChromiumWindowsProc)
)

func enumChromiumWindowsProc(hwnd uintptr, _ uintptr) uintptr {
	visible, _, _ := procIsWindowVisible.Call(hwnd)
	if visible == 0 {
		return 1
	}
	owner, _, _ := procGetWindow.Call(hwnd, gwOwner)
	if owner != 0 {
		return 1
	}
	titleLen, _, _ := procGetWindowTextLengthW.Call(hwnd)
	if titleLen == 0 {
		return 1
	}
	var classBuf [64]uint16
	n, _, _ := procGetClassNameW.Call(hwnd, uintptr(unsafe.Pointer(&classBuf[0])), uintptr(len(classBuf)))
	if n == 0 {
		return 1
	}
	className := windows.UTF16ToString(classBuf[:n])
	if !strings.HasPrefix(className, "Chrome_WidgetWin_") {
		return 1
	}
	var pid uint32
	procGetWindowThreadProcessId.Call(hwnd, uintptr(unsafe.Pointer(&pid)))
	if pid == 0 {
		return 1
	}
	enumWindowsList = append(enumWindowsList, topWindowInfo{
		hwnd: windows.Handle(hwnd),
		pid:  pid,
	})
	return 1
}

func listVisibleChromiumTopWindows() []topWindowInfo {
	enumWindowsMu.Lock()
	defer enumWindowsMu.Unlock()
	enumWindowsList = enumWindowsList[:0]
	procEnumWindows.Call(enumWindowsCB, 0)
	out := make([]topWindowInfo, len(enumWindowsList))
	copy(out, enumWindowsList)
	return out
}

func queryProcessCommandLine(pid uint32) (string, bool) {
	h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
	if err != nil {
		return "", false
	}
	defer windows.CloseHandle(h)

	bufSize := uint32(4096)
	for attempt := 0; attempt < 2; attempt++ {
		buf := make([]byte, bufSize)
		var retLen uint32
		st, _, _ := procNtQueryInfoProcess.Call(
			uintptr(h),
			uintptr(processCommandLineInformation),
			uintptr(unsafe.Pointer(&buf[0])),
			uintptr(len(buf)),
			uintptr(unsafe.Pointer(&retLen)),
		)
		status := uint32(st)
		if status == 0 {
			if len(buf) < int(unsafe.Sizeof(ntUnicodeString{})) {
				return "", false
			}
			us := (*ntUnicodeString)(unsafe.Pointer(&buf[0]))
			if us.Length == 0 || us.Buffer == nil {
				return "", false
			}
			base := uintptr(unsafe.Pointer(&buf[0]))
			ptr := uintptr(unsafe.Pointer(us.Buffer))
			if ptr < base || ptr+uintptr(us.Length) > base+uintptr(len(buf)) {
				return "", false
			}
			u16 := unsafe.Slice(us.Buffer, us.Length/2)
			return windows.UTF16ToString(u16), true
		}
		if (status == statusInfoLengthMismatch || status == statusBufferTooSmall || status == statusBufferOverflow) && retLen > bufSize && retLen <= 1<<20 {
			bufSize = retLen
			continue
		}
		return "", false
	}
	return "", false
}

// createHICONFromICO creates a native-resolution Win32 HICON from the best
// matching entry in icoBytes. Callers own the returned handle and must call
// destroyHICON when done.
func createHICONFromICO(icoBytes []byte, desiredPx int) (windows.Handle, error) {
	entries, err := parseICOEntries(icoBytes)
	if err != nil {
		return 0, err
	}
	entry, ok := selectICOEntry(entries, desiredPx)
	if !ok || len(entry.Data) == 0 {
		return 0, fmt.Errorf("no matching icon entry for %dpx", desiredPx)
	}
	h, _, callErr := procCreateIconFromResourceEx.Call(
		uintptr(unsafe.Pointer(&entry.Data[0])),
		uintptr(len(entry.Data)),
		1,          // fIcon = TRUE
		0x00030000, // dwVer
		0,          // cxDesired = native entry width (avoids blurry GDI stretch)
		0,          // cyDesired = native entry height
		0,          // LR_DEFAULTCOLOR
	)
	if h == 0 {
		return 0, fmt.Errorf("CreateIconFromResourceEx(%dpx): %w", entry.Width, callErr)
	}
	return windows.Handle(h), nil
}

func destroyHICON(h windows.Handle) {
	if h != 0 {
		procDestroyIcon.Call(uintptr(h))
	}
}

func sendWindowMessageTimeout(hwnd windows.Handle, msg uint32, wParam, lParam uintptr) (uintptr, bool) {
	var result uintptr
	ok, _, _ := procSendMessageTimeoutW.Call(
		uintptr(hwnd),
		uintptr(msg),
		wParam,
		lParam,
		uintptr(smtoAbortIfHung),
		uintptr(150),
		uintptr(unsafe.Pointer(&result)),
	)
	return result, ok != 0
}

func applyHighResIconToWindow(hwnd, bigIcon, smallIcon windows.Handle) bool {
	changed := false
	if bigIcon != 0 {
		if cur, ok := sendWindowMessageTimeout(hwnd, wmGetIcon, iconBig, 0); ok && windows.Handle(cur) != bigIcon {
			if _, setOK := sendWindowMessageTimeout(hwnd, wmSetIcon, iconBig, uintptr(bigIcon)); setOK {
				changed = true
			}
		}
	}
	if smallIcon != 0 {
		if cur, ok := sendWindowMessageTimeout(hwnd, wmGetIcon, iconSmall, 0); ok && windows.Handle(cur) != smallIcon {
			if _, setOK := sendWindowMessageTimeout(hwnd, wmSetIcon, iconSmall, uintptr(smallIcon)); setOK {
				changed = true
			}
		}
	}
	return changed
}

// AppWindowIconGuardian ensures Chromium --app windows launched with HeiNote's
// isolated browser profile keep a crisp high-DPI taskbar and title-bar icon
// instead of Chromium's 16x16 favicon fallback (crbug.com/41375650).
type AppWindowIconGuardian struct {
	profileDir string
	bigIcon    windows.Handle
	smallIcon  windows.Handle

	stopCh   chan struct{}
	nudgeCh  chan struct{}
	doneCh   chan struct{}
	stopOnce sync.Once

	pidCache map[uint32]bool
}

func StartAppWindowIconGuardian(profileDir string) *AppWindowIconGuardian {
	g := &AppWindowIconGuardian{
		profileDir: profileDir,
		stopCh:     make(chan struct{}),
		nudgeCh:    make(chan struct{}, 1),
		doneCh:     make(chan struct{}),
		pidCache:   make(map[uint32]bool),
	}
	if strings.TrimSpace(profileDir) == "" {
		close(g.doneCh)
		return g
	}
	bigIcon, err := createHICONFromICO(trayIconBytes, appIconBigDesiredPx)
	if err != nil {
		close(g.doneCh)
		return g
	}
	smallIcon, err := createHICONFromICO(trayIconBytes, appIconSmallDesiredPx)
	if err != nil {
		// Fall back to bigIcon if small creation ever fails.
		smallIcon = 0
	}
	g.bigIcon = bigIcon
	g.smallIcon = smallIcon

	go g.run()
	return g
}

func (g *AppWindowIconGuardian) Nudge() {
	if g == nil || g.nudgeCh == nil {
		return
	}
	select {
	case g.nudgeCh <- struct{}{}:
	default:
	}
}

func (g *AppWindowIconGuardian) Stop() {
	if g == nil {
		return
	}
	g.stopOnce.Do(func() {
		if g.stopCh != nil {
			close(g.stopCh)
		}
		if g.doneCh != nil {
			<-g.doneCh
		}
		destroyHICON(g.bigIcon)
		g.bigIcon = 0
		destroyHICON(g.smallIcon)
		g.smallIcon = 0
	})
}

func (g *AppWindowIconGuardian) run() {
	defer close(g.doneCh)

	g.syncOnce()

	steady := time.NewTicker(2 * time.Second)
	defer steady.Stop()

	burstOffsets := []time.Duration{
		250 * time.Millisecond,
		650 * time.Millisecond,
		1300 * time.Millisecond,
		2300 * time.Millisecond,
		3800 * time.Millisecond,
		5500 * time.Millisecond,
	}
	var burstTimer *time.Timer
	var burstCh <-chan time.Time
	burstIdx := len(burstOffsets)

	scheduleBurst := func() {
		burstIdx = 0
		if burstTimer != nil {
			burstTimer.Stop()
		}
		burstTimer = time.NewTimer(burstOffsets[0])
		burstCh = burstTimer.C
	}
	defer func() {
		if burstTimer != nil {
			burstTimer.Stop()
		}
	}()

	for {
		select {
		case <-g.stopCh:
			return
		case <-g.nudgeCh:
			g.syncOnce()
			scheduleBurst()
		case <-burstCh:
			g.syncOnce()
			burstIdx++
			if burstIdx < len(burstOffsets) {
				delta := burstOffsets[burstIdx] - burstOffsets[burstIdx-1]
				burstTimer.Reset(delta)
			} else {
				burstCh = nil
			}
		case <-steady.C:
			g.syncOnce()
		}
	}
}

func (g *AppWindowIconGuardian) syncOnce() {
	wins := listVisibleChromiumTopWindows()
	seenPIDs := make(map[uint32]struct{}, len(wins))
	for _, w := range wins {
		seenPIDs[w.pid] = struct{}{}
		matched, cached := g.pidCache[w.pid]
		if !cached {
			cmdLine, ok := queryProcessCommandLine(w.pid)
			matched = ok && commandLineMatchesProfileDir(cmdLine, g.profileDir)
			g.pidCache[w.pid] = matched
		}
		if matched {
			applyHighResIconToWindow(w.hwnd, g.bigIcon, g.smallIcon)
		}
	}
	for pid := range g.pidCache {
		if _, alive := seenPIDs[pid]; !alive {
			delete(g.pidCache, pid)
		}
	}
}
