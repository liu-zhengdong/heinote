package workspace

import (
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/core"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/ot"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

// Session metadata and part names are compatible with the TS server, so
// interrupted browser and Agent uploads can resume across a restart.
type uploadMeta struct {
	ID            string `json:"id"`
	UserID        string `json:"userId"`
	Scope         string `json:"scope"`
	ExternalScope string `json:"externalScope"`
	Path          string `json:"path"`
	Name          string `json:"name"`
	Type          string `json:"type"`
	Size          int64  `json:"size"`
	PartSize      int64  `json:"partSize"`
	TotalParts    int64  `json:"totalParts"`
	CreatedAt     int64  `json:"createdAt"`
	ExpiresAt     int64  `json:"expiresAt"`
}

type fileState struct {
	uploadMu   sync.Mutex // directory changes and reservation checks only
	assembling map[string]bool
}

var uploadIDPattern = regexp.MustCompile(`^[a-fA-F0-9-]{8,64}$`)

func (m uploadMeta) dto(parts []int64) row {
	return row{"id": m.ID, "scope": m.ExternalScope, "path": m.Path, "name": m.Name, "type": m.Type, "size": m.Size, "partSize": m.PartSize, "totalParts": m.TotalParts, "receivedParts": parts, "expiresAt": m.ExpiresAt}
}
func (m uploadMeta) expected(index int64) int64 {
	return min(m.PartSize, m.Size-index*m.PartSize)
}

func readUploadMeta(dir string) (uploadMeta, error) {
	var meta uploadMeta
	raw, err := os.ReadFile(filepath.Join(dir, "meta.json"))
	if err != nil {
		return meta, err
	}
	if json.Unmarshal(raw, &meta) != nil || meta.ID != filepath.Base(dir) || meta.Size <= 0 || meta.PartSize < store.MinUploadPartSize || meta.PartSize > store.MaxUploadPartSize || meta.TotalParts != 1+(meta.Size-1)/meta.PartSize {
		return meta, os.ErrInvalid
	}
	return meta, nil
}

func (s *Service) ownedUpload(who store.Actor, id string, abort bool) (string, uploadMeta, error) {
	var m uploadMeta
	missing := httpx.Fail(404, "上传会话不存在。", "not_found")
	if !uploadIDPattern.MatchString(id) {
		return "", m, missing
	}
	dir := filepath.Join(s.Store.Files.UploadsDir, id)
	m, err := readUploadMeta(dir)
	if err != nil {
		return "", m, missing
	}
	if m.UserID != who.User.ID {
		return "", m, httpx.Fail(403, "无权访问此上传会话。", "forbidden")
	}
	if s.assembling[id] {
		return "", m, httpx.Fail(409, "正在合并上传分片。", "conflict")
	}
	if abort {
		// The uploading account may free its reservation after leaving a
		// space. A restricted token still cannot mutate another scope.
		if who.TokenAccess == "read" || !s.Store.ScopeAllowed(who, m.ExternalScope) {
			return "", m, httpx.Fail(403, "无权取消此上传会话。", "forbidden")
		}
		return dir, m, nil
	}
	if m.ExpiresAt <= time.Now().UnixMilli() {
		_ = os.RemoveAll(dir)
		return "", m, httpx.Fail(410, "上传会话已过期，请重新上传。", "upload_expired")
	}
	scope, err := s.Store.ScopeQ(s.Store.DB, who, m.ExternalScope, true)
	if err != nil {
		return "", m, err
	}
	if scope != m.Scope {
		return "", m, httpx.Fail(403, "无权访问此上传会话。", "forbidden")
	}
	return dir, m, nil
}

func receivedParts(dir string, m uploadMeta) ([]int64, error) {
	files, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	indices := []int64{}
	for _, file := range files {
		name, ok := strings.CutPrefix(file.Name(), "part-")
		if !ok || !file.Type().IsRegular() {
			continue
		}
		if n, err := strconv.ParseInt(name, 10, 64); err == nil && n >= 0 && n < m.TotalParts {
			indices = append(indices, n)
		}
	}
	slices.Sort(indices)
	return indices, nil
}

func (s *Service) cleanupUploads() error {
	s.uploadMu.Lock()
	defer s.uploadMu.Unlock()
	_, err := s.scanUploads()
	return err
}

// Sweep expired sessions under the same lock as admission, so callers never
// reserve the same remaining quota twice. Temporary files expire after 2h.
func (s *Service) scanUploads() ([]uploadMeta, error) {
	root := s.Store.Files.UploadsDir
	entries, err := os.ReadDir(root)
	if err != nil {
		return nil, err
	}
	now := time.Now()
	var open []uploadMeta
	for _, e := range entries {
		full := filepath.Join(root, e.Name())
		if e.IsDir() {
			if !uploadIDPattern.MatchString(e.Name()) {
				continue
			}
			m, err := readUploadMeta(full)
			if err == nil && (m.ExpiresAt > now.UnixMilli() || s.assembling[m.ID]) {
				open = append(open, m)
				continue
			}
			if err != nil && !errors.Is(err, os.ErrInvalid) && !errors.Is(err, os.ErrNotExist) {
				return nil, err
			}
			if errors.Is(err, os.ErrNotExist) {
				info, err := e.Info()
				if err != nil || now.Sub(info.ModTime()) < 2*time.Hour {
					continue
				}
			}
			if err = os.RemoveAll(full); err != nil {
				return nil, err
			}
		} else if strings.HasPrefix(e.Name(), ".") {
			if info, err := e.Info(); err == nil && now.Sub(info.ModTime()) >= 2*time.Hour {
				if err = os.Remove(full); err != nil && !os.IsNotExist(err) {
					return nil, err
				}
			}
		}
	}
	return open, nil
}

func (s *Service) admitUpload(meta uploadMeta) error {
	open, err := s.scanUploads()
	if err != nil {
		return err
	}
	subject, err := s.uploadSubject(meta.Scope)
	if err != nil {
		return err
	}
	subjects := map[string]string{meta.Scope: subject}
	var count int
	var reserved int64
	for _, m := range open {
		if m.UserID == meta.UserID {
			count++
		}
		owner, known := subjects[m.Scope]
		if !known {
			owner, err = s.uploadSubject(m.Scope)
			var denied *httpx.APIError
			if err != nil && !errors.As(err, &denied) {
				return err
			}
			subjects[m.Scope] = owner
		}
		if subject == owner {
			reserved += m.Size
		}
	}
	if count >= 10 {
		return httpx.Fail(429, "同时进行的上传会话过多（上限 10 个），请先完成或取消旧会话。", "too_many_uploads")
	}
	if len(open) >= 40 {
		return httpx.Fail(503, "当前站点上传会话已满，请稍后再试。", "too_many_uploads")
	}
	q := s.Store.Quota(subject)
	if meta.Size > q.Limit-q.Used-reserved {
		return httpx.Fail(413, "超出存储限额，剩余空间不足。", "quota_exceeded")
	}
	return s.ensureDiskSpace(meta.Size)
}

func (s *Service) createUpload(w http.ResponseWriter, r *http.Request, who store.Actor) error {
	limits := store.CurrentFileUploadLimits()
	input := struct {
		Scope    string  `json:"scope"`
		Path     *string `json:"path"`
		Name     *string `json:"name"`
		Type     string  `json:"type"`
		Size     int64   `json:"size"`
		PartSize int64   `json:"partSize"`
	}{Scope: "personal", Type: "application/octet-stream", PartSize: limits.PartSizeBytes}
	if err := strictObjectLimit(r, &input, 64<<10, false, "scope", "path", "name", "type", "size", "partSize"); err != nil {
		return err
	}
	input.Type = strings.TrimSpace(input.Type)
	if !fileScopeOK(input.Scope) || input.Type == "" || ot.UTF16Len(input.Type) > 125 || input.Size <= 0 || input.PartSize < store.MinUploadPartSize || input.PartSize > store.MaxUploadPartSize {
		return fileBadRequest()
	}
	key, display := "", "file"
	if input.Path != nil {
		key = *input.Path
		if !uploadPathOK(key) {
			return fileBadRequest()
		}
		display = path.Base(key)
	}
	if input.Name != nil {
		display = strings.TrimSpace(*input.Name)
		if display == "" || ot.UTF16Len(display) > 255 {
			return fileBadRequest()
		}
	}
	if key == "" {
		prefix := "uploads"
		if isAgentFile(r) {
			prefix = "agent"
		}
		key = generatedFilePath(prefix, display)
	}
	scope, err := s.Store.ScopeQ(s.Store.DB, who, input.Scope, true)
	if err != nil {
		return err
	}
	if input.Size > limits.MaxFileBytes {
		return fileTooLarge(limits.MaxFileBytes)
	}
	now := time.Now()
	meta := uploadMeta{ID: httpx.NewUUID(), UserID: who.User.ID, Scope: scope, ExternalScope: input.Scope, Path: key, Name: display, Type: core.NormalizeMediaType(input.Type),
		Size: input.Size, PartSize: input.PartSize, TotalParts: 1 + (input.Size-1)/input.PartSize, CreatedAt: now.UnixMilli(), ExpiresAt: now.Add(6 * time.Hour).UnixMilli()}
	if err := s.reserveUpload(meta); err != nil {
		return err
	}
	httpx.WriteJSON(w, 201, meta.dto([]int64{}))
	return nil
}

func (s *Service) reserveUpload(meta uploadMeta) error {
	s.uploadMu.Lock()
	defer s.uploadMu.Unlock()
	if err := s.admitUpload(meta); err != nil {
		return err
	}
	data, err := json.Marshal(meta)
	if err != nil {
		return err
	}
	dir := filepath.Join(s.Store.Files.UploadsDir, meta.ID)
	if err = os.Mkdir(dir, 0700); err != nil {
		return err
	}
	if err = os.WriteFile(filepath.Join(dir, "meta.json"), data, 0600); err != nil {
		_ = os.RemoveAll(dir)
		return err
	}
	return nil
}

func (s *Service) getUpload(w http.ResponseWriter, r *http.Request, who store.Actor) error {
	if r.PathValue("scope") != "uploads" {
		return httpx.Fail(404, "接口不存在。", "not_found")
	}
	s.uploadMu.Lock()
	dir, m, err := s.ownedUpload(who, r.PathValue("id"), false)
	var parts []int64
	if err == nil {
		parts, err = receivedParts(dir, m)
	}
	s.uploadMu.Unlock()
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, 200, m.dto(parts))
	return nil
}

func (s *Service) abortUpload(w http.ResponseWriter, r *http.Request, who store.Actor) error {
	s.uploadMu.Lock()
	dir, _, err := s.ownedUpload(who, r.PathValue("id"), true)
	if err == nil {
		err = os.RemoveAll(dir)
	}
	s.uploadMu.Unlock()
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, 200, row{"ok": true})
	return nil
}
