package ioops

import (
	"archive/zip"
	"bufio"
	"context"
	"database/sql"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/core"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/ot"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

type exportPart struct {
	scope, label, dir string
	pages             []*core.NotePage
	records           map[string][]rawRecord
	purging           map[string]struct{}
	files             []store.FileMeta
}

func (s *Service) HandleExport(w http.ResponseWriter, r *http.Request) {
	if err := s.export(w, r); err != nil {
		httpx.WriteError(w, err)
	}
}

func (s *Service) export(w http.ResponseWriter, r *http.Request) error {
	a, err := s.Actor(r)
	if err != nil {
		return err
	}
	q := r.URL.Query()
	space := strings.TrimSpace(q.Get("space"))
	if len(q) > 0 && (len(q) != 1 || len(q["space"]) != 1 || space == "" || ot.UTF16Len(space) > 256) {
		return httpx.Fail(400, "导出空间参数无效。", "bad_request")
	}
	if space != "" {
		space, err = s.Store.ScopeQ(s.Store.DB, a, space, false)
		if err != nil {
			return err
		}
	}
	s.exportMu.Lock()
	if s.exporting[a.User.ID] {
		s.exportMu.Unlock()
		return httpx.Fail(429, "你已有一个导出任务正在进行，请等待完成后重试。", "export_busy")
	}
	if len(s.exporting) >= 2 {
		s.exportMu.Unlock()
		return httpx.Fail(503, "当前站点导出任务较忙，请稍后再试。", "export_busy")
	}
	s.exporting[a.User.ID] = true
	s.exportMu.Unlock()
	defer func() { s.exportMu.Lock(); delete(s.exporting, a.User.ID); s.exportMu.Unlock() }()
	parts, titles, err := s.exportSnapshot(r, a, space)
	if err != nil {
		return err
	}
	w.Header().Set("Content-Type", "application/zip")
	w.Header().Set("Content-Disposition", `attachment; filename="notes-export-`+time.Now().UTC().Format(time.DateOnly)+`.zip"`)
	if err = s.writeExport(w, a, parts, titles); err != nil {
		// Never append an HTTP error document to a partially streamed archive.
		panic(http.ErrAbortHandler)
	}
	return nil
}

func (s *Service) exportSnapshot(r *http.Request, a store.Actor, only string) ([]*exportPart, map[string]string, error) {
	return s.exportSnapshotCtx(r.Context(), a, only)
}

// WriteAccountExport streams the account (or single-scope) ZIP archive directly
// into out, used by desktop native export to save straight to disk.
func (s *Service) WriteAccountExport(ctx context.Context, out io.Writer, a store.Actor, only string) error {
	parts, titles, err := s.exportSnapshotCtx(ctx, a, only)
	if err != nil {
		return err
	}
	return s.writeExport(out, a, parts, titles)
}

func (s *Service) exportSnapshotCtx(ctx context.Context, a store.Actor, only string) ([]*exportPart, map[string]string, error) {
	tx, err := s.Store.DB.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, nil, err
	}
	defer tx.Rollback()
	parts, err := s.exportScopes(tx, a, only)
	if err != nil {
		return nil, nil, err
	}
	planes := map[string]core.PlaneRecords{}
	for _, part := range parts {
		plane, err := part.read(tx)
		if err != nil {
			return nil, nil, err
		}
		planes[external(part.scope)] = plane
	}
	if err = tx.Commit(); err != nil {
		return nil, nil, err
	}
	// Release the sole SQLite connection before rendering or writing to a slow client.
	projector := core.NewProjector()
	pages := projector.Project(planes, nil).Pages
	purging := core.PurgingPageIDs(pages)
	titles := map[string]string{}
	for _, part := range parts {
		part.purging = purging
		plane := external(part.scope)
		for id, p := range planes[plane].Pages {
			if p["purging"] == true {
				purging[id] = struct{}{}
			}
			if _, skip := purging[id]; skip {
				continue
			}
			if page := pages[id]; page != nil && projector.PagePlanes[id] == plane && (page.ShareSpaceID == "" || page.ShareSpaceID == part.scope) {
				titles[id] = core.PageName(page, nil)
				part.pages = append(part.pages, page)
			}
		}
	}
	return parts, titles, nil
}

func (s *Service) exportScopes(tx *sql.Tx, a store.Actor, only string) ([]*exportPart, error) {
	parts := []*exportPart{}
	dirs := namer{}
	add := func(scope, label, dir string) {
		if (only == "" || only == scope) && s.Store.ScopeAllowed(a, scope) {
			parts = append(parts, &exportPart{scope: scope, label: label, dir: dirs.claim(dir, false)})
		}
	}
	add("user:"+a.User.ID, "个人笔记", "个人笔记")
	rs, err := tx.Query("SELECT s.id,s.name FROM spaces s JOIN members m ON s.id=m.space_id WHERE m.user_id=? ORDER BY s.name,s.id", a.User.ID)
	if err != nil {
		return nil, err
	}
	defer rs.Close()
	for rs.Next() {
		var id, name string
		if err = rs.Scan(&id, &name); err != nil {
			return nil, err
		}
		add(id, name, "空间-"+safeName(name))
	}
	return parts, rs.Err()
}

// Retain the exact stored JSON. Only pages and blocks require a decoded
// projection. History payloads never pass through float64 or a JSON encoder.
type rawRecord struct {
	id, page string
	data     []byte
}

