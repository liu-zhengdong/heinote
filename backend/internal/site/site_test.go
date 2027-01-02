package site_test

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/core"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/mcp"
	"github.com/liu-zhengdong/heinote/backend/internal/site"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

func strPtr(s string) *string { return &s }
func boolPtr(b bool) *bool    { return &b }

func openTestStore(t *testing.T) *store.Store {
	t.Helper()
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	return st
}

func seedAdminUser(t *testing.T, st *store.Store) store.User {
	t.Helper()
	uid := httpx.NewUUID()
	if err := st.Transaction(func(tx *sql.Tx) error {
		_, err := tx.Exec(
			"INSERT INTO users(id,handle,display_name,password,site_role,created_at) VALUES(?,?,?,?,?,?)",
			uid, "admin", "Admin", "", "admin", httpx.NowISO(),
		)
		return err
	}); err != nil {
		t.Fatalf("seed admin: %v", err)
	}
	u, _ := st.UserByID(uid)
	return *u
}

func doHTTP(t *testing.T, h http.Handler, method, target string, body any, headers map[string]string, cookies ...*http.Cookie) *httptest.ResponseRecorder {
	t.Helper()
	var r io.Reader
	switch v := body.(type) {
	case nil:
	case string:
		r = strings.NewReader(v)
	case []byte:
		r = bytes.NewReader(v)
	default:
		b, err := json.Marshal(v)
		if err != nil {
			t.Fatalf("marshal: %v", err)
		}
		r = bytes.NewReader(b)
	}
	req := httptest.NewRequest(method, target, r)
	req.RemoteAddr = "127.0.0.1:54321"
	if _, isStr := body.(string); !isStr && body != nil {
		if _, isBytes := body.([]byte); !isBytes {
			req.Header.Set("Content-Type", "application/json")
		}
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	for _, ck := range cookies {
		req.AddCookie(ck)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

// TestCombinedServeMuxNoConflict verifies mcp + site + methodless /api/ coexist on one Go 1.22 ServeMux without panicking.
func TestCombinedServeMuxNoConflict(t *testing.T) {
	t.Parallel()
	st := openTestStore(t)
	mux := http.NewServeMux()
	mux.HandleFunc("/api/", func(w http.ResponseWriter, _ *http.Request) {
		httpx.WriteError(w, httpx.Fail(404, "not found", "not_found"))
	})
	mcpSvc := mcp.Register(mux, mcp.Deps{Store: st})
	defer mcpSvc.Stop()
	tpl := "<!doctype html><html><head><title>HeiNote</title></head><body><div id=\"root\"></div></body></html>"
	site.Register(mux, site.Deps{
		Store:         st,
		DesktopSecret: "super-secret-desktop-key-123456",
		HTMLTemplate:  &tpl,
		ServeStatic:   boolPtr(false),
	})

	rec := doHTTP(t, mux, "GET", "/api/nonexistent", nil, nil)
	if rec.Code != 404 {
		t.Fatalf("expected 404 on /api/nonexistent, got %d", rec.Code)
	}
	rec = doHTTP(t, mux, "GET", "/login", nil, map[string]string{"Accept": "text/html"})
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), "<title>HeiNote</title>") {
		t.Fatalf("expected SPA HTML on /login, got %d", rec.Code)
	}
}

func TestOnboardingChangelogAndPublicSiteSSR(t *testing.T) {
	t.Parallel()
	st := openTestStore(t)
	admin := seedAdminUser(t, st)
	distDir := t.TempDir()
	_ = os.MkdirAll(filepath.Join(distDir, "assets"), 0o755)
	_ = os.WriteFile(filepath.Join(distDir, "sw.js"), []byte("self.addEventListener('fetch',()=>{});"), 0o644)
	_ = os.WriteFile(filepath.Join(distDir, "manifest.webmanifest"), []byte(`{"name":"HeiNote"}`), 0o644)
	_ = os.WriteFile(filepath.Join(distDir, "assets", "app.js"), []byte("console.log('ok');"), 0o644)
	tpl := `<!doctype html><html><head><title>小黑笔记</title><meta name="description" content="default" /></head><body><div id="root"></div><noscript>js</noscript></body></html>`

	// Seed a published page + public share + site home setting
	scope := "user:" + admin.ID
	pageID := httpx.NewUUID()
	blk := core.CreateBlock(httpx.NewUUID(), "text", core.CreateBlockOptions{
		Content: core.InlineFromText("公开站点首段摘要内容。", nil),
	})
	page := core.NotePage{
		ID: pageID, Title: "小黑文档站", Kind: "document",
		CreatedAt: "2026-01-01T00:00:00.000Z", UpdatedAt: "2026-01-02T00:00:00.000Z",
		CreatedBy: admin.ID, UpdatedBy: admin.ID,
	}
	blkRow := store.Row(core.StoredBlockRecord(*blk))
	blkRow["page"] = pageID
	if _, err := st.ApplyBatch(store.Actor{User: admin}, []store.Write{
		{Scope: "personal", Collection: "pages", ID: pageID, Action: "put", Value: store.Row(core.PageRecordOf(page))},
		{Scope: "personal", Collection: "blocks", ID: store.BlockRecordID(pageID, blk.ID), Action: "put", Value: blkRow},
	}, ""); err != nil {
		t.Fatalf("seed page: %v", err)
	}
	shareID := httpx.NewUUID()
	if err := st.Transaction(func(tx *sql.Tx) error {
		if _, err := tx.Exec(
			"INSERT INTO shares(id,token,slug,user_id,scope,page_id,created_at,presentation) VALUES(?,?,?,?,?,?,?,?)",
			shareID, "tok-abc", "docs", admin.ID, scope, pageID, httpx.NowISO(), "site",
		); err != nil {
			return err
		}
		_, err := tx.Exec("INSERT OR REPLACE INTO site_settings(key,value) VALUES('publicHomeShareId',?)", shareID)
		return err
	}); err != nil {
		t.Fatalf("seed share: %v", err)
	}

	var loggedIn atomic.Bool
	mux := http.NewServeMux()
	site.Register(mux, site.Deps{
		Store:        st,
		AppVersion:   "0.2.0",
		PublicURL:    "https://docs.example.com",
		DistDir:      distDir,
		HTMLTemplate: &tpl,
		SessionUser: func(*http.Request) *store.User {
			if loggedIn.Load() {
				return &admin
			}
			return nil
		},
		BuildPublicBootstrap: func(shareKey string) (any, error) {
			return map[string]any{"shareKey": shareKey, "ok": true}, nil
		},
		OnboardingDocs: &site.OnboardingDocs{
			LLMsTxt:    "# HeiNote llms.txt\n",
			SkillMd:    "# HeiNote Skill\n",
			AgentAPIMd: "# Agent API\n",
		},
		ChangelogReleases: []site.ChangelogRelease{
			{Version: "0.2.0", Date: "2026-02-01", Items: []site.ChangelogItem{{Category: "feature", Text: "Go backend"}}},
			{Version: "0.1.0", Date: "2026-01-01", Items: []site.ChangelogItem{{Category: "fix", Text: "Initial"}}},
		},
	})

	// Onboarding docs + ETag 304 + root Accept negotiation
	llms := doHTTP(t, mux, "GET", "/llms.txt", nil, nil)
	if llms.Code != 200 || !strings.Contains(llms.Body.String(), "HeiNote llms.txt") {
		t.Fatalf("/llms.txt failed: %d", llms.Code)
	}
	etag := llms.Header().Get("ETag")
	llms304 := doHTTP(t, mux, "GET", "/llms.txt", nil, map[string]string{"If-None-Match": etag})
	if llms304.Code != 304 {
		t.Fatalf("expected 304 on matching ETag, got %d", llms304.Code)
	}
	curlRoot := doHTTP(t, mux, "GET", "/", nil, map[string]string{"Accept": "*/*"})
	if curlRoot.Code != 200 || !strings.Contains(curlRoot.Header().Get("Content-Type"), "text/markdown") {
		t.Fatalf("expected llms.txt markdown for Accept */*, got %d %q", curlRoot.Code, curlRoot.Header().Get("Content-Type"))
	}

	// Root HTML when anonymous -> serves siteHomeShare SSR with X-HeiNote-Public-Share: 1
	homeHTML := doHTTP(t, mux, "GET", "/", nil, map[string]string{"Accept": "text/html"})
	if homeHTML.Code != 200 || homeHTML.Header().Get("X-HeiNote-Public-Share") != "1" ||
		!strings.Contains(homeHTML.Body.String(), "公开站点首段摘要内容") ||
		!strings.Contains(homeHTML.Body.String(), `id="heinote-public-bootstrap"`) {
		t.Fatalf("home SSR failed: %d hdr=%q body=%s", homeHTML.Code, homeHTML.Header().Get("X-HeiNote-Public-Share"), homeHTML.Body.String())
	}

	// Root HTML when logged in -> serves clean SPA without public share SSR header
	loggedIn.Store(true)
	authedRoot := doHTTP(t, mux, "GET", "/", nil, map[string]string{"Accept": "text/html"})
	if authedRoot.Code != 200 || authedRoot.Header().Get("X-HeiNote-Public-Share") != "" {
		t.Fatalf("expected SPA for logged-in user, got %d hdr=%q", authedRoot.Code, authedRoot.Header().Get("X-HeiNote-Public-Share"))
	}
	loggedIn.Store(false)

	// /s/docs SSR + ?format=md + Accept: text/markdown
	sMD := doHTTP(t, mux, "GET", "/s/docs?format=md", nil, nil)
	if sMD.Code != 200 || !strings.Contains(sMD.Body.String(), "# 小黑文档站") {
		t.Fatalf("/s/docs?format=md failed: %d %s", sMD.Code, sMD.Body.String())
	}
	sAcceptMD := doHTTP(t, mux, "GET", "/s/docs", nil, map[string]string{"Accept": "text/markdown, text/html;q=0.5"})
	if sAcceptMD.Code != 200 || !strings.Contains(sAcceptMD.Header().Get("Content-Type"), "text/markdown") {
		t.Fatalf("/s/docs Accept markdown failed: %d %q", sAcceptMD.Code, sAcceptMD.Header().Get("Content-Type"))
	}

	// robots.txt, sitemap.xml, share-target, sw.js, manifest, assets, changelog
	robots := doHTTP(t, mux, "GET", "/robots.txt", nil, nil)
	if robots.Code != 200 || !strings.Contains(robots.Body.String(), "https://docs.example.com/sitemap.xml") {
		t.Fatalf("robots.txt failed: %d %s", robots.Code, robots.Body.String())
	}
	sitemap := doHTTP(t, mux, "GET", "/sitemap.xml", nil, nil)
	if sitemap.Code != 200 || !strings.Contains(sitemap.Body.String(), "<loc>https://docs.example.com/</loc>") {
		t.Fatalf("sitemap.xml failed: %d %s", sitemap.Code, sitemap.Body.String())
	}
	stRedir := doHTTP(t, mux, "POST", "/share-target", "title=Hello&url=https://a.test", map[string]string{
		"Content-Type": "application/x-www-form-urlencoded",
	})
	if stRedir.Code != 303 || !strings.Contains(stRedir.Header().Get("Location"), "action=share") {
		t.Fatalf("share-target failed: %d %q", stRedir.Code, stRedir.Header().Get("Location"))
	}
	if sw := doHTTP(t, mux, "GET", "/sw.js", nil, nil); sw.Code != 200 || sw.Header().Get("Service-Worker-Allowed") != "/" {
		t.Fatalf("sw.js failed: %d", sw.Code)
	}
	if mf := doHTTP(t, mux, "GET", "/manifest.webmanifest", nil, nil); mf.Code != 200 {
		t.Fatalf("manifest failed: %d", mf.Code)
	}
	if as := doHTTP(t, mux, "GET", "/assets/app.js", nil, nil); as.Code != 200 || !strings.Contains(as.Header().Get("Cache-Control"), "immutable") {
		t.Fatalf("assets failed: %d %q", as.Code, as.Header().Get("Cache-Control"))
	}
	cl := doHTTP(t, mux, "GET", "/api/changelog?from=0.1.0&to=0.2.0", nil, nil)
	if cl.Code != 200 || !strings.Contains(cl.Body.String(), "Go backend") {
		t.Fatalf("changelog failed: %d %s", cl.Code, cl.Body.String())
	}
}

func TestCLIDistributionProxyCacheAndChecksum(t *testing.T) {
	t.Parallel()
	binPayload := []byte("#!/bin/sh\necho heinote-cli-v0.2.0\n")
	sum := sha256.Sum256(binPayload)
	goodHex := hex.EncodeToString(sum[:])

	var upstreamHits atomic.Int32
	var corruptSHA atomic.Bool
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits.Add(1)
		if strings.HasSuffix(r.URL.Path, ".sha256") {
			if corruptSHA.Load() {
				_, _ = io.WriteString(w, strings.Repeat("0", 64)+"  bin\n")
				return
			}
			_, _ = io.WriteString(w, goodHex+"  heinote-v0.2.0-darwin-arm64\n")
			return
		}
		_, _ = w.Write(binPayload)
	}))
	defer upstream.Close()

	dataDir := t.TempDir()
	// Pre-create stale version dir to verify PruneOldCLICache
	staleDir := filepath.Join(dataDir, "cli-cache", "v0.1.0")
	_ = os.MkdirAll(staleDir, 0o755)
	if n := site.PruneOldCLICache(dataDir, "0.2.0"); n != 1 {
		t.Fatalf("expected PruneOldCLICache=1, got %d", n)
	}

	mux := http.NewServeMux()
	site.Register(mux, site.Deps{
		AppVersion:        "0.2.0",
		DataDir:           dataDir,
		PublicURL:         "https://cli.example.com",
		CLIReleaseBaseURL: upstream.URL,
	})

	man := doHTTP(t, mux, "GET", "/api/v1/cli/manifest", nil, nil)
	if man.Code != 200 || !strings.Contains(man.Body.String(), "darwin") {
		t.Fatalf("manifest failed: %d %s", man.Code, man.Body.String())
	}
	sh := doHTTP(t, mux, "GET", "/api/v1/cli/install.sh", nil, nil)
	if sh.Code != 200 || !strings.Contains(sh.Body.String(), "https://cli.example.com") {
		t.Fatalf("install.sh failed: %d", sh.Code)
	}
	ps := doHTTP(t, mux, "GET", "/api/v1/cli/install.ps1", nil, nil)
	if ps.Code != 200 || !strings.Contains(ps.Body.String(), "https://cli.example.com") {
		t.Fatalf("install.ps1 failed: %d", ps.Code)
	}

	// First download hits upstream (sha + bin = 2), second download served from disk cache (hits unchanged)
	dl1 := doHTTP(t, mux, "GET", "/api/v1/cli/download?os=darwin&arch=arm64", nil, nil)
	if dl1.Code != 200 || !bytes.Equal(dl1.Body.Bytes(), binPayload) || dl1.Header().Get("X-HeiNote-CLI-SHA256") != goodHex {
		t.Fatalf("first CLI download failed: %d len=%d sha=%q", dl1.Code, dl1.Body.Len(), dl1.Header().Get("X-HeiNote-CLI-SHA256"))
	}
	hitsAfterFirst := upstreamHits.Load()
	dl2 := doHTTP(t, mux, "GET", "/api/v1/cli/download?os=darwin&arch=arm64", nil, map[string]string{
		"If-None-Match": `"` + goodHex + `"`,
	})
	if dl2.Code != 304 || upstreamHits.Load() != hitsAfterFirst {
		t.Fatalf("expected cached 304 without upstream hit, got %d hits=%d->%d", dl2.Code, hitsAfterFirst, upstreamHits.Load())
	}

	// Corrupt SHA-256 on uncached platform -> 502
	corruptSHA.Store(true)
	badDL := doHTTP(t, mux, "GET", "/api/v1/cli/download?os=linux&arch=amd64", nil, nil)
	if badDL.Code != 502 {
		t.Fatalf("expected 502 on SHA-256 mismatch, got %d %s", badDL.Code, badDL.Body.String())
	}
}

