package site

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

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

var (
	reSafeHost  = regexp.MustCompile(`(?i)^[a-z0-9.-]+(?::\d{1,5})?$|^\[[0-9a-f:]+\](?::\d{1,5})?$`)
	reSHA256Hex = regexp.MustCompile(`\b([0-9a-fA-F]{64})\b`)
)

// CLIAssetName builds the canonical Go CLI release asset filename.
func CLIAssetName(tag, osName, arch string) string {
	ext := ""
	if osName == "windows" {
		ext = ".exe"
	}
	return fmt.Sprintf("heinote-cli-%s-%s-%s%s", tag, osName, arch, ext)
}

func normalizeCLITag(version string) string {
	clean := NormalizeVersion(version)
	if clean == "" {
		return "v0.0.0"
	}
	return "v" + clean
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
	repo := strings.TrimRight(strings.TrimSpace(repository), "/")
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
	cacheRoot := filepath.Join(dataDir, "cli-cache")
	entries, err := os.ReadDir(cacheRoot)
	if err != nil {
		return 0
	}
	keepTag := normalizeCLITag(currentVersion)
	removed := 0
	for _, entry := range entries {
		if !entry.IsDir() || entry.Name() == keepTag {
			continue
		}
		if os.RemoveAll(filepath.Join(cacheRoot, entry.Name())) == nil {
			removed++
		}
	}
	return removed
}

type cachedCLIBinary struct {
	binPath string
	sha256  string
	size    int64
}

type sfCall[T any] struct {
	done chan struct{}
	val  T
	err  error
}

type cliDistributor struct {
	version       string
	tag           string
	cacheDir      string
	localBinDir   string
	publicURL     string
	upstreamBases []string
	httpClient    *http.Client

	mu           sync.Mutex
	inFlightSha  map[string]*sfCall[string]
	inFlightBin  map[string]*sfCall[cachedCLIBinary]
	localShaMemo map[string]struct {
		size  int64
		mtime int64
		sha   string
	}
}

