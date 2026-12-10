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
	ShareURL string `json:"shareUrl"`
	OpenURL  string `json:"openUrl"`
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

// discoverDesktopState inspects the local HeiNote Desktop runtime.json and
// returns the verified runtime state when a live desktop instance is running.
func discoverDesktopState() (desktopRuntimeFile, string, bool) {
	path := desktopRuntimeStatePath()
	if path == "" {
		return desktopRuntimeFile{}, "", false
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return desktopRuntimeFile{}, path, false
	}
	var state desktopRuntimeFile
	if json.Unmarshal(raw, &state) != nil {
		return desktopRuntimeFile{}, path, false
	}
	candidate := strings.TrimRight(strings.TrimSpace(state.LocalURL), "/")
	if candidate == "" && state.Port > 0 && state.Port <= 65535 {
		candidate = fmt.Sprintf("http://127.0.0.1:%d", state.Port)
	}
	if !isLoopbackOriginURL(candidate) {
		return desktopRuntimeFile{}, path, false
	}
	if !probeLocalHeiNote(candidate) {
		return desktopRuntimeFile{}, path, false
	}
	state.LocalURL = candidate
	return state, path, true
}

// discoverDesktopURL inspects the local HeiNote Desktop runtime.json and
// returns its verified loopback URL when a live desktop instance is running.
func discoverDesktopURL() (string, string, bool) {
	state, path, ok := discoverDesktopState()
	if !ok {
		return "", path, false
	}
	return state.LocalURL, path, true
}

func effectivePort(u *url.URL) string {
	if p := u.Port(); p != "" {
		return p
	}
	switch strings.ToLower(u.Scheme) {
	case "http":
		return "80"
	case "https":
		return "443"
	default:
		return ""
	}
}

func isLocalDesktopTarget(baseURL, urlSource string) bool {
	return isLocalDesktopTargetWithState(baseURL, urlSource, discoverDesktopState)
}

func isLocalDesktopTargetWithState(baseURL, urlSource string, discover func() (desktopRuntimeFile, string, bool)) bool {
	if urlSource == "desktop_runtime" {
		return true
	}
	if discover == nil {
		return false
	}
	state, _, ok := discover()
	if !ok {
		return false
	}
	target := normalizeOrigin(baseURL)
	if target == "" {
		return false
	}
	for _, candidate := range []string{state.LocalURL, state.ShareURL, state.OpenURL} {
		if norm := normalizeOrigin(candidate); norm != "" && norm == target {
			return true
		}
	}
	if isLoopbackOriginURL(target) && isLoopbackOriginURL(state.LocalURL) {
		tu, terr := url.Parse(target)
		lu, lerr := url.Parse(state.LocalURL)
		if terr == nil && lerr == nil && effectivePort(tu) == effectivePort(lu) {
			return true
		}
	}
	return false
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