func TestAndroidDistributionManifestCacheAndLocalOverride(t *testing.T) {
	t.Parallel()
	apkPayload := []byte("fake-android-apk-bytes-v0.2.0")
	sum := sha256.Sum256(apkPayload)
	goodHex := hex.EncodeToString(sum[:])

	var upstreamHits atomic.Int32
	var corruptSHA atomic.Bool
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits.Add(1)
		if strings.HasSuffix(r.URL.Path, ".sha256") {
			if corruptSHA.Load() {
				_, _ = io.WriteString(w, strings.Repeat("0", 64)+"  HeiNote-v0.2.0-android.apk\n")
				return
			}
			_, _ = io.WriteString(w, goodHex+"  HeiNote-v0.2.0-android.apk\n")
			return
		}
		_, _ = w.Write(apkPayload)
	}))
	defer upstream.Close()

	dataDir := t.TempDir()
	staleDir := filepath.Join(dataDir, "android-cache", "v0.1.0")
	_ = os.MkdirAll(staleDir, 0o755)

	mux := http.NewServeMux()
	svc := site.Register(mux, site.Deps{
		AppVersion:              "0.2.0",
		DataDir:                 dataDir,
		AndroidReleaseBaseURL:   upstream.URL,
		AndroidShellFingerprint: func() string { return "0123456789abcdef" },
	})
	if !svc.AndroidUpdateReady() {
		t.Fatal("expected AndroidUpdateReady=true")
	}
	if _, err := os.Stat(staleDir); !os.IsNotExist(err) {
		t.Fatalf("expected stale android-cache/v0.1.0 pruned on init, err=%v", err)
	}

	man := doHTTP(t, mux, "GET", "/api/android/manifest", nil, nil)
	if man.Code != 200 || !strings.Contains(man.Body.String(), `"shellFingerprint":"0123456789abcdef"`) || !strings.Contains(man.Body.String(), goodHex) {
		t.Fatalf("android manifest failed: %d %s", man.Code, man.Body.String())
	}

	dl1 := doHTTP(t, mux, "GET", "/api/android/download", nil, nil)
	if dl1.Code != 200 || !bytes.Equal(dl1.Body.Bytes(), apkPayload) || dl1.Header().Get("X-HeiNote-Android-SHA256") != goodHex {
		t.Fatalf("first android download failed: %d len=%d sha=%q", dl1.Code, dl1.Body.Len(), dl1.Header().Get("X-HeiNote-Android-SHA256"))
	}
	hitsAfterFirst := upstreamHits.Load()
	dl2 := doHTTP(t, mux, "GET", "/api/android/download", nil, map[string]string{
		"If-None-Match": `"` + goodHex + `"`,
	})
	if dl2.Code != 304 || upstreamHits.Load() != hitsAfterFirst {
		t.Fatalf("expected cached 304 without upstream hit, got %d hits=%d->%d", dl2.Code, hitsAfterFirst, upstreamHits.Load())
	}

	// Corrupt SHA-256 on uncached instance -> 502, evicts bad .sha256 cache, recovers once upstream fixes it
	corruptSHA.Store(true)
	badDir := t.TempDir()
	badMux := http.NewServeMux()
	site.Register(badMux, site.Deps{
		AppVersion:            "0.2.0",
		DataDir:               badDir,
		AndroidReleaseBaseURL: upstream.URL,
	})
	badDL := doHTTP(t, badMux, "GET", "/api/android/download", nil, nil)
	if badDL.Code != 502 {
		t.Fatalf("expected 502 on SHA-256 mismatch, got %d %s", badDL.Code, badDL.Body.String())
	}
	if _, err := os.Stat(filepath.Join(badDir, "android-cache", "v0.2.0", "HeiNote-v0.2.0-android.apk")); !os.IsNotExist(err) {
		t.Fatalf("corrupted APK should not be cached, err=%v", err)
	}
	if _, err := os.Stat(filepath.Join(badDir, "android-cache", "v0.2.0", "HeiNote-v0.2.0-android.apk.sha256")); !os.IsNotExist(err) {
		t.Fatalf("stale .sha256 cache should be evicted after mismatch, err=%v", err)
	}
	corruptSHA.Store(false)
	recoveredDL := doHTTP(t, badMux, "GET", "/api/android/download", nil, nil)
	if recoveredDL.Code != 200 || !bytes.Equal(recoveredDL.Body.Bytes(), apkPayload) {
		t.Fatalf("expected recovery after upstream SHA fix, got %d %s", recoveredDL.Code, recoveredDL.Body.String())
	}

	// Desktop short slug ("owner/repo") & git URL normalization work for both Android and CLI bases
	for _, rawRepo := range []string{
		"liu-zhengdong/heinote",
		"github.com/liu-zhengdong/heinote",
		"https://github.com/liu-zhengdong/heinote.git",
		"git@github.com:liu-zhengdong/heinote.git",
	} {
		androidBases := site.ResolveAndroidUpstreamBases("", rawRepo, "v0.2.0")
		if len(androidBases) != 1 || androidBases[0] != "https://github.com/liu-zhengdong/heinote/releases/download/v0.2.0" {
			t.Fatalf("unexpected Android upstream bases for %q: %v", rawRepo, androidBases)
		}
		cliBases := site.ResolveCLIUpstreamBases("", rawRepo, "v0.2.0")
		if len(cliBases) != 2 || cliBases[0] != "https://github.com/liu-zhengdong/heinote/releases/download/cli-assets" {
			t.Fatalf("unexpected CLI upstream bases for %q: %v", rawRepo, cliBases)
		}
	}

	// Local directory override works offline without .sha256 sidecar
	localDir := t.TempDir()
	localBytes := []byte("offline-local-apk-payload")
	localSum := sha256.Sum256(localBytes)
	localHex := hex.EncodeToString(localSum[:])
	if err := os.WriteFile(filepath.Join(localDir, "HeiNote-v0.3.0-android.apk"), localBytes, 0o644); err != nil {
		t.Fatal(err)
	}
	localMux := http.NewServeMux()
	site.Register(localMux, site.Deps{
		AppVersion:      "0.3.0",
		DataDir:         t.TempDir(),
		AndroidLocalDir: localDir,
	})
	localMan := doHTTP(t, localMux, "GET", "/api/android/manifest", nil, nil)
	if localMan.Code != 200 || !strings.Contains(localMan.Body.String(), localHex) {
		t.Fatalf("local manifest failed: %d %s", localMan.Code, localMan.Body.String())
	}
	localDL := doHTTP(t, localMux, "GET", "/api/android/download", nil, nil)
	if localDL.Code != 200 || !bytes.Equal(localDL.Body.Bytes(), localBytes) {
		t.Fatalf("local download failed: %d len=%d", localDL.Code, localDL.Body.Len())
	}
}

