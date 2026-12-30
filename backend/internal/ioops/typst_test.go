package ioops

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

func TestTypstAssets(t *testing.T) {
	dir := t.TempDir()
	fonts := filepath.Join(dir, "typst-cache", "fonts")
	if err := os.MkdirAll(fonts, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(fonts, "Demo.otf"), []byte("font fixture"), 0600); err != nil {
		t.Fatal(err)
	}
	offline := t.TempDir()
	if err := os.WriteFile(filepath.Join(offline, "typst_ts_renderer_bg.wasm"), []byte("offline"), 0600); err != nil {
		t.Fatal(err)
	}
	var calls atomic.Int32
	mirror := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		switch r.URL.Path {
		case "/demo-0.1.0.tar.gz":
			io.WriteString(w, "cached")
		case "/@myriaddreamin/typst-ts-web-compiler@0.7.0/pkg/typst_ts_web_compiler.mjs":
			io.WriteString(w, "module")
		case "/large":
			w.Header().Set("Content-Length", "50331649")
			w.WriteHeader(200)
		case "/empty":
			w.WriteHeader(200)
		default:
			t.Errorf("unexpected mirror request %s", r.URL.Path)
			w.WriteHeader(400)
		}
	}))
	defer mirror.Close()
	t.Setenv("HEINOTE_TYPST_ASSETS_DIR", offline)
	t.Setenv("HEINOTE_TYPST_CDN_BASE", mirror.URL)
	t.Setenv("HEINOTE_TYPST_PACKAGE_MIRROR", mirror.URL)
	mux := http.NewServeMux()
	s := &Service{Deps: Deps{Store: &store.Store{DataDir: dir}}}
	s.registerTypst(mux)
	fetch := func(path string) *httptest.ResponseRecorder {
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequest("GET", "/api/typst/"+path, nil))
		return rec
	}
	for request, code := range map[string]int{"assets/..%2Fpackage.json": 404, "fonts/custom%3A..%2Fdemo.otf": 404, "fonts/custom%3Asecret.json": 404, "packages/local/demo-0.1.0.tar.gz": 400, "packages/preview/..%2Fbad.tar.gz": 400} {
		if rec := fetch(request); rec.Code != code {
			t.Fatal(request, rec.Code, rec.Body)
		}
	}
	check := func(request, body, mime string) {
		rec := fetch(request)
		if rec.Code != 200 || rec.Body.String() != body || rec.Header().Get("Content-Type") != mime || !strings.Contains(rec.Header().Get("Cache-Control"), "immutable") {
			t.Error(request, rec.Code, rec.Header(), rec.Body)
		}
	}
	check("assets/typst_ts_renderer_bg.wasm", "offline", "application/wasm")
	check("fonts/custom%3ADemo.otf", "font fixture", "font/otf")
	var catalog struct {
		Fonts    []row
		Defaults map[string]string
	}
	rec := fetch("fonts")
	if err := json.Unmarshal(rec.Body.Bytes(), &catalog); err != nil || len(catalog.Fonts) != 4 || catalog.Defaults["cjkFamily"] == "" || calls.Load() != 0 {
		t.Fatal(catalog, err)
	}
	const pkg = "packages/preview/demo-0.1.0.tar.gz"
	var wg sync.WaitGroup
	for range 12 {
		wg.Go(func() { check(pkg, "cached", "application/gzip") })
	}
	wg.Wait()
	check("assets/typst_ts_web_compiler.mjs", "module", "application/javascript; charset=utf-8")
	if calls.Load() != 2 {
		t.Fatalf("wanted 2 mirror calls, got %d", calls.Load())
	}
	for _, bad := range []string{"large", "empty"} {
		file := filepath.Join(dir, bad)
		if err := s.fetchTypst(t.Context(), file, fmt.Sprintf("%s/%s", mirror.URL, bad)); err == nil {
			t.Fatal("accepted bad response", bad)
		}
		if _, err := os.Stat(file); !os.IsNotExist(err) {
			t.Fatal("unexpected cache file", bad)
		}
	}
	mirror.Close()
	check(pkg, "cached", "application/gzip")
}
