package main

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"
)

// Version is injected at build time via: -ldflags "-X main.Version=0.1.80".
var Version = "dev"

const (
	bgUpdateEnvKey        = "HEINOTE_BG_UPDATING"
	updateCooldown        = 5 * time.Minute
	staleLockAge          = 5 * time.Minute
	bgUpdateCheckTimeout  = 45 * time.Second
	selfUpdateHTTPTimeout = 120 * time.Second
)

type cliManifest struct {
	Name        string   `json:"name"`
	Version     string   `json:"version"`
	Tag         string   `json:"tag"`
	OS          string   `json:"os"`
	Arch        string   `json:"arch"`
	AssetName   string   `json:"assetName"`
	SHA256      string   `json:"sha256"`
	DownloadURL string   `json:"downloadUrl"`
	Platforms   []string `json:"platforms"`
}

type updateState struct {
	LastAttemptAt     int64  `json:"lastAttemptAt"`
	LastTargetVersion string `json:"lastTargetVersion"`
	LastURL           string `json:"lastUrl"`
	LastError         string `json:"lastError,omitempty"`
}

type semver struct {
	major int
	minor int
	patch int
	pre   string
	valid bool
}

func parseSemver(raw string) semver {
	s := strings.TrimSpace(strings.TrimPrefix(strings.TrimPrefix(raw, "v"), "V"))
	if s == "" {
		return semver{}
	}
	pre := ""
	if idx := strings.IndexByte(s, '-'); idx >= 0 {
		pre = s[idx+1:]
		s = s[:idx]
	}
	if idx := strings.IndexByte(s, '+'); idx >= 0 {
		s = s[:idx]
	}
	parts := strings.Split(s, ".")
	if len(parts) < 3 {
		return semver{}
	}
	maj, err1 := strconv.Atoi(parts[0])
	min, err2 := strconv.Atoi(parts[1])
	pat, err3 := strconv.Atoi(parts[2])
	if err1 != nil || err2 != nil || err3 != nil {
		return semver{}
	}
	return semver{major: maj, minor: min, patch: pat, pre: pre, valid: true}
}

// isNewerVersion returns true when candidate is strictly newer than current.
func isNewerVersion(candidate, current string) bool {
	c := parseSemver(candidate)
	cur := parseSemver(current)
	if !c.valid || !cur.valid {
		return false
	}
	if c.major != cur.major {
		return c.major > cur.major
	}
	if c.minor != cur.minor {
		return c.minor > cur.minor
	}
	if c.patch != cur.patch {
		return c.patch > cur.patch
	}
	// Release beats prerelease of same triple.
	if cur.pre != "" && c.pre == "" {
		return true
	}
	if cur.pre == "" && c.pre != "" {
		return false
	}
	return c.pre > cur.pre
}

func cleanupOldBinaryOnStartup() {
	exe, err := os.Executable()
	if err != nil {
		return
	}
	if resolved, err := filepath.EvalSymlinks(exe); err == nil {
		exe = resolved
	}
	oldPath := exe + ".old"
	if _, err := os.Stat(oldPath); err == nil {
		_ = os.Remove(oldPath)
	}
}

func updateStatePath() string {
	return filepath.Join(configDirPath(), "update-state.json")
}

func updateLockPath() string {
	return filepath.Join(configDirPath(), "update.lock")
}

func readUpdateState() updateState {
	b, err := os.ReadFile(updateStatePath())
	if err != nil {
		return updateState{}
	}
	var st updateState
	_ = json.Unmarshal(b, &st)
	return st
}

func writeUpdateState(st updateState) {
	_ = os.MkdirAll(configDirPath(), 0o700)
	if b, err := json.Marshal(st); err == nil {
		_ = os.WriteFile(updateStatePath(), b, 0o600)
	}
}

func acquireUpdateLock() (func(), bool) {
	_ = os.MkdirAll(configDirPath(), 0o700)
	lockPath := updateLockPath()
	if info, err := os.Stat(lockPath); err == nil {
		if time.Since(info.ModTime()) > staleLockAge {
			_ = os.Remove(lockPath)
		}
	}
	f, err := os.OpenFile(lockPath, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return nil, false
	}
	_, _ = fmt.Fprintf(f, "%d\n", os.Getpid())
	_ = f.Close()
	return func() { _ = os.Remove(lockPath) }, true
}

