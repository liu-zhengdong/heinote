package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"sync/atomic"
	"testing"
	"time"
)

func TestParseWindowsProxyString(t *testing.T) {
	t.Parallel()
	githubURL, _ := url.Parse("https://api.github.com/repos/liu-zhengdong/heinote/releases/latest")
	corpURL, _ := url.Parse("http://notes.corp.internal:3000/")
	intranetURL, _ := url.Parse("http://intranet:3000/")

	// Simple host:port (Clash / V2Ray style)
	p, err := ParseWindowsProxyString("127.0.0.1:7890", "", githubURL)
	if err != nil || p == nil || p.String() != "http://127.0.0.1:7890" {
		t.Fatalf("simple proxy: got %v, err=%v", p, err)
	}

	// Per-scheme map
	p, err = ParseWindowsProxyString("http=127.0.0.1:7890;https=127.0.0.1:7891;socks=127.0.0.1:10808", "", githubURL)
	if err != nil || p == nil || p.String() != "http://127.0.0.1:7891" {
		t.Fatalf("per-scheme https proxy: got %v, err=%v", p, err)
	}

	// SOCKS fallback
	p, err = ParseWindowsProxyString("socks=127.0.0.1:10808", "", githubURL)
	if err != nil || p == nil || p.String() != "socks5://127.0.0.1:10808" {
		t.Fatalf("socks proxy: got %v, err=%v", p, err)
	}

	// PAC / WinHTTP style
	p, err = ParseWindowsProxyString("PROXY 127.0.0.1:7897; DIRECT", "", githubURL)
	if err != nil || p == nil || p.String() != "http://127.0.0.1:7897" {
		t.Fatalf("PAC proxy: got %v, err=%v", p, err)
	}
	p, err = ParseWindowsProxyString("DIRECT", "", githubURL)
	if err != nil || p != nil {
		t.Fatalf("DIRECT should return nil proxy, got %v, err=%v", p, err)
	}

	// Bypass rules: *.corp.internal and <local>
	p, err = ParseWindowsProxyString("127.0.0.1:7890", "*.corp.internal;<local>", corpURL)
	if err != nil || p != nil {
		t.Fatalf("bypass wildcard should return nil, got %v, err=%v", p, err)
	}
	p, err = ParseWindowsProxyString("127.0.0.1:7890", "*.corp.internal;<local>", intranetURL)
	if err != nil || p != nil {
		t.Fatalf("bypass <local> should return nil, got %v, err=%v", p, err)
	}
	p, err = ParseWindowsProxyString("127.0.0.1:7890", "*.corp.internal;<local>", githubURL)
	if err != nil || p == nil || p.String() != "http://127.0.0.1:7890" {
		t.Fatalf("non-bypassed github should use proxy, got %v, err=%v", p, err)
	}
}

func TestParseMacScutilProxy(t *testing.T) {
	t.Parallel()
	sample := `<dictionary> {
  ExceptionsList : <array> {
    0 : *.local
    1 : 169.254/16
    2 : *.corp.internal
  }
  HTTPEnable : 1
  HTTPPort : 7890
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 7891
  HTTPSProxy : 127.0.0.1
  SOCKSEnable : 1
  SOCKSPort : 7892
  SOCKSProxy : 127.0.0.1
}`
	gh, _ := url.Parse("https://api.github.com/releases")
	corp, _ := url.Parse("https://git.corp.internal/repo")

	if got := ParseMacScutilProxy(sample, gh); got == nil || got.String() != "http://127.0.0.1:7891" {
		t.Fatalf("expected https proxy 7891, got %v", got)
	}
	if got := ParseMacScutilProxy(sample, corp); got != nil {
		t.Fatalf("expected bypassed corp host to return nil, got %v", got)
	}
}

func TestCompareSemver(t *testing.T) {
	t.Parallel()
	if !IsNewerVersion("v0.1.87", "0.1.86") {
		t.Fatal("0.1.87 should be newer than 0.1.86")
	}
	if !IsNewerVersion("0.1.87", "0.1.87-dev") {
		t.Fatal("stable should beat prerelease")
	}
	if IsNewerVersion("0.1.86", "0.1.86") {
		t.Fatal("equal versions should not be newer")
	}
	if IsNewerVersion("0.1.85", "0.1.86") {
		t.Fatal("older version should not be newer")
	}
	if !IsNewerVersion("0.2.0", "0.1.99") {
		t.Fatal("0.2.0 should beat 0.1.99")
	}
}