func TestUpdatesCheckUploadAndReconcile(t *testing.T) {
	t.Parallel()
	st := openTestStore(t)
	admin := seedAdminUser(t, st)

	ghStub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		httpx.WriteJSON(w, 200, map[string]any{
			"tag_name": "v0.3.0",
			"name":     "v0.3.0",
			"body":     "Release notes",
			"assets": []map[string]any{{
				"name":                 "heinote-runtime-v0.3.0.tar.gz",
				"browser_download_url": "https://example.test/runtime.tar.gz",
				"digest":               "sha256:" + strings.Repeat("a", 64),
			}},
		})
	}))
	defer ghStub.Close()

	var spawnedTag, spawnedArchive string
	mux := http.NewServeMux()
	cfg := &site.UpdateConfig{
		Repository: "https://github.com/org/heinote.git",
		Version:    "0.2.0",
		DataDir:    st.DataDir,
		APIBase:    ghStub.URL,
		SpawnRunner: func(_ site.UpdateConfig, u site.UpdateState, archive string) (int, error) {
			spawnedTag = u.Version
			spawnedArchive = archive
			return 4242, nil
		},
	}
	site.Register(mux, site.Deps{
		Store:        st,
		AppVersion:   "0.2.0",
		DataDir:      st.DataDir,
		Admin:        func(*http.Request) (store.Actor, error) { return store.Actor{User: admin}, nil },
		UpdateConfig: cfg,
	})

	chk := doHTTP(t, mux, "GET", "/api/admin/update-check", nil, nil)
	if chk.Code != 200 || !strings.Contains(chk.Body.String(), `"newer":true`) {
		t.Fatalf("update-check failed: %d %s", chk.Code, chk.Body.String())
	}

	// Bad SHA-256 rejected
	payload := []byte("fake-tar-gz-archive-bytes")
	sum := sha256.Sum256(payload)
	goodSha := hex.EncodeToString(sum[:])
	badUp := doHTTP(t, mux, "POST", "/api/admin/update-upload", payload, map[string]string{
		"X-HeiNote-Update-Tag":    "v0.3.0",
		"X-HeiNote-Update-Sha256": strings.Repeat("b", 64),
	})
	if badUp.Code != 400 {
		t.Fatalf("expected 400 on bad upload SHA, got %d", badUp.Code)
	}

	// Valid upload -> 202 + backup + spawns runner
	okUp := doHTTP(t, mux, "POST", "/api/admin/update-upload", payload, map[string]string{
		"X-HeiNote-Update-Tag":    "v0.3.0",
		"X-HeiNote-Update-Sha256": goodSha,
	})
	if okUp.Code != 202 || spawnedTag != "v0.3.0" || spawnedArchive == "" {
		t.Fatalf("update-upload failed: %d tag=%q archive=%q body=%s", okUp.Code, spawnedTag, spawnedArchive, okUp.Body.String())
	}
	if _, err := os.Stat(spawnedArchive); err != nil {
		t.Fatalf("uploaded archive missing: %v", err)
	}

	// Reconcile container restart hand-off
	_ = site.WriteUpdateState(st.DataDir, site.UpdateState{Status: "running", Step: "restart", Version: "v0.3.0"})
	reconciled := site.ReconcileUpdateOnBoot(site.UpdateConfig{DataDir: st.DataDir, Version: "0.3.0"})
	if reconciled.Status != "applied" {
		t.Fatalf("expected reconciled applied, got %+v", reconciled)
	}
}