func shouldAutoUpdate(serverVersion string) bool {
	if os.Getenv(bgUpdateEnvKey) == "1" {
		return false
	}
	if Version == "dev" && os.Getenv("HEINOTE_ALLOW_DEV_UPDATE") != "1" {
		return false
	}
	if Version == "dev" && os.Getenv("HEINOTE_ALLOW_DEV_UPDATE") == "1" {
		return parseSemver(serverVersion).valid
	}
	return isNewerVersion(serverVersion, Version)
}

func maybeTriggerBackgroundUpdate(baseURL, serverVersion string) {
	if !shouldAutoUpdate(serverVersion) {
		return
	}
	st := readUpdateState()
	now := time.Now().Unix()
	if st.LastTargetVersion == serverVersion && st.LastURL == baseURL && now-st.LastAttemptAt < int64(updateCooldown.Seconds()) {
		return
	}
	exe, err := os.Executable()
	if err != nil || exe == "" {
		return
	}
	writeUpdateState(updateState{
		LastAttemptAt:     now,
		LastTargetVersion: serverVersion,
		LastURL:           baseURL,
	})
	cmd := exec.Command(exe, "__bg-update", "--url", baseURL)
	cmd.Env = append(os.Environ(), bgUpdateEnvKey+"=1")
	cmd.Stdin = nil
	cmd.Stdout = nil
	cmd.Stderr = nil
	_ = cmd.Start()
}