func makeTarGz(t *testing.T, files map[string]string) ([]byte, string) {
	t.Helper()
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)
	for name, content := range files {
		data := []byte(content)
		hdr := &tar.Header{
			Name:     name,
			Mode:     0o644,
			Size:     int64(len(data)),
			Typeflag: tar.TypeReg,
		}
		if err := tw.WriteHeader(hdr); err != nil {
			t.Fatal(err)
		}
		if _, err := tw.Write(data); err != nil {
			t.Fatal(err)
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := gz.Close(); err != nil {
		t.Fatal(err)
	}
	raw := buf.Bytes()
	sum := sha256.Sum256(raw)
	return raw, hex.EncodeToString(sum[:])
}

func TestCheckDownloadStageAndResolveActiveApp(t *testing.T) {
	t.Parallel()
	archiveBytes, archiveSHA := makeTarGz(t, map[string]string{
		"dist/index.html":           "<html>v0.1.88</html>",
		"desktop-app-manifest.json": `{"name":"heinote-desktop-web","version":"0.1.88","minLauncherVersion":"0.1.87"}`,
	})

	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/repos/liu-zhengdong/heinote/releases/latest":
			_ = json.NewEncoder(w).Encode(githubReleaseResponse{
				TagName: "v0.1.88",
				HTMLURL: srv.URL + "/releases/v0.1.88",
				Assets: []githubReleaseAsset{
					{
						Name:               "heinote-desktop-app-v0.1.88.tar.gz",
						BrowserDownloadURL: srv.URL + "/download/app.tar.gz",
					},
					{
						Name:               "heinote-desktop-app-v0.1.88.tar.gz.sha256",
						BrowserDownloadURL: srv.URL + "/download/app.tar.gz.sha256",
					},
					{
						Name:               "HeiNote-Setup-v0.1.88-win-x64.exe",
						BrowserDownloadURL: srv.URL + "/download/setup.exe",
					},
				},
			})
		case "/download/app.tar.gz":
			_, _ = w.Write(archiveBytes)
		case "/download/app.tar.gz.sha256":
			_, _ = fmt.Fprintf(w, "%s  heinote-desktop-app-v0.1.88.tar.gz\n", archiveSHA)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	client := NewUpdateHTTPClient(10*time.Second, "")
	check, err := CheckForUpdate(client, srv.URL, DefaultUpdateRepo, "0.1.87")
	if err != nil {
		t.Fatalf("CheckForUpdate: %v", err)
	}
	if !check.HasUpdate || check.LatestVersion != "0.1.88" || check.NeedsInstallerOnly {
		t.Fatalf("unexpected check result: %+v", check)
	}

	// Incompatible older launcher must be rejected with ErrLauncherUpdateRequired.
	baseDir := t.TempDir()
	if _, _, err := DownloadAndStageAppUpdate(client, baseDir, check, "0.1.86"); !errors.Is(err, ErrLauncherUpdateRequired) {
		t.Fatalf("expected ErrLauncherUpdateRequired for old launcher, got %v", err)
	}

	wrong := check
	wrong.LatestVersion = "0.1.89"
	if _, _, err := DownloadAndStageAppUpdate(client, baseDir, wrong, "0.1.87"); err == nil {
		t.Fatal("must reject an archive for another version")
	}

	// Compatible launcher stages update cleanly.
	stagedDir, manifest, err := DownloadAndStageAppUpdate(client, baseDir, check, "0.1.87")
	if err != nil {
		t.Fatalf("DownloadAndStageAppUpdate: %v", err)
	}
	if manifest.Version != "0.1.88" || !fileExists(filepath.Join(stagedDir, "dist", "index.html")) {
		t.Fatalf("unexpected staged output: dir=%s manifest=%+v", stagedDir, manifest)
	}

	// Save active pointer and verify ResolveActiveApp picks hot update over older bundled app.
	bundledDir := filepath.Join(t.TempDir(), "bundled")

	_ = SaveActiveAppRecord(baseDir, ActiveAppRecord{Version: "0.1.88", AppDir: stagedDir})
	active := ResolveActiveApp(baseDir, bundledDir, "0.1.87")
	if active.Source != "hot_update" || active.Version != "0.1.88" || active.AppDir != stagedDir {
		t.Fatalf("expected hot_update active app, got %+v", active)
	}

	// When user later installs a newer full installer (0.1.89), bundled app supersedes stale hot update.
	activeAfterInstaller := ResolveActiveApp(baseDir, bundledDir, "0.1.89")
	if activeAfterInstaller.Source != "bundled" || activeAfterInstaller.Version != "0.1.89" {
		t.Fatalf("expected newer bundled installer to win, got %+v", activeAfterInstaller)
	}
}

func TestDownloadRejectsBadShaAndZipSlip(t *testing.T) {
	t.Parallel()
	// 1. Corrupt SHA-256 rejected
	badBytes, _ := makeTarGz(t, map[string]string{"package.json": `{"version":"0.1.88"}`})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write(badBytes)
	}))
	defer srv.Close()

	check := UpdateCheckResult{
		LatestVersion:  "0.1.88",
		AppAssetURL:    srv.URL + "/bad.tar.gz",
		AppAssetSHA256: "0000000000000000000000000000000000000000000000000000000000000000",
	}
	if _, _, err := DownloadAndStageAppUpdate(srv.Client(), t.TempDir(), check, "0.1.87"); err == nil {
		t.Fatal("expected SHA-256 mismatch error")
	}

	// 2. Path traversal entry rejected during extraction
	evilBytes, _ := makeTarGz(t, map[string]string{"../escaped.txt": "pwned"})
	evilArchive := filepath.Join(t.TempDir(), "evil.tar.gz")
	_ = os.WriteFile(evilArchive, evilBytes, 0o644)
	if err := extractTarGzSafely(evilArchive, filepath.Join(t.TempDir(), "dest")); err == nil {
		t.Fatal("expected path traversal extraction error")
	}
}

