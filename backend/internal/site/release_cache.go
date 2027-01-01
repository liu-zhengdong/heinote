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
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
)

var (
	reSHA256Hex = regexp.MustCompile(`\b([0-9a-fA-F]{64})\b`)
	reRepoSlug  = regexp.MustCompile(`^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$`)
)

// NormalizeRepositoryURL converts a GitHub slug ("owner/repo"), SSH URL, or
// HTTPS repository URL into a canonical HTTPS base URL without trailing slash or ".git".
func NormalizeRepositoryURL(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	if strings.HasPrefix(s, "git@") {
		if idx := strings.Index(s, ":"); idx > 4 {
			s = "https://" + s[4:idx] + "/" + strings.TrimLeft(s[idx+1:], "/")
		}
	} else if !strings.Contains(s, "://") {
		switch {
		case reRepoSlug.MatchString(strings.TrimSuffix(s, ".git")):
			s = "https://github.com/" + s
		case strings.HasPrefix(strings.ToLower(s), "github.com/"):
			s = "https://" + s
		default:
			return ""
		}
	}
	u, err := url.Parse(s)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return ""
	}
	cleanPath := strings.TrimSuffix(strings.TrimRight(u.Path, "/"), ".git")
	if cleanPath == "" || cleanPath == "/" {
		return ""
	}
	return u.Scheme + "://" + u.Host + cleanPath
}

func normalizeReleaseTag(version string) string {
	clean := NormalizeVersion(version)
	if clean == "" {
		return "v0.0.0"
	}
	return "v" + clean
}