type mockExportRunner struct {
	savePath  string
	cancelled bool
	revealed  string
}

func (m *mockExportRunner) PickSavePath(_ context.Context, _ string, _ string) (site.DesktopSaveDialogResult, error) {
	if m.cancelled {
		return site.DesktopSaveDialogResult{Cancelled: true}, nil
	}
	return site.DesktopSaveDialogResult{Cancelled: false, Path: m.savePath}, nil
}

func (m *mockExportRunner) RevealPath(_ context.Context, filePath string) error {
	m.revealed = filePath
	return nil
}

func TestDesktopAuthExportAndControlBridges(t *testing.T) {
	t.Parallel()
	st := openTestStore(t)
	secret := "desktop-test-secret-0123456789abcdef"

	// Stub desktop HTTP control server (update + storage + local files)
	var saveConflict atomic.Bool
	ctrlSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Desktop-Secret") != secret {
			w.WriteHeader(403)
			return
		}
		switch r.URL.Path {
		case "/desktop/update/status":
			httpx.WriteJSON(w, 200, site.DesktopUpdateStatus{
				Managed: true, CurrentVersion: "0.2.0", LauncherVersion: "0.2.0",
				State: "ready", Available: true, LatestVersion: "0.3.0", Staged: true,
			})
		case "/desktop/update/changelog":
			httpx.WriteJSON(w, 200, map[string]any{"releases": []site.ChangelogRelease{
				{Version: "0.3.0", Date: "2026-03-01", Items: []site.ChangelogItem{{Category: "feature", Text: "Staged Go Engine"}}},
			}})
		case "/desktop/update/check":
			httpx.WriteJSON(w, 200, site.DesktopUpdateStatus{Managed: true, State: "checking"})
		case "/desktop/update/apply":
			httpx.WriteJSON(w, 409, site.DesktopUpdateStatus{Managed: true, State: "applying"})
		case "/desktop/storage/status":
			httpx.WriteJSON(w, 200, site.DesktopStorageStatus{Managed: true, Supported: true, CurrentDir: st.DataDir, State: "idle"})
		case "/desktop/storage/inspect":
			httpx.WriteJSON(w, 200, site.DesktopStorageInspectResult{Valid: true, ResolvedDir: "/tmp/new-data"})
		case "/desktop/storage/pick":
			httpx.WriteJSON(w, 200, site.DesktopStoragePickResult{Cancelled: false, Path: "/tmp/picked"})
		case "/desktop/storage/open":
			httpx.WriteJSON(w, 200, map[string]any{"ok": true})
		case "/desktop/storage/migrate":
			httpx.WriteJSON(w, 202, site.DesktopStorageStatus{Managed: true, Supported: true, State: "migrating", TargetDir: "/tmp/new-data"})
		case "/desktop/local-files":
			httpx.WriteJSON(w, 200, map[string]any{"files": []site.LocalFileSummary{
				{ID: "lf_aabbccdd", Name: "note.md", Path: "/tmp/note.md", Exists: true},
			}})
		case "/desktop/local-files/pick":
			httpx.WriteJSON(w, 200, site.LocalFilePickResult{Cancelled: false, Files: []site.LocalFileSummary{{ID: "lf_aabbccdd", Name: "note.md"}}})
		case "/desktop/local-files/read":
			httpx.WriteJSON(w, 200, site.LocalFileDocument{
				LocalFileSummary: site.LocalFileSummary{ID: "lf_aabbccdd", Name: "note.md", Exists: true},
				Content:          "# Hello\n", Hash: "h1",
			})
		case "/desktop/local-files/save":
			if saveConflict.Load() {
				httpx.WriteJSON(w, 409, map[string]any{
					"error": "外部已修改",
					"disk":  site.LocalFileDocument{LocalFileSummary: site.LocalFileSummary{ID: "lf_aabbccdd"}, Content: "disk", Hash: "h2"},
				})
				return
			}
			httpx.WriteJSON(w, 200, site.LocalFileDocument{LocalFileSummary: site.LocalFileSummary{ID: "lf_aabbccdd"}, Content: "# Saved", Hash: "h2"})
		case "/desktop/local-files/close":
			httpx.WriteJSON(w, 200, map[string]any{"ok": true, "closed": true})
		case "/desktop/local-files/reveal":
			httpx.WriteJSON(w, 200, map[string]any{"ok": true})
		case "/desktop/local-files/asset":
			w.Header().Set("Content-Type", "image/png")
			_, _ = w.Write([]byte("PNGDATA"))
		case "/desktop/local-files/import-payload":
			httpx.WriteJSON(w, 200, site.DesktopMarkdownImportInput{
				FileName: "local.md",
				Markdown: "# Local\n\nBody text",
			})
		default:
			w.WriteHeader(404)
		}
	}))
	defer ctrlSrv.Close()

	var currentSession *store.User
	var navPath string
	var importRunning atomic.Bool
	exportRunner := &mockExportRunner{savePath: filepath.Join(t.TempDir(), "out.txt")}

	mux := http.NewServeMux()
	svc := site.Register(mux, site.Deps{
		Store:                st,
		AppVersion:           "0.2.0",
		DataDir:              st.DataDir,
		DesktopSecret:        secret,
		DesktopControlURL:    ctrlSrv.URL,
		DesktopExportEnabled: true,
		DesktopExportRunner:  exportRunner,
		ImportActive:         func() bool { return importRunning.Load() },
		SessionUser:          func(*http.Request) *store.User { return currentSession },
		Admin: func(*http.Request) (store.Actor, error) {
			if currentSession == nil {
				return store.Actor{}, httpx.Fail(401, "unauthorized", "unauthorized")
			}
			return store.Actor{User: *currentSession}, nil
		},
		EstablishSession: func(_ http.ResponseWriter, _ *http.Request, userID, _ string) {
			u, _ := st.UserByID(userID)
			currentSession = u
		},
		NavigateLocalClients: func(_ string, p string) int {
			navPath = p
			return 1
		},
		WriteAccountExport: func(w io.Writer, _ store.Actor, _ string) error {
			_, err := io.WriteString(w, "PK-ZIP-CONTENT")
			return err
		},
		Now: time.Now,
	})

	// 1. Desktop Auth: ticket -> enter -> setup passwordless admin -> navigate -> import-markdown
	badSec := doHTTP(t, mux, "POST", "/api/auth/desktop/ticket", nil, map[string]string{"X-Desktop-Secret": "wrong"})
	if badSec.Code != 403 {
		t.Fatalf("expected 403 bad secret, got %d", badSec.Code)
	}
	tkRec := doHTTP(t, mux, "POST", "/api/auth/desktop/ticket", map[string]any{"next": "/?page=p1"}, map[string]string{
		"X-Desktop-Secret": secret,
	})
	if tkRec.Code != 201 {
		t.Fatalf("mint ticket failed: %d %s", tkRec.Code, tkRec.Body.String())
	}
	var tkResp struct {
		Ticket string `json:"ticket"`
	}
	_ = json.Unmarshal(tkRec.Body.Bytes(), &tkResp)

	enterRec := doHTTP(t, mux, "GET", "/api/auth/desktop/enter?ticket="+tkResp.Ticket, nil, nil)
	if enterRec.Code != 302 {
		t.Fatalf("enter failed: %d", enterRec.Code)
	}
	var setupCookie *http.Cookie
	for _, ck := range enterRec.Result().Cookies() {
		if ck.Name == "notes_desktop_setup" {
			setupCookie = ck
		}
	}
	if setupCookie == nil {
		t.Fatalf("expected setup cookie for first run")
	}

	setupRec := doHTTP(t, mux, "POST", "/api/auth/desktop/setup", map[string]any{"displayName": "无限"}, nil, setupCookie)
	if setupRec.Code != 201 || currentSession == nil || svc.DesktopAuth.OwnerUserID() != currentSession.ID {
		t.Fatalf("desktop setup failed: %d %s", setupRec.Code, setupRec.Body.String())
	}
	if site.DeriveDesktopHandle("无限") != "owner" || site.DeriveDesktopHandle("Alice Chen") != "alice-chen" {
		t.Fatalf("DeriveDesktopHandle mismatch")
	}

	navRec := doHTTP(t, mux, "POST", "/api/auth/desktop/navigate", map[string]any{"path": "/?page=abc"}, map[string]string{
		"X-Desktop-Secret": secret,
	})
	if navRec.Code != 200 || navPath != "/?page=abc" {
		t.Fatalf("navigate failed: %d navPath=%q", navRec.Code, navPath)
	}

	// Import markdown with wiki image embed + base64 PNG
	pngB64 := base64.StdEncoding.EncodeToString([]byte("\x89PNG\r\n\x1a\nfake"))
	impRec := doHTTP(t, mux, "POST", "/api/auth/desktop/import-markdown", site.DesktopMarkdownImportInput{
		FileName: "会议纪要.md",
		Markdown: "# 会议纪要\n\n第一行\n\n![[diagram.png]]",
		Attachments: []site.DesktopMarkdownAttachment{{
			Ref: "diagram.png", Name: "diagram.png", Type: "image/png", DataBase64: pngB64,
		}},
	}, map[string]string{"X-Desktop-Secret": secret})
	if impRec.Code != 201 || !strings.Contains(impRec.Body.String(), "会议纪要") {
		t.Fatalf("import-markdown failed: %d %s", impRec.Code, impRec.Body.String())
	}

	// 2. Desktop Update & Storage bridges (including changelog merge & import busy 409)
	clRec := doHTTP(t, mux, "GET", "/api/changelog?to=0.3.0", nil, nil)
	if clRec.Code != 200 || !strings.Contains(clRec.Body.String(), "Staged Go Engine") {
		t.Fatalf("changelog did not merge staged desktop release: %d %s", clRec.Code, clRec.Body.String())
	}
	if r := doHTTP(t, mux, "GET", "/api/admin/desktop-update/status", nil, nil); r.Code != 200 || !strings.Contains(r.Body.String(), "0.3.0") {
		t.Fatalf("desktop update status failed: %d %s", r.Code, r.Body.String())
	}
	if r := doHTTP(t, mux, "POST", "/api/admin/desktop-update/apply", nil, nil); r.Code != 409 {
		t.Fatalf("expected 409 conflict on apply, got %d", r.Code)
	}
	if r := doHTTP(t, mux, "GET", "/api/admin/desktop-storage/status", nil, nil); r.Code != 200 {
		t.Fatalf("storage status failed: %d", r.Code)
	}
	importRunning.Store(true)
	if r := doHTTP(t, mux, "POST", "/api/admin/desktop-storage/migrate", map[string]any{"targetDir": "/tmp/x"}, nil); r.Code != 409 {
		t.Fatalf("expected 409 import_running, got %d", r.Code)
	}
	importRunning.Store(false)
	if r := doHTTP(t, mux, "POST", "/api/admin/desktop-storage/migrate", map[string]any{"targetDir": "/tmp/x"}, nil); r.Code != 202 {
		t.Fatalf("storage migrate expected 202, got %d %s", r.Code, r.Body.String())
	}

	// 3. Local files routes (list, pick, read, save 200 + 409 conflict, asset, reveal, import, close)
	if r := doHTTP(t, mux, "GET", "/api/desktop/local-files", nil, nil); r.Code != 200 || !strings.Contains(r.Body.String(), "lf_aabbccdd") {
		t.Fatalf("local-files list failed: %d %s", r.Code, r.Body.String())
	}
	if r := doHTTP(t, mux, "GET", "/api/desktop/local-files/lf_aabbccdd", nil, nil); r.Code != 200 {
		t.Fatalf("local-files read failed: %d", r.Code)
	}
	saveConflict.Store(true)
	if r := doHTTP(t, mux, "PUT", "/api/desktop/local-files/lf_aabbccdd", map[string]any{"content": "x", "expectedHash": "h1"}, nil); r.Code != 409 || !strings.Contains(r.Body.String(), `"conflict":true`) {
		t.Fatalf("local-files conflict failed: %d %s", r.Code, r.Body.String())
	}
	saveConflict.Store(false)
	if r := doHTTP(t, mux, "PUT", "/api/desktop/local-files/lf_aabbccdd", map[string]any{"content": "# Saved", "expectedHash": "h1"}, nil); r.Code != 200 {
		t.Fatalf("local-files save failed: %d", r.Code)
	}
	if r := doHTTP(t, mux, "GET", "/api/desktop/local-files/lf_aabbccdd/asset?ref=a.png", nil, nil); r.Code != 200 || r.Body.String() != "PNGDATA" {
		t.Fatalf("local-files asset failed: %d", r.Code)
	}
	if r := doHTTP(t, mux, "POST", "/api/desktop/local-files/lf_aabbccdd/import", map[string]any{}, nil); r.Code != 201 {
		t.Fatalf("local-files import failed: %d %s", r.Code, r.Body.String())
	}
	if r := doHTTP(t, mux, "DELETE", "/api/desktop/local-files/lf_aabbccdd", nil, nil); r.Code != 200 {
		t.Fatalf("local-files close failed: %d", r.Code)
	}

	// 4. Desktop Export: filename sanitization, dialog scripts, atomic save + reveal + forwarded header rejection
	if site.SanitizeExportFileName("../../CON.txt", "fb") != "_CON.txt" {
		t.Fatalf("SanitizeExportFileName failed: %q", site.SanitizeExportFileName("../../CON.txt", "fb"))
	}
	if !strings.Contains(site.BuildMacSaveDialogScript("a.md", "/tmp"), `as alias`) || !site.IsMacDialogCancelled("User canceled. (-128)") {
		t.Fatalf("mac save dialog helper mismatch")
	}
	winScript, winEnv := site.BuildWindowsSaveDialogSpec("notes.zip", `C:\Tmp`)
	if !strings.Contains(winScript, "SaveFileDialog") || winEnv["HEINOTE_EXPORT_EXT"] != "zip" {
		t.Fatalf("windows save dialog helper mismatch")
	}
	// Proxy header must be rejected with 403
	fwdRec := doHTTP(t, mux, "POST", "/api/admin/desktop-export/save?name=test.txt", []byte("hello"), map[string]string{
		"X-Forwarded-For": "1.2.3.4",
	})
	if fwdRec.Code != 403 {
		t.Fatalf("expected 403 with X-Forwarded-For, got %d", fwdRec.Code)
	}
	saveRec := doHTTP(t, mux, "POST", "/api/admin/desktop-export/save?name=test.txt", []byte("hello-export"), nil)
	if saveRec.Code != 200 {
		t.Fatalf("desktop-export save failed: %d %s", saveRec.Code, saveRec.Body.String())
	}
	var saved site.DesktopExportSaved
	_ = json.Unmarshal(saveRec.Body.Bytes(), &saved)
	diskBytes, err := os.ReadFile(saved.Path)
	if err != nil || string(diskBytes) != "hello-export" || saved.RevealToken == "" {
		t.Fatalf("exported file mismatch: err=%v content=%q", err, string(diskBytes))
	}
	revRec := doHTTP(t, mux, "POST", "/api/admin/desktop-export/reveal", map[string]any{"token": saved.RevealToken}, nil)
	if revRec.Code != 200 || exportRunner.revealed != saved.Path {
		t.Fatalf("reveal failed: %d revealed=%q", revRec.Code, exportRunner.revealed)
	}
	// Unallowed path must be rejected with 403
	badRev := doHTTP(t, mux, "POST", "/api/admin/desktop-export/reveal", map[string]any{"path": "/etc/passwd"}, nil)
	if badRev.Code != 403 {
		t.Fatalf("expected 403 for unallowed reveal path, got %d", badRev.Code)
	}
	// Account export
	exportRunner.savePath = filepath.Join(t.TempDir(), "acct.zip")
	accRec := doHTTP(t, mux, "POST", "/api/admin/desktop-export/account", map[string]any{}, nil)
	if accRec.Code != 200 {
		t.Fatalf("account export failed: %d %s", accRec.Code, accRec.Body.String())
	}
	accBytes, _ := os.ReadFile(exportRunner.savePath)
	if string(accBytes) != "PK-ZIP-CONTENT" {
		t.Fatalf("account export bytes mismatch: %q", string(accBytes))
	}
}
