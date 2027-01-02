package ioops

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

type backupDAVStub struct {
	mu    sync.Mutex
	files map[string][]byte
	puts  map[string]int
}

func (d *backupDAVStub) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	d.mu.Lock()
	defer d.mu.Unlock()
	user, pass, ok := r.BasicAuth()
	if !ok || user != "alice" || pass != "valid-secret" {
		w.WriteHeader(401)
		return
	}
	name := path.Base(r.URL.Path)
	switch r.Method {
	case "MKCOL":
		w.WriteHeader(405)
	case "PROPFIND":
		if r.Header.Get("Depth") != "1" {
			w.WriteHeader(400)
			return
		}
		w.WriteHeader(207)
		fmt.Fprint(w, `<d:multistatus xmlns:d="DAV:"><d:response><d:href>/backup/</d:href></d:response>`)
		for name, raw := range d.files {
			fmt.Fprintf(w, `<d:response><d:href>/backup/%s</d:href><d:propstat><d:prop><d:getcontentlength>%d</d:getcontentlength><d:getlastmodified>Tue, 01 Jan 2019 00:00:00 GMT</d:getlastmodified></d:prop></d:propstat></d:response>`, name, len(raw))
		}
		fmt.Fprint(w, "</d:multistatus>")
	case "PUT":
		d.puts[name]++
		body, err := io.ReadAll(r.Body)
		if err != nil || len(body) == 0 || r.ContentLength != int64(len(body)) {
			w.WriteHeader(411)
			return
		}
		if strings.HasSuffix(name, ".part-2") && d.puts[name] <= 2 {
			d.files[name] = body[:10]
			w.WriteHeader(503)
			return
		}
		d.files[name] = body
		w.WriteHeader(201)
	case "DELETE":
		delete(d.files, name)
		w.WriteHeader(204)
	default:
		w.WriteHeader(405)
	}
}

func TestBackupWebDAVResume(t *testing.T) {
	t.Parallel()
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	payload := bytes.Repeat([]byte("snapshot"), 600000)
	hash, n, err := st.Files.WriteBlob(bytes.NewReader(payload), int64(len(payload)))
	if err != nil {
		t.Fatal(err)
	}
	if err := st.Files.IndexFile(st.DB, "user:demo", "one.bin", "application/octet-stream", n, hash); err != nil {
		t.Fatal(err)
	}
	if err := st.Files.IndexFile(st.DB, "user:demo", "lost.bin", "application/octet-stream", 25, strings.Repeat("f", 64)); err != nil {
		t.Fatal(err)
	}
	dav := &backupDAVStub{files: map[string][]byte{"heinote-backup-2018.manifest.json": {}, "heinote-backup-2018.part-1": {}, "heinote-backup-2019.part-1": {}, "ignore": {}}, puts: map[string]int{}}
	remote := httptest.NewServer(dav)
	defer remote.Close()
	deps := Deps{Store: st, SessionUser: func(r *http.Request) *store.User {
		return &store.User{ID: "user", Handle: "alice", SiteRole: r.Header.Get("role")}
	}, BackupRetryDelays: []time.Duration{time.Millisecond}}
	mux := http.NewServeMux()
	Register(mux, deps)
	call := func(role, method, uri, body string, code int) row {
		t.Helper()
		req := httptest.NewRequest(method, "/api/admin/backups"+uri, strings.NewReader(body))
		req.Header.Set("role", role)
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		var data row
		if rec.Code != code || json.Unmarshal(rec.Body.Bytes(), &data) != nil || strings.Contains(rec.Body.String(), "valid-secret") {
			t.Fatalf("%s: %d %s", uri, rec.Code, rec.Body)
		}
		return data
	}
	call("user", "GET", "", "", 403)
	call("admin", "PUT", "/settings", `{"chunkBytes":123}`, 400)
	settings := fmt.Sprintf(`{"webdav":{"url":%q,"user":"alice","password":"valid-secret"},"chunkBytes":4194304}`, remote.URL+"/backup")
	call("admin", "PUT", "/settings", settings, 200)
	call("admin", "PUT", "/settings", `{"retention":1,"webdav":{"password":""}}`, 200)
	for _, action := range []struct{ method, path string }{{"PUT", "/settings"}, {"POST", "/test"}} {
		call("admin", action.method, action.path, `{"webdav":{"url":"https://changed.invalid/backup"}}`, 400)
	}
	if info, err := os.Stat(filepath.Join(st.DataDir, "backup-config.json")); err != nil || runtime.GOOS != "windows" && info.Mode().Perm() != 0600 {
		t.Fatal(info, err)
	}
	if got := call("admin", "POST", "/test", `{"webdav":{"password":"bad"}}`, 200); got["kind"] != "auth" {
		t.Fatal(got)
	}
	if got := call("admin", "POST", "/test", "", 200); got["ok"] != true || got["warning"] == nil {
		t.Fatal(got)
	}
	if got := call("admin", "POST", "/run", "", 502); got["code"] != "network" {
		t.Fatal(got)
	}
	// A new service must resume the old archive without reading a newer DB state.
	mux = http.NewServeMux()
	Register(mux, deps)
	pending := call("admin", "GET", "", "", 200)["state"].(row)["pending"].(row)
	prefix := "heinote-backup-" + pending["archiveId"].(string)
	if _, err := st.DB.Exec("DELETE FROM files"); err != nil {
		t.Fatal(err)
	}
	response := call("admin", "POST", "/run", "", 200)
	result, state := response["result"].(row), response["state"].(row)
	if result["resumed"] != true || state["pending"] != nil || state["lastResult"] != "ok" || state["remoteCount"] != 1.0 {
		t.Fatal(response)
	}
	dav.mu.Lock()
	defer dav.mu.Unlock()
	if len(dav.files) != 4 || dav.puts[prefix+".part-1"] != 1 || dav.puts[prefix+".part-2"] != 3 {
		t.Fatalf("files=%d puts=%v", len(dav.files), dav.puts)
	}
	var manifest struct {
		SHA256 string
		Parts  []backupPart
	}
	if err := json.Unmarshal(dav.files[prefix+".manifest.json"], &manifest); err != nil {
		t.Fatal(err)
	}
	var joined bytes.Buffer
	for _, part := range manifest.Parts {
		joined.Write(dav.files[part.Name])
	}
	if httpx.SHA256BytesHex(joined.Bytes()) != manifest.SHA256 {
		t.Fatal("manifest checksum mismatch")
	}
	reader, err := zip.NewReader(bytes.NewReader(joined.Bytes()), int64(joined.Len()))
	if err != nil {
		t.Fatal(err)
	}
	checkBackupArchive(t, reader, payload, hash)
}

