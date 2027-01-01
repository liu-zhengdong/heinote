package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"time"
)

const (
	DefaultUpdateRepo    = "liu-zhengdong/heinote"
	DefaultUpdateAPIBase = "https://api.github.com"
	DefaultUpdateWebBase = "https://github.com"
	DefaultCLIAssetsTag  = "cli-assets"
	maxArchiveBytes      = 128 * 1024 * 1024
	maxInstallerBytes    = 256 * 1024 * 1024
	maxCLIBinaryBytes    = 50 * 1024 * 1024
	maxExtractedFileSize = 64 * 1024 * 1024
)

var (
	ErrLauncherUpdateRequired = errors.New("launcher_update_required")
	ErrInstallerCancelled     = errors.New("installer_cancelled")
)

type ActiveAppRecord struct {
	Version         string    `json:"version"`
	AppDir          string    `json:"appDir"`
	PreviousVersion string    `json:"previousVersion,omitempty"`
	PreviousAppDir  string    `json:"previousAppDir,omitempty"`
	UpdatedAt       time.Time `json:"updatedAt"`
}

type PendingAppRecord struct {
	Version    string    `json:"version"`
	AppDir     string    `json:"appDir"`
	PreparedAt time.Time `json:"preparedAt"`
}

// InstallerRequiredRecord remembers that a specific release version requires a
// newer desktop launcher so periodic silent checks do not re-download the hot
// update archive every 10 minutes.
type InstallerRequiredRecord struct {
	Version            string    `json:"version"`
	MinLauncherVersion string    `json:"minLauncherVersion"`
	RecordedAt         time.Time `json:"recordedAt"`
}

type DesktopAppManifest struct {
	Name               string `json:"name"`
	Version            string `json:"version"`
	MinLauncherVersion string `json:"minLauncherVersion"`
}

type ActiveApp struct {
	Version string
	AppDir  string
	Source  string // "bundled" or "hot_update"
}

type UpdateCheckResult struct {
	CurrentVersion     string
	LatestVersion      string
	Tag                string
	HasUpdate          bool
	AppAssetURL        string
	AppAssetSHA256     string
	AppAssetSHA256URL  string
	InstallerAssetName string
	InstallerURL       string
	InstallerSHA256    string
	InstallerSHA256URL string
	ReleasePageURL     string
	NeedsInstallerOnly bool
}

// HasInstallerAsset reports whether the check result contains both a platform
// installer download URL and a SHA-256 verification source.
func (r UpdateCheckResult) HasInstallerAsset() bool {
	return strings.TrimSpace(r.InstallerURL) != "" &&
		(strings.TrimSpace(r.InstallerSHA256) != "" || strings.TrimSpace(r.InstallerSHA256URL) != "")
}

// RefreshPendingUpdate fetches the latest release metadata before acting on a
// user-initiated update click so stale background-check results (for example,
// cached before platform installers finished uploading) never block in-app
// upgrades. When the same version was already marked NeedsInstallerOnly, that
// requirement is preserved on the refreshed result. On transient network error,
// any previously cached update is returned alongside the error for fallback.
func RefreshPendingUpdate(client *http.Client, apiBase, repoSlug, currentAppVersion string, cached *UpdateCheckResult) (UpdateCheckResult, error) {
	fresh, err := CheckForUpdate(client, apiBase, repoSlug, currentAppVersion)
	if err != nil {
		if cached != nil && cached.HasUpdate {
			return *cached, err
		}
		return UpdateCheckResult{}, err
	}
	if fresh.HasUpdate && cached != nil && cached.HasUpdate && cached.NeedsInstallerOnly &&
		CompareSemver(fresh.LatestVersion, cached.LatestVersion) == 0 {
		fresh.NeedsInstallerOnly = true
	}
	return fresh, nil
}

type githubReleaseAsset struct {
	Name               string `json:"name"`
	BrowserDownloadURL string `json:"browser_download_url"`
	Digest             string `json:"digest"`
}

type githubReleaseResponse struct {
	TagName string               `json:"tag_name"`
	HTMLURL string               `json:"html_url"`
	Assets  []githubReleaseAsset `json:"assets"`
}

func updatesRootDir(baseDir string) string {
	return filepath.Join(baseDir, "updates")
}

func activeAppRecordPath(baseDir string) string {
	return filepath.Join(updatesRootDir(baseDir), "active.json")
}

func pendingAppRecordPath(baseDir string) string {
	return filepath.Join(updatesRootDir(baseDir), "pending.json")
}

func installerRequiredRecordPath(baseDir string) string {
	return filepath.Join(updatesRootDir(baseDir), "installer-required.json")
}

