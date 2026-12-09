//go:build darwin

package main

import (
	"net/url"
	"os/exec"
	"sync"
	"time"
)

var (
	macProxyMu        sync.Mutex
	macProxyOutput    string
	macProxyFetchedAt time.Time
)

func detectSystemProxy(target *url.URL) (*url.URL, error) {
	macProxyMu.Lock()
	if time.Since(macProxyFetchedAt) > 30*time.Second {
		out, err := exec.Command("scutil", "--proxy").Output()
		if err == nil {
			macProxyOutput = string(out)
			macProxyFetchedAt = time.Now()
		}
	}
	snapshot := macProxyOutput
	macProxyMu.Unlock()
	return ParseMacScutilProxy(snapshot, target), nil
}