var exportCollections = []string{"pages", "blocks", "versions", "workspace_settings"}

func (part *exportPart) read(tx *sql.Tx) (core.PlaneRecords, error) {
	plane := core.EmptyPlane()
	part.records = make(map[string][]rawRecord)
	for _, col := range exportCollections {
		records, err := part.readRows(tx, col, plane)
		if err != nil {
			return plane, err
		}
		part.records[col] = records
	}
	rs, err := tx.Query("SELECT path,hash,size FROM files WHERE scope=? ORDER BY path", part.scope)
	if err != nil {
		return plane, err
	}
	defer rs.Close()
	for rs.Next() {
		var f store.FileMeta
		if err = rs.Scan(&f.Path, &f.Hash, &f.Size); err != nil {
			return plane, err
		}
		part.files = append(part.files, f)
	}
	return plane, rs.Err()
}

func (part *exportPart) readRows(tx *sql.Tx, col string, plane core.PlaneRecords) ([]rawRecord, error) {
	rs, err := tx.Query("SELECT id,value,COALESCE(json_extract(value,'$.page'),'') FROM records WHERE scope=? AND collection=? ORDER BY id", part.scope, col)
	if err != nil {
		return nil, err
	}
	defer rs.Close()
	var out []rawRecord
	for rs.Next() {
		var rec rawRecord
		if err = rs.Scan(&rec.id, &rec.data, &rec.page); err != nil {
			return nil, err
		}
		if col == "pages" || col == "blocks" {
			var value row
			if err = json.Unmarshal(rec.data, &value); err != nil {
				return nil, err
			}
			if col == "pages" {
				plane.Pages[rec.id] = value
				rec.page = rec.id
			} else {
				plane.Blocks[rec.id] = value
			}
		}
		out = append(out, rec)
	}
	return out, rs.Err()
}

// Stream a record at a time. Encoding an entire workspace in one call to
// Encoder.Encode would allocate a second buffer as large as records.json.
func (part *exportPart) writeRecords(z *zip.Writer) error {
	dst, err := z.CreateHeader(&zip.FileHeader{Name: part.dir + "/records.json", Method: zip.Store})
	if err != nil {
		return err
	}
	w := bufio.NewWriter(dst)
	w.WriteByte('{')
	for i, col := range exportCollections {
		if i > 0 {
			w.WriteByte(',')
		}
		w.WriteString(`"` + col + `":{`)
		first := true
		for _, r := range part.records[col] {
			if _, skip := part.purging[r.page]; skip {
				continue
			}
			if !first {
				w.WriteByte(',')
			}
			first = false
			key, _ := json.Marshal(r.id)
			w.Write(key)
			w.WriteByte(':')
			if _, err = w.Write(r.data); err != nil {
				return err
			}
		}
		w.WriteByte('}')
	}
	w.WriteByte('}')
	return w.Flush()
}

func zipAdd(z *zip.Writer, name string, src io.Reader) error {
	dst, err := z.CreateHeader(&zip.FileHeader{Name: name, Method: zip.Store})
	if err != nil {
		return err
	}
	_, err = io.Copy(dst, src)
	return err
}
func zipJSON(z *zip.Writer, name string, v any) error {
	dst, err := z.CreateHeader(&zip.FileHeader{Name: name, Method: zip.Store})
	if err != nil {
		return err
	}
	enc := json.NewEncoder(dst)
	enc.SetEscapeHTML(false)
	return enc.Encode(v)
}

func (s *Service) writeExport(out io.Writer, a store.Actor, parts []*exportPart, titles map[string]string) error {
	z := zip.NewWriter(out)
	var readme strings.Builder
	readme.WriteString("# 小黑笔记导出\n\n每个目录对应一个可见范围（个人笔记或空间）：\n\n")
	for _, part := range parts {
		readme.WriteString("- " + part.dir + "/ — " + part.label + "：pages/ 页面、trash/ 回收站、attachments/ 图片与文件、records.json 原始记录（含历史版本）\n")
	}
	readme.WriteString("\nexport.json 说明导出的范围与时间。Markdown 图片和附件链接指向本压缩包内的 attachments/。\n")
	if err := zipAdd(z, "README.md", strings.NewReader(readme.String())); err != nil {
		return err
	}
	missing, scopes := []string{}, []row{}
	for _, part := range parts {
		if err := part.writePages(z, titles); err != nil {
			return err
		}
		for _, f := range part.files {
			rel := cleanAttachment(f.Path)
			if rel == "" {
				continue
			}
			name := part.dir + "/attachments/" + rel
			if len(f.Hash) != 64 || strings.ContainsAny(f.Hash, "/\\") {
				missing = append(missing, name)
				continue
			}
			file, err := os.Open(s.Store.Files.BlobPath(f.Hash))
			if err != nil {
				missing = append(missing, name)
				continue
			}
			err = zipAdd(z, name, file)
			file.Close()
			if err != nil {
				return err
			}
		}
		if err := part.writeRecords(z); err != nil {
			return err
		}
		scopes = append(scopes, row{"scope": part.scope, "label": part.label, "directory": part.dir, "pages": len(part.pages), "attachments": len(part.files)})
	}
	if err := zipJSON(z, "export.json", row{"version": 1, "generated_at": httpx.NowISO(), "account": row{"handle": a.User.Handle, "display_name": a.User.DisplayName}, "scopes": scopes, "missing": missing}); err != nil {
		return err
	}
	return z.Close()
}
