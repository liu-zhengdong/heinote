//go:build darwin

package main

/*
#cgo darwin LDFLAGS: -framework Cocoa -framework CoreGraphics
void heinoteInstallAppleEventHandlers(void);
int heinoteMacWindowStateForPID(int pid, int doFocus);
*/
import "C"

import (
	"os/exec"
	"strconv"
	"strings"
	"sync"
)

var (
	macNativeMu   sync.RWMutex
	macOnOpenURL  func(string)
	macOnOpenFile func(string)
)

//export heinoteMacHandleURL
func heinoteMacHandleURL(raw *C.char) {
	if raw == nil {
		return
	}
	val := C.GoString(raw)
	macNativeMu.RLock()
	cb := macOnOpenURL
	macNativeMu.RUnlock()
	if cb != nil && strings.TrimSpace(val) != "" {
		go cb(val)
	}
}

//export heinoteMacHandleFile
func heinoteMacHandleFile(path *C.char) {
	if path == nil {
		return
	}
	val := C.GoString(path)
	macNativeMu.RLock()
	cb := macOnOpenFile
	macNativeMu.RUnlock()
	if cb != nil && strings.TrimSpace(val) != "" {
		go cb(val)
	}
}

func installNativeOpenHandlers(onURL func(string), onFile func(string)) {
	macNativeMu.Lock()
	macOnOpenURL = onURL
	macOnOpenFile = onFile
	macNativeMu.Unlock()
	C.heinoteInstallAppleEventHandlers()
}

func ensureProtocolRegistered() {}

func findMacAppProfilePIDs(profileDir string) []int {
	if strings.TrimSpace(profileDir) == "" {
		return nil
	}
	out, err := exec.Command("ps", "-axo", "pid=,command=").Output()
	if err != nil {
		return nil
	}
	var pids []int
	for _, line := range strings.Split(string(out), "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			continue
		}
		sep := strings.IndexAny(trimmed, " \t")
		if sep <= 0 {
			continue
		}
		pid, err := strconv.Atoi(trimmed[:sep])
		if err != nil || pid <= 0 {
			continue
		}
		cmdLine := strings.TrimSpace(trimmed[sep+1:])
		if matchesUnquotedProfileCommand(cmdLine, profileDir) {
			pids = append(pids, pid)
		}
	}
	return pids
}

func hasExistingAppWindow(profileDir string) bool {
	for _, pid := range findMacAppProfilePIDs(profileDir) {
		if C.heinoteMacWindowStateForPID(C.int(pid), 0) != 0 {
			return true
		}
	}
	return false
}

func focusExistingAppWindow(profileDir string) bool {
	for _, pid := range findMacAppProfilePIDs(profileDir) {
		if C.heinoteMacWindowStateForPID(C.int(pid), 1) != 0 {
			return true
		}
	}
	return false
}
