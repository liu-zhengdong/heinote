package main

import (
	"archive/tar"
	"compress/gzip"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"time"
)

func fetchAssetSHA256(client *http.Client, inlineSHA, shaURL string) (string, error) {
	if s := strings.TrimSpace(inlineSHA); len(s) == 64 {
		return strings.ToLower(s), nil
	}
	if strings.TrimSpace(shaURL) == "" {
		return "", errors.New("该版本未提供 SHA-256 校验文件，已拒绝自动更新")
	}
	req, err := http.NewRequest(http.MethodGet, shaURL, nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("User-Agent", "heinote-desktop/"+Version)
	resp, err := client.Do(req)
	if err != nil {
		return "", fmt.Errorf("下载校验文件失败: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("下载校验文件失败：HTTP %d", resp.StatusCode)
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 4096))
	if err != nil {
		return "", err
	}
	fields := strings.Fields(string(raw))
	if len(fields) == 0 || len(fields[0]) != 64 {
		return "", errors.New("SHA-256 校验文件格式无效")
	}
	return strings.ToLower(fields[0]), nil
}

func fetchExpectedSHA256(client *http.Client, check UpdateCheckResult) (string, error) {
	return fetchAssetSHA256(client, check.AppAssetSHA256, check.AppAssetSHA256URL)
}

func sanitizeInstallerFileName(name, latestVersion string) string {
	base := filepath.Base(strings.TrimSpace(name))
	if base == "" || base == "." || base == string(os.PathSeparator) {
		suffix := expectedInstallerSuffix(runtime.GOOS, runtime.GOARCH)
		if suffix == "" {
			suffix = ".bin"
		}
		ver := normalizeVersion(latestVersion)
		if ver == "" {
			ver = "latest"
		}
		base = "HeiNote-Setup-v" + ver + suffix
	}
	return strings.NewReplacer("/", "_", "\\", "_", ":", "_", "..", "_").Replace(base)
}

func fileMatchesSHA256(path, expectedSHA string) bool {
	f, err := os.Open(path)
	if err != nil {
		return false
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return false
	}
	return hex.EncodeToString(h.Sum(nil)) == expectedSHA
}

// downloadVerifiedFile streams srcURL to destPath while computing SHA-256 and
// enforcing maxBytes. On any failure destPath is removed before returning.
func downloadVerifiedFile(
	client *http.Client,
	srcURL, destPath, expectedSHA string,
	maxBytes int64,
	perm os.FileMode,
	rejectEmpty bool,
	label string,
) error {
	req, err := http.NewRequest(http.MethodGet, srcURL, nil)
	if err != nil {
		return err
	}
	req.Header.Set("User-Agent", "heinote-desktop/"+Version)
	resp, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("下载%s失败: %w", label, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("下载%s失败：HTTP %d", label, resp.StatusCode)
	}

	outFile, err := os.OpenFile(destPath, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, perm)
	if err != nil {
		return err
	}
	hasher := sha256.New()
	written, copyErr := io.Copy(io.MultiWriter(outFile, hasher), io.LimitReader(resp.Body, maxBytes+1))
	closeErr := outFile.Close()
	if copyErr != nil {
		_ = os.Remove(destPath)
		return fmt.Errorf("写入%s失败: %w", label, copyErr)
	}
	if closeErr != nil {
		_ = os.Remove(destPath)
		return closeErr
	}
	if rejectEmpty && written == 0 {
		_ = os.Remove(destPath)
		return fmt.Errorf("%s为空", label)
	}
	if written > maxBytes {
		_ = os.Remove(destPath)
		return fmt.Errorf("%s超过体积上限", label)
	}

	actualSHA := hex.EncodeToString(hasher.Sum(nil))
	if actualSHA != expectedSHA {
		_ = os.Remove(destPath)
		return fmt.Errorf("%s SHA-256 校验不匹配（期望 %s，实际 %s）", label, expectedSHA[:12], actualSHA[:12])
	}
	return nil
}

// DownloadInstallerUpdate downloads the platform installer (.exe on Windows,
// .dmg on macOS), strictly verifies its SHA-256 digest, and stores it under
// updates/installers/. If a matching verified installer is already cached, it
// reuses it without re-downloading.
func DownloadInstallerUpdate(client *http.Client, baseDir string, check UpdateCheckResult) (string, error) {
	if strings.TrimSpace(check.InstallerURL) == "" {
		return "", errors.New("当前平台暂无可用的安装包资源")
	}
	expectedSHA, err := fetchAssetSHA256(client, check.InstallerSHA256, check.InstallerSHA256URL)
	if err != nil {
		return "", err
	}

	installersDir := updateInstallersDir(baseDir)
	if err := os.MkdirAll(installersDir, 0o755); err != nil {
		return "", err
	}
	fileName := sanitizeInstallerFileName(check.InstallerAssetName, check.LatestVersion)
	finalPath := filepath.Join(installersDir, fileName)
	if fileMatchesSHA256(finalPath, expectedSHA) {
		return finalPath, nil
	}
	partPath := finalPath + ".part"
	_ = os.Remove(partPath)

	if err := downloadVerifiedFile(client, check.InstallerURL, partPath, expectedSHA, maxInstallerBytes, 0o700, false, "安装包"); err != nil {
		return "", err
	}
	_ = os.Remove(finalPath)
	if err := os.Rename(partPath, finalPath); err != nil {
		_ = os.Remove(partPath)
		return "", fmt.Errorf("落盘安装包失败: %w", err)
	}
	pruneFilesByMtime(installersDir, 2)
	return finalPath, nil
}

// DownloadAndStageAppUpdate downloads, verifies SHA-256, extracts safely, validates
// manifest compatibility with the current launcher, and moves the ready bundle into
// updates/versions/<version>/.
func DownloadAndStageAppUpdate(client *http.Client, baseDir string, check UpdateCheckResult, launcherVersion string) (string, DesktopAppManifest, error) {
	if check.AppAssetURL == "" {
		return "", DesktopAppManifest{}, ErrLauncherUpdateRequired
	}
	if versionLabel := normalizeVersion(check.LatestVersion); versionLabel != "" {
		existingDir := filepath.Join(updateVersionsDir(baseDir), versionLabel)
		if manifest, ok := IsStagedAppReady(existingDir, versionLabel, launcherVersion); ok {
			return existingDir, manifest, nil
		}
	}
	expectedSHA, err := fetchExpectedSHA256(client, check)
	if err != nil {
		return "", DesktopAppManifest{}, err
	}

	staging := updateStagingDir(baseDir)
	_ = os.RemoveAll(staging)
	if err := os.MkdirAll(staging, 0o755); err != nil {
		return "", DesktopAppManifest{}, err
	}
	defer os.RemoveAll(staging)

	archivePath := filepath.Join(staging, "app.tar.gz")
	if err := downloadVerifiedFile(client, check.AppAssetURL, archivePath, expectedSHA, maxArchiveBytes, 0o644, false, "更新包"); err != nil {
		return "", DesktopAppManifest{}, err
	}

	extractDir := filepath.Join(staging, "extracted")
	if err := extractTarGzSafely(archivePath, extractDir); err != nil {
		return "", DesktopAppManifest{}, fmt.Errorf("解压更新包失败: %w", err)
	}

	versionLabel := normalizeVersion(check.LatestVersion)
	manifest, ready := IsStagedAppReady(extractDir, versionLabel, launcherVersion)
	if !ready {
		if !manifest.compatible(launcherVersion) {
			return "", manifest, ErrLauncherUpdateRequired
		}
		return "", manifest, errors.New("更新包文件不完整或版本不匹配")
	}
	versionsDir := updateVersionsDir(baseDir)
	if err := os.MkdirAll(versionsDir, 0o755); err != nil {
		return "", manifest, err
	}
	targetDir := filepath.Join(versionsDir, versionLabel)
	_ = os.RemoveAll(targetDir)
	if err := os.Rename(extractDir, targetDir); err != nil {
		return "", manifest, fmt.Errorf("落盘新版本失败: %w", err)
	}
	return targetDir, manifest, nil
}

func extractTarGzSafely(archivePath, destDir string) error {
	f, err := os.Open(archivePath)
	if err != nil {
		return err
	}
	defer f.Close()

	gz, err := gzip.NewReader(f)
	if err != nil {
		return err
	}
	defer gz.Close()

	if err := os.MkdirAll(destDir, 0o755); err != nil {
		return err
	}
	cleanDest := filepath.Clean(destDir) + string(os.PathSeparator)

	tr := tar.NewReader(gz)
	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return err
		}
		name := filepath.Clean(strings.TrimPrefix(hdr.Name, "./"))
		if name == "." || name == "" {
			continue
		}
		if filepath.IsAbs(name) || strings.HasPrefix(name, "..") {
			return fmt.Errorf("非法归档路径: %s", hdr.Name)
		}
		target := filepath.Join(destDir, name)
		if !strings.HasPrefix(filepath.Clean(target)+string(os.PathSeparator), cleanDest) && filepath.Clean(target) != filepath.Clean(destDir) {
			return fmt.Errorf("归档路径越界: %s", hdr.Name)
		}

		switch hdr.Typeflag {
		case tar.TypeDir:
			if err := os.MkdirAll(target, 0o755); err != nil {
				return err
			}
		case tar.TypeReg, tar.TypeRegA:
			if hdr.Size > maxExtractedFileSize {
				return fmt.Errorf("归档单文件过大: %s", hdr.Name)
			}
			if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
				return err
			}
			out, err := os.OpenFile(target, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o644)
			if err != nil {
				return err
			}
			_, copyErr := io.Copy(out, io.LimitReader(tr, maxExtractedFileSize+1))
			closeErr := out.Close()
			if copyErr != nil {
				return copyErr
			}
			if closeErr != nil {
				return closeErr
			}
		case tar.TypeSymlink, tar.TypeLink:
			return fmt.Errorf("更新包不允许包含符号链接: %s", hdr.Name)
		}
	}
	return nil
}

