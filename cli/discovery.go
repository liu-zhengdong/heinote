package main

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

const desktopProbeTimeout = 400 * time.Millisecond

type desktopRuntimeFile struct {
	LocalURL string `json:"localUrl"`
	Port     int    `json:"port"`
}

// desktopRuntimeStatePath mirrors desktop/config.go's DefaultBaseDir() + runtime.json.
func desktopRuntimeStatePath() string {
	if override := strings.TrimSpace(os.Getenv("HEINOTE_DESKTOP_HOME")); override != "" {
		return filepath.Join(filepath.Clean(override), "runtime.json")
	}
	if runtime.GOOS == "windows" {
		if localAppData := strings.TrimSpace(os.Getenv("LOCALAPPDATA")); localAppData != "" {
			return filepath.Join(localAppData, "HeiNote", "runtime.json")
		}
	}
	cfgDir, err := os.UserConfigDir()
	if err != nil || strings.TrimSpace(cfgDir) == "" {
		return ""
	}
	return filepath.Join(cfgDir, "HeiNote", "runtime.json")
}

func isLoopbackOriginURL(raw string) bool {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Scheme != "http" {
		return false
	}
	host := strings.ToLower(u.Hostname())
	return host == "127.0.0.1" || host == "localhost" || host == "::1"
}

// probeLocalHeiNote verifies that the discovered loopback URL is actually a
// live HeiNote server (guarding against stale runtime.json after a hard crash).
func probeLocalHeiNote(baseURL string) bool {
	client := &http.Client{
		Timeout:   desktopProbeTimeout,
		Transport: &http.Transport{Proxy: nil},
	}
	resp, err := client.Get(strings.TrimRight(baseURL, "/") + "/api/version")
	if err != nil {
		return false
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return false
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 8192))
	if err != nil {
		return false
	}
	var payload struct {
		Name string `json:"name"`
	}
	if json.Unmarshal(raw, &payload) != nil {
		return false
	}
	return strings.EqualFold(strings.TrimSpace(payload.Name), "heinote")
}

// discoverDesktopURL inspects the local HeiNote Desktop runtime.json and
// returns its verified loopback URL when a live desktop instance is running.
func discoverDesktopURL() (string, string, bool) {
	path := desktopRuntimeStatePath()
	if path == "" {
		return "", "", false
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return "", path, false
	}
	var state desktopRuntimeFile
	if json.Unmarshal(raw, &state) != nil {
		return "", path, false
	}
	candidate := strings.TrimRight(strings.TrimSpace(state.LocalURL), "/")
	if candidate == "" && state.Port > 0 && state.Port <= 65535 {
		candidate = fmt.Sprintf("http://127.0.0.1:%d", state.Port)
	}
	if !isLoopbackOriginURL(candidate) {
		return "", path, false
	}
	if !probeLocalHeiNote(candidate) {
		return "", path, false
	}
	return candidate, path, true
}

// resolveBaseURL resolves the effective HeiNote server URL with clear precedence:
// --url flag > HEINOTE_URL env > ~/.config/heinote/env > running desktop runtime.json > defaultURL.
func resolveBaseURL(cfg map[string]string, flagURL string) (string, string) {
	if u := strings.TrimRight(strings.TrimSpace(flagURL), "/"); u != "" {
		return u, "flag"
	}
	if u := strings.TrimRight(strings.TrimSpace(os.Getenv("HEINOTE_URL")), "/"); u != "" {
		return u, "env"
	}
	if u := strings.TrimRight(strings.TrimSpace(cfg["HEINOTE_URL"]), "/"); u != "" {
		return u, "config"
	}
	if u, _, ok := discoverDesktopURL(); ok {
		return u, "desktop_runtime"
	}
	return defaultURL, "default"
}
