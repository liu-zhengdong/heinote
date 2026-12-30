package ioops

import (
	"context"
	"database/sql"
	"encoding/json"
	"log"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

const uploadTTL = 24 * time.Hour

// Only active jobs are resident. The worker builds against a private copy,
// so polling and cancellation never touch mutable parser state.
type pipeline struct {
	mu                 sync.Mutex
	jobs               map[string]*importJob
	queue              []string
	wake               chan struct{}
	active, committing atomic.Bool
}

type importJob struct {
	ID, UserID, Source, Status, Phase, TargetScope, ParentID, Title string
	Path, SHA, Problem                                              string
	TotalBytes, UploadedBytes, PartSize, Created, Updated           int64
	PartCount, Done, Total                                          int
	Parts                                                           []int
	Options, Result                                                 row
	Dismissed                                                       bool
	Actor                                                           store.Actor
	cancel                                                          context.CancelFunc
	verifying                                                       bool
	lastNotify                                                      int64
}

var defaultTitle = map[string]string{"notion": "Notion 导入", "obsidian": "Obsidian 导入", "onenote": "OneNote 导入", "folder": "本地文件夹导入"}

func external(scope string) string {
	if strings.HasPrefix(scope, "user:") {
		return "personal"
	}
	return scope
}

func (j *importJob) dto(queue []string, active bool) row {
	d := row{"id": j.ID, "source": j.Source, "status": j.Status, "phase": j.Phase, "done": j.Done, "total": j.Total,
		"targetScope": external(j.TargetScope), "title": j.Title, "totalBytes": j.TotalBytes, "partSize": j.PartSize,
		"partCount": j.PartCount, "uploadedBytes": j.UploadedBytes, "created": j.Created, "updatedAt": j.Updated, "dismissed": j.Dismissed}
	if j.Actor.User.ID != "" {
		who := row{"userId": j.UserID, "displayName": j.Actor.AsAuthor()}
		if j.Actor.TokenID != "" {
			who["tokenId"] = j.Actor.TokenID
		}
		if j.Actor.Avatar != "" {
			who["avatar"] = j.Actor.Avatar
		}
		d["initiator"] = who
	}
	if j.Status == "uploading" {
		d["receivedParts"] = append([]int{}, j.Parts...)
		d["expiresAt"] = j.Created + uploadTTL.Milliseconds()
	}
	if j.Status == "queued" {
		pos := slices.Index(queue, j.ID) + 1
		if active {
			pos++
		}
		d["queuePosition"] = pos
	}
	if j.ParentID != "" {
		d["parentId"] = j.ParentID
	}
	if j.Problem != "" {
		d["error"] = j.Problem
	}
	if j.Result != nil {
		d["result"] = j.Result
	}
	if j.Options != nil {
		d["options"] = j.Options
	}
	return d
}

const jobColumns = `id,user_id,source,status,error,result,done,total,created,target_scope,parent_id,title,
 total_bytes,part_size,part_count,received_parts,uploaded_bytes,sha256,archive_path,options_json,actor_json,updated_at,dismissed`

func jsonField(v any) any {
	b, _ := json.Marshal(v)
	if string(b) == "null" {
		return nil
	}
	return string(b)
}
func (j *importJob) save(q store.Querier) error {
	j.Updated = time.Now().UnixMilli()
	who := row{"user": j.Actor.User, "tokenId": j.Actor.TokenID, "displayName": j.Actor.AsAuthor(), "avatar": j.Actor.Avatar}
	_, err := q.Exec("INSERT INTO import_jobs("+jobColumns+`) VALUES(?,?,?,?,NULLIF(?,''),?,?,?,?,?,NULLIF(?,''),?,?,?,?,?,?,NULLIF(?,''),NULLIF(?,''),?,?,?,?)
 ON CONFLICT(id) DO UPDATE SET status=excluded.status,error=excluded.error,result=excluded.result,
 done=excluded.done,total=excluded.total,title=excluded.title,received_parts=excluded.received_parts,
 uploaded_bytes=excluded.uploaded_bytes,archive_path=excluded.archive_path,actor_json=excluded.actor_json,
 updated_at=excluded.updated_at,dismissed=excluded.dismissed`,
		j.ID, j.UserID, j.Source, j.Status, j.Problem, jsonField(j.Result), j.Done, j.Total, j.Created, j.TargetScope, j.ParentID, j.Title,
		j.TotalBytes, j.PartSize, j.PartCount, jsonField(j.Parts), j.UploadedBytes, j.SHA, j.Path, jsonField(j.Options), jsonField(who), j.Updated, j.Dismissed)
	return err
}

func (s *Service) loadJobs(where string, args ...any) ([]*importJob, error) {
	rs, err := s.Store.DB.Query("SELECT "+jobColumns+" FROM import_jobs WHERE "+where, args...)
	if err != nil {
		return nil, err
	}
	defer rs.Close()
	var jobs []*importJob
	for rs.Next() {
		j := &importJob{}
		var problem, scope, parent, title, sha, path sql.NullString
		var total, size, count, uploaded, updated sql.NullInt64
		var result, parts, opts, actor []byte
		err = rs.Scan(&j.ID, &j.UserID, &j.Source, &j.Status, &problem, &result, &j.Done, &j.Total, &j.Created,
			&scope, &parent, &title, &total, &size, &count, &parts, &uploaded, &sha, &path, &opts, &actor, &updated, &j.Dismissed)
		if err != nil {
			return nil, err
		}
		j.Problem, j.TargetScope, j.ParentID, j.Title, j.SHA, j.Path = problem.String, scope.String, parent.String, title.String, sha.String, path.String
		j.TotalBytes, j.PartSize, j.PartCount, j.UploadedBytes, j.Updated = total.Int64, size.Int64, int(count.Int64), uploaded.Int64, updated.Int64
		if j.TargetScope == "" {
			j.TargetScope = "user:" + j.UserID
		}
		if j.Title == "" {
			j.Title = defaultTitle[j.Source]
		}
		if j.Status == "done" {
			j.Phase = "完成"
		}
		if j.Status == "uploading" {
			j.Phase = "等待上传分片…"
		}
		_ = json.Unmarshal(actor, &j.Actor)
		_ = json.Unmarshal(parts, &j.Parts)
		_ = json.Unmarshal(opts, &j.Options)
		_ = json.Unmarshal(result, &j.Result)
		jobs = append(jobs, j)
	}
	return jobs, rs.Err()
}

func (s *Service) jobLocked(id string) (*importJob, error) {
	if j := s.imports.jobs[id]; j != nil {
		return j, nil
	}
	jobs, err := s.loadJobs("id=?", id)
	if err != nil {
		return nil, err
	}
	if len(jobs) == 0 {
		return nil, notFound()
	}
	return jobs[0], nil
}
func notFound() error { return httpx.Fail(404, "导入任务不存在。", "not_found") }

func (s *Service) canSee(j *importJob, a store.Actor) bool {
	if !s.Store.ScopeAllowed(a, j.TargetScope) {
		return false
	}
	if a.User.ID == j.UserID {
		return true
	}
	if external(j.TargetScope) == "personal" {
		return false
	}
	role, err := s.Store.RoleQ(s.Store.DB, a, j.TargetScope)
	return err == nil && role != "viewer"
}

func (s *Service) notify(j *importJob, force bool) {
	if s.Hub == nil {
		return
	}
	now := time.Now().UnixMilli()
	if force || now-j.lastNotify >= 300 {
		j.lastNotify = now
		s.Hub.NotifyImportUpdate(j.TargetScope, j.UserID)
	}
}
func (s *Service) jobDir(id string) string { return filepath.Join(s.Store.DataDir, "imports", id) }
func (s *Service) cleanJob(id string) {
	if strings.HasPrefix(id, "import_") && filepath.Base(id) == id {
		if err := os.RemoveAll(s.jobDir(id)); err != nil {
			log.Printf("清理导入目录失败 %v", err)
		}
	}
}

func (s *Service) restoreImports() {
	p := &s.imports
	p.mu.Lock()
	defer p.mu.Unlock()
	db := s.Store.DB
	now := time.Now()
	if _, err := db.Exec("UPDATE import_jobs SET status='failed',error='服务重启，导入中止。',archive_path=NULL,updated_at=? WHERE status IN ('queued','scanning','importing','committing')", now.UnixMilli()); err != nil {
		log.Printf("恢复导入任务失败 %v", err)
		return
	}
	_, _ = db.Exec("DELETE FROM import_jobs WHERE created<? AND status!='uploading'", now.Add(-7*24*time.Hour).UnixMilli())
	jobs, err := s.loadJobs("status='uploading'")
	if err != nil {
		log.Printf("读取未完成导入失败 %v", err)
		return
	}
	clear(p.jobs)
	p.queue = nil
	for _, j := range jobs {
		name := "archive.zip"
		if j.Source == "onenote" {
			name = "archive.bin"
		}
		// Never use an absolute path inherited from another machine's backup.
		j.Path = filepath.Join(s.jobDir(j.ID), name)
		p.jobs[j.ID] = j
	}
	s.expireLocked()
	dirs, _ := os.ReadDir(s.jobDir(""))
	for _, dir := range dirs {
		if dir.IsDir() && p.jobs[dir.Name()] == nil {
			s.cleanJob(dir.Name())
		}
	}
}

func (s *Service) expireLocked() {
	cutoff := time.Now().Add(-uploadTTL).UnixMilli()
	for _, j := range s.imports.jobs {
		if j.Status != "uploading" || j.verifying {
			continue
		}
		st, err := os.Lstat(j.Path)
		if j.Created <= cutoff || err != nil || !st.Mode().IsRegular() || st.Size() != j.TotalBytes ||
			filepath.Base(j.ID) != j.ID || !strings.HasPrefix(j.ID, "import_") || j.PartSize < 1024 || j.TotalBytes < 22 || j.PartCount != int((j.TotalBytes-1)/j.PartSize+1) {
			if err := s.failLocked(j, "上传会话已过期。"); err != nil {
				log.Print(err)
			}
		}
	}
}
func (s *Service) failLocked(j *importJob, message string) error {
	failed := *j
	failed.Status, failed.Problem, failed.Path, failed.Parts = "failed", message, "", nil
	if err := failed.save(s.Store.DB); err != nil {
		return err
	}
	if j.cancel != nil {
		j.cancel()
	} else {
		s.cleanJob(j.ID)
	}
	delete(s.imports.jobs, j.ID)
	if idx := slices.Index(s.imports.queue, j.ID); idx >= 0 {
		s.imports.queue = slices.Delete(s.imports.queue, idx, idx+1)
	}
	s.notify(j, true)
	return nil
}

func (s *Service) cancelJob(a store.Actor, id string, dismiss bool) error {
	p := &s.imports
	p.mu.Lock()
	defer p.mu.Unlock()
	j, err := s.jobLocked(id)
	if err != nil {
		return err
	}
	if !s.canSee(j, a) {
		return notFound()
	}
	if dismiss {
		if j.Status != "failed" && j.Status != "done" {
			return httpx.Fail(409, "进行中的导入请使用取消操作。", "conflict")
		}
		_, err := s.Store.DB.Exec("UPDATE import_jobs SET dismissed=1,updated_at=? WHERE id=?", time.Now().UnixMilli(), id)
		if err == nil {
			s.notify(j, true)
		}
		return err
	}
	if j.Status == "failed" || j.Status == "done" {
		return notFound()
	}
	if j.Status == "committing" {
		return httpx.Fail(409, "正在提交导入，无法取消。", "conflict")
	}
	return s.failLocked(j, "已取消。")
}

func (s *Service) listJobs(a store.Actor) ([]row, error) {
	p := &s.imports
	p.mu.Lock()
	defer p.mu.Unlock()
	jobs, err := s.loadJobs("dismissed=0 AND (status='failed' OR (status='done' AND updated_at>=?)) ORDER BY created DESC LIMIT 100", time.Now().Add(-10*time.Minute).UnixMilli())
	if err != nil {
		return nil, err
	}
	for _, j := range p.jobs {
		jobs = append(jobs, j)
	}
	slices.SortFunc(jobs, func(a, b *importJob) int { return int(b.Created - a.Created) })
	out := []row{}
	for _, j := range jobs {
		if p.jobs[j.ID] != nil && p.jobs[j.ID] != j {
			continue
		}
		if s.canSee(j, a) {
			out = append(out, j.dto(p.queue, p.active.Load()))
		}
	}
	return out, nil
}

func (s *Service) getJob(a store.Actor, id string, owner bool) (row, error) {
	p := &s.imports
	p.mu.Lock()
	defer p.mu.Unlock()
	j, err := s.jobLocked(id)
	if err != nil {
		return nil, err
	}
	if (owner && a.User.ID != j.UserID) || !s.canSee(j, a) {
		return nil, notFound()
	}
	return j.dto(p.queue, p.active.Load()), nil
}
