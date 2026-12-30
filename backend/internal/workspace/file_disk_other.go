//go:build !darwin && !linux && !freebsd && !dragonfly && !windows

package workspace

func freeDiskBytes(string) (int64, bool) { return 0, false }