// The active WAL can contain committed changes not yet in notes.sqlite.
// Snapshot through SQLite, and publish only a completed database.
func (m *ServerManager) backupSQLite(targetVersion string) error {
	m.mu.RLock()
	srv := m.server
	m.mu.RUnlock()
	if srv == nil {
		return errors.New("服务未启动")
	}
	dir := updateBackupsDir(m.app.baseDir)
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	tmp, err := os.MkdirTemp(dir, ".snapshot-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(tmp)
	path := filepath.Join(tmp, "notes.sqlite")
	if _, err = srv.Store.DB.Exec("VACUUM INTO ?", path); err != nil {
		return err
	}
	if err = os.Chmod(path, 0600); err != nil {
		return err
	}
	stamp := time.Now().UTC().Format("20060102-150405.000000000")
	name := fmt.Sprintf("notes-pre-%s-%s.sqlite", filepath.Base(normalizeVersion(targetVersion)), stamp)
	if err = os.Rename(path, filepath.Join(dir, name)); err != nil {
		return err
	}
	pruneFilesByMtime(dir, 3)
	return nil
}

func pruneFilesByMtime(dir string, keep int) {
	entries, err := os.ReadDir(dir)
	if err != nil || len(entries) <= keep {
		return
	}
	type item struct {
		path  string
		mtime time.Time
	}
	var items []item
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		info, err := e.Info()
		if err != nil {
			continue
		}
		items = append(items, item{path: filepath.Join(dir, e.Name()), mtime: info.ModTime()})
	}
	sort.Slice(items, func(i, j int) bool { return items[i].mtime.After(items[j].mtime) })
	for i := keep; i < len(items); i++ {
		_ = os.Remove(items[i].path)
	}
}