func TestDownloadInstallerUpdateVerifiesCachesAndRejectsBadSha(t *testing.T) {
	t.Parallel()
	suffix := expectedInstallerSuffix(runtime.GOOS, runtime.GOARCH)
	if suffix == "" {
		t.Skip("no installer suffix for current platform")
	}
	installerName := "HeiNote-Setup-v0.1.92" + suffix
	installerBytes := []byte("fake-heinote-installer-binary-payload-v0.1.92")
	sum := sha256.Sum256(installerBytes)
	installerSHA := hex.EncodeToString(sum[:])

	var downloads atomic.Int32
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/repos/liu-zhengdong/heinote/releases/latest":
			_ = json.NewEncoder(w).Encode(githubReleaseResponse{
				TagName: "v0.1.92",
				HTMLURL: srv.URL + "/releases/v0.1.92",
				Assets: []githubReleaseAsset{
					{
						Name:               installerName,
						BrowserDownloadURL: srv.URL + "/download/installer",
					},
					{
						Name:               installerName + ".sha256",
						BrowserDownloadURL: srv.URL + "/download/installer.sha256",
					},
				},
			})
		case "/download/installer":
			downloads.Add(1)
			_, _ = w.Write(installerBytes)
		case "/download/installer.sha256":
			_, _ = fmt.Fprintf(w, "%s  %s\n", installerSHA, installerName)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	client := NewUpdateHTTPClient(10*time.Second, "")
	check, err := CheckForUpdate(client, srv.URL, DefaultUpdateRepo, "0.1.91")
	if err != nil {
		t.Fatalf("CheckForUpdate: %v", err)
	}
	if !check.HasUpdate || !check.NeedsInstallerOnly || check.InstallerAssetName != installerName || check.InstallerSHA256URL == "" {
		t.Fatalf("unexpected installer check result: %+v", check)
	}

	baseDir := t.TempDir()
	gotPath, err := DownloadInstallerUpdate(client, baseDir, check)
	if err != nil {
		t.Fatalf("DownloadInstallerUpdate: %v", err)
	}
	if filepath.Base(gotPath) != installerName || downloads.Load() != 1 {
		t.Fatalf("unexpected download path=%s downloads=%d", gotPath, downloads.Load())
	}

	// Second call must reuse the verified cached installer without re-downloading.
	gotPath2, err := DownloadInstallerUpdate(client, baseDir, check)
	if err != nil {
		t.Fatalf("DownloadInstallerUpdate cached: %v", err)
	}
	if gotPath2 != gotPath || downloads.Load() != 1 {
		t.Fatalf("expected cached installer hit, got path=%s downloads=%d", gotPath2, downloads.Load())
	}

	// Bad SHA-256 must fail and leave no file behind.
	badDir := t.TempDir()
	badCheck := check
	badCheck.InstallerSHA256 = "0000000000000000000000000000000000000000000000000000000000000000"
	badCheck.InstallerSHA256URL = ""
	if _, err := DownloadInstallerUpdate(client, badDir, badCheck); err == nil {
		t.Fatal("expected SHA-256 mismatch error")
	}
	entries, _ := os.ReadDir(updateInstallersDir(badDir))
	if len(entries) != 0 {
		t.Fatalf("expected no leftover files after bad sha, got %d", len(entries))
	}

	// Missing checksum must be refused.
	noShaCheck := check
	noShaCheck.InstallerSHA256 = ""
	noShaCheck.InstallerSHA256URL = ""
	if _, err := DownloadInstallerUpdate(client, badDir, noShaCheck); err == nil {
		t.Fatal("expected error when checksum is missing")
	}
}

