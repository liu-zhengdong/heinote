package site

import (
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
)

const (
	maxCLIBinaryBytes = 50 * 1024 * 1024
	CLIAssetsTag      = "cli-assets"
)

// CLIPlatforms lists all supported Go CLI binary targets.
var CLIPlatforms = []string{
	"darwin-arm64",
	"darwin-amd64",
	"linux-amd64",
	"linux-arm64",
	"windows-amd64",
	"windows-arm64",
}

var reSafeHost = regexp.MustCompile(`(?i)^[a-z0-9.-]+(?::\d{1,5})?$|^\[[0-9a-f:]+\](?::\d{1,5})?$`)

// CLIAssetName builds the canonical Go CLI release asset filename.
func CLIAssetName(tag, osName, arch string) string {
	ext := ""
	if osName == "windows" {
		ext = ".exe"
	}
	return fmt.Sprintf("heinote-cli-%s-%s-%s%s", tag, osName, arch, ext)
}

// ResolveCLIUpstreamBases returns the ordered release download bases for CLI assets.
func ResolveCLIUpstreamBases(releaseBaseURL, repository, tag string) []string {
	explicit := strings.TrimRight(strings.TrimSpace(releaseBaseURL), "/")
	if explicit == "" {
		explicit = strings.TrimRight(strings.TrimSpace(os.Getenv("CLI_RELEASE_BASE_URL")), "/")
	}
	if explicit != "" {
		return []string{explicit}
	}
	repo := NormalizeRepositoryURL(repository)
	if repo == "" {
		return nil
	}
	return []string{
		repo + "/releases/download/" + CLIAssetsTag,
		repo + "/releases/download/" + tag,
	}
}

// PruneOldCLICache removes cached CLI version directories other than currentVersion.
func PruneOldCLICache(dataDir, currentVersion string) int {
	return pruneCacheDirs(dataDir, "cli-cache", currentVersion)
}

type cliDistributor struct {
	version   string
	tag       string
	publicURL string
	cache     *releaseAssetCache
}

func newCLIDistributor(deps Deps) *cliDistributor {
	ver := NormalizeVersion(deps.AppVersion)
	if ver == "" {
		ver = "0.0.0"
	}
	tag := normalizeReleaseTag(ver)
	localDir := strings.TrimSpace(deps.CLILocalBinDir)
	if localDir == "" {
		localDir = strings.TrimSpace(os.Getenv("CLI_LOCAL_BIN_DIR"))
	}
	return &cliDistributor{
		version:   ver,
		tag:       tag,
		publicURL: strings.TrimRight(deps.PublicURL, "/"),
		cache: newReleaseAssetCache(&releaseAssetCache{
			tag:           tag,
			cacheDir:      filepath.Join(deps.DataDir, "cli-cache", tag),
			localDir:      localDir,
			upstreamBases: ResolveCLIUpstreamBases(deps.CLIReleaseBaseURL, deps.Repository, tag),
			httpClient:    deps.HTTPClient,
			maxBytes:      maxCLIBinaryBytes,
			fileMode:      0o755,
			errPrefix:     "cli",
			unavailMsg:    "服务端未配置 CLI 发布源（CLI_RELEASE_BASE_URL 或 repository）。",
			assetLabel:    "CLI 二进制",
			shaLabel:      "CLI 校验文件",
			notFoundText: func(t, missing string) string {
				return fmt.Sprintf("当前版本 %s 尚未发布该平台的 CLI 二进制（%s）。", t, missing)
			},
		}),
	}
}

func (c *cliDistributor) register(mux *http.ServeMux) {
	handleErr(mux, "GET /api/v1/cli/manifest", c.handleManifest)
	handleErr(mux, "GET /api/v1/cli/download", c.handleDownload)
	mux.HandleFunc("GET /api/v1/cli/install.sh", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/x-shellscript; charset=utf-8")
		w.Header().Set("Cache-Control", "no-cache")
		_, _ = io.WriteString(w, renderInstallSh(c.requestOrigin(r)))
	})
	mux.HandleFunc("GET /api/v1/cli/install.ps1", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.Header().Set("Cache-Control", "no-cache")
		_, _ = io.WriteString(w, renderInstallPs1(c.requestOrigin(r)))
	})
}

func validateCLIPlatform(osRaw, archRaw string) (string, string, error) {
	o := strings.ToLower(strings.TrimSpace(osRaw))
	a := strings.ToLower(strings.TrimSpace(archRaw))
	key := o + "-" + a
	if !slices.Contains(CLIPlatforms, key) {
		return "", "", httpx.Fail(400, fmt.Sprintf("不支持的目标平台：%s/%s（支持：%s）。", nonEmptyOr(o, "?"), nonEmptyOr(a, "?"), strings.Join(CLIPlatforms, ", ")), "unsupported_platform")
	}
	return o, a, nil
}

func (c *cliDistributor) requestOrigin(r *http.Request) string {
	if c.publicURL != "" {
		return c.publicURL
	}
	host := strings.TrimSpace(r.Host)
	proto := "http"
	if r.TLS != nil || strings.EqualFold(r.Header.Get("X-Forwarded-Proto"), "https") {
		proto = "https"
	}
	if host != "" && reSafeHost.MatchString(host) {
		return proto + "://" + host
	}
	return "http://localhost:3000"
}