func PruneOldUpdateVersions(baseDir string, keepDirs ...string) {
	versionsDir := updateVersionsDir(baseDir)
	entries, err := os.ReadDir(versionsDir)
	if err != nil {
		return
	}
	keep := make(map[string]bool)
	for _, d := range keepDirs {
		if d != "" {
			keep[filepath.Clean(d)] = true
		}
	}
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		full := filepath.Clean(filepath.Join(versionsDir, e.Name()))
		if !keep[full] {
			_ = os.RemoveAll(full)
		}
	}
}

// CLIAssetName returns the canonical heinote CLI release asset filename for the
// given version and platform, or "" when the version or platform is unsupported.
func CLIAssetName(version, goos, goarch string) string {
	ver := normalizeVersion(version)
	if ver == "" {
		return ""
	}
	osName := strings.ToLower(strings.TrimSpace(goos))
	archName := strings.ToLower(strings.TrimSpace(goarch))
	switch osName + "-" + archName {
	case "darwin-arm64", "darwin-amd64", "linux-amd64", "linux-arm64", "windows-amd64", "windows-arm64":
	default:
		return ""
	}
	ext := ""
	if osName == "windows" {
		ext = ".exe"
	}
	return fmt.Sprintf("heinote-cli-v%s-%s-%s%s", ver, osName, archName, ext)
}

