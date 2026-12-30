package api

import (
	"database/sql"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path"
	"strconv"
	"strings"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/avatar"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
)

func safeDownloadFileName(name, filePath string) string {
	n := strings.TrimSpace(name)
	if n == "" {
		n = path.Base(filePath)
	}
	n = strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f || r == '/' || r == '\\' || r == '"' {
			return -1
		}
		return r
	}, n)
	if n == "" || n == "." || n == ".." {
		return "file"
	}
	return n
}

var forceDownloadMIME = map[string]bool{
	"text/html":             true,
	"application/xhtml+xml": true,
	"image/svg+xml":         true,
}

func parseSingleByteRange(header string, size int64) (start, end int64, ok, invalid bool) {
	if header == "" {
		return 0, 0, false, false
	}
	trimmed := strings.TrimSpace(header)
	if !strings.HasPrefix(strings.ToLower(trimmed), "bytes=") {
		return 0, 0, false, true
	}
	spec := strings.TrimSpace(trimmed[6:])
	if spec == "" || strings.Contains(spec, ",") || size <= 0 {
		return 0, 0, false, true
	}
	startRaw, endRaw, hasDash := strings.Cut(spec, "-")
	if !hasDash {
		return 0, 0, false, true
	}
	startRaw = strings.TrimSpace(startRaw)
	endRaw = strings.TrimSpace(endRaw)
	if startRaw == "" {
		suffix, err := strconv.ParseInt(endRaw, 10, 64)
		if err != nil || suffix <= 0 {
			return 0, 0, false, true
		}
		s := size - suffix
		if s < 0 {
			s = 0
		}
		return s, size - 1, true, false
	}
	s, err := strconv.ParseInt(startRaw, 10, 64)
	if err != nil || s < 0 || s >= size {
		return 0, 0, false, true
	}
	if endRaw == "" {
		return s, size - 1, true, false
	}
	e, err := strconv.ParseInt(endRaw, 10, 64)
	if err != nil || e < s {
		return 0, 0, false, true
	}
	if e >= size {
		e = size - 1
	}
	return s, e, true, false
}

type serveFileOptions struct {
	Immutable   bool
	PublicCache bool
	DefaultName string
}

func (rt *Router) serveStoredFile(w http.ResponseWriter, r *http.Request, scope, filePath string, opts serveFileOptions) error {
	meta, err := rt.cfg.Store.Files.Stat(scope, filePath)
	if err != nil {
		return err
	}
	if meta == nil {
		return httpx.Fail(404, "附件不存在。", "not_found")
	}

	dlQuery := strings.ToLower(r.URL.Query().Get("download"))
	mimeLower := strings.ToLower(strings.TrimSpace(strings.SplitN(meta.Type, ";", 2)[0]))
	forceDL := dlQuery == "1" || dlQuery == "true" || forceDownloadMIME[mimeLower]

	reqName := strings.TrimSpace(r.URL.Query().Get("name"))
	if reqName == "" {
		reqName = opts.DefaultName
	}
	filename := safeDownloadFileName(reqName, filePath)
	disp := "inline"
	if forceDL {
		disp = "attachment"
	}

	etag := fmt.Sprintf(`"%s"`, meta.Hash)
	h := w.Header()
	h.Set("Accept-Ranges", "bytes")
	h.Set("ETag", etag)
	h.Set("Content-Security-Policy", "sandbox; default-src 'none'")
	h.Set("X-Content-Type-Options", "nosniff")
	if !opts.Immutable {
		h.Set("Cache-Control", "no-store")
	} else if opts.PublicCache {
		h.Set("Cache-Control", "public, max-age=3600, stale-while-revalidate=86400")
	} else {
		h.Set("Cache-Control", "private, max-age=31536000, immutable")
	}
	h.Set("Content-Disposition", fmt.Sprintf("%s; filename*=UTF-8''%s", disp, url.PathEscape(filename)))

	rangeHdr := r.Header.Get("Range")
	if rangeHdr == "" && r.Header.Get("If-None-Match") == etag {
		w.WriteHeader(http.StatusNotModified)
		return nil
	}

	start, end, hasRange, invalidRange := parseSingleByteRange(rangeHdr, meta.Size)
	if invalidRange {
		h.Set("Content-Range", fmt.Sprintf("bytes */%d", meta.Size))
		w.WriteHeader(http.StatusRequestedRangeNotSatisfiable)
		return nil
	}

	f, err := os.Open(meta.Location)
	if err != nil {
		return httpx.Fail(404, "附件不存在。", "not_found")
	}
	defer f.Close()

	h.Set("Content-Type", meta.Type)
	if hasRange {
		length := end - start + 1
		if _, err := f.Seek(start, io.SeekStart); err != nil {
			return err
		}
		h.Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", start, end, meta.Size))
		h.Set("Content-Length", strconv.FormatInt(length, 10))
		w.WriteHeader(http.StatusPartialContent)
		_, _ = io.CopyN(w, f, length)
		return nil
	}

	h.Set("Content-Length", strconv.FormatInt(meta.Size, 10))
	w.WriteHeader(http.StatusOK)
	_, _ = io.Copy(w, f)
	return nil
}

