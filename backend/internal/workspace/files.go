package workspace

import (
	"database/sql"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path"
	"regexp"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/core"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/ot"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

func (s *Service) registerFiles(mux *http.ServeMux) {
	if s.ServeFile == nil {
		s.ServeFile = s.serveStoredFile
	}
	for _, prefix := range []string{"/api/files", "/api/v1/files"} {
		bind := func(method, suffix string, fn func(http.ResponseWriter, *http.Request, store.Actor) error) {
			handle(mux, method+" "+prefix+suffix, func(w http.ResponseWriter, r *http.Request) error {
				who, err := s.Actor(r)
				if err != nil {
					return err
				}
				return fn(w, r, who)
			})
		}
		bind("POST", "/uploads", s.createUpload)
		// A literal "/uploads/{id}" overlaps "/{scope}/list" in Go's ServeMux.
		// The latter is more specific than this two-parameter status route.
		bind("GET", "/{scope}/{id}", s.getUpload)
		bind("PUT", "/uploads/{id}/parts/{index}", s.uploadPart)
		bind("POST", "/uploads/{id}/complete", s.completeUpload)
		bind("DELETE", "/uploads/{id}", s.abortUpload)
		bind("GET", "/{scope}/list", s.listFiles)
		bind("PUT", "/{scope}", s.directUpload)
		bind("GET", "/{scope}", s.getFile)
		if prefix == "/api/files" {
			bind("POST", "/clone", s.cloneFile)
		}
	}
}

func isAgentFile(r *http.Request) bool { return strings.HasPrefix(r.URL.Path, "/api/v1/") }

func fileScopeOK(v string) bool { return v != "" && ot.UTF16Len(v) <= 256 }

func uploadPathOK(v string) bool {
	return core.ValidStoredFilePath(v) || strings.HasPrefix(v, "chat/") && core.ValidStoredFilePath("files/"+v)
}

func fileBadRequest() error { return httpx.Fail(400, "附件参数无效。", "bad_request") }

// Coalesce hyphens and any adjacent separators into a single hyphen.
var unsafeFileStem = regexp.MustCompile(`[^A-Za-z0-9_.]+`)

func generatedFilePath(prefix, name string) string {
	ext := path.Ext(name)
	if ot.UTF16Len(ext) > 11 || ext == "." {
		ext = ""
	}
	stem := strings.Trim(unsafeFileStem.ReplaceAllString(strings.TrimSuffix(name, ext), "-"), "-.")
	if stem == "" {
		stem = "file"
	}
	leaf := stem[max(0, len(stem)+ot.UTF16Len(ext)-80):] + ext
	if !core.ValidStoredFilePath("files/" + leaf) {
		leaf = "file"
		if core.ValidStoredFilePath("files/" + leaf + ext) {
			leaf += ext
		}
	}
	return "files/" + prefix + "/" + strings.ReplaceAll(httpx.NewUUID(), "-", "") + "/" + leaf
}

func (s *Service) getFile(w http.ResponseWriter, r *http.Request, who store.Actor) error {
	name := r.PathValue("scope")
	scope, err := s.Store.ScopeQ(s.Store.DB, who, name, false)
	if err != nil {
		return err
	}
	q := r.URL.Query()
	key := q.Get("path")
	if !fileScopeOK(name) || len(q["path"]) != 1 || key == "" || ot.UTF16Len(key) > 2048 || (isAgentFile(r) && !core.ValidStoredFilePath(key)) {
		return fileBadRequest()
	}
	return s.ServeFile(w, r, scope, key)
}

func (s *Service) cloneFile(w http.ResponseWriter, r *http.Request, who store.Actor) error {
	var input struct {
		FromScope string  `json:"fromScope"`
		FromPath  string  `json:"fromPath"`
		ToScope   string  `json:"toScope"`
		ToPath    *string `json:"toPath"`
	}
	if err := strictObjectLimit(r, &input, 64<<10, false, "fromScope", "fromPath", "toScope", "toPath"); err != nil {
		return err
	}
	toPath := input.FromPath
	if input.ToPath != nil {
		toPath = *input.ToPath
	}
	if !fileScopeOK(input.FromScope) || !fileScopeOK(input.ToScope) || !uploadPathOK(input.FromPath) || !uploadPathOK(toPath) {
		return fileBadRequest()
	}
	err := s.Store.Transaction(func(tx *sql.Tx) error {
		from, err := s.Store.ScopeQ(tx, who, input.FromScope, false)
		if err != nil {
			return err
		}
		to, err := s.Store.ScopeQ(tx, who, input.ToScope, true)
		if err != nil {
			return err
		}
		var m store.FileMeta
		err = tx.QueryRow("SELECT type,size,hash FROM files WHERE scope=? AND path=?", from, input.FromPath).Scan(&m.Type, &m.Size, &m.Hash)
		if err == nil {
			_, err = os.Stat(s.Store.Files.BlobPath(m.Hash))
		}
		if errors.Is(err, sql.ErrNoRows) || errors.Is(err, os.ErrNotExist) {
			return httpx.Fail(404, "源附件不存在。", "not_found")
		}
		if err != nil {
			return err
		}
		return s.Store.Files.IndexFile(tx, to, toPath, m.Type, m.Size, m.Hash)
	})
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, 200, row{"ok": true, "scope": input.ToScope, "path": toPath})
	return nil
}