func resolveCLIWebBase(updateAPIBase string) string {
	trimmed := strings.TrimRight(strings.TrimSpace(updateAPIBase), "/")
	if trimmed == "" || strings.EqualFold(trimmed, DefaultUpdateAPIBase) {
		return DefaultUpdateWebBase
	}
	return trimmed
}

func cliReleaseBases(webBase, repoSlug, tag string) []string {
	base := strings.TrimRight(strings.TrimSpace(webBase), "/")
	if base == "" {
		base = DefaultUpdateWebBase
	}
	repo := strings.TrimSpace(repoSlug)
	if repo == "" {
		repo = DefaultUpdateRepo
	}
	return []string{
		fmt.Sprintf("%s/%s/releases/download/%s", base, repo, DefaultCLIAssetsTag),
		fmt.Sprintf("%s/%s/releases/download/%s", base, repo, tag),
	}
}

func parseSHA256Text(raw []byte) (string, error) {
	fields := strings.Fields(string(raw))
	if len(fields) == 0 || len(fields[0]) != 64 {
		return "", errors.New("SHA-256 校验文件格式无效")
	}
	for _, r := range fields[0] {
		if !((r >= '0' && r <= '9') || (r >= 'a' && r <= 'f') || (r >= 'A' && r <= 'F')) {
			return "", errors.New("SHA-256 校验文件格式无效")
		}
	}
	return strings.ToLower(fields[0]), nil
}

// HasLocalCLIBinary reports whether dir already contains a usable CLI binary for
// the given version and platform. When a sidecar .sha256 file is present, the
// binary's digest must match it; bundled binaries without a sidecar file are
// accepted whenever non-empty.
func HasLocalCLIBinary(dir, version, goos, goarch string) bool {
	if strings.TrimSpace(dir) == "" {
		return false
	}
	asset := CLIAssetName(version, goos, goarch)
	if asset == "" {
		return false
	}
	binPath := filepath.Join(dir, asset)
	info, err := os.Stat(binPath)
	if err != nil || info.IsDir() || info.Size() <= 0 {
		return false
	}
	shaPath := binPath + ".sha256"
	if shaRaw, err := os.ReadFile(shaPath); err == nil {
		expected, err := parseSHA256Text(shaRaw)
		if err != nil {
			return false
		}
		return fileMatchesSHA256(binPath, expected)
	}
	return true
}

// ResolveHostCLITargetDir selects where the desktop launcher should persist a
// prefetched host CLI binary: inside `<appDir>/cli` for writable hot-update
// bundles, or `DATA_DIR/cli-cache/v<version>` when running from a read-only
// installed app bundle.
func ResolveHostCLITargetDir(baseDir, appDir, dataDir, version string) string {
	ver := normalizeVersion(version)
	cleanApp := filepath.Clean(strings.TrimSpace(appDir))
	cleanUpdates := filepath.Clean(updatesRootDir(baseDir))
	if cleanApp != "" && cleanUpdates != "" {
		prefix := cleanUpdates + string(os.PathSeparator)
		if strings.HasPrefix(cleanApp, prefix) {
			return filepath.Join(cleanApp, "cli")
		}
	}
	if strings.TrimSpace(dataDir) == "" {
		dataDir = dataDirPath(baseDir)
	}
	return filepath.Join(dataDir, "cli-cache", "v"+ver)
}