func fetchCLIManifest(baseURL string) (*cliManifest, error) {
	targetOS := runtime.GOOS
	targetArch := runtime.GOARCH
	q := url.Values{}
	q.Set("os", targetOS)
	q.Set("arch", targetArch)
	u := strings.TrimRight(baseURL, "/") + "/api/v1/cli/manifest?" + q.Encode()
	httpClient := &http.Client{Timeout: 30 * time.Second}
	req, err := http.NewRequest("GET", u, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", "heinote-cli/"+Version)
	res, err := httpClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	raw, _ := io.ReadAll(res.Body)
	if res.StatusCode != 200 {
		return nil, fmt.Errorf("获取 CLI 清单失败（HTTP %d）: %s", res.StatusCode, strings.TrimSpace(string(raw)))
	}
	var m cliManifest
	if err := json.Unmarshal(raw, &m); err != nil {
		return nil, fmt.Errorf("解析 CLI 清单失败: %w", err)
	}
	if m.Version == "" || m.DownloadURL == "" || m.SHA256 == "" {
		return nil, fmt.Errorf("服务端未提供当前平台（%s/%s）的 CLI 安装包", targetOS, targetArch)
	}
	return &m, nil
}

func randomHex(nBytes int) string {
	b := make([]byte, nBytes)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func resolveDownloadURL(baseURL, downloadPath string) string {
	if strings.HasPrefix(downloadPath, "http://") || strings.HasPrefix(downloadPath, "https://") {
		return downloadPath
	}
	return strings.TrimRight(baseURL, "/") + "/" + strings.TrimLeft(downloadPath, "/")
}

type updateResult struct {
	Updated        bool   `json:"updated"`
	CurrentVersion string `json:"currentVersion"`
	LatestVersion  string `json:"latestVersion"`
	Platform       string `json:"platform"`
	BinaryPath     string `json:"binaryPath,omitempty"`
	SHA256         string `json:"sha256,omitempty"`
	SkillSyncedTo  string `json:"skillSyncedTo,omitempty"`
	Message        string `json:"message,omitempty"`
}

func performSelfUpdate(baseURL string, force bool, checkOnly bool, skillOut string, timeout time.Duration) (*updateResult, error) {
	platform := runtime.GOOS + "/" + runtime.GOARCH
	manifest, err := fetchCLIManifest(baseURL)
	if err != nil {
		return nil, err
	}

	needsUpdate := force || isNewerVersion(manifest.Version, Version) || (Version == "dev" && os.Getenv("HEINOTE_ALLOW_DEV_UPDATE") == "1")
	if !needsUpdate || checkOnly {
		msg := "已是最新版本"
		if needsUpdate {
			msg = fmt.Sprintf("发现新版本 %s（当前 %s）", manifest.Version, Version)
		}
		return &updateResult{
			Updated:        false,
			CurrentVersion: Version,
			LatestVersion:  manifest.Version,
			Platform:       platform,
			SHA256:         manifest.SHA256,
			Message:        msg,
		}, nil
	}

	unlock, ok := acquireUpdateLock()
	if !ok {
		return nil, fmt.Errorf("另一个 heinote 更新进程正在运行，请稍后重试")
	}
	defer unlock()

	exe, err := os.Executable()
	if err != nil {
		return nil, fmt.Errorf("无法定位当前可执行文件路径: %w", err)
	}
	if resolved, err := filepath.EvalSymlinks(exe); err == nil {
		exe = resolved
	}
	exeDir := filepath.Dir(exe)
	tmpName := ".heinote-update-" + randomHex(6)
	if runtime.GOOS == "windows" {
		tmpName += ".exe"
	}
	tmpPath := filepath.Join(exeDir, tmpName)

	httpClient := &http.Client{Timeout: timeout}
	dlURL := resolveDownloadURL(baseURL, manifest.DownloadURL)
	req, err := http.NewRequest("GET", dlURL, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", "heinote-cli/"+Version)
	res, err := httpClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("下载新版二进制失败: %w", err)
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		body, _ := io.ReadAll(io.LimitReader(res.Body, 512))
		return nil, fmt.Errorf("下载新版二进制失败（HTTP %d）: %s", res.StatusCode, strings.TrimSpace(string(body)))
	}

	outFile, err := os.OpenFile(tmpPath, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o755)
	if err != nil {
		return nil, fmt.Errorf("无法在 %s 创建临时文件（请检查目录写权限）: %w", exeDir, err)
	}
	hasher := sha256.New()
	_, copyErr := io.Copy(io.MultiWriter(outFile, hasher), res.Body)
	closeErr := outFile.Close()
	if copyErr != nil || closeErr != nil {
		_ = os.Remove(tmpPath)
		if copyErr != nil {
			return nil, fmt.Errorf("写入临时二进制失败: %w", copyErr)
		}
		return nil, fmt.Errorf("关闭临时二进制失败: %w", closeErr)
	}

	actualHash := hex.EncodeToString(hasher.Sum(nil))
	if !strings.EqualFold(actualHash, strings.TrimSpace(manifest.SHA256)) {
		_ = os.Remove(tmpPath)
		return nil, fmt.Errorf("SHA-256 校验失败：期望 %s，实际 %s，已放弃更新", manifest.SHA256, actualHash)
	}

	if runtime.GOOS != "windows" {
		if err := os.Chmod(tmpPath, 0o755); err != nil {
			_ = os.Remove(tmpPath)
			return nil, fmt.Errorf("设置可执行权限失败: %w", err)
		}
	}

	// Smoke-test the downloaded binary before replacing the live executable.
	smoke := exec.Command(tmpPath, "version", "--local")
	smoke.Env = append(os.Environ(), bgUpdateEnvKey+"=1")
	if out, err := smoke.CombinedOutput(); err != nil {
		_ = os.Remove(tmpPath)
		return nil, fmt.Errorf("新版二进制自检失败: %v (%s)", err, strings.TrimSpace(string(out)))
	}

	// Atomic replace.
	if runtime.GOOS == "windows" {
		oldPath := exe + ".old"
		_ = os.Remove(oldPath)
		if err := os.Rename(exe, oldPath); err != nil {
			_ = os.Remove(tmpPath)
			return nil, fmt.Errorf("替换旧版二进制失败: %w", err)
		}
		if err := os.Rename(tmpPath, exe); err != nil {
			_ = os.Rename(oldPath, exe)
			_ = os.Remove(tmpPath)
			return nil, fmt.Errorf("写入新版二进制失败: %w", err)
		}
	} else {
		if err := os.Rename(tmpPath, exe); err != nil {
			_ = os.Remove(tmpPath)
			return nil, fmt.Errorf("原子替换二进制失败: %w", err)
		}
	}

	// Optionally sync SKILL.md if requested or co-located with the binary.
	syncedSkill := ""
	targetSkillPath := expandHome(skillOut)
	if targetSkillPath == "" {
		colocated := filepath.Join(exeDir, "SKILL.md")
		if info, err := os.Stat(colocated); err == nil && !info.IsDir() {
			targetSkillPath = colocated
		}
	}
	if targetSkillPath != "" {
		if syncErr := syncSkillDocument(baseURL, targetSkillPath); syncErr == nil {
			syncedSkill = targetSkillPath
		}
	}

	return &updateResult{
		Updated:        true,
		CurrentVersion: Version,
		LatestVersion:  manifest.Version,
		Platform:       platform,
		BinaryPath:     exe,
		SHA256:         actualHash,
		SkillSyncedTo:  syncedSkill,
		Message:        fmt.Sprintf("已更新到 %s", manifest.Version),
	}, nil
}

func syncSkillDocument(baseURL, targetPath string) error {
	httpClient := &http.Client{Timeout: 30 * time.Second}
	res, err := httpClient.Get(strings.TrimRight(baseURL, "/") + "/api/v1/skill.md")
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return fmt.Errorf("HTTP %d", res.StatusCode)
	}
	data, err := io.ReadAll(res.Body)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(targetPath), 0o755); err != nil {
		return err
	}
	tmp := targetPath + ".tmp-" + randomHex(4)
	if err := os.WriteFile(tmp, data, 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, targetPath)
}