func (c *cliDistributor) handleManifest(w http.ResponseWriter, r *http.Request) error {
	q := r.URL.Query()
	w.Header().Set("Cache-Control", "no-cache")
	if !q.Has("os") && !q.Has("arch") {
		httpx.WriteJSON(w, http.StatusOK, map[string]any{
			"name": "heinote", "version": c.version, "tag": c.tag,
			"platforms": CLIPlatforms, "installShUrl": "/api/v1/cli/install.sh", "installPs1Url": "/api/v1/cli/install.ps1",
		})
		return nil
	}
	osName, arch, err := validateCLIPlatform(q.Get("os"), q.Get("arch"))
	if err != nil {
		return err
	}
	asset := CLIAssetName(c.tag, osName, arch)
	sha, _, err := c.cache.resolveSHA256(r.Context(), asset)
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"name": "heinote", "version": c.version, "tag": c.tag,
		"os": osName, "arch": arch, "assetName": asset, "sha256": sha,
		"downloadUrl": fmt.Sprintf("/api/v1/cli/download?os=%s&arch=%s", url.QueryEscape(osName), url.QueryEscape(arch)),
		"platforms":   CLIPlatforms,
	})
	return nil
}

func (c *cliDistributor) handleDownload(w http.ResponseWriter, r *http.Request) error {
	q := r.URL.Query()
	osName, arch, err := validateCLIPlatform(q.Get("os"), q.Get("arch"))
	if err != nil {
		return err
	}
	asset := CLIAssetName(c.tag, osName, arch)
	cached, err := c.cache.ensureCached(r.Context(), asset)
	if err != nil {
		return err
	}
	return serveCachedAsset(
		w, r, cached,
		"application/octet-stream", asset,
		"X-HeiNote-CLI-Version", "X-HeiNote-CLI-SHA256", c.version,
	)
}

func renderInstallSh(siteOrigin string) string {
	return fmt.Sprintf(`#!/bin/sh
set -eu
SITE="${HEINOTE_URL:-%s}"
SITE="${SITE%%/}"
BIN_DIR="${HEINOTE_BIN_DIR:-$HOME/.local/bin}"
OS="$(uname -s | tr '[:upper:]' '[:lower:]')"
case "$OS" in darwin|linux) ;; *) echo "heinote: 不支持的操作系统: $OS" >&2; exit 1 ;; esac
RAW_ARCH="$(uname -m)"
case "$RAW_ARCH" in x86_64|amd64) ARCH="amd64" ;; arm64|aarch64) ARCH="arm64" ;; *) echo "heinote: 不支持的 CPU 架构: $RAW_ARCH" >&2; exit 1 ;; esac
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT
MANIFEST_JSON="$(curl -fsSL "$SITE/api/v1/cli/manifest?os=$OS&arch=$ARCH")"
EXPECTED_SHA="$(printf '%%s' "$MANIFEST_JSON" | sed -n 's/.*"sha256"[[:space:]]*:[[:space:]]*"\([0-9a-fA-F]\{64\}\)".*/\1/p' | head -n 1)"
if [ -z "$EXPECTED_SHA" ]; then echo "heinote: 无法从 $SITE 获取校验信息（$OS/$ARCH）。" >&2; exit 1; fi
TMP_BIN="$TMP_DIR/heinote"
curl -fsSL "$SITE/api/v1/cli/download?os=$OS&arch=$ARCH" -o "$TMP_BIN"
if command -v sha256sum >/dev/null 2>&1; then ACTUAL_SHA="$(sha256sum "$TMP_BIN" | awk '{print $1}')"
elif command -v shasum >/dev/null 2>&1; then ACTUAL_SHA="$(shasum -a 256 "$TMP_BIN" | awk '{print $1}')"
else ACTUAL_SHA="$EXPECTED_SHA"; fi
if [ "$ACTUAL_SHA" != "$EXPECTED_SHA" ]; then echo "heinote: SHA-256 校验失败" >&2; exit 1; fi
mkdir -p "$BIN_DIR"
chmod +x "$TMP_BIN"
mv -f "$TMP_BIN" "$BIN_DIR/heinote"
"$BIN_DIR/heinote" config --url "$SITE" >/dev/null 2>&1 || true
echo "已安装 heinote 到 $BIN_DIR/heinote" >&2
`, siteOrigin)
}

func renderInstallPs1(siteOrigin string) string {
	return fmt.Sprintf(`$ErrorActionPreference = "Stop"
$Site = if ($env:HEINOTE_URL) { $env:HEINOTE_URL.TrimEnd("/") } else { "%s" }
$BinDir = if ($env:HEINOTE_BIN_DIR) { $env:HEINOTE_BIN_DIR } else { Join-Path $env:LOCALAPPDATA "heinote" }
$Arch = switch ([System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture) { "X64" { "amd64" } "Arm64" { "arm64" } default { throw "Unsupported architecture" } }
$Manifest = Invoke-RestMethod -Uri "$Site/api/v1/cli/manifest?os=windows&arch=$Arch"
if (-not $Manifest.sha256) { throw "Missing sha256 in CLI manifest" }
New-Item -ItemType Directory -Force -Path $BinDir | Out-Null
$TmpBin = Join-Path $BinDir ("heinote-" + [System.Guid]::NewGuid().ToString("N") + ".exe.tmp")
$Target = Join-Path $BinDir "heinote.exe"
Invoke-WebRequest -Uri "$Site/api/v1/cli/download?os=windows&arch=$Arch" -OutFile $TmpBin
$Actual = (Get-FileHash -Path $TmpBin -Algorithm SHA256).Hash.ToLowerInvariant()
if ($Actual -ne $Manifest.sha256.ToLowerInvariant()) { Remove-Item -Force $TmpBin -ErrorAction SilentlyContinue; throw "SHA-256 mismatch" }
Move-Item -Force $TmpBin $Target
& $Target config --url $Site | Out-Null
Write-Host "已安装 heinote.exe 到 $Target"
`, siteOrigin)
}