func updateVersionsDir(baseDir string) string {
	return filepath.Join(updatesRootDir(baseDir), "versions")
}

func updateStagingDir(baseDir string) string {
	return filepath.Join(updatesRootDir(baseDir), "staging")
}

func updateBackupsDir(baseDir string) string {
	return filepath.Join(updatesRootDir(baseDir), "backups")
}

func updateInstallersDir(baseDir string) string {
	return filepath.Join(updatesRootDir(baseDir), "installers")
}

func normalizeVersion(v string) string {
	return strings.TrimPrefix(strings.TrimSpace(v), "v")
}

// CompareSemver returns >0 if a > b, <0 if a < b, 0 if equal.
// Mirrors server/update.ts semantics (numeric core + optional prerelease).
func CompareSemver(a, b string) int {
	parse := func(raw string) ([]int, string) {
		cleaned := strings.TrimPrefix(strings.TrimSpace(raw), "v")
		cleaned = strings.TrimPrefix(cleaned, "V")
		core, pre, _ := strings.Cut(cleaned, "-")
		parts := strings.Split(core, ".")
		nums := make([]int, len(parts))
		for i, p := range parts {
			n, _ := strconv.Atoi(p)
			nums[i] = n
		}
		return nums, pre
	}
	an, ap := parse(a)
	bn, bp := parse(b)
	maxLen := len(an)
	if len(bn) > maxLen {
		maxLen = len(bn)
	}
	for i := 0; i < maxLen; i++ {
		av, bv := 0, 0
		if i < len(an) {
			av = an[i]
		}
		if i < len(bn) {
			bv = bn[i]
		}
		if av != bv {
			if av > bv {
				return 1
			}
			return -1
		}
	}
	if ap == bp {
		return 0
	}
	if ap == "" {
		return 1 // stable beats prerelease
	}
	if bp == "" {
		return -1
	}
	if ap > bp {
		return 1
	}
	return -1
}

func IsNewerVersion(candidate, current string) bool {
	return CompareSemver(candidate, current) > 0
}

func ReadAppVersionFromDir(appDir, fallback string) string {
	if manifest, err := readDesktopAppManifest(appDir); err == nil && manifest.Name == webBundleName && releaseVersion.MatchString(manifest.Version) {
		return normalizeVersion(manifest.Version)
	}
	return normalizeVersion(fallback)
}

func LoadActiveAppRecord(baseDir string) (*ActiveAppRecord, error) {
	raw, err := os.ReadFile(activeAppRecordPath(baseDir))
	if err != nil {
		return nil, err
	}
	var rec ActiveAppRecord
	if err := json.Unmarshal(raw, &rec); err != nil {
		return nil, err
	}
	return &rec, nil
}

func SaveActiveAppRecord(baseDir string, rec ActiveAppRecord) error {
	return writeJSONRecordAtomic(activeAppRecordPath(baseDir), rec)
}

func LoadPendingAppRecord(baseDir string) (*PendingAppRecord, error) {
	raw, err := os.ReadFile(pendingAppRecordPath(baseDir))
	if err != nil {
		return nil, err
	}
	var rec PendingAppRecord
	if err := json.Unmarshal(raw, &rec); err != nil {
		return nil, err
	}
	return &rec, nil
}

func SavePendingAppRecord(baseDir string, rec PendingAppRecord) error {
	return writeJSONRecordAtomic(pendingAppRecordPath(baseDir), rec)
}

func ClearPendingAppRecord(baseDir string) {
	_ = os.Remove(pendingAppRecordPath(baseDir))
}

func writeJSONRecordAtomic(path string, v any) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	encoded, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	encoded = append(encoded, '\n')
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, encoded, 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

func LoadInstallerRequiredRecord(baseDir string) (*InstallerRequiredRecord, error) {
	raw, err := os.ReadFile(installerRequiredRecordPath(baseDir))
	if err != nil {
		return nil, err
	}
	var rec InstallerRequiredRecord
	if err := json.Unmarshal(raw, &rec); err != nil {
		return nil, err
	}
	return &rec, nil
}

func SaveInstallerRequiredRecord(baseDir string, rec InstallerRequiredRecord) error {
	rec.Version = normalizeVersion(rec.Version)
	rec.MinLauncherVersion = normalizeVersion(rec.MinLauncherVersion)
	return writeJSONRecordAtomic(installerRequiredRecordPath(baseDir), rec)
}

func ClearInstallerRequiredRecord(baseDir string) {
	_ = os.Remove(installerRequiredRecordPath(baseDir))
}