func cmdVersion(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, []flagSpec{
		{name: "local", isBool: true},
	})
	if err != nil {
		die(err.Error(), 2)
	}
	out := map[string]any{
		"version":    Version,
		"os":         runtime.GOOS,
		"arch":       runtime.GOARCH,
		"autoUpdate": c.AutoUpdate,
	}
	if !a.flag("local") {
		httpClient := &http.Client{Timeout: 5 * time.Second}
		if res, err := httpClient.Get(c.URL + "/api/version"); err == nil {
			defer res.Body.Close()
			if res.StatusCode == 200 {
				var info map[string]any
				if json.NewDecoder(res.Body).Decode(&info) == nil {
					if sv, ok := info["version"].(string); ok && sv != "" {
						out["serverVersion"] = sv
						out["updateAvailable"] = isNewerVersion(sv, Version)
					}
				}
			}
		}
	}
	emit(200, out)
}

func cmdSelfUpdate(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, []flagSpec{
		{name: "check", isBool: true},
		{name: "force", isBool: true},
		{name: "url"},
		{name: "skill-out"},
	})
	if err != nil {
		die(err.Error(), 2)
	}
	baseURL := c.URL
	if a.has("url") {
		baseURL = strings.TrimRight(a.str("url"), "/")
	}
	res, err := performSelfUpdate(baseURL, a.flag("force"), a.flag("check"), a.str("skill-out"), selfUpdateHTTPTimeout)
	if err != nil {
		die(err.Error(), 1)
	}
	emit(200, res)
}

func cmdBgUpdate(rawArgs []string) {
	a, err := parseFlags(rawArgs, []flagSpec{
		{name: "url"},
	})
	if err != nil {
		os.Exit(0)
	}
	baseURL := strings.TrimRight(a.str("url"), "/")
	if baseURL == "" {
		baseURL = newClient(false).URL
	}
	res, err := performSelfUpdate(baseURL, false, false, "", bgUpdateCheckTimeout)
	st := readUpdateState()
	st.LastAttemptAt = time.Now().Unix()
	st.LastURL = baseURL
	if err != nil {
		st.LastError = err.Error()
	} else {
		st.LastError = ""
		if res != nil {
			st.LastTargetVersion = res.LatestVersion
		}
	}
	writeUpdateState(st)
}