func TestCheckUpdateViaWebRedirectBuildsCanonicalAssets(t *testing.T) {
	t.Parallel()
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodHead && r.URL.Path == "/liu-zhengdong/heinote/releases/latest" {
			w.Header().Set("Location", srv.URL+"/liu-zhengdong/heinote/releases/tag/v0.1.93")
			w.WriteHeader(http.StatusFound)
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer srv.Close()

	client := NewUpdateHTTPClient(10*time.Second, "")
	res, err := checkUpdateViaWebRedirect(client, srv.URL, DefaultUpdateRepo, "0.1.91")
	if err != nil {
		t.Fatalf("checkUpdateViaWebRedirect: %v", err)
	}
	if !res.HasUpdate || res.Tag != "v0.1.93" || res.LatestVersion != "0.1.93" {
		t.Fatalf("unexpected version result: %+v", res)
	}
	wantApp := srv.URL + "/liu-zhengdong/heinote/releases/download/v0.1.93/heinote-desktop-app-v0.1.93.tar.gz"
	if res.AppAssetURL != wantApp || res.AppAssetSHA256URL != wantApp+".sha256" {
		t.Fatalf("unexpected app asset urls: %+v", res)
	}
	if expectedName := expectedInstallerAssetName("v0.1.93", runtime.GOOS, runtime.GOARCH); expectedName != "" {
		wantInstaller := srv.URL + "/liu-zhengdong/heinote/releases/download/v0.1.93/" + expectedName
		if res.InstallerAssetName != expectedName || res.InstallerURL != wantInstaller || res.InstallerSHA256URL != wantInstaller+".sha256" {
			t.Fatalf("unexpected installer urls: %+v", res)
		}
	}
}

func TestRefreshPendingUpdateHydratesMissingInstallerAndHandlesFallback(t *testing.T) {
	t.Parallel()
	suffix := expectedInstallerSuffix(runtime.GOOS, runtime.GOARCH)
	if suffix == "" {
		t.Skip("no installer suffix for current platform")
	}
	installer93 := "HeiNote-Setup-v0.1.93" + suffix
	var stage atomic.Int32
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/repos/liu-zhengdong/heinote/releases/latest" {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		switch stage.Load() {
		case 0:
			// Simulate partial release window before desktop job uploads installer.
			_ = json.NewEncoder(w).Encode(githubReleaseResponse{
				TagName: "v0.1.93",
				HTMLURL: srv.URL + "/releases/v0.1.93",
				Assets: []githubReleaseAsset{
					{Name: "heinote-desktop-app-v0.1.93.tar.gz", BrowserDownloadURL: srv.URL + "/app-93.tar.gz"},
					{Name: "heinote-desktop-app-v0.1.93.tar.gz.sha256", BrowserDownloadURL: srv.URL + "/app-93.tar.gz.sha256"},
				},
			})
		case 1:
			// Desktop installer finished uploading for the same release.
			_ = json.NewEncoder(w).Encode(githubReleaseResponse{
				TagName: "v0.1.93",
				HTMLURL: srv.URL + "/releases/v0.1.93",
				Assets: []githubReleaseAsset{
					{Name: "heinote-desktop-app-v0.1.93.tar.gz", BrowserDownloadURL: srv.URL + "/app-93.tar.gz"},
					{Name: "heinote-desktop-app-v0.1.93.tar.gz.sha256", BrowserDownloadURL: srv.URL + "/app-93.tar.gz.sha256"},
					{Name: installer93, BrowserDownloadURL: srv.URL + "/installer-93"},
					{Name: installer93 + ".sha256", BrowserDownloadURL: srv.URL + "/installer-93.sha256"},
				},
			})
		case 2:
			// Newer release published later; should replace cached NeedsInstallerOnly.
			_ = json.NewEncoder(w).Encode(githubReleaseResponse{
				TagName: "v0.1.94",
				HTMLURL: srv.URL + "/releases/v0.1.94",
				Assets: []githubReleaseAsset{
					{Name: "heinote-desktop-app-v0.1.94.tar.gz", BrowserDownloadURL: srv.URL + "/app-94.tar.gz"},
					{Name: "heinote-desktop-app-v0.1.94.tar.gz.sha256", BrowserDownloadURL: srv.URL + "/app-94.tar.gz.sha256"},
				},
			})
		default:
			w.WriteHeader(http.StatusInternalServerError)
		}
	}))
	defer srv.Close()

	client := NewUpdateHTTPClient(10*time.Second, "")

	// Stage 0: stale cached check missing installer, marked NeedsInstallerOnly after hot-update manifest check.
	stale, err := CheckForUpdate(client, srv.URL, DefaultUpdateRepo, "0.1.92")
	if err != nil {
		t.Fatalf("stage 0 check: %v", err)
	}
	if stale.HasInstallerAsset() {
		t.Fatalf("expected stage 0 check to lack installer asset: %+v", stale)
	}
	stale.NeedsInstallerOnly = true

	// Stage 1: installer uploaded; RefreshPendingUpdate hydrates installer URL & checksum and keeps NeedsInstallerOnly.
	stage.Store(1)
	hydrated, err := RefreshPendingUpdate(client, srv.URL, DefaultUpdateRepo, "0.1.92", &stale)
	if err != nil {
		t.Fatalf("stage 1 refresh: %v", err)
	}
	if !hydrated.HasInstallerAsset() || !hydrated.NeedsInstallerOnly || hydrated.InstallerURL != srv.URL+"/installer-93" {
		t.Fatalf("expected hydrated v0.1.93 installer with NeedsInstallerOnly=true, got %+v", hydrated)
	}

	// Stage 2: newer release appears; NeedsInstallerOnly must NOT carry over from v0.1.93.
	stage.Store(2)
	newer, err := RefreshPendingUpdate(client, srv.URL, DefaultUpdateRepo, "0.1.92", &hydrated)
	if err != nil {
		t.Fatalf("stage 2 refresh: %v", err)
	}
	if newer.LatestVersion != "0.1.94" || newer.NeedsInstallerOnly {
		t.Fatalf("expected fresh v0.1.94 with NeedsInstallerOnly=false, got %+v", newer)
	}

	// Stage 3: transient failure falls back to cached result alongside error, and fails cleanly when uncached.
	stage.Store(3)
	fallback, err := RefreshPendingUpdate(client, srv.URL, DefaultUpdateRepo, "0.1.92", &hydrated)
	if err == nil {
		t.Fatal("expected error on stage 3 server 500")
	}
	if fallback.LatestVersion != hydrated.LatestVersion || fallback.InstallerURL != hydrated.InstallerURL {
		t.Fatalf("expected fallback to cached v0.1.93, got %+v", fallback)
	}
	if _, err := RefreshPendingUpdate(client, srv.URL, DefaultUpdateRepo, "0.1.92", nil); err == nil {
		t.Fatal("expected error when uncached refresh fails")
	}
}