func pruneCacheDirs(dataDir, subDir, currentVersion string) int {
	if strings.TrimSpace(dataDir) == "" {
		return 0
	}
	cacheRoot := filepath.Join(dataDir, subDir)
	entries, err := os.ReadDir(cacheRoot)
	if err != nil {
		return 0
	}
	keepTag := normalizeReleaseTag(currentVersion)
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

type cachedReleaseAsset struct {
	path   string
	sha256 string
	size   int64
}

type sfCall[T any] struct {
	done chan struct{}
	val  T
	err  error
}

type releaseAssetCache struct {
	tag           string
	cacheDir      string
	localDir      string
	upstreamBases []string
	httpClient    *http.Client
	maxBytes      int64
	fileMode      os.FileMode

	errPrefix    string
	unavailMsg   string
	assetLabel   string
	shaLabel     string
	notFoundText func(tag, asset string) string

	mu           sync.Mutex
	inFlightSha  map[string]*sfCall[string]
	inFlightFile map[string]*sfCall[cachedReleaseAsset]
	localShaMemo map[string]struct {
		size  int64
		mtime int64
		sha   string
	}
}

func newReleaseAssetCache(cfg *releaseAssetCache) *releaseAssetCache {
	cfg.inFlightSha = make(map[string]*sfCall[string])
	cfg.inFlightFile = make(map[string]*sfCall[cachedReleaseAsset])
	cfg.localShaMemo = make(map[string]struct {
		size  int64
		mtime int64
		sha   string
	})
	return cfg
}

func (rc *releaseAssetCache) ready() bool {
	return rc.localDir != "" || len(rc.upstreamBases) > 0
}

func (rc *releaseAssetCache) parseSHA256(raw string) (string, error) {
	m := reSHA256Hex.FindStringSubmatch(strings.TrimSpace(raw))
	if len(m) != 2 {
		return "", httpx.Fail(502, "SHA-256 校验文件内容无效。", rc.errPrefix+"_upstream_failed")
	}
	return strings.ToLower(m[1]), nil
}

func (rc *releaseAssetCache) resolveLocal(asset string) (*cachedReleaseAsset, error) {
	if rc.localDir == "" {
		return nil, nil
	}
	filePath := filepath.Join(rc.localDir, asset)
	st, err := os.Stat(filePath)
	if err != nil || st.IsDir() {
		return nil, nil
	}
	if raw, err := os.ReadFile(filePath + ".sha256"); err == nil {
		sha, err := rc.parseSHA256(string(raw))
		if err != nil {
			return nil, err
		}
		return &cachedReleaseAsset{path: filePath, sha256: sha, size: st.Size()}, nil
	}
	mtime := st.ModTime().UnixNano()
	rc.mu.Lock()
	if memo, ok := rc.localShaMemo[filePath]; ok && memo.size == st.Size() && memo.mtime == mtime {
		rc.mu.Unlock()
		return &cachedReleaseAsset{path: filePath, sha256: memo.sha, size: st.Size()}, nil
	}
	rc.mu.Unlock()

	shaHex, err := SHA256File(filePath)
	if err != nil {
		return nil, err
	}
	rc.mu.Lock()
	rc.localShaMemo[filePath] = struct {
		size  int64
		mtime int64
		sha   string
	}{size: st.Size(), mtime: mtime, sha: shaHex}
	rc.mu.Unlock()
	return &cachedReleaseAsset{path: filePath, sha256: shaHex, size: st.Size()}, nil
}

func (rc *releaseAssetCache) fetchUpstream(ctx context.Context, filename string, timeout time.Duration, label string) ([]byte, error) {
	if len(rc.upstreamBases) == 0 {
		return nil, httpx.Fail(503, rc.unavailMsg, rc.errPrefix+"_unavailable")
	}
	missing := strings.TrimSuffix(filename, ".sha256")
	for _, base := range rc.upstreamBases {
		u := base + "/" + url.PathEscape(filename)
		rctx, cancel := context.WithTimeout(ctx, timeout)
		req, err := http.NewRequestWithContext(rctx, http.MethodGet, u, nil)
		if err != nil {
			cancel()
			return nil, httpx.Fail(502, "无法构建上游请求："+err.Error(), rc.errPrefix+"_upstream_failed")
		}
		resp, err := rc.httpClient.Do(req)
		if err != nil {
			cancel()
			return nil, httpx.Fail(502, "无法从上游获取"+label+"："+err.Error(), rc.errPrefix+"_upstream_failed")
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
			return nil, httpx.Fail(502, fmt.Sprintf("上游返回 HTTP %d，无法获取%s。", code, label), rc.errPrefix+"_upstream_failed")
		}
		data, readErr := io.ReadAll(io.LimitReader(resp.Body, rc.maxBytes+1))
		resp.Body.Close()
		cancel()
		if readErr != nil {
			return nil, httpx.Fail(502, "上游"+label+"读取异常："+readErr.Error(), rc.errPrefix+"_upstream_failed")
		}
		if int64(len(data)) > rc.maxBytes {
			return nil, httpx.Fail(502, fmt.Sprintf("上游%s体积超出 %d MiB 上限。", label, rc.maxBytes/(1024*1024)), rc.errPrefix+"_upstream_failed")
		}
		return data, nil
	}
	return nil, httpx.Fail(404, rc.notFoundText(rc.tag, missing), rc.errPrefix+"_asset_not_found")
}

func (rc *releaseAssetCache) resolveSHA256(ctx context.Context, asset string) (string, int64, error) {
	if local, err := rc.resolveLocal(asset); err != nil || local != nil {
		if err != nil {
			return "", 0, err
		}
		return local.sha256, local.size, nil
	}
	cachedSha := filepath.Join(rc.cacheDir, asset+".sha256")
	cachedFile := filepath.Join(rc.cacheDir, asset)
	if raw, err := os.ReadFile(cachedSha); err == nil {
		if sha, err := rc.parseSHA256(string(raw)); err == nil {
			var size int64
			if st, sErr := os.Stat(cachedFile); sErr == nil && st.Size() > 0 {
				size = st.Size()
			}
			return sha, size, nil
		}
	}

	rc.mu.Lock()
	if call, ok := rc.inFlightSha[asset]; ok {
		rc.mu.Unlock()
		select {
		case <-call.done:
			return call.val, 0, call.err
		case <-ctx.Done():
			return "", 0, ctx.Err()
		}
	}
	call := &sfCall[string]{done: make(chan struct{})}
	rc.inFlightSha[asset] = call
	rc.mu.Unlock()

	raw, err := rc.fetchUpstream(context.WithoutCancel(ctx), asset+".sha256", 20*time.Second, rc.shaLabel)
	if err == nil {
		var parsed string
		parsed, err = rc.parseSHA256(string(raw))
		if err == nil {
			_ = os.MkdirAll(rc.cacheDir, 0o700)
			tmp := cachedSha + ".tmp-" + httpx.NewUUID()[:8]
			if os.WriteFile(tmp, []byte(parsed+"  "+asset+"\n"), 0o644) == nil {
				_ = os.Rename(tmp, cachedSha)
			}
			call.val = parsed
		}
	}
	call.err = err
	rc.mu.Lock()
	delete(rc.inFlightSha, asset)
	rc.mu.Unlock()
	close(call.done)
	return call.val, 0, call.err
}

func (rc *releaseAssetCache) ensureCached(ctx context.Context, asset string) (cachedReleaseAsset, error) {
	if local, err := rc.resolveLocal(asset); err != nil || local != nil {
		if err != nil {
			return cachedReleaseAsset{}, err
		}
		return *local, nil
	}
	cachedFile := filepath.Join(rc.cacheDir, asset)
	cachedSha := filepath.Join(rc.cacheDir, asset+".sha256")
	if st, err := os.Stat(cachedFile); err == nil && st.Size() > 0 {
		if raw, err := os.ReadFile(cachedSha); err == nil {
			if expected, err := rc.parseSHA256(string(raw)); err == nil {
				return cachedReleaseAsset{path: cachedFile, sha256: expected, size: st.Size()}, nil
			}
		}
	}

	rc.mu.Lock()
	if call, ok := rc.inFlightFile[asset]; ok {
		rc.mu.Unlock()
		select {
		case <-call.done:
			return call.val, call.err
		case <-ctx.Done():
			return cachedReleaseAsset{}, ctx.Err()
		}
	}
	call := &sfCall[cachedReleaseAsset]{done: make(chan struct{})}
	rc.inFlightFile[asset] = call
	rc.mu.Unlock()

	fetchCtx := context.WithoutCancel(ctx)
	expectedSha, _, err := rc.resolveSHA256(fetchCtx, asset)
	if err == nil {
		var buf []byte
		buf, err = rc.fetchUpstream(fetchCtx, asset, 120*time.Second, rc.assetLabel)
		if err == nil {
			sum := sha256.Sum256(buf)
			actual := hex.EncodeToString(sum[:])
			if actual != expectedSha {
				// Evict stale cached .sha256 so a corrected upstream sidecar recovers immediately.
				_ = os.Remove(cachedSha)
				err = httpx.Fail(502, fmt.Sprintf("上游%s SHA-256 校验不匹配（期望 %s，实际 %s）。", rc.assetLabel, expectedSha, actual), rc.errPrefix+"_checksum_mismatch")
			} else {
				_ = os.MkdirAll(rc.cacheDir, 0o700)
				tmp := cachedFile + ".tmp-" + httpx.NewUUID()[:8]
				if wErr := os.WriteFile(tmp, buf, rc.fileMode); wErr != nil {
					err = wErr
				} else if rErr := os.Rename(tmp, cachedFile); rErr != nil {
					_ = os.Remove(tmp)
					err = rErr
				} else {
					call.val = cachedReleaseAsset{path: cachedFile, sha256: expectedSha, size: int64(len(buf))}
				}
			}
		}
	}
	call.err = err
	rc.mu.Lock()
	delete(rc.inFlightFile, asset)
	rc.mu.Unlock()
	close(call.done)
	return call.val, call.err
}

func serveCachedAsset(
	w http.ResponseWriter,
	r *http.Request,
	cached cachedReleaseAsset,
	contentType, asset, versionHeader, shaHeader, version string,
) error {
	etag := `"` + cached.sha256 + `"`
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s"`, asset))
	w.Header().Set("Content-Length", strconv.FormatInt(cached.size, 10))
	w.Header().Set("Cache-Control", "public, max-age=86400")
	w.Header().Set("ETag", etag)
	w.Header().Set(versionHeader, version)
	w.Header().Set(shaHeader, cached.sha256)
	if r.Header.Get("If-None-Match") == etag {
		w.WriteHeader(http.StatusNotModified)
		return nil
	}
	f, err := os.Open(cached.path)
	if err != nil {
		return err
	}
	defer f.Close()
	w.WriteHeader(http.StatusOK)
	_, _ = io.Copy(w, f)
	return nil
}