func (s *Service) directUpload(w http.ResponseWriter, r *http.Request, who store.Actor) error {
	name := r.PathValue("scope")
	scope, err := s.Store.ScopeQ(s.Store.DB, who, name, true)
	if err != nil {
		return err
	}
	q := r.URL.Query()
	key := q.Get("path")
	display := strings.TrimSpace(q.Get("name"))
	agent := isAgentFile(r)
	if agent {
		for k, vs := range q {
			if len(vs) != 1 || k != "name" && k != "path" {
				return fileBadRequest()
			}
		}
		if !fileScopeOK(name) || q.Has("path") && !core.ValidStoredFilePath(key) || q.Has("name") && (display == "" || ot.UTF16Len(display) > 255) {
			return fileBadRequest()
		}
		if key == "" {
			key = generatedFilePath("agent", display)
		}
	} else if len(q["path"]) != 1 || key == "" || ot.UTF16Len(key) > 2048 {
		return fileBadRequest()
	}
	if display == "" {
		display = path.Base(key)
	}
	limit := store.CurrentFileUploadLimits().MaxFileBytes
	if r.ContentLength > 0 {
		if r.ContentLength > limit {
			return fileTooLarge(limit)
		}
		subject, err := s.uploadSubject(scope)
		if err != nil {
			return err
		}
		if quota, _ := s.Store.QuotaLimitQ(s.Store.DB, subject); r.ContentLength > quota {
			return httpx.Fail(413, "单个附件超过空间存储限额。", "quota_exceeded")
		}
		if err := s.ensureDiskSpace(r.ContentLength); err != nil {
			return err
		}
	}
	blob, err := stageFile(s.Store.Files.UploadsDir, r.Body, limit)
	if err != nil {
		return err
	}
	defer os.Remove(blob.temp)
	if blob.size == 0 && agent {
		return httpx.Fail(400, "需要附件内容。", "bad_request")
	}
	meta := uploadMeta{Scope: scope, ExternalScope: name, UserID: who.User.ID, Path: key, Name: display, Type: core.NormalizeMediaType(r.Header.Get("Content-Type")), Size: blob.size}
	stored, err := s.commitFile(r, meta, blob)
	if err != nil {
		return err
	}
	if agent {
		httpx.WriteJSON(w, 201, stored)
	} else {
		httpx.WriteJSON(w, 200, row{"ok": true})
	}
	return nil
}

func fileTooLarge(limit int64) error {
	return httpx.Fail(413, fmt.Sprintf("附件不能超过 %s。", core.FormatFileSize(int(limit))), "too_large")
}

func (s *Service) uploadSubject(scope string) (string, error) {
	if strings.HasPrefix(scope, "user:") {
		return scope, nil
	}
	var subject string
	err := s.Store.DB.QueryRow(`SELECT CASE WHEN k.space_id IS NULL THEN 'user:'||s.owner_id ELSE 'kb:'||s.id END
 FROM spaces s LEFT JOIN knowledge_bases k ON k.space_id=s.id WHERE s.id=?`, scope).Scan(&subject)
	if errors.Is(err, sql.ErrNoRows) {
		return "", httpx.Fail(403, "无权访问此空间。", "forbidden")
	}
	return subject, err
}
