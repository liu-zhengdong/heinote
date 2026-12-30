package workspace

import (
	"cmp"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
)

func (s *Service) adminDisk() row {
	var sqlite, attachments int64
	dir := s.Store.DataDir
	for _, name := range []string{"notes.sqlite", "notes.sqlite-wal", "notes.sqlite-shm"} {
		if f, err := os.Stat(filepath.Join(dir, name)); err == nil {
			sqlite += f.Size()
		}
	}
	_ = filepath.WalkDir(filepath.Join(dir, "attachments"), func(path string, d fs.DirEntry, err error) error {
		if err == nil && d.Type().IsRegular() {
			if info, e := d.Info(); e == nil {
				attachments += info.Size()
			}
		}
		return nil
	})
	disk := row{"databaseBytes": sqlite, "attachmentsBytes": attachments, "freeBytes": nil}
	if n, ok := freeDiskBytes(dir); ok {
		disk["freeBytes"] = n
	}
	return disk
}

func (s *Service) adminUsageTotals() (row, []row, error) {
	personal, kb, _ := s.Store.QuotaDefaultsQ(s.Store.DB)
	rows, err := adminRows(s.Store.DB, adminUsage+` SELECT kind,id,used,cap AS "limit",source,
 max(0,used-cap) AS "over",
 CASE WHEN kind='kb' THEN '团队知识库「'||name||'」' ELSE '「'||name||'」的个人空间' END label FROM usage`, personal, kb)
	if err != nil {
		return nil, nil, err
	}
	var userBytes, kbBytes int64
	over := []row{}
	for _, r := range rows {
		if r["kind"] == "kb" {
			kbBytes += r["used"].(int64)
		} else {
			userBytes += r["used"].(int64)
		}
		if r["over"].(int64) > 0 {
			over = append(over, r)
		}
	}
	return row{"personal": userBytes, "teams": kbBytes, "total": userBytes + kbBytes}, over, nil
}

func adminFileType(mime, path string) string {
	mime = strings.ToLower(mime)
	switch {
	case strings.HasPrefix(mime, "image/"):
		return "image"
	case strings.HasPrefix(mime, "video/"):
		return "video"
	case strings.HasPrefix(mime, "audio/"):
		return "audio"
	case mime == "application/pdf" || strings.HasPrefix(mime, "text/"):
		return "document"
	}
	for _, hint := range []string{"json", "xml", "word", "excel", "spreadsheet", "presentation", "powerpoint", "markdown"} {
		if strings.Contains(mime, hint) {
			return "document"
		}
	}
	ext := strings.ToLower(filepath.Ext(path))
	switch ext {
	case ".md", ".txt", ".pdf", ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx", ".csv", ".json", ".yaml", ".yml":
		return "document"
	case ".zip", ".tar", ".gz", ".tgz", ".7z", ".rar", ".bz2", ".xz":
		return "archive"
	}
	for _, hint := range []string{"zip", "tar", "gzip", "7z", "rar"} {
		if strings.Contains(mime, hint) {
			return "archive"
		}
	}
	return "other"
}

func (s *Service) adminFileTypes() (int64, []row, error) {
	buckets := []row{}
	byName := map[string]row{}
	for _, cat := range [][2]string{{"image", "图片"}, {"video", "视频"}, {"audio", "音频"}, {"document", "文档与文本"}, {"archive", "压缩包"}, {"other", "其他"}} {
		item := row{"category": cat[0], "label": cat[1], "count": 0, "bytes": int64(0)}
		buckets = append(buckets, item)
		byName[cat[0]] = item
	}
	rs, err := s.Store.DB.Query("SELECT min(type),min(path),min(size) FROM files GROUP BY hash")
	if err != nil {
		return 0, nil, err
	}
	defer rs.Close()
	var total int64
	for rs.Next() {
		var mime, path string
		var size int64
		if err := rs.Scan(&mime, &path, &size); err != nil {
			return 0, nil, err
		}
		entry := byName[adminFileType(mime, path)]
		entry["count"] = entry["count"].(int) + 1
		entry["bytes"] = entry["bytes"].(int64) + size
		total += size
	}
	slices.SortStableFunc(buckets, func(a, b row) int { return cmp.Compare(b["bytes"].(int64), a["bytes"].(int64)) })
	return total, buckets, rs.Err()
}

func (s *Service) adminStorage() (row, error) {
	q := s.Store.DB
	storage := s.adminDisk()
	var records, versions int64
	err := q.QueryRow(`SELECT coalesce(sum(length(CAST(value AS BLOB))) FILTER(WHERE collection!='versions'),0),
  coalesce(sum(length(CAST(value AS BLOB))) FILTER(WHERE collection='versions'),0) FROM records`).Scan(&records, &versions)
	if err != nil {
		return nil, err
	}
	storage["recordsBytes"], storage["versionsBytes"] = records, versions
	storage["filesBytes"], storage["fileTypes"], err = s.adminFileTypes()
	if err != nil {
		return nil, err
	}
	personal, kb, _ := s.Store.QuotaDefaultsQ(q)
	top, err := adminRows(q, adminUsage+`,
 ranked AS (SELECT kind,id,label,used,cap,row_number() OVER(PARTITION BY kind ORDER BY used DESC) pos FROM usage)
 SELECT kind,id,label,used,cap AS "limit",max(0,used-cap) AS "over" FROM ranked WHERE pos<=10 ORDER BY kind,pos`, personal, kb)
	if err != nil {
		return nil, err
	}
	users, teams := []row{}, []row{}
	for _, subject := range top {
		if subject["kind"] == "kb" {
			teams = append(teams, subject)
		} else {
			users = append(users, subject)
		}
		delete(subject, "kind")
	}
	storage["topUsers"], storage["topTeams"] = users, teams
	files, err := adminRows(q, adminScopes+`
 SELECT f.scope,coalesce(s.kind,'user') ownerKind,coalesce(s.id,f.scope) ownerId,
 coalesce(k.name,coalesce(nullif(u.display_name,''),u.handle)||' (@'||u.handle||')',f.scope) ownerLabel,
 f.path fileName,f.type,f.size,f.created_at createdAt
 FROM files f LEFT JOIN scopes s ON s.scope=f.scope LEFT JOIN users u ON s.kind='user' AND s.id=u.id
 LEFT JOIN spaces k ON s.kind='kb' AND s.id=k.id
 WHERE f.scope NOT LIKE 'avatar:%' ORDER BY f.size DESC LIMIT 20`)
	if err != nil {
		return nil, err
	}
	for _, f := range files {
		path := f["fileName"].(string)
		if i := strings.LastIndexByte(path, '/'); i >= 0 && i+1 < len(path) {
			f["fileName"] = path[i+1:]
		}
		f["category"] = adminFileType(f["type"].(string), path)
	}
	storage["largestFiles"] = files
	return storage, nil
}
