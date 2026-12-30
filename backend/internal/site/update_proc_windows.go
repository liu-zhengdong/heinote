//go:build windows

package site

import (
	"os"
	"os/exec"
)

func detachCmd(_ *exec.Cmd) {}

func pidAlive(pid int) bool {
	if pid <= 0 {
		return false
	}
	p, err := os.FindProcess(pid)
	return err == nil && p != nil
}

func terminatePID(pid int) error {
	if pid <= 0 {
		return nil
	}
	p, err := os.FindProcess(pid)
	if err != nil {
		return nil
	}
	return p.Kill()
}

func findServerPID() int { return 0 }
