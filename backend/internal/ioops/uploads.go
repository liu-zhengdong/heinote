package ioops

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/ot"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

func (s *Service) registerImports(m *http.ServeMux) {
	const base = "/api/v1/imports"
	route := func(pattern string, status int, fn func(*http.Request, store.Actor) (row, error)) {
		handle(m, pattern, func(w http.ResponseWriter, r *http.Request) error {
			a, err := s.Actor(r)
			if err != nil {
				return err
			}
			if r.Method != http.MethodGet && r.Method != http.MethodHead && a.TokenAccess == "read" {
				return httpx.Fail(403, "此令牌仅有读取权限。", "read_only")
			}
			data, err := fn(r, a)
			if err != nil {
				return err
			}
			httpx.WriteJSON(w, status, data)
			return nil
		})
	}
	route("POST /api/account/import/{source}", 202, s.directUpload)
	route("POST "+base, 201, s.createUpload)
	route("PUT "+base+"/{id}/parts/{index}", 200, s.putPart)
	route("POST "+base+"/{id}/complete", 202, s.completeUpload)
	route("GET "+base, 200, func(_ *http.Request, a store.Actor) (row, error) {
		jobs, err := s.listJobs(a)
		return row{"jobs": jobs}, err
	})
	for _, prefix := range []string{base, "/api/account/import"} {
		route("GET "+prefix+"/{id}", 200, func(r *http.Request, a store.Actor) (row, error) {
			return s.getJob(a, r.PathValue("id"), prefix != base)
		})
		route("DELETE "+prefix+"/{id}", 200, func(r *http.Request, a store.Actor) (row, error) {
			return row{"ok": true}, s.cancelJob(a, r.PathValue("id"), false)
		})
	}
	route("POST "+base+"/{id}/dismiss", 200, func(r *http.Request, a store.Actor) (row, error) {
		return row{"ok": true}, s.cancelJob(a, r.PathValue("id"), true)
	})
}

func inputJob(r *http.Request, a store.Actor) (*importJob, string, error) {
	var body row
	if err := httpx.ReadJSON(r, 64<<10, &body); err != nil {
		return nil, "", err
	}
	bad := httpx.Fail(400, "导入参数无效。", "bad_request")
	j := &importJob{UserID: a.User.ID, Actor: a, PartSize: 8 << 20, Status: "uploading", Phase: "等待上传分片…"}
	var space string
	for k, v := range body {
		str, _ := v.(string)
		n, _ := v.(float64)
		switch k {
		case "source":
			j.Source = str
		case "totalBytes":
			if n < 22 || n > 100<<30 || n != float64(int64(n)) {
				return nil, "", bad
			}
			j.TotalBytes = int64(n)
		case "partSize":
			if n < 1024 || n > 16<<20 || n != float64(int64(n)) {
				return nil, "", bad
			}
			j.PartSize = int64(n)
		case "parentId", "spaceId":
			if str == "" || ot.UTF16Len(str) > 256 {
				return nil, "", bad
			}
			if k == "parentId" {
				j.ParentID = str
			} else {
				space = str
			}
		case "title":
			j.Title = strings.TrimSpace(str)
			if j.Title == "" || ot.UTF16Len(j.Title) > 200 {
				return nil, "", bad
			}
		case "sha256":
			if _, err := hex.DecodeString(str); err != nil || len(str) != 64 {
				return nil, "", bad
			}
			j.SHA = strings.ToLower(str)
		case "mode":
			if body["source"] != "onenote" || (str != "auto" && str != "document" && str != "canvas") {
				return nil, "", httpx.Fail(400, "mode 参数仅适用于 source=onenote。", "bad_request")
			}
			j.Options = row{k: v}
		case "keepRootFolder":
			if _, ok := v.(bool); !ok || body["source"] != "folder" {
				return nil, "", httpx.Fail(400, "keepRootFolder 参数仅适用于 source=folder。", "bad_request")
			}
			j.Options = row{k: v}
		default:
			return nil, "", bad
		}
	}
	if j.TotalBytes == 0 || defaultTitle[j.Source] == "" {
		return nil, "", bad
	}
	j.PartCount = int((j.TotalBytes-1)/j.PartSize + 1)
	return j, space, nil
}

func (s *Service) target(j *importJob, space string) error {
	a, db := j.Actor, s.Store.DB
	if j.ParentID != "" {
		parent, _, found := s.Store.LocatePage(a, j.ParentID)
		if !found {
			return httpx.Fail(404, "父页面不存在。", "not_found")
		}
		if parent == "personal" {
			p, err := s.Store.RecordQ(db, "user:"+a.User.ID, "pages", j.ParentID)
			if err != nil {
				return err
			}
			if shared, _ := p["share_space_id"].(string); shared != "" {
				parent = shared
			}
		}
		if space != "" && parent != space {
			return httpx.Fail(400, "父页面不属于目标空间。", "bad_request")
		}
		space = parent
	}
	if space == "" {
		space = "personal"
	}
	scope, err := s.Store.ScopeQ(db, a, space, true)
	if err != nil {
		return err
	}
	j.TargetScope = scope
	if kb := s.Store.KnowledgeBaseQ(db, scope); kb != nil && j.ParentID == "" {
		j.ParentID = kb.HomePageID
	}
	return s.checkTarget(db, j)
}