func checkBackupArchive(t *testing.T, reader *zip.Reader, payload []byte, hash string) {
	t.Helper()
	read := func(name string) []byte {
		file, err := reader.Open(name)
		if err != nil {
			t.Fatal(err)
		}
		defer file.Close()
		body, err := io.ReadAll(file)
		if err != nil {
			t.Fatal(err)
		}
		return body
	}
	if !bytes.Equal(read("attachments/"+hash[:2]+"/"+hash), payload) || !bytes.Contains(read("missing.json"), []byte(strings.Repeat("f", 64))) {
		t.Fatal("attachment mismatch")
	}
	snapshot := filepath.Join(t.TempDir(), "restored.sqlite")
	if err := os.WriteFile(snapshot, read("notes.sqlite"), 0600); err != nil {
		t.Fatal(err)
	}
	db, err := backupDatabase(snapshot)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var count int
	if err := db.QueryRow("SELECT count(*) FROM files").Scan(&count); err != nil || count != 2 {
		t.Fatal(count, err)
	}
}

func TestWebDAVRedirect(t *testing.T) {
	t.Parallel()
	var visited atomic.Bool
	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { visited.Store(true) }))
	defer other.Close()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == "PROPFIND" {
			http.Redirect(w, r, other.URL, 307)
			return
		}
		if r.URL.Path == "/collection/" {
			http.Redirect(w, r, "/actual/", 307)
			return
		}
		if r.Method != "MKCOL" || r.URL.Path != "/actual/" {
			w.WriteHeader(400)
			return
		}
		w.WriteHeader(201)
	}))
	defer server.Close()
	dav, err := new(Service).newDAV(davConfig{URL: server.URL + "/collection"})
	if err != nil {
		t.Fatal(err)
	}
	if err := dav.ensure(t.Context()); err != nil {
		t.Fatal(err)
	}
	if _, err := dav.list(t.Context()); err == nil || visited.Load() {
		t.Fatal("expected a rejected off-origin redirect")
	}
}

func TestBackupScheduleAndShutdown(t *testing.T) {
	t.Parallel()
	today := time.Date(2026, 11, 12, 3, 0, 0, 0, time.FixedZone("CST", 8*3600))
	cfg := backupConfig{Enabled: true, Schedule: backupClock{Hour: 3}, Retention: 1, ChunkBytes: 4 << 20}
	state := backupStatus{LastStartedAt: new(today.UTC().Format(time.RFC3339)), LastResult: new("network")}
	if backupDue(today, cfg, state) || !backupDue(today.AddDate(0, 0, 1), cfg, state) {
		t.Fatal("failed backup must consume today's slot")
	}
	state.LastResult = new("interrupted")
	if !backupDue(today, cfg, state) || backupDue(today.Add(-time.Minute), cfg, state) {
		t.Fatal("interrupted backup should resume at 03:00")
	}
	started := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		close(started)
		<-r.Context().Done()
	}))
	defer server.Close()
	cfg.WebDAV = davConfig{URL: server.URL + "/dav", User: "user", Password: "secret"}
	s := new(Service)
	s.backupState.initialize(t.TempDir())
	s.backupState.config = cfg
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	stopped := make(chan struct{})
	go func() { s.runBackups(ctx); close(stopped) }()
	go func() { _, _ = s.runBackup(context.Background(), false) }()
	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("target never contacted")
	}
	if result, err := s.runBackup(t.Context(), false); err != nil || result.Kind != "skipped" || !s.BackupRunning() {
		t.Fatal(result, err)
	}
	cancel()
	select {
	case <-stopped:
	case <-time.After(3 * time.Second):
		t.Fatal("shutdown hung")
	}
	_, status := s.backupState.read()
	if status.Running || *status.LastResult != "interrupted" {
		t.Fatal(status)
	}
}