func newCLIDistributor(deps Deps) *cliDistributor {
	ver := NormalizeVersion(deps.AppVersion)
	if ver == "" {
		ver = "0.0.0"
	}
	tag := normalizeCLITag(ver)
	localDir := strings.TrimSpace(deps.CLILocalBinDir)
	if localDir == "" {
		localDir = strings.TrimSpace(os.Getenv("CLI_LOCAL_BIN_DIR"))
	}
	return &cliDistributor{
		version:       ver,
		tag:           tag,
		cacheDir:      filepath.Join(deps.DataDir, "cli-cache", tag),
		localBinDir:   localDir,
		publicURL:     strings.TrimRight(deps.PublicURL, "/"),
		upstreamBases: ResolveCLIUpstreamBases(deps.CLIReleaseBaseURL, deps.Repository, tag),
		httpClient:    deps.HTTPClient,
		inFlightSha:   make(map[string]*sfCall[string]),
		inFlightBin:   make(map[string]*sfCall[cachedCLIBinary]),
		localShaMemo: make(map[string]struct {
			size  int64
			mtime int64
			sha   string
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

func parseSHA256Text(raw string) (string, error) {
	m := reSHA256Hex.FindStringSubmatch(strings.TrimSpace(raw))
	if len(m) != 2 {
		return "", httpx.Fail(502, "SHA-256 校验文件内容无效。", "cli_upstream_failed")
	}
	return strings.ToLower(m[1]), nil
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

func (c *cliDistributor) resolveLocal(asset string) (*cachedCLIBinary, error) {
	if c.localBinDir == "" {
		return nil, nil
	}
	binPath := filepath.Join(c.localBinDir, asset)
	st, err := os.Stat(binPath)
	if err != nil || st.IsDir() {
		return nil, nil
	}
	shaPath := binPath + ".sha256"
	if raw, err := os.ReadFile(shaPath); err == nil {
		sha, err := parseSHA256Text(string(raw))
		if err != nil {
			return nil, err
		}
		return &cachedCLIBinary{binPath: binPath, sha256: sha, size: st.Size()}, nil
	}
	mtime := st.ModTime().UnixNano()
	c.mu.Lock()
	if memo, ok := c.localShaMemo[binPath]; ok && memo.size == st.Size() && memo.mtime == mtime {
		c.mu.Unlock()
		return &cachedCLIBinary{binPath: binPath, sha256: memo.sha, size: st.Size()}, nil
	}
	c.mu.Unlock()

	raw, err := os.ReadFile(binPath)
	if err != nil {
		return nil, err
	}
	sum := sha256.Sum256(raw)
	shaHex := hex.EncodeToString(sum[:])
	c.mu.Lock()
	c.localShaMemo[binPath] = struct {
		size  int64
		mtime int64
		sha   string
	}{size: st.Size(), mtime: mtime, sha: shaHex}
	c.mu.Unlock()
	return &cachedCLIBinary{binPath: binPath, sha256: shaHex, size: st.Size()}, nil
}

func (c *cliDistributor) fetchUpstream(ctx context.Context, filename string, timeout time.Duration, label string) ([]byte, error) {
	if len(c.upstreamBases) == 0 {
		return nil, httpx.Fail(503, "服务端未配置 CLI 发布源（CLI_RELEASE_BASE_URL 或 repository）。", "cli_unavailable")
	}
	missing := strings.TrimSuffix(filename, ".sha256")
	for _, base := range c.upstreamBases {
		u := base + "/" + url.PathEscape(filename)
		rctx, cancel := context.WithTimeout(ctx, timeout)
		req, err := http.NewRequestWithContext(rctx, http.MethodGet, u, nil)
		if err != nil {
			cancel()
			return nil, httpx.Fail(502, "无法构建上游请求："+err.Error(), "cli_upstream_failed")
		}
		resp, err := c.httpClient.Do(req)
		if err != nil {
			cancel()
			return nil, httpx.Fail(502, "无法从上游获取"+label+"："+err.Error(), "cli_upstream_failed")
		}
		if resp.StatusCode == http.StatusNotFound {
			resp.Body.Close()
			cancel()
			continue
		}
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			code := resp.StatusCode
			resp.Body.Close()
			cancel()
			return nil, httpx.Fail(502, fmt.Sprintf("上游返回 HTTP %d，无法获取%s。", code, label), "cli_upstream_failed")
		}
		data, readErr := io.ReadAll(io.LimitReader(resp.Body, maxCLIBinaryBytes+1))
		resp.Body.Close()
		cancel()
		if readErr != nil {
			return nil, httpx.Fail(502, "上游"+label+"读取异常："+readErr.Error(), "cli_upstream_failed")
		}
		if len(data) > maxCLIBinaryBytes {
			return nil, httpx.Fail(502, "上游"+label+"体积超出 50 MiB 上限。", "cli_upstream_failed")
		}
		return data, nil
	}
	return nil, httpx.Fail(404, fmt.Sprintf("当前版本 %s 尚未发布该平台的 CLI 二进制（%s）。", c.tag, missing), "cli_asset_not_found")
}

func (c *cliDistributor) resolveSHA256(ctx context.Context, asset string) (string, error) {
	if local, err := c.resolveLocal(asset); err != nil || local != nil {
		if err != nil {
			return "", err
		}
		return local.sha256, nil
	}
	cachedSha := filepath.Join(c.cacheDir, asset+".sha256")
	if raw, err := os.ReadFile(cachedSha); err == nil {
		if sha, err := parseSHA256Text(string(raw)); err == nil {
			return sha, nil
		}
	}
	c.mu.Lock()
	if call, ok := c.inFlightSha[asset]; ok {
		c.mu.Unlock()
		<-call.done
		return call.val, call.err
	}
	call := &sfCall[string]{done: make(chan struct{})}
	c.inFlightSha[asset] = call
	c.mu.Unlock()

	raw, err := c.fetchUpstream(ctx, asset+".sha256", 20*time.Second, "CLI 校验文件")
	if err == nil {
		var parsed string
		parsed, err = parseSHA256Text(string(raw))
		if err == nil {
			_ = os.MkdirAll(c.cacheDir, 0o700)
			tmp := cachedSha + ".tmp-" + httpx.NewUUID()[:8]
			if os.WriteFile(tmp, []byte(parsed+"  "+asset+"\n"), 0o644) == nil {
				_ = os.Rename(tmp, cachedSha)
			}
			call.val = parsed
		}
	}
	call.err = err
	c.mu.Lock()
	delete(c.inFlightSha, asset)
	c.mu.Unlock()
	close(call.done)
	return call.val, call.err
}

func (c *cliDistributor) ensureBinaryCached(ctx context.Context, asset string) (cachedCLIBinary, error) {
	if local, err := c.resolveLocal(asset); err != nil || local != nil {
		if err != nil {
			return cachedCLIBinary{}, err
		}
		return *local, nil
	}
	cachedBin := filepath.Join(c.cacheDir, asset)
	cachedSha := filepath.Join(c.cacheDir, asset+".sha256")
	if st, err := os.Stat(cachedBin); err == nil && st.Size() > 0 {
		if raw, err := os.ReadFile(cachedSha); err == nil {
			if expected, err := parseSHA256Text(string(raw)); err == nil {
				return cachedCLIBinary{binPath: cachedBin, sha256: expected, size: st.Size()}, nil
			}
		}
	}

	c.mu.Lock()
	if call, ok := c.inFlightBin[asset]; ok {
		c.mu.Unlock()
		<-call.done
		return call.val, call.err
	}
	call := &sfCall[cachedCLIBinary]{done: make(chan struct{})}
	c.inFlightBin[asset] = call
	c.mu.Unlock()

	expectedSha, err := c.resolveSHA256(ctx, asset)
	if err == nil {
		var buf []byte
		buf, err = c.fetchUpstream(ctx, asset, 120*time.Second, "CLI 二进制")
		if err == nil {
			sum := sha256.Sum256(buf)
			actual := hex.EncodeToString(sum[:])
			if actual != expectedSha {
				err = httpx.Fail(502, fmt.Sprintf("上游 CLI 二进制 SHA-256 校验不匹配（期望 %s，实际 %s）。", expectedSha, actual), "cli_checksum_mismatch")
			} else {
				_ = os.MkdirAll(c.cacheDir, 0o700)
				tmp := cachedBin + ".tmp-" + httpx.NewUUID()[:8]
				if wErr := os.WriteFile(tmp, buf, 0o755); wErr != nil {
					err = wErr
				} else if rErr := os.Rename(tmp, cachedBin); rErr != nil {
					_ = os.Remove(tmp)
					err = rErr
				} else {
					call.val = cachedCLIBinary{binPath: cachedBin, sha256: expectedSha, size: int64(len(buf))}
				}
			}
		}
	}
	call.err = err
	c.mu.Lock()
	delete(c.inFlightBin, asset)
	c.mu.Unlock()
	close(call.done)
	return call.val, call.err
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
	sha, err := c.resolveSHA256(r.Context(), asset)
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
	cached, err := c.ensureBinaryCached(r.Context(), asset)
	if err != nil {
		return err
	}
	etag := `"` + cached.sha256 + `"`
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s"`, asset))
	w.Header().Set("Content-Length", strconv.FormatInt(cached.size, 10))
	w.Header().Set("Cache-Control", "public, max-age=86400")
	w.Header().Set("ETag", etag)
	w.Header().Set("X-HeiNote-CLI-Version", c.version)
	w.Header().Set("X-HeiNote-CLI-SHA256", cached.sha256)
	if r.Header.Get("If-None-Match") == etag {
		w.WriteHeader(http.StatusNotModified)
		return nil
	}
	f, err := os.Open(cached.binPath)
	if err != nil {
		return err
	}
	defer f.Close()
	w.WriteHeader(http.StatusOK)
	_, _ = io.Copy(w, f)
	return nil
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