func TestDesktopProxyPolicy(t *testing.T) {
	t.Setenv("NO_PROXY", ".corp.internal")
	t.Setenv("no_proxy", "")
	tr := NewUpdateHTTPClient(time.Second, "127.0.0.1:7890").Transport.(*http.Transport)
	for _, tc := range []struct{ target, expected string }{
		{"https://example.org", "http://127.0.0.1:7890"},
		{"https://notes.corp.internal", ""}, {"http://127.0.0.1:3000", ""}, {"http://localhost:3000", ""}, {"http://[::1]:3000", ""},
	} {
		req, err := http.NewRequest(http.MethodGet, tc.target, nil)
		if err != nil {
			t.Fatal(err)
		}
		got, err := tr.Proxy(req)
		if err != nil || (tc.expected == "" && got != nil) || (tc.expected != "" && (got == nil || got.String() != tc.expected)) {
			t.Fatalf("%s proxy %v err=%v", tc.target, got, err)
		}
	}
}

func TestEnsureLocalCLICachedAndTargetResolution(t *testing.T) {
	t.Parallel()
	// CLIAssetName coverage
	if got := CLIAssetName("0.1.112", "darwin", "arm64"); got != "heinote-cli-v0.1.112-darwin-arm64" {
		t.Fatalf("unexpected darwin asset name: %q", got)
	}
	if got := CLIAssetName("v0.1.112", "windows", "amd64"); got != "heinote-cli-v0.1.112-windows-amd64.exe" {
		t.Fatalf("unexpected windows asset name: %q", got)
	}
	if got := CLIAssetName("0.1.112", "plan9", "amd64"); got != "" {
		t.Fatalf("expected unsupported platform to return empty, got %q", got)
	}

	// ResolveHostCLITargetDir: hot-update appDir -> <appDir>/cli; bundled read-only appDir -> DATA_DIR/cli-cache/v<ver>
	baseDir := t.TempDir()
	dataDir := filepath.Join(baseDir, "data")
	hotAppDir := filepath.Join(updateVersionsDir(baseDir), "0.1.112")
	bundledAppDir := filepath.Join(t.TempDir(), "HeiNote.app", "Contents", "Resources", "app")
	if got := ResolveHostCLITargetDir(baseDir, hotAppDir, dataDir, "0.1.112"); got != filepath.Join(hotAppDir, "cli") {
		t.Fatalf("hot-update CLI target mismatch: got %q", got)
	}
	if got := ResolveHostCLITargetDir(baseDir, bundledAppDir, dataDir, "0.1.112"); got != filepath.Join(dataDir, "cli-cache", "v0.1.112") {
		t.Fatalf("bundled CLI fallback target mismatch: got %q", got)
	}

	// Stub GitHub release server covering: cli-assets hit, 404 -> tag fallback, 502 no-fallback, SHA mismatch.
	ver := "0.1.112"
	tag := "v" + ver
	primaryAsset := CLIAssetName(ver, "darwin", "arm64")
	primaryBytes := []byte("fake-darwin-arm64-cli-binary")
	primarySum := sha256.Sum256(primaryBytes)
	primarySHA := hex.EncodeToString(primarySum[:])

	fallbackAsset := CLIAssetName(ver, "windows", "amd64")
	fallbackBytes := []byte("fake-windows-amd64-cli-binary")
	fallbackSum := sha256.Sum256(fallbackBytes)
	fallbackSHA := hex.EncodeToString(fallbackSum[:])

	badAsset := CLIAssetName(ver, "linux", "amd64")
	errAsset := CLIAssetName(ver, "linux", "arm64")

	hits := make(map[string]int)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits[r.URL.Path]++
		switch r.URL.Path {
		case "/owner/repo/releases/download/cli-assets/" + primaryAsset + ".sha256":
			fmt.Fprintf(w, "%s  %s\n", primarySHA, primaryAsset)
		case "/owner/repo/releases/download/cli-assets/" + primaryAsset:
			_, _ = w.Write(primaryBytes)
		case "/owner/repo/releases/download/" + tag + "/" + fallbackAsset + ".sha256":
			fmt.Fprintf(w, "%s  %s\n", fallbackSHA, fallbackAsset)
		case "/owner/repo/releases/download/" + tag + "/" + fallbackAsset:
			_, _ = w.Write(fallbackBytes)
		case "/owner/repo/releases/download/cli-assets/" + badAsset + ".sha256":
			fmt.Fprintf(w, "%s  %s\n", primarySHA, badAsset)
		case "/owner/repo/releases/download/cli-assets/" + badAsset:
			_, _ = w.Write([]byte("corrupted-cli-payload"))
		case "/owner/repo/releases/download/cli-assets/" + errAsset + ".sha256":
			w.WriteHeader(http.StatusBadGateway)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	client := srv.Client()
	cacheDir := filepath.Join(t.TempDir(), "cli")

	// 1. Primary cli-assets fetch + second call hits disk cache with zero network requests.
	binPath, err := EnsureLocalCLICached(client, cacheDir, srv.URL, "owner/repo", ver, "darwin", "arm64")
	if err != nil {
		t.Fatalf("primary CLI cache failed: %v", err)
	}
	if !fileMatchesSHA256(binPath, primarySHA) {
		t.Fatalf("cached CLI binary SHA mismatch at %s", binPath)
	}
	if hits["/owner/repo/releases/download/cli-assets/"+primaryAsset] != 1 {
		t.Fatalf("expected 1 binary fetch, got %+v", hits)
	}
	if _, err := EnsureLocalCLICached(client, cacheDir, srv.URL, "owner/repo", ver, "darwin", "arm64"); err != nil {
		t.Fatalf("second cached call failed: %v", err)
	}
	if hits["/owner/repo/releases/download/cli-assets/"+primaryAsset+".sha256"] != 1 {
		t.Fatalf("second call should not hit network, got %+v", hits)
	}

	// 2. 404 on cli-assets falls back to version tag release.
	winPath, err := EnsureLocalCLICached(client, cacheDir, srv.URL, "owner/repo", ver, "windows", "amd64")
	if err != nil {
		t.Fatalf("fallback CLI cache failed: %v", err)
	}
	if !fileMatchesSHA256(winPath, fallbackSHA) {
		t.Fatalf("fallback CLI binary SHA mismatch at %s", winPath)
	}

	// 3. Corrupted binary is rejected and never persisted.
	if _, err := EnsureLocalCLICached(client, cacheDir, srv.URL, "owner/repo", ver, "linux", "amd64"); err == nil {
		t.Fatal("expected SHA-256 mismatch error for corrupted CLI binary")
	}
	if fileExists(filepath.Join(cacheDir, badAsset)) {
		t.Fatal("corrupted CLI binary must not be persisted")
	}

	// 4. Non-404 error fails immediately without falling back to version tag.
	if _, err := EnsureLocalCLICached(client, cacheDir, srv.URL, "owner/repo", ver, "linux", "arm64"); err == nil {
		t.Fatal("expected 502 error from cli-assets")
	}
	if hits["/owner/repo/releases/download/"+tag+"/"+errAsset+".sha256"] != 0 {
		t.Fatalf("non-404 error must not fall back to tag release: %+v", hits)
	}

	// 5. Bundled binary without sidecar .sha256 is accepted offline with zero network calls.
	bundledDir := filepath.Join(t.TempDir(), "bundled-cli")
	if err := os.MkdirAll(bundledDir, 0o755); err != nil {
		t.Fatal(err)
	}
	bundledBin := filepath.Join(bundledDir, primaryAsset)
	if err := os.WriteFile(bundledBin, []byte("codesigned-local-cli"), 0o755); err != nil {
		t.Fatal(err)
	}
	if !HasLocalCLIBinary(bundledDir, ver, "darwin", "arm64") {
		t.Fatal("expected bundled CLI binary without .sha256 sidecar to be recognized")
	}
	beforeHits := hits["/owner/repo/releases/download/cli-assets/"+primaryAsset+".sha256"]
	gotBundled, err := EnsureLocalCLICached(client, bundledDir, srv.URL, "owner/repo", ver, "darwin", "arm64")
	if err != nil || gotBundled != bundledBin {
		t.Fatalf("expected offline bundled CLI hit, got path=%q err=%v", gotBundled, err)
	}
	if hits["/owner/repo/releases/download/cli-assets/"+primaryAsset+".sha256"] != beforeHits {
		t.Fatal("offline bundled CLI must perform zero network requests")
	}
}
