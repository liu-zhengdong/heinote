package workspace

import (
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path"
	"regexp"
	"strconv"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/core"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
)

var fileExtPattern = regexp.MustCompile(`(?i)\.([a-z][a-z0-9]{0,9}|7z|3gp|3g2)$`)

var fileExtensions = map[string]string{
	"image/png": ".png", "image/jpeg": ".jpg", "image/jpg": ".jpg", "image/webp": ".webp", "image/gif": ".gif", "image/avif": ".avif",
	"image/bmp": ".bmp", "image/svg+xml": ".svg", "image/heic": ".heic", "image/heif": ".heif", "image/tiff": ".tiff", "image/x-icon": ".ico", "image/vnd.microsoft.icon": ".ico",
	"application/pdf": ".pdf", "text/plain": ".txt", "text/markdown": ".md", "text/csv": ".csv", "text/html": ".html",
	"application/json": ".json", "application/zip": ".zip", "application/gzip": ".gz",
	"video/mp4": ".mp4", "video/webm": ".webm", "video/quicktime": ".mov", "audio/mpeg": ".mp3", "audio/wav": ".wav", "audio/ogg": ".ogg",
	"audio/mp4": ".m4a", "audio/x-m4a": ".m4a", "audio/webm": ".webm", "audio/aac": ".aac", "audio/flac": ".flac", "audio/opus": ".opus",
}

func trimPreview(name string) string {
	name = strings.TrimSpace(name)
	if len(name) > 5 && strings.EqualFold(name[len(name)-5:], ".page") {
		return name[:len(name)-5]
	}
	return name
}

func downloadName(key, requested, mime string) string {
	leaf := trimPreview(path.Base(key))
	name := trimPreview(strings.Map(func(r rune) rune {
		if r < 32 {
			return -1
		}
		return r
	}, requested))
	if runes := []rune(name); len(runes) > 255 {
		name = string(runes[:255])
	}
	if name == "" {
		name = leaf
	}
	if name == "" {
		name = "file"
	}
	if fileExtPattern.MatchString(name) {
		return name
	}
	if ext := fileExtensions[mime]; ext != "" {
		return name + ext
	}
	return name + strings.ToLower(fileExtPattern.FindString(leaf))
}

// Return the start and length of one inclusive byte range. HeiNote rejects
// multiple ranges instead of emitting a multipart response.
func fileRange(value string, size int64) (int64, int64, bool) {
	unit, spec, ok := strings.Cut(strings.TrimSpace(value), "=")
	if !ok || !strings.EqualFold(unit, "bytes") || size <= 0 {
		return 0, 0, false
	}
	left, right, ok := strings.Cut(spec, "-")
	if !ok {
		return 0, 0, false
	}
	left, right = strings.TrimSpace(left), strings.TrimSpace(right)
	parse := func(v string) (int64, bool) {
		n, err := strconv.ParseUint(v, 10, 53)
		return int64(n), err == nil
	}
	if left == "" {
		n, ok := parse(right)
		n = min(n, size)
		return size - n, n, ok && n > 0
	}
	start, ok := parse(left)
	if !ok || start >= size {
		return 0, 0, false
	}
	end := size - 1
	if right != "" {
		n, ok := parse(right)
		if !ok || n < start {
			return 0, 0, false
		}
		end = min(n, end)
	}
	return start, end - start + 1, true
}

// scope is already authorized and canonical. The logical key is never used
// as an OS path. Only the content-addressed file is opened for reading.
func (s *Service) serveStoredFile(w http.ResponseWriter, r *http.Request, scope, key string) error {
	m, err := s.Store.Files.Stat(scope, key)
	if err != nil {
		return err
	}
	if m == nil {
		return httpx.Fail(404, "附件不存在。", "not_found")
	}
	f, err := os.Open(m.Location)
	if err != nil {
		return httpx.Fail(404, "附件不存在。", "not_found")
	}
	defer f.Close()
	q := r.URL.Query()
	mime := core.NormalizeMediaType(m.Type)
	mode := "inline"
	if download := q.Get("download"); download == "1" || strings.EqualFold(download, "true") || mime == "text/html" || mime == "application/xhtml+xml" || mime == "image/svg+xml" {
		mode = "attachment"
	}
	name := downloadName(key, q.Get("name"), mime)
	etag := `"` + m.Hash + `"`
	h := w.Header()
	h.Set("Accept-Ranges", "bytes")
	h.Set("ETag", etag)
	h.Set("Content-Security-Policy", "sandbox; default-src 'none'")
	h.Set("X-Content-Type-Options", "nosniff")
	if strings.HasPrefix(r.URL.Path, "/api/public/") {
		h.Set("Cache-Control", "public, max-age=3600, stale-while-revalidate=86400")
	} else {
		h.Set("Cache-Control", "private, max-age=31536000, immutable")
	}
	h.Set("Content-Disposition", mode+"; filename*=UTF-8''"+strings.ReplaceAll(url.QueryEscape(name), "+", "%20"))
	start, length, status := int64(0), m.Size, 200
	if raw := r.Header.Get("Range"); raw != "" {
		var ok bool
		start, length, ok = fileRange(raw, m.Size)
		if !ok || len(r.Header.Values("Range")) > 1 {
			h.Set("Content-Range", fmt.Sprintf("bytes */%d", m.Size))
			w.WriteHeader(416)
			return nil
		}
		status = 206
		h.Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", start, start+length-1, m.Size))
	} else if r.Header.Get("If-None-Match") == etag {
		w.WriteHeader(304)
		return nil
	}
	h.Set("Content-Type", m.Type)
	h.Set("Content-Length", strconv.FormatInt(length, 10))
	// Keep middleware compression from invalidating byte offsets and ETags.
	h.Set("Content-Encoding", "identity")
	w.WriteHeader(status)
	if r.Method != http.MethodHead {
		if _, err = io.Copy(w, io.NewSectionReader(f, start, length)); err != nil {
			panic(http.ErrAbortHandler)
		}
	}
	return nil
}