func resolveCLIAssetSource(client *http.Client, bases []string, tag, asset string) (winningBase, expectedSHA string, err error) {
	for _, base := range bases {
		shaURL := base + "/" + asset + ".sha256"
		req, err := http.NewRequest(http.MethodGet, shaURL, nil)
		if err != nil {
			return "", "", err
		}
		req.Header.Set("User-Agent", "heinote-desktop/"+Version)
		resp, err := client.Do(req)
		if err != nil {
			return "", "", fmt.Errorf("获取 CLI 校验文件失败: %w", err)
		}
		raw, readErr := io.ReadAll(io.LimitReader(resp.Body, 4096))
		_ = resp.Body.Close()
		if resp.StatusCode == http.StatusNotFound {
			continue
		}
		if resp.StatusCode != http.StatusOK {
			return "", "", fmt.Errorf("获取 CLI 校验文件失败：HTTP %d", resp.StatusCode)
		}
		if readErr != nil {
			return "", "", fmt.Errorf("读取 CLI 校验文件失败: %w", readErr)
		}
		parsed, err := parseSHA256Text(raw)
		if err != nil {
			return "", "", err
		}
		return base, parsed, nil
	}
	return "", "", fmt.Errorf("上游尚未发布 %s 的 CLI 校验文件（%s）", tag, asset)
}

// EnsureLocalCLICached ensures targetDir contains a SHA-256-verified heinote
// CLI binary for version + platform. If already present, it performs zero
// network calls; otherwise it fetches from the dedicated `cli-assets` release
// (falling back to the version tag only on HTTP 404) using the proxy-aware
// desktop HTTP client.
func EnsureLocalCLICached(client *http.Client, targetDir, webBase, repoSlug, version, goos, goarch string) (string, error) {
	ver := normalizeVersion(version)
	asset := CLIAssetName(ver, goos, goarch)
	if asset == "" {
		return "", fmt.Errorf("不支持的 CLI 平台或版本号 (%s %s/%s)", version, goos, goarch)
	}
	if strings.TrimSpace(targetDir) == "" {
		return "", errors.New("未指定本地 CLI 缓存目录")
	}
	binPath := filepath.Join(targetDir, asset)
	if HasLocalCLIBinary(targetDir, ver, goos, goarch) {
		return binPath, nil
	}
	if client == nil {
		client = NewUpdateHTTPClient(90*time.Second, "")
	}

	tag := "v" + ver
	winningBase, expectedSHA, err := resolveCLIAssetSource(client, cliReleaseBases(webBase, repoSlug, tag), tag, asset)
	if err != nil {
		return "", err
	}
	if err := os.MkdirAll(targetDir, 0o755); err != nil {
		return "", err
	}

	partPath := fmt.Sprintf("%s.part-%d", binPath, time.Now().UnixNano())
	if err := downloadVerifiedFile(client, winningBase+"/"+asset, partPath, expectedSHA, maxCLIBinaryBytes, 0o755, true, "CLI 二进制"); err != nil {
		return "", err
	}
	if runtime.GOOS != "windows" {
		_ = os.Chmod(partPath, 0o755)
	}

	_ = os.Remove(binPath)
	if err := os.Rename(partPath, binPath); err != nil {
		_ = os.Remove(partPath)
		return "", fmt.Errorf("落盘 CLI 二进制失败: %w", err)
	}

	shaPath := binPath + ".sha256"
	shaTmp := fmt.Sprintf("%s.part-%d", shaPath, time.Now().UnixNano())
	if err := os.WriteFile(shaTmp, []byte(fmt.Sprintf("%s  %s\n", expectedSHA, asset)), 0o644); err == nil {
		_ = os.Remove(shaPath)
		if err := os.Rename(shaTmp, shaPath); err != nil {
			_ = os.Remove(shaTmp)
		}
	}
	return binPath, nil
}