func (rt *Router) registerAvatarRoutes() {
	rt.handle("PUT /api/account/avatar", func(w http.ResponseWriter, r *http.Request) error {
		who, err := rt.actor(r)
		if err != nil {
			return err
		}
		if r.Body == nil {
			return httpx.Fail(400, "请选择照片。", "bad_request")
		}
		raw, err := io.ReadAll(io.LimitReader(r.Body, avatar.MaxAvatarBytes+1))
		if err != nil {
			return httpx.Fail(400, "读取照片失败。", "bad_request")
		}
		if len(raw) > avatar.MaxAvatarBytes {
			return httpx.Fail(413, "照片不能超过 5 MiB。", "too_large")
		}
		// Decode & normalize outside the database transaction.
		prepared, err := avatar.PrepareAsset(raw, r.Header.Get("Content-Type"))
		if err != nil {
			return err
		}
		rawCookie := sessionCookieValue(r)
		err = rt.cfg.Store.Transaction(func(tx *sql.Tx) error {
			// Verify session still belongs to the same account inside the same transaction.
			var curUID string
			if rawCookie == "" || tx.QueryRow(
				"SELECT u.id FROM users u JOIN sessions s ON u.id=s.user_id WHERE s.hash=? AND s.expires>? AND COALESCE(u.disabled,0)=0",
				httpx.SHA256Hex(rawCookie), time.Now().UnixMilli(),
			).Scan(&curUID) != nil || curUID != who.User.ID {
				return httpx.Fail(401, "账号已变化，请重新登录。", "unauthorized")
			}
			_, err := rt.cfg.Store.Avatars.Put(tx, curUID, prepared)
			return err
		})
		if err != nil {
			return err
		}
		u, err := rt.cfg.Store.UserByID(who.User.ID)
		if err != nil {
			return err
		}
		httpx.WriteJSON(w, 200, map[string]any{"user": u})
		return nil
	})

	rt.handle("DELETE /api/account/avatar", func(w http.ResponseWriter, r *http.Request) error {
		who, err := rt.actor(r)
		if err != nil {
			return err
		}
		err = rt.cfg.Store.Transaction(func(tx *sql.Tx) error {
			return rt.cfg.Store.Avatars.Remove(tx, who.User.ID)
		})
		if err != nil {
			return err
		}
		u, err := rt.cfg.Store.UserByID(who.User.ID)
		if err != nil {
			return err
		}
		httpx.WriteJSON(w, 200, map[string]any{"user": u})
		return nil
	})

	rt.handle("GET /api/account/avatars/{userId}/{revision}", func(w http.ResponseWriter, r *http.Request) error {
		if _, err := rt.actor(r); err != nil {
			return err
		}
		scope, path, ok, err := rt.cfg.Store.Avatars.Current(r.PathValue("userId"), r.PathValue("revision"))
		if err != nil {
			return err
		}
		if !ok {
			return httpx.Fail(404, "头像不存在。", "not_found")
		}
		return rt.serveStoredFile(w, r, scope, path, serveFileOptions{Immutable: false})
	})
}
