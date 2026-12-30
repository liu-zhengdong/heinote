package ioops

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
)

const typstVersion = "0.7.0"
const typstDownloadLimit = 48 << 20

var typstArchive = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,80}-[0-9]+\.[0-9]+\.[0-9]+(-[a-zA-Z0-9.-]{1,40})?\.tar\.gz$`)

type typstState struct {
	root     string
	inFlight sync.Map // cache path -> *typstDownload
}
type typstDownload struct {
	done chan struct{}
	err  error
}

func (s *Service) registerTypst(mux *http.ServeMux) {
	s.typstState.root = filepath.Join(s.Store.DataDir, "typst-cache")
	if s.TypstDir == "" {
		s.TypstDir = strings.TrimSpace(os.Getenv("HEINOTE_TYPST_ASSETS_DIR"))
	}
	handle(mux, "GET /api/typst/assets/{file}", s.typstAsset)
	handle(mux, "GET /api/typst/fonts", s.typstCatalog)
	handle(mux, "GET /api/typst/fonts/{id}", s.typstFont)
	handle(mux, "GET /api/typst/packages/{namespace}/{archive}", s.typstPackage)
}

func typstMirrors(key, suffix string, defaults ...string) []string {
	out := make([]string, 0, len(defaults)+1)
	if first := strings.TrimRight(strings.TrimSpace(os.Getenv(key)), "/"); first != "" {
		out = append(out, first+"/"+suffix)
	}
	for _, base := range defaults {
		out = append(out, base+"/"+suffix)
	}
	return out
}

func (s *Service) typstAsset(w http.ResponseWriter, r *http.Request) error {
	file := r.PathValue("file")
	var pkg string
	switch file {
	case "typst_ts_web_compiler_bg.wasm", "typst_ts_web_compiler.mjs":
		pkg = "typst-ts-web-compiler"
	case "typst_ts_renderer_bg.wasm", "typst_ts_renderer.mjs":
		pkg = "typst-ts-renderer"
	default:
		return httpx.Fail(404, "未找到对应的 Typst 引擎资产。", "not_found")
	}
	mime := "application/wasm"
	if strings.HasSuffix(file, ".mjs") {
		mime = "application/javascript; charset=utf-8"
	}
	if s.TypstDir != "" {
		path := filepath.Join(s.TypstDir, file)
		if _, ok := typstSize(path); ok {
			return serveTypst(w, r, path, mime)
		}
	}
	suffix := "@myriaddreamin/" + pkg + "@" + typstVersion + "/pkg/" + file
	urls := typstMirrors("HEINOTE_TYPST_CDN_BASE", suffix, "https://cdn.jsdelivr.net/npm", "https://fastly.jsdelivr.net/npm", "https://unpkg.com")
	return s.typstCached(w, r, filepath.Join(s.typstState.root, "assets", typstVersion, file), mime, urls)
}

func (s *Service) typstPackage(w http.ResponseWriter, r *http.Request) error {
	archive := r.PathValue("archive")
	if r.PathValue("namespace") != "preview" || !typstArchive.MatchString(archive) {
		return httpx.Fail(400, "非法的 Typst 包路径。", "bad_request")
	}
	urls := typstMirrors("HEINOTE_TYPST_PACKAGE_MIRROR", archive, "https://packages.typst.org/preview")
	return s.typstCached(w, r, filepath.Join(s.typstState.root, "packages", "preview", archive), "application/gzip", urls)
}

func typstSize(path string) (int64, bool) {
	info, err := os.Stat(path)
	if err != nil || !info.Mode().IsRegular() {
		return 0, false
	}
	return info.Size(), true
}

func serveTypst(w http.ResponseWriter, r *http.Request, path, mime string) error {
	f, err := os.Open(path)
	if err != nil {
		return httpx.Fail(404, "未找到对应的 Typst 资源。", "not_found")
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() {
		return httpx.Fail(404, "未找到对应的 Typst 资源。", "not_found")
	}
	w.Header().Set("Content-Type", mime)
	w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	http.ServeContent(w, r, info.Name(), info.ModTime(), f)
	return nil
}

func (s *Service) typstCached(w http.ResponseWriter, r *http.Request, path, mime string, urls []string) error {
	if _, ok := typstSize(path); !ok {
		pending, loaded := s.typstState.inFlight.LoadOrStore(path, &typstDownload{done: make(chan struct{})})
		download := pending.(*typstDownload)
		if !loaded {
			// A caller may have observed the cache miss just before a previous download finished.
			if _, ok := typstSize(path); !ok {
				for _, url := range urls {
					download.err = s.fetchTypst(r.Context(), path, url)
					if download.err == nil || r.Context().Err() != nil {
						break
					}
				}
			}
			close(download.done)
			s.typstState.inFlight.Delete(path)
		} else {
			select {
			case <-r.Context().Done():
				return r.Context().Err()
			case <-download.done:
			}
		}
		if download.err != nil {
			return download.err
		}
	}
	return serveTypst(w, r, path, mime)
}

// Download into the target directory so the rename never exposes an incomplete cache file.
func (s *Service) fetchTypst(ctx context.Context, path, url string) error {
	ctx, cancel := context.WithTimeout(ctx, 45*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return err
	}
	client := s.HTTPClient
	if client == nil {
		client = http.DefaultClient
	}
	res, err := client.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		return fmt.Errorf("Typst: HTTP %d", res.StatusCode)
	}
	if res.ContentLength > typstDownloadLimit {
		return fmt.Errorf("Typst 资源过大")
	}
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return err
	}
	return writeAtomicFile(path, func(f *os.File) error {
		n, err := io.Copy(f, io.LimitReader(res.Body, typstDownloadLimit+1))
		if err != nil {
			return err
		}
		if n == 0 || n > typstDownloadLimit {
			return fmt.Errorf("Typst 资源为空或体积过大")
		}
		return nil
	})
}