func (s *Service) subject(q store.Querier, scope string) (string, error) {
	if external(scope) == "personal" {
		return scope, nil
	}
	if s.Store.KnowledgeBaseQ(q, scope) != nil {
		return "kb:" + scope, nil
	}
	var owner string
	err := q.QueryRow("SELECT owner_id FROM spaces WHERE id=?", scope).Scan(&owner)
	return "user:" + owner, err
}

func (s *Service) checkCapacity(j *importJob) error {
	subject, err := s.subject(s.Store.DB, j.TargetScope)
	if err != nil {
		return err
	}
	var reserved int64
	var own, open int
	for _, other := range s.imports.jobs {
		if other.Status != "uploading" {
			continue
		}
		open++
		if other.UserID == j.UserID {
			own++
		}
		if sub, e := s.subject(s.Store.DB, other.TargetScope); e == nil && sub == subject {
			reserved += other.TotalBytes
		}
	}
	if j.Status == "uploading" {
		if own >= 3 {
			return httpx.Fail(429, "同时进行的导入上传会话过多。", "too_many_uploads")
		}
		if open >= 12 {
			return httpx.Fail(503, "当前站点导入上传会话已满。", "too_many_uploads")
		}
	}
	quota := s.Store.QuotaQ(s.Store.DB, subject)
	if quota.Used+reserved+j.TotalBytes > quota.Limit {
		return httpx.Fail(413, "超出存储限额，剩余空间不足以容纳导入包。", "quota_exceeded")
	}
	if free, ok := freeDiskBytes(s.Store.DataDir); ok && free < j.TotalBytes+(32<<20) {
		return httpx.Fail(507, "磁盘可用空间不足，无法接纳本次导入。", "insufficient_storage")
	}
	return nil
}