// IsInstallerRequiredForVersion reports whether targetVersion was already
// verified on disk to require a launcher newer than launcherVersion.
func IsInstallerRequiredForVersion(baseDir, targetVersion, launcherVersion string) bool {
	rec, err := LoadInstallerRequiredRecord(baseDir)
	if err != nil || rec == nil {
		return false
	}
	target := normalizeVersion(targetVersion)
	if target == "" || rec.Version == "" || CompareSemver(rec.Version, target) != 0 {
		return false
	}
	if rec.MinLauncherVersion == "" || strings.TrimSpace(launcherVersion) == "" {
		return false
	}
	return CompareSemver(launcherVersion, rec.MinLauncherVersion) < 0
}

// syncInstallerRequirement applies cached/persisted NeedsInstallerOnly state to
// a fresh update check and cleans up stale persisted markers once superseded or
// satisfied by a newer launcher.
func syncInstallerRequirement(baseDir, launcherVersion string, res *UpdateCheckResult, cached *UpdateCheckResult) {
	if res == nil || !res.HasUpdate {
		ClearInstallerRequiredRecord(baseDir)
		return
	}
	if cached != nil && cached.HasUpdate && cached.NeedsInstallerOnly &&
		CompareSemver(res.LatestVersion, cached.LatestVersion) == 0 {
		res.NeedsInstallerOnly = true
		return
	}
	if IsInstallerRequiredForVersion(baseDir, res.LatestVersion, launcherVersion) {
		res.NeedsInstallerOnly = true
		return
	}
	if !res.NeedsInstallerOnly {
		ClearInstallerRequiredRecord(baseDir)
	}
}

func readDesktopAppManifest(appDir string) (DesktopAppManifest, error) {
	raw, err := os.ReadFile(filepath.Join(appDir, "desktop-app-manifest.json"))
	if err != nil {
		return DesktopAppManifest{}, err
	}
	var manifest DesktopAppManifest
	if err := json.Unmarshal(raw, &manifest); err != nil {
		return DesktopAppManifest{}, err
	}
	return manifest, nil
}

const webBundleName = "heinote-desktop-web"

var releaseVersion = regexp.MustCompile(`^v?[0-9]+[.][0-9]+[.][0-9]+(-[A-Za-z0-9.-]+)?$`)

// The executable owns all backend code. Never promote a legacy server bundle,
// a manifest without an explicit compatibility floor, or a future launcher.
func (m DesktopAppManifest) compatible(launcher string) bool {
	return m.Name == webBundleName && releaseVersion.MatchString(m.MinLauncherVersion) &&
		releaseVersion.MatchString(launcher) && CompareSemver(launcher, m.MinLauncherVersion) >= 0
}

func IsStagedAppReady(dir, expected, launcher string) (DesktopAppManifest, bool) {
	if strings.TrimSpace(dir) == "" {
		return DesktopAppManifest{}, false
	}
	m, err := readDesktopAppManifest(dir)
	return m, err == nil && m.compatible(launcher) && releaseVersion.MatchString(m.Version) &&
		normalizeVersion(m.Version) == normalizeVersion(expected) && fileExists(filepath.Join(dir, "dist", "index.html"))
}

func compatiblePreviousApp(rec *ActiveAppRecord, launcher string) bool {
	_, ok := IsStagedAppReady(rec.PreviousAppDir, rec.PreviousVersion, launcher)
	return ok
}

// ResolveActiveApp picks between the installer-bundled app directory, any
// previously applied hot-update directory, and any pre-downloaded pending
// hot-update ready to take effect on next launch. If the user manually
// installed a newer full installer, the newer bundled app automatically wins.
func ResolveActiveApp(baseDir, bundledAppDir, bundledVersion string) ActiveApp {
	bundledVer := ReadAppVersionFromDir(bundledAppDir, bundledVersion)
	selected := ActiveApp{
		Version: bundledVer,
		AppDir:  bundledAppDir,
		Source:  "bundled",
	}

	if rec, err := LoadActiveAppRecord(baseDir); err == nil && rec != nil && rec.AppDir != "" {
		if _, ok := IsStagedAppReady(rec.AppDir, rec.Version, bundledVersion); ok && IsNewerVersion(rec.Version, bundledVer) {
			selected = ActiveApp{
				Version: normalizeVersion(rec.Version),
				AppDir:  rec.AppDir,
				Source:  "hot_update",
			}
		} else {
			// Bundled installer is newer or hot-update dir vanished: clear stale pointer.
			_ = os.Remove(activeAppRecordPath(baseDir))
		}
	}

	if pending, err := LoadPendingAppRecord(baseDir); err == nil && pending != nil && pending.AppDir != "" {
		pendingVer := normalizeVersion(pending.Version)
		if _, ok := IsStagedAppReady(pending.AppDir, pendingVer, bundledVersion); ok && IsNewerVersion(pendingVer, selected.Version) {
			prevDir := selected.AppDir
			prevVer := selected.Version
			_ = SaveActiveAppRecord(baseDir, ActiveAppRecord{
				Version:         pendingVer,
				AppDir:          pending.AppDir,
				PreviousVersion: prevVer,
				PreviousAppDir:  prevDir,
				UpdatedAt:       time.Now().UTC(),
			})
			ClearPendingAppRecord(baseDir)
			PruneOldUpdateVersions(baseDir, pending.AppDir, prevDir)
			return ActiveApp{
				Version: pendingVer,
				AppDir:  pending.AppDir,
				Source:  "hot_update",
			}
		}
		// Pending update is already superseded, incompatible, or vanished.
		ClearPendingAppRecord(baseDir)
	}

	return selected
}

