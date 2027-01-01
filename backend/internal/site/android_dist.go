package site

import (
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
)

const maxAndroidAPKBytes = 50 * 1024 * 1024

// AndroidAssetName returns the canonical Android APK release asset filename.
func AndroidAssetName(tag string) string {
	return fmt.Sprintf("HeiNote-%s-android.apk", tag)
}

// ResolveAndroidUpstreamBases returns ordered release download bases for Android APK assets.
func ResolveAndroidUpstreamBases(releaseBaseURL, repository, tag string) []string {
	explicit := strings.TrimRight(strings.TrimSpace(releaseBaseURL), "/")
	if explicit == "" {
		explicit = strings.TrimRight(strings.TrimSpace(os.Getenv("HEINOTE_ANDROID_RELEASE_BASE_URL")), "/")
	}
	if explicit == "" {
		explicit = strings.TrimRight(strings.TrimSpace(os.Getenv("ANDROID_RELEASE_BASE_URL")), "/")
	}
	if explicit != "" {
		return []string{explicit}
	}
	repo := NormalizeRepositoryURL(repository)
	if repo == "" {
		return nil
	}
	return []string{repo + "/releases/download/" + tag}
}

// PruneOldAndroidCache removes cached Android APK directories other than currentVersion.
func PruneOldAndroidCache(dataDir, currentVersion string) int {
	return pruneCacheDirs(dataDir, "android-cache", currentVersion)
}

type androidDistributor struct {
	version          string
	tag              string
	shellFingerprint func() string
	cache            *releaseAssetCache
}

func newAndroidDistributor(deps Deps) *androidDistributor {
	ver := NormalizeVersion(deps.AppVersion)
	if ver == "" {
		ver = "0.0.0"
	}
	tag := normalizeReleaseTag(ver)
	localDir := strings.TrimSpace(deps.AndroidLocalDir)
	if localDir == "" {
		localDir = strings.TrimSpace(os.Getenv("HEINOTE_ANDROID_LOCAL_DIR"))
	}
	if localDir == "" {
		localDir = strings.TrimSpace(os.Getenv("ANDROID_LOCAL_DIR"))
	}
	if deps.DataDir != "" {
		PruneOldAndroidCache(deps.DataDir, ver)
	}
	return &androidDistributor{
		version:          ver,
		tag:              tag,
		shellFingerprint: deps.AndroidShellFingerprint,
		cache: newReleaseAssetCache(&releaseAssetCache{
			tag:           tag,
			cacheDir:      filepath.Join(deps.DataDir, "android-cache", tag),
			localDir:      localDir,
			upstreamBases: ResolveAndroidUpstreamBases(deps.AndroidReleaseBaseURL, deps.Repository, tag),
			httpClient:    deps.HTTPClient,
			maxBytes:      maxAndroidAPKBytes,
			fileMode:      0o644,
			errPrefix:     "android",
			unavailMsg:    "服务端未配置 Android 客户端发布源。",
			assetLabel:    "Android 安装包",
			shaLabel:      "Android 安装包校验文件",
			notFoundText: func(t, missing string) string {
				return fmt.Sprintf("当前版本 %s 尚未发布 Android 安装包（%s）。", t, missing)
			},
		}),
	}
}

func (a *androidDistributor) ready() bool { return a.cache.ready() }

func (a *androidDistributor) register(mux *http.ServeMux) {
	handleErr(mux, "GET /api/android/manifest", a.handleManifest)
	handleErr(mux, "GET /api/android/download", a.handleDownload)
}

func (a *androidDistributor) handleManifest(w http.ResponseWriter, r *http.Request) error {
	w.Header().Set("Cache-Control", "no-cache")
	asset := AndroidAssetName(a.tag)
	sha, size, err := a.cache.resolveSHA256(r.Context(), asset)
	if err != nil {
		return err
	}
	payload := map[string]any{
		"version":     a.version,
		"tag":         a.tag,
		"assetName":   asset,
		"sha256":      sha,
		"downloadUrl": "/api/android/download",
	}
	if a.shellFingerprint != nil {
		if fp := strings.TrimSpace(a.shellFingerprint()); fp != "" {
			payload["shellFingerprint"] = fp
		}
	}
	if size > 0 {
		payload["size"] = size
	}
	httpx.WriteJSON(w, http.StatusOK, payload)
	return nil
}

func (a *androidDistributor) handleDownload(w http.ResponseWriter, r *http.Request) error {
	asset := AndroidAssetName(a.tag)
	cached, err := a.cache.ensureCached(r.Context(), asset)
	if err != nil {
		return err
	}
	return serveCachedAsset(
		w, r, cached,
		"application/vnd.android.package-archive", asset,
		"X-HeiNote-Android-Version", "X-HeiNote-Android-SHA256", a.version,
	)
}