func (s *Service) allocate(j *importJob, raw io.Reader) error {
	j.ID = newID("import_x")
	if j.Title == "" {
		j.Title = defaultTitle[j.Source]
	}
	j.Created = time.Now().UnixMilli()
	dir := s.jobDir(j.ID)
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	name := "archive.zip"
	if j.Source == "onenote" {
		name = "archive.bin"
	}
	j.Path = filepath.Join(dir, name)
	f, err := os.OpenFile(j.Path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	if raw == nil {
		err = f.Truncate(j.TotalBytes)
	} else {
		j.TotalBytes, err = io.Copy(f, io.LimitReader(raw, (256<<20)+1))
		if j.TotalBytes == 0 {
			err = httpx.Fail(400, "需要导入内容。")
		}
		if j.TotalBytes > 256<<20 {
			err = httpx.Fail(413, "导入文件过大。", "too_large")
		}
		j.UploadedBytes, j.PartSize, j.PartCount = j.TotalBytes, j.TotalBytes, 1
	}
	if e := f.Close(); err == nil {
		err = e
	}
	return err
}
func (s *Service) createUpload(r *http.Request, a store.Actor) (row, error) {
	j, space, err := inputJob(r, a)
	if err != nil {
		return nil, err
	}
	if err := s.target(j, space); err != nil {
		return nil, err
	}
	p := &s.imports
	p.mu.Lock()
	defer p.mu.Unlock()
	s.expireLocked()
	if err := s.checkCapacity(j); err != nil {
		return nil, err
	}
	if err = s.allocate(j, nil); err == nil {
		err = j.save(s.Store.DB)
	}
	if err != nil {
		s.cleanJob(j.ID)
		return nil, err
	}
	p.jobs[j.ID] = j
	s.notify(j, true)
	return j.dto(nil, false), nil
}

func (s *Service) directUpload(r *http.Request, a store.Actor) (row, error) {
	source := r.PathValue("source")
	if defaultTitle[source] == "" {
		return nil, httpx.Fail(404, "不支持的导入来源。", "not_found")
	}
	j := &importJob{UserID: a.User.ID, Actor: a, Source: source}
	if err := s.target(j, "personal"); err != nil {
		return nil, err
	}
	if r.ContentLength > 256<<20 {
		return nil, httpx.Fail(413, "导入文件过大。", "too_large")
	}
	err := s.allocate(j, r.Body)
	if err == nil {
		p := &s.imports
		p.mu.Lock()
		defer p.mu.Unlock()
		if err = s.checkCapacity(j); err == nil {
			err = s.enqueue(j)
		}
	}
	if err != nil {
		s.cleanJob(j.ID)
		return nil, err
	}
	return row{"id": j.ID, "status": j.Status}, nil
}

func (s *Service) uploadLocked(r *http.Request, a store.Actor) (*importJob, error) {
	j, err := s.jobLocked(r.PathValue("id"))
	if err != nil {
		return nil, err
	}
	if j.UserID != a.User.ID {
		return nil, httpx.Fail(403, "无权操作该导入会话。", "forbidden")
	}
	if !s.Store.ScopeAllowed(a, j.TargetScope) {
		return nil, httpx.Fail(403, "此令牌未被授权访问该空间。", "scope_forbidden")
	}
	if j.Status == "failed" || j.verifying {
		return nil, httpx.Fail(409, "导入会话已失效或正在校验。", "conflict")
	}
	if j.Status == "uploading" && time.Now().UnixMilli() >= j.Created+uploadTTL.Milliseconds() {
		return nil, notFound()
	}
	return j, nil
}

func (s *Service) putPart(r *http.Request, a store.Actor) (row, error) {
	index, err := strconv.ParseUint(r.PathValue("index"), 10, 32)
	if err != nil {
		return nil, httpx.Fail(400, "分片序号无效。", "bad_request")
	}
	p := &s.imports
	p.mu.Lock()
	j, err := s.uploadLocked(r, a)
	p.mu.Unlock()
	if err != nil {
		return nil, err
	}
	if index >= uint64(j.PartCount) {
		return nil, httpx.Fail(400, "分片序号无效。", "bad_request")
	}
	offset := int64(index) * j.PartSize
	length := min(j.PartSize, j.TotalBytes-offset)
	data, err := io.ReadAll(io.LimitReader(r.Body, length+1))
	if err != nil || int64(len(data)) != length {
		return nil, httpx.Fail(400, fmt.Sprintf("分片 %d 大小应为 %d 字节。", index, length), "bad_request")
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if j != p.jobs[j.ID] || j.Status != "uploading" || j.verifying {
		return nil, httpx.Fail(409, "导入会话已结束上传。", "conflict")
	}
	f, err := os.OpenFile(j.Path, os.O_WRONLY, 0)
	if err != nil {
		return nil, err
	}
	_, err = f.WriteAt(data, offset)
	if e := f.Close(); err == nil {
		err = e
	}
	if err != nil {
		return nil, err
	}
	pos, found := slices.BinarySearch(j.Parts, int(index))
	if !found {
		j.Parts = slices.Insert(j.Parts, pos, int(index))
		j.UploadedBytes += length
		j.Phase = fmt.Sprintf("上传中 %.0f%%…", float64(j.UploadedBytes)*100/float64(j.TotalBytes))
		if err := j.save(s.Store.DB); err != nil {
			j.Parts = slices.Delete(j.Parts, pos, pos+1)
			j.UploadedBytes -= length
			return nil, err
		}
		s.notify(j, len(j.Parts) == 1 || len(j.Parts) == j.PartCount)
	}
	return row{"id": j.ID, "index": index, "receivedCount": len(j.Parts), "partCount": j.PartCount, "uploadedBytes": j.UploadedBytes, "totalBytes": j.TotalBytes}, nil
}

func verifyHash(j *importJob) error {
	f, err := os.Open(j.Path)
	if err != nil {
		return err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return err
	}
	if hex.EncodeToString(h.Sum(nil)) != j.SHA {
		return httpx.Fail(400, "导入包 SHA-256 校验失败，请重新上传。", "checksum_mismatch")
	}
	return nil
}

func (s *Service) completeUpload(r *http.Request, a store.Actor) (row, error) {
	p := &s.imports
	p.mu.Lock()
	defer p.mu.Unlock()
	j, err := s.uploadLocked(r, a)
	if err != nil {
		return nil, err
	}
	if j.Status != "uploading" {
		return j.dto(p.queue, p.active.Load()), nil
	}
	if len(j.Parts) != j.PartCount {
		missing := []int{}
		// Bound error responses even for 100 GiB sessions with 1 KiB parts.
		for i, k := 0, 0; i < j.PartCount && len(missing) < 65536; i++ {
			if k < len(j.Parts) && j.Parts[k] == i {
				k++
			} else {
				missing = append(missing, i)
			}
		}
		problem := httpx.Fail(400, fmt.Sprintf("尚有 %d 个分片未上传。", j.PartCount-len(j.Parts)), "incomplete_parts")
		problem.MissingParts = missing
		return nil, problem
	}
	if j.SHA != "" {
		j.verifying = true
		p.mu.Unlock()
		err = verifyHash(j)
		p.mu.Lock()
		j.verifying = false
		if err != nil {
			return nil, err
		}
		if j != p.jobs[j.ID] {
			return nil, notFound()
		}
	}
	next := *j
	next.Actor = a
	if err := s.checkTarget(s.Store.DB, &next); err != nil {
		return nil, err
	}
	if err := s.enqueue(&next); err != nil {
		return nil, err
	}
	return next.dto(p.queue, p.active.Load()), nil
}

// Caller holds imports.mu. Durable acceptance precedes visibility to worker.
func (s *Service) enqueue(j *importJob) error {
	p := &s.imports
	for _, prev := range p.jobs {
		if prev.UserID == j.UserID && prev.Status != "uploading" {
			return httpx.Fail(409, "你已有导入任务进行中。", "conflict")
		}
	}
	j.Status, j.Phase, j.Parts = "queued", "等待队列…", nil
	if err := j.save(s.Store.DB); err != nil {
		return err
	}
	p.jobs[j.ID] = j
	p.queue = append(p.queue, j.ID)
	s.notify(j, true)
	select {
	case p.wake <- struct{}{}:
	default:
	}
	return nil
}