func expectedInstallerSuffix(goos, goarch string) string {
	switch goos {
	case "windows":
		return "-win-x64.exe"
	case "darwin":
		if goarch == "arm64" {
			return "-macos-arm64.dmg"
		}
		return "-macos-x64.dmg"
	default:
		return ""
	}
}

func expectedInstallerAssetName(tag, goos, goarch string) string {
	switch goos {
	case "windows":
		return fmt.Sprintf("HeiNote-Setup-%s-win-x64.exe", tag)
	case "darwin":
		if goarch == "arm64" {
			return fmt.Sprintf("HeiNote-%s-macos-arm64.dmg", tag)
		}
		return fmt.Sprintf("HeiNote-%s-macos-x64.dmg", tag)
	default:
		return ""
	}
}

func parseTagFromReleaseLocation(location string) string {
	const marker = "/releases/tag/"
	idx := strings.Index(location, marker)
	if idx < 0 {
		return ""
	}
	tag := location[idx+len(marker):]
	if q := strings.IndexAny(tag, "?#/"); q >= 0 {
		tag = tag[:q]
	}
	return strings.TrimSpace(tag)
}

// checkUpdateViaWebRedirect resolves the latest release tag via GitHub's
// /releases/latest HTTP 302 redirect. Unlike api.github.com, this endpoint is
// not subject to the 60 req/hr unauthenticated IP rate limit that frequently
// returns HTTP 403 behind shared corporate proxies.
func checkUpdateViaWebRedirect(client *http.Client, webBase, repoSlug, currentAppVersion string) (UpdateCheckResult, error) {
	base := strings.TrimRight(strings.TrimSpace(webBase), "/")
	if base == "" {
		base = DefaultUpdateWebBase
	}
	noRedirect := *client
	noRedirect.CheckRedirect = func(_ *http.Request, _ []*http.Request) error {
		return http.ErrUseLastResponse
	}

	latestURL := fmt.Sprintf("%s/%s/releases/latest", base, repoSlug)
	req, err := http.NewRequest(http.MethodHead, latestURL, nil)
	if err != nil {
		return UpdateCheckResult{}, err
	}
	req.Header.Set("User-Agent", "heinote-desktop/"+Version)

	resp, err := noRedirect.Do(req)
	if err != nil {
		return UpdateCheckResult{}, fmt.Errorf("检查更新失败（请确认网络或系统代理）: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusNotFound {
		return UpdateCheckResult{CurrentVersion: normalizeVersion(currentAppVersion)}, fmt.Errorf("暂无已发布的版本")
	}
	if resp.StatusCode < 300 || resp.StatusCode >= 400 {
		return UpdateCheckResult{}, fmt.Errorf("检查更新失败：服务器返回 HTTP %d", resp.StatusCode)
	}

	tag := parseTagFromReleaseLocation(resp.Header.Get("Location"))
	if tag == "" {
		return UpdateCheckResult{}, errors.New("检查更新失败：无法解析最新版本号")
	}

	latest := normalizeVersion(tag)
	current := normalizeVersion(currentAppVersion)
	dlBase := fmt.Sprintf("%s/%s/releases/download/%s", base, repoSlug, tag)
	appName := fmt.Sprintf("heinote-desktop-app-%s.tar.gz", tag)
	installerName := expectedInstallerAssetName(tag, runtime.GOOS, runtime.GOARCH)

	result := UpdateCheckResult{
		CurrentVersion:    current,
		LatestVersion:     latest,
		Tag:               tag,
		HasUpdate:         IsNewerVersion(latest, current),
		AppAssetURL:       dlBase + "/" + appName,
		AppAssetSHA256URL: dlBase + "/" + appName + ".sha256",
		ReleasePageURL:    fmt.Sprintf("%s/%s/releases/tag/%s", base, repoSlug, tag),
	}
	if installerName != "" {
		result.InstallerAssetName = installerName
		result.InstallerURL = dlBase + "/" + installerName
		result.InstallerSHA256URL = dlBase + "/" + installerName + ".sha256"
	}
	return result, nil
}

func CheckForUpdate(client *http.Client, apiBase, repoSlug, currentAppVersion string) (UpdateCheckResult, error) {
	trimmedBase := strings.TrimRight(strings.TrimSpace(apiBase), "/")
	if strings.TrimSpace(repoSlug) == "" {
		repoSlug = DefaultUpdateRepo
	}
	if trimmedBase == "" || strings.EqualFold(trimmedBase, DefaultUpdateAPIBase) {
		if res, err := checkUpdateViaWebRedirect(client, DefaultUpdateWebBase, repoSlug, currentAppVersion); err == nil {
			return res, nil
		}
		trimmedBase = DefaultUpdateAPIBase
	}
	return checkUpdateViaAPI(client, trimmedBase, repoSlug, currentAppVersion)
}

func checkUpdateViaAPI(client *http.Client, apiBase, repoSlug, currentAppVersion string) (UpdateCheckResult, error) {
	endpoint := fmt.Sprintf("%s/repos/%s/releases/latest", strings.TrimRight(apiBase, "/"), repoSlug)
	req, err := http.NewRequest(http.MethodGet, endpoint, nil)
	if err != nil {
		return UpdateCheckResult{}, err
	}
	req.Header.Set("User-Agent", "heinote-desktop/"+Version)
	req.Header.Set("Accept", "application/vnd.github+json")

	resp, err := client.Do(req)
	if err != nil {
		return UpdateCheckResult{}, fmt.Errorf("检查更新失败（请确认网络或系统代理）: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusNotFound {
		return UpdateCheckResult{CurrentVersion: normalizeVersion(currentAppVersion)}, fmt.Errorf("暂无已发布的版本")
	}
	if resp.StatusCode != http.StatusOK {
		return UpdateCheckResult{}, fmt.Errorf("检查更新失败：服务器返回 HTTP %d", resp.StatusCode)
	}

	var rel githubReleaseResponse
	if err := json.NewDecoder(io.LimitReader(resp.Body, 4*1024*1024)).Decode(&rel); err != nil {
		return UpdateCheckResult{}, fmt.Errorf("解析版本信息失败: %w", err)
	}

	latest := normalizeVersion(rel.TagName)
	current := normalizeVersion(currentAppVersion)
	result := UpdateCheckResult{
		CurrentVersion: current,
		LatestVersion:  latest,
		Tag:            rel.TagName,
		HasUpdate:      IsNewerVersion(latest, current),
		ReleasePageURL: rel.HTMLURL,
	}

	installerSuffix := expectedInstallerSuffix(runtime.GOOS, runtime.GOARCH)
	for _, asset := range rel.Assets {
		name := asset.Name
		if strings.HasPrefix(name, "heinote-desktop-app-") && strings.HasSuffix(name, ".tar.gz") {
			result.AppAssetURL = asset.BrowserDownloadURL
			if strings.HasPrefix(strings.ToLower(asset.Digest), "sha256:") {
				result.AppAssetSHA256 = strings.ToLower(strings.TrimPrefix(asset.Digest, "sha256:"))
			}
		} else if strings.HasPrefix(name, "heinote-desktop-app-") && strings.HasSuffix(name, ".tar.gz.sha256") {
			result.AppAssetSHA256URL = asset.BrowserDownloadURL
		} else if installerSuffix != "" && strings.HasSuffix(name, installerSuffix) {
			result.InstallerAssetName = name
			result.InstallerURL = asset.BrowserDownloadURL
			if strings.HasPrefix(strings.ToLower(asset.Digest), "sha256:") {
				result.InstallerSHA256 = strings.ToLower(strings.TrimPrefix(asset.Digest, "sha256:"))
			}
		} else if installerSuffix != "" && strings.HasSuffix(name, installerSuffix+".sha256") {
			result.InstallerSHA256URL = asset.BrowserDownloadURL
		}
	}
	if result.HasUpdate && result.AppAssetURL == "" {
		result.NeedsInstallerOnly = true
	}
	return result, nil
}
