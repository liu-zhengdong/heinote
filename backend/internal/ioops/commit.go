package ioops

import (
	"bytes"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"maps"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/collab"
	"github.com/liu-zhengdong/heinote/backend/internal/core"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

type stagedFile struct {
	name, path, mime, hash string
	size                   int64
}

var unsafeSegment = regexp.MustCompile("[^a-zA-Z0-9_.-]+")
var attachmentTypes = map[string]string{
	".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp",
	".svg": "image/svg+xml", ".avif": "image/avif", ".bmp": "image/bmp", ".pdf": "application/pdf",
	".mp3": "audio/mpeg", ".mp4": "video/mp4", ".zip": "application/zip", ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
}

func (b *builder) attachment(relative, name, mime string, data []byte) (row, error) {
	return b.attachmentFrom(relative, name, mime, bytes.NewReader(data))
}

func (b *builder) attachmentFrom(relative, name, mime string, src io.Reader) (row, error) {
	if err := b.ctx.Err(); err != nil {
		return nil, err
	}
	if !validPath(relative) {
		return nil, errors.New("附件路径无效。")
	}
	if mime == "" {
		mime = attachmentTypes[strings.ToLower(path.Ext(name))]
	}
	if mime == "" {
		mime = "application/octet-stream"
	}
	parts := strings.Split(relative, "/")
	for i, part := range parts {
		parts[i] = unsafeSegment.ReplaceAllString(part, "-")
	}
	rel := "files/" + b.job.ID + "/" + strings.Join(parts, "/")
	// Sanitization can collapse distinct Unicode filenames.
	if relative != strings.Join(parts, "/") || !core.ValidStoredFilePath(rel) {
		rel = "files/" + b.job.ID + "/" + httpx.SHA256Hex(relative)[:24]
		if ext := path.Ext(parts[len(parts)-1]); core.ValidStoredFilePath(rel + ext) {
			rel += ext
		}
	}
	f, err := os.CreateTemp(filepath.Dir(b.job.Path), "blob-*")
	if err != nil {
		return nil, err
	}
	h := sha256.New()
	limit := store.CurrentFileUploadLimits().MaxFileBytes
	n, err := io.Copy(io.MultiWriter(f, h), io.LimitReader(src, limit+1))
	if err == nil {
		err = f.Sync()
	}
	if e := f.Close(); err == nil {
		err = e
	}
	if err != nil {
		return nil, err
	}
	if n > limit {
		return nil, errors.New("导入附件超过大小限制。")
	}
	digest := hex.EncodeToString(h.Sum(nil))
	b.files = append(b.files, stagedFile{f.Name(), rel, mime, digest, n})
	out := row{"path": rel, "name": name, "type": mime, "size": float64(n), "owner": b.job.UserID}
	if external(b.job.TargetScope) != "personal" {
		out["space"] = b.job.TargetScope
	}
	return out, nil
}

// Revalidate the durable account, token and current membership while holding
// the same transaction that writes pages. No previous scope check is a grant.
func (s *Service) checkTarget(q store.Querier, j *importJob) error {
	a := j.Actor
	var disabled bool
	if err := q.QueryRow("SELECT disabled FROM users WHERE id=?", j.UserID).Scan(&disabled); err != nil || disabled {
		return httpx.Fail(403, "账号已停用或不存在。", "account_disabled")
	}
	if a.TokenID != "" {
		var access string
		var allowed sql.NullString
		if err := q.QueryRow("SELECT access,allowed_scopes FROM tokens WHERE id=? AND user_id=?", a.TokenID, j.UserID).Scan(&access, &allowed); err != nil || access != "write" {
			return httpx.Fail(403, "令牌已失效或失去写入权限。", "read_only")
		}
		if allowed.Valid {
			var scopes []string
			if json.Unmarshal([]byte(allowed.String), &scopes) != nil || !s.Store.ScopeAllowed(store.Actor{User: a.User, TokenAllowedScopes: scopes}, j.TargetScope) {
				return httpx.Fail(403, "令牌未获目标空间授权。", "scope_forbidden")
			}
		}
	}
	scope, err := s.Store.ScopeQ(q, a, external(j.TargetScope), true)
	if err != nil {
		return err
	}
	if scope != j.TargetScope {
		return httpx.Fail(403, "无权访问目标空间。", "forbidden")
	}
	if j.ParentID == "" && external(scope) != "personal" && !s.Store.OwnsScopeQ(q, a, scope) {
		return httpx.Fail(403, "只有所有者可以在共享空间顶层导入页面。", "owner_required")
	}
	seen := map[string]bool{}
	for id := j.ParentID; id != ""; {
		if seen[id] {
			return httpx.Fail(409, "目标页面层级循环。", "conflict")
		}
		seen[id] = true
		p, err := s.Store.RecordQ(q, scope, "pages", id)
		if err != nil {
			return err
		}
		if p == nil || p["purging"] == true {
			return httpx.Fail(404, "父页面不存在。", "not_found")
		}
		if id == j.ParentID && p["kind"] != nil && p["kind"] != "document" {
			return httpx.Fail(400, "父页面必须是文档页面。", "bad_request")
		}
		if p["archived"] == true || p["shelved"] == true {
			return httpx.Fail(409, "目标父页面已归档或已放入回收站。", "conflict")
		}
		if dest, _ := p["share_space_id"].(string); dest != "" && dest != scope {
			return httpx.Fail(409, "目标页面所属空间已更改。", "conflict")
		}
		id, _ = p["parent_id"].(string)
	}
	return nil
}

func (b *builder) commit() error {
	s, j := b.s, b.job
	b.report["pages"], b.report["attachments"] = len(b.pages), len(b.files)
	if j.ParentID != "" {
		b.report["parentPageId"] = j.ParentID
	}
	if len(b.pages) == 0 {
		return errors.New("没有可导入的页面。")
	}
	return s.Store.Collab.Transaction("", func(batch *collab.Batch) error {
		tx := batch.Tx
		if err := s.checkTarget(tx, j); err != nil {
			return err
		}
		stamp := httpx.NowISO()
		for _, page := range b.pages {
			if err := b.ctx.Err(); err != nil {
				return err
			}
			if err := b.writePage(tx, page, stamp); err != nil {
				return err
			}
		}
		for _, f := range b.files {
			if err := s.Store.Files.IndexFile(tx, j.TargetScope, f.path, f.mime, f.size, f.hash); err != nil {
				return err
			}
		}
		if j.Actor.TokenID != "" {
			_, err := tx.Exec("INSERT INTO token_events(id,token_id,action,page_id,page_title,created_at) VALUES(?,?,'import',?,?,?)", newID("evt"), j.Actor.TokenID, b.report["rootPageId"], b.report["title"], stamp)
			if err != nil {
				return err
			}
		}
		j.Result, j.Status, j.Path = b.report, "done", ""
		if err := j.save(tx); err != nil {
			return err
		}
		// Perform all database validation, including quota, before publishing
		// immutable bytes. A crash after publish is reconciled by FileStore.Open.
		subject, err := s.subject(tx, j.TargetScope)
		if err != nil {
			return err
		}
		if q := s.Store.QuotaQ(tx, subject); !s.Store.QuotaSuspended && q.Used > q.Limit {
			return httpx.Fail(413, "导入后超出存储限额。", "quota_exceeded")
		}
		for _, f := range b.files {
			dest := s.Store.Files.BlobPath(f.hash)
			if err := os.MkdirAll(filepath.Dir(dest), 0700); err != nil {
				return err
			}
			if _, err := os.Stat(dest); os.IsNotExist(err) {
				if err := os.Rename(f.name, dest); err != nil {
					return err
				}
			} else if err != nil {
				return err
			}
		}
		batch.NoteScope(j.TargetScope)
		return nil
	})
}

func (b *builder) writePage(tx *sql.Tx, page *pageBuild, stamp string) error {
	if page.Kind == "" {
		page.Kind = "document"
	}
	j := b.job
	name := j.Actor.User.DisplayName
	p := row{"id": page.ID, "title_content": core.StoredRuns(core.InlineFromText(page.Title, nil)), "icon": "", "kind": page.Kind,
		"created_at": stamp, "updated_at": stamp, "created_by": name, "updated_by": name}
	if page.ParentID != "" {
		p["parent_id"] = page.ParentID
	}
	maps.Copy(p, page.Fields)
	// All IDs are newly allocated by the builders. Fail on collisions instead
	// of overwriting any prior data; raw records still pass schema validation.
	put := func(collection, id string, value row) error {
		if err := store.ValidateStrictFields(collection, value); err != nil {
			return err
		}
		raw, err := store.MarshalCanonicalJSON(value)
		if err != nil {
			return err
		}
		_, err = tx.Exec("INSERT INTO records(scope,collection,id,value) VALUES(?,?,?,?)", j.TargetScope, collection, id, string(raw))
		return err
	}
	if err := put("pages", page.ID, p); err != nil {
		return err
	}
	for _, blk := range page.Blocks {
		id, _ := blk["id"].(string)
		if id == "" {
			return errors.New("导入块缺少标识。")
		}
		blk["page"] = page.ID
		if err := put("blocks", store.BlockRecordID(page.ID, id), blk); err != nil {
			return err
		}
	}
	return nil
}
