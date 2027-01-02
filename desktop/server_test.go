package main

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/cookiejar"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
	"github.com/liu-zhengdong/heinote/backend"
)

type desktopFixture struct {
	t      *testing.T
	app    *DesktopApp
	base   string
	client *http.Client
}

func writeTestWebBundle(t *testing.T, dir, name, version, minVersion string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Join(dir, "dist"), 0755); err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(DesktopAppManifest{Name: name, Version: version, MinLauncherVersion: minVersion})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "desktop-app-manifest.json"), raw, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "dist", "index.html"), []byte("<html>"+version+"</html>"), 0600); err != nil {
		t.Fatal(err)
	}
}

func newDesktopFixture(t *testing.T, ip string) *desktopFixture {
	return newDesktopFixtureWithConfig(t, func(cfg *Config) {
		if ip != "" {
			cfg.Host = DefaultHost
			cfg.PreferredIP = ip
		}
	})
}

func newDesktopFixtureWithConfig(t *testing.T, mutate func(*Config)) *desktopFixture {
	t.Helper()
	cfg := DefaultConfig()
	cfg.Host = "127.0.0.1"
	cfg.Port = 49360
	if mutate != nil {
		mutate(&cfg)
	}
	base := t.TempDir()
	if err := SaveConfig(base, cfg); err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	writeTestWebBundle(t, dir, webBundleName, Version, "0.0.0")
	t.Setenv("HEINOTE_APP_DIR", dir)
	bundled, err := resolveAppDir()
	if err != nil || bundled != dir {
		t.Fatalf("app dir %s: %v", bundled, err)
	}
	app := &DesktopApp{baseDir: base, cfg: cfg, stopCh: make(chan struct{})}
	app.initServer(bundled)
	t.Cleanup(app.onExit)
	port, err := app.server.Start(cfg)
	if err != nil {
		t.Fatal(err)
	}
	urls := ResolveActiveURLs(cfg, port, DetectLANAddresses())
	wantLocal := FormatHTTPOrigin("127.0.0.1", port)
	if urls.OpenURL != wantLocal {
		t.Fatalf("desktop OpenURL = %s, want %s", urls.OpenURL, wantLocal)
	}
	if cfg.PreferredIP != "" && cfg.PublicURL == "" && urls.ShareURL != FormatHTTPOrigin(cfg.PreferredIP, port) {
		t.Fatalf("pinned ShareURL = %s", urls.ShareURL)
	}
	jar, err := cookiejar.New(nil)
	if err != nil {
		t.Fatal(err)
	}
	client := &http.Client{Transport: &http.Transport{}, Jar: jar, Timeout: 10 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	t.Cleanup(client.CloseIdleConnections)
	f := &desktopFixture{t, app, urls.OpenURL, client}
	if got := f.call("GET", "/api/health", nil, 200); got["status"] != "ok" {
		t.Fatal(got)
	}
	if got := f.call("GET", "/api/session", nil, 200); got["desktopMode"] != true || got["user"] != nil {
		t.Fatal(got)
	}
	f.call("POST", "/api/auth/desktop/setup", map[string]string{"displayName": "桌面验收"}, 403)
	f.enter("")
	f.call("POST", "/api/auth/desktop/setup", map[string]string{"displayName": "桌面验收"}, 201)
	f.checkUser()
	return f
}

func (f *desktopFixture) call(method, path string, input any, status int) map[string]any {
	f.t.Helper()
	var body bytes.Buffer
	if input != nil {
		if err := json.NewEncoder(&body).Encode(input); err != nil {
			f.t.Fatal(err)
		}
	}
	req, err := http.NewRequest(method, f.base+path, &body)
	if err != nil {
		f.t.Fatal(err)
	}
	req.Header.Set("Origin", f.base)
	if input != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := f.client.Do(req)
	if err != nil {
		f.t.Fatal(err)
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(resp.Body)
	if err != nil || resp.StatusCode != status {
		f.t.Fatalf("%s %s got %d want %d: %s %v", method, path, resp.StatusCode, status, data, err)
	}
	var out map[string]any
	if len(data) > 0 {
		if err := json.Unmarshal(data, &out); err != nil {
			f.t.Fatalf("%s %q: %v", path, data, err)
		}
	}
	return out
}

func (f *desktopFixture) enter(next string) {
	f.t.Helper()
	ticket, err := f.app.server.MintLaunchTicketFor(next)
	if err != nil || ticket == "" {
		f.t.Fatalf("mint: %v", err)
	}
	for attempt := 0; attempt < 2; attempt++ {
		resp, err := f.client.Get(BuildDesktopEnterURL(f.base, ticket))
		if err != nil {
			f.t.Fatal(err)
		}
		resp.Body.Close()
		want := "/"
		if attempt == 0 && next != "" {
			want = next
		}
		if resp.StatusCode != 302 || resp.Header.Get("Location") != want || (attempt == 1 && len(resp.Cookies()) != 0) {
			f.t.Fatalf("entry attempt %d: %d redirect=%q, cookies=%d", attempt, resp.StatusCode, resp.Header.Get("Location"), len(resp.Cookies()))
		}
	}
}

func (f *desktopFixture) checkUser() {
	f.t.Helper()
	user, _ := f.call("GET", "/api/session", nil, 200)["user"].(map[string]any)
	if user["displayName"] != "桌面验收" {
		f.t.Fatalf("desktop user: %v", user)
	}
}

func TestDesktopEmbedded(t *testing.T) {
	// serial: newDesktopFixtureWithConfig sets HEINOTE_APP_DIR via t.Setenv
	f := newDesktopFixture(t, os.Getenv("HEINOTE_DESKTOP_TEST_IP"))
	f.client.Jar, _ = cookiejar.New(nil)
	f.call("GET", "/api/desktop/local-files/missing", nil, 403)
	f.enter("/?page=launch")
	f.checkUser()
	if f.app.cfg.PreferredIP != "" {
		_, port, _ := f.app.server.Status()
		wantShare := FormatHTTPOrigin(f.app.cfg.PreferredIP, port)
		if got := f.call("GET", "/api/session", nil, 200)["shareOrigin"]; got != wantShare {
			t.Fatalf("pinned shareOrigin = %v, want %s", got, wantShare)
		}
	}
	status := f.call("GET", "/api/admin/desktop-storage/status", nil, 200)
	if status["currentDir"] != dataDirPath(f.app.baseDir) || status["managed"] != true || status["state"] != "idle" {
		t.Fatal(status)
	}
	update := f.call("GET", "/api/admin/desktop-update/status", nil, 200)
	if update["managed"] != true || update["launcherVersion"] != normalizeVersion(Version) {
		t.Fatal(update)
	}
	t.Logf("%s health=ok desktopMode=true ticket=single-use session=owner storage=%v update=%v", f.base, status["state"], update["state"])
	if os.Getenv("HEINOTE_DESKTOP_TEST_OPEN") == "1" {
		f.call("POST", "/api/admin/desktop-storage/open", nil, 200)
		t.Logf("opened isolated data dir %s", status["currentDir"])
	}
	f.navigate()
	file := filepath.Join(t.TempDir(), "中文.md")
	if err := os.WriteFile(file, []byte("# hello"), 0600); err != nil {
		t.Fatal(err)
	}
	id := f.app.localFiles.Register([]string{file})[0].ID
	path := "/api/desktop/local-files/" + id
	doc := f.call("GET", path, nil, 200)
	save := map[string]any{"expectedHash": doc["hash"], "content": "# 修改"}
	if doc["content"] != "# hello" || f.call("PUT", path, save, 200)["content"] != "# 修改" {
		t.Fatal(doc)
	}
	if got := f.call("PUT", path, save, 409); got["conflict"] != true || got["disk"] == nil {
		t.Fatal(got)
	}
	if got := f.call("POST", path+"/import", map[string]string{"markdown": "# 覆盖内容"}, 201); got["pageId"] == nil {
		t.Fatal(got)
	}
	f.call("DELETE", path, nil, 200)
	f.call("GET", path, nil, 404)
	if raw, err := os.ReadFile(file); err != nil || string(raw) != "# 修改" {
		t.Fatalf("local file: %s %v", raw, err)
	}
	if err := f.app.server.Stop(); err != nil {
		t.Fatal(err)
	}
	if _, err := f.app.server.MintLaunchTicketFor(""); err == nil {
		t.Fatal("ticket after shutdown")
	}
}

func TestDesktopLoopbackOriginWithPinnedShareAndHTTPSPublicURL(t *testing.T) {
	// serial: newDesktopFixtureWithConfig sets HEINOTE_APP_DIR via t.Setenv
	cases := []struct {
		name      string
		mutate    func(*Config)
		wantShare func(port int) string
	}{
		{
			name: "pinned preferred IP",
			mutate: func(cfg *Config) {
				cfg.PreferredIP = "192.168.50.12"
			},
			wantShare: func(port int) string { return FormatHTTPOrigin("192.168.50.12", port) },
		},
		{
			name: "explicit https publicUrl",
			mutate: func(cfg *Config) {
				cfg.PublicURL = "https://notes.team.internal"
			},
			wantShare: func(int) string { return "https://notes.team.internal" },
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f := newDesktopFixtureWithConfig(t, tc.mutate)
			_, port, _ := f.app.server.Status()
			session := f.call("GET", "/api/session", nil, 200)
			if session["shareOrigin"] != tc.wantShare(port) {
				t.Fatalf("shareOrigin = %v, want %s", session["shareOrigin"], tc.wantShare(port))
			}

			// Direct loopback entry must keep non-Secure cookies and omit HSTS even with HTTPS PublicURL.
			ticket, err := f.app.server.MintLaunchTicketFor("")
			if err != nil || ticket == "" {
				t.Fatalf("mint: %v", err)
			}
			enterResp, err := f.client.Get(BuildDesktopEnterURL(f.base, ticket))
			if err != nil {
				t.Fatal(err)
			}
			enterResp.Body.Close()
			if enterResp.Header.Get("Strict-Transport-Security") != "" {
				t.Fatalf("unexpected HSTS on loopback HTTP: %q", enterResp.Header.Get("Strict-Transport-Security"))
			}
			for _, c := range enterResp.Cookies() {
				if c.Name == "notes_session" && c.Secure {
					t.Fatalf("notes_session cookie must not be Secure on desktop loopback HTTP")
				}
			}

			// Same-origin loopback mutation & WS succeed; foreign cross-site Origin is still 403.
			f.call("PATCH", "/api/account/profile", map[string]string{"displayName": "本机更新"}, 200)
			f.navigate()

			evilReq, err := http.NewRequest("PATCH", f.base+"/api/account/profile", strings.NewReader(`{"displayName":"evil"}`))
			if err != nil {
				t.Fatal(err)
			}
			evilReq.Header.Set("Content-Type", "application/json")
			evilReq.Header.Set("Origin", "https://evil.example")
			evilResp, err := f.client.Do(evilReq)
			if err != nil {
				t.Fatal(err)
			}
			evilResp.Body.Close()
			if evilResp.StatusCode != 403 {
				t.Fatalf("cross-site origin got %d, want 403", evilResp.StatusCode)
			}
		})
	}
}

func (f *desktopFixture) navigate() {
	t := f.t
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 4*time.Second)
	defer cancel()
	conn, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(f.base, "http")+"/api/collaboration", &websocket.DialOptions{
		HTTPClient: f.client, HTTPHeader: http.Header{"Origin": {f.base}},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer conn.CloseNow()
	var frame struct {
		Type, Path  string
		ShareOrigin *string `json:"shareOrigin"`
	}
	if err := wsjson.Read(ctx, conn, &frame); err != nil || frame.Type != "server_version" {
		t.Fatalf("initial frame: %v %v", frame, err)
	}
	if f.app.cfg.PublicURL != "" && (frame.ShareOrigin == nil || *frame.ShareOrigin != strings.TrimRight(f.app.cfg.PublicURL, "/")) {
		t.Fatalf("ws server_version shareOrigin = %v, want %s", frame.ShareOrigin, f.app.cfg.PublicURL)
	} else if f.app.cfg.PublicURL == "" && f.app.cfg.PreferredIP != "" {
		_, port, _ := f.app.server.Status()
		want := FormatHTTPOrigin(f.app.cfg.PreferredIP, port)
		if frame.ShareOrigin == nil || *frame.ShareOrigin != want {
			t.Fatalf("ws server_version shareOrigin = %v, want %s", frame.ShareOrigin, want)
		}
	}
	const path = "/?page=second"
	if n, err := f.app.server.NavigateExistingWindow(path); err != nil || n != 1 {
		t.Fatalf("navigate n=%d err=%v", n, err)
	}
	for frame.Type != "desktop_navigate" {
		if err := wsjson.Read(ctx, conn, &frame); err != nil {
			t.Fatal(err)
		}
	}
	if frame.Path != path {
		t.Fatal(frame)
	}
}

func TestDesktopStorageMigration(t *testing.T) {
	// serial: newDesktopFixtureWithConfig sets HEINOTE_APP_DIR via t.Setenv
	f := newDesktopFixture(t, "")
	origin := dataDirPath(f.app.baseDir)
	target := filepath.Join(t.TempDir(), "HeiNoteData")
	att := filepath.Join("attachments", "photo.bin")
	if err := os.MkdirAll(filepath.Join(origin, "attachments"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(origin, att), []byte("attachment"), 0600); err != nil {
		t.Fatal(err)
	}
	const migrate = "/api/admin/desktop-storage/migrate"
	f.call("POST", migrate, map[string]string{"targetDir": origin}, 400)
	for _, to := range []string{target, origin} {
		from := f.app.currentDataDir()
		f.call("POST", migrate, map[string]string{"targetDir": to}, 202)
		st := waitForMigrationDone(t, f.app)
		if st.State != "idle" || !samePath(st.CurrentDir, to) || st.IsCustom == samePath(to, origin) {
			t.Fatal(st)
		}
		saved, err := LoadConfig(f.app.baseDir)
		if err != nil || !samePath(ResolveDataDir(f.app.baseDir, saved), to) {
			t.Fatalf("config: %v %v", saved, err)
		}
		if _, err := os.Stat(from); !os.IsNotExist(err) {
			t.Fatalf("old directory: %v", err)
		}
		if b, err := os.ReadFile(filepath.Join(to, att)); err != nil || string(b) != "attachment" {
			t.Fatalf("attachment: %q %v", b, err)
		}
		f.checkUser()
	}
	// Fail only the target open. Rollback must reopen the original SQLite database.
	f.app.server.open = func(cfg backend.Config) (*backend.Server, error) {
		if samePath(cfg.DataDir, target) {
			return nil, errors.New("target unavailable")
		}
		return backend.Start(cfg)
	}
	f.call("POST", migrate, map[string]string{"targetDir": target}, 202)
	st := waitForMigrationDone(t, f.app)
	if st.State != "error" || !strings.Contains(st.Error, "回滚") || !samePath(st.CurrentDir, origin) {
		t.Fatal(st)
	}
	if _, err := os.Stat(target); !os.IsNotExist(err) {
		t.Fatal("partial target not removed")
	}
	f.checkUser()
}

func TestDesktopWebUpdate(t *testing.T) {
	// serial: newDesktopFixtureWithConfig sets HEINOTE_APP_DIR via t.Setenv
	f := newDesktopFixture(t, "")
	next := t.TempDir()
	for _, tc := range []struct{ name, min string }{{"heinote-desktop-app", "0.0.0"}, {webBundleName, "999.0.0"}, {webBundleName, ""}, {webBundleName, "invalid"}} {
		writeTestWebBundle(t, next, tc.name, "0.2.0", tc.min)
		if _, err := f.app.server.SwitchAppAndRestart(f.app.cfg, next, "0.2.0"); !errors.Is(err, ErrLauncherUpdateRequired) {
			t.Fatalf("%+v: %v", tc, err)
		}
		if err := SaveActiveAppRecord(f.app.baseDir, ActiveAppRecord{Version: "0.2.0", AppDir: next}); err != nil {
			t.Fatal(err)
		}
		if active := ResolveActiveApp(f.app.baseDir, f.app.bundledAppDir, Version); active.Source != "bundled" {
			t.Fatal(active)
		}
	}
	writeTestWebBundle(t, next, webBundleName, "0.2.0", "0.0.0")
	f.app.server.open = func(cfg backend.Config) (*backend.Server, error) {
		if cfg.RepoRoot == next {
			return nil, fmt.Errorf("cannot start %s", next)
		}
		return backend.Start(cfg)
	}
	if _, err := f.app.server.SwitchAppAndRestart(f.app.cfg, next, "0.2.0"); err == nil || f.app.server.AppDir() != f.app.bundledAppDir {
		t.Fatalf("rollback: %v", err)
	}
	f.checkUser()
	backups, err := filepath.Glob(filepath.Join(updateBackupsDir(f.app.baseDir), "*.sqlite"))
	if err != nil || len(backups) != 1 {
		t.Fatalf("sqlite snapshot %v: %v", backups, err)
	}
	db, err := sql.Open("sqlite", backups[0])
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var users int
	if err := db.QueryRow("SELECT count(*) FROM users").Scan(&users); err != nil || users != 1 {
		t.Fatalf("backup users %d: %v", users, err)
	}
	f.app.server.open = backend.Start
	if _, err := f.app.server.SwitchAppAndRestart(f.app.cfg, next, "0.2.0"); err != nil || f.app.server.AppDir() != next {
		t.Fatalf("switch: %v", err)
	}
	f.checkUser()
	req, err := http.NewRequest(http.MethodGet, f.base+"/", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Accept", "text/html")
	resp, err := f.client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil || !bytes.Contains(body, []byte("0.2.0")) {
		t.Fatalf("frontend: %s %v", body, err)
	}
}
