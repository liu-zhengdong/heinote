package workspace

import (
	"bytes"
	"cmp"
	"encoding/json"
	"net/http"
	"path"
	"slices"
	"strconv"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/core"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/ot"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

type filePage struct {
	ID       string `json:"id"`
	Title    string `json:"title"`
	Archived bool   `json:"archived"`
}

type fileItem struct {
	Path          string     `json:"path"`
	Name          string     `json:"name"`
	Type          string     `json:"type"`
	Category      string     `json:"category"`
	Size          int64      `json:"size"`
	CreatedAt     *string    `json:"createdAt"`
	Pages         []filePage `json:"pages"`
	InChat        bool       `json:"inChat"`
	OnlyInHistory bool       `json:"onlyInHistory"`
}

func fileCategory(name, mime string) string {
	mime = core.NormalizeMediaType(mime)
	ext := strings.ToLower(strings.TrimPrefix(fileExtPattern.FindString(trimPreview(name)), "."))
	in := func(keys string) bool { return ext != "" && strings.Contains(" "+keys+" ", " "+ext+" ") }
	has := func(keys ...string) bool {
		for _, key := range keys {
			if strings.Contains(mime, key) {
				return true
			}
		}
		return false
	}
	switch {
	case core.IsImageType(mime):
		return "image"
	case mime == "application/pdf" || ext == "pdf":
		return "pdf"
	case strings.HasPrefix(mime, "audio/"):
		return "audio"
	case strings.HasPrefix(mime, "video/"):
		return "video"
	case in("mp3 wav ogg m4a aac flac opus weba"):
		return "audio"
	case in("mp4 webm mov m4v ogv"):
		return "video"
	case in("xls xlsx ods numbers") || has("spreadsheet", "excel"):
		return "spreadsheet"
	case in("doc docx odt pages ppt pptx key") || has("wordprocessing", "msword", "presentation", "powerpoint"):
		return "document"
	case in("zip tar gz tgz bz2 xz 7z rar dmg iso") || has("zip", "tar", "gzip", "7z", "rar"):
		return "archive"
	case in("json js jsx mjs cjs ts tsx py go rs java kt swift c h cpp hpp cs rb php sh bash zsh fish yaml yml toml ini cfg conf sql graphql css scss less html htm xml vue svelte dockerfile makefile env") ||
		mime == "application/json" || mime == "application/javascript" || mime == "application/xml" || mime == "text/css" || mime == "text/html":
		return "code"
	case in("txt md markdown csv tsv log rtf") || strings.HasPrefix(mime, "text/"):
		return "text"
	default:
		return "other"
	}
}

func fileGroup(category string) string {
	switch category {
	case "spreadsheet", "text", "code", "pdf":
		return "document"
	case "video", "audio":
		return "media"
	}
	return category
}

func filePageTitle(v row) string {
	if title, _ := v["title"].(string); strings.TrimSpace(title) != "" {
		return strings.TrimSpace(title)
	}
	runs, _ := v["title_content"].([]any)
	var b strings.Builder
	for _, run := range runs {
		r, _ := run.(row)
		text, _ := r["text"].(string)
		b.WriteString(text)
	}
	if title := strings.TrimSpace(b.String()); title != "" {
		return title
	}
	return "未命名页面"
}

func walkFileRefs(value any, visit func(key, name string)) {
	_ = walkFiles(value, func(v row) error {
		if key, ok := v["path"].(string); ok && (strings.HasPrefix(key, "files/") || strings.HasPrefix(key, "chat/")) {
			name, _ := v["name"].(string)
			visit(key, strings.TrimSpace(name))
		}
		return nil
	})
}

// Scan a single scope in a fixed number of queries. SQLite reassembles each
// version in part order; Go only decodes one record or snapshot at a time.
func collectFileRefs(q store.Querier, scope string, items map[string]*fileItem) error {
	pages := map[string]filePage{}
	seen := map[[2]string]bool{}
	for _, source := range []struct{ kind, query string }{
		{"pages", "SELECT id,value FROM records WHERE scope=? AND collection='pages' ORDER BY id"},
		{"blocks", "SELECT id,value FROM records WHERE scope=? AND collection='blocks' AND (instr(value,'files/') OR instr(value,'chat/')) ORDER BY id"},
		{"chat", "SELECT page_id,attachments_json FROM page_messages WHERE scope=? AND attachments_json!='[]'"},
		{"versions", `SELECT '',group_concat(json_extract(value,'$.payload'),'' ORDER BY json_extract(value,'$.part')) FROM records
    WHERE scope=? AND collection='versions' AND json_valid(value) AND json_type(value,'$.payload')='text'
    GROUP BY json_extract(value,'$.page'), json_extract(value,'$.version'), json_extract(value,'$.generation')`},
	} {
		// catscoop:allow 固定 4 条异构表扫描（pages/blocks/chat/versions），非 N+1
		rows, err := q.Query(source.query, scope)
		if err != nil {
			return err
		}
		for rows.Next() {
			var id string
			var data []byte
			if err := rows.Scan(&id, &data); err != nil {
				rows.Close()
				return err
			}
			if source.kind == "versions" && !bytes.Contains(data, []byte("files/")) && !bytes.Contains(data, []byte("chat/")) {
				continue
			}
			var value any
			if json.Unmarshal(data, &value) != nil {
				continue
			}
			obj, _ := value.(row)
			if source.kind == "pages" {
				pages[id] = filePage{id, filePageTitle(obj), obj["archived"] == true}
			} else if source.kind == "blocks" {
				id, _ = obj["page"].(string)
			}
			walkFileRefs(value, func(key, name string) {
				item := items[key]
				if item == nil {
					return
				}
				if source.kind == "versions" {
					item.OnlyInHistory = len(item.Pages) == 0 && !item.InChat
					return
				}
				if item.Name == "" {
					item.Name = name
				}
				if source.kind == "chat" {
					item.InChat = true
				}
				pair := [2]string{key, id}
				if page, ok := pages[id]; ok && !seen[pair] {
					item.Pages = append(item.Pages, page)
					seen[pair] = true
				}
			})
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return err
		}
	}
	return nil
}

func (s *Service) listFiles(w http.ResponseWriter, r *http.Request, who store.Actor) error {
	name := r.PathValue("scope")
	if !fileScopeOK(name) {
		return fileBadRequest()
	}
	scope, err := s.Store.ScopeQ(s.Store.DB, who, name, false)
	if err != nil {
		return err
	}
	q := r.URL.Query()
	category, sort := q.Get("category"), q.Get("sort")
	if !q.Has("category") {
		category = "all"
	}
	if !q.Has("sort") {
		sort = "size_desc"
	}
	offset, limit := 0, 50
	if q.Has("offset") {
		offset, err = strconv.Atoi(q.Get("offset"))
	}
	if err == nil && q.Has("limit") {
		limit, err = strconv.Atoi(q.Get("limit"))
	}
	if err != nil || offset < 0 || limit < 1 || limit > 200 || ot.UTF16Len(q.Get("q")) > 200 ||
		(sort != "size_desc" && sort != "created_desc") || !slices.Contains([]string{"all", "image", "pdf", "document", "media", "archive", "other"}, category) {
		return fileBadRequest()
	}

	files, err := s.Store.Files.List(scope)
	if err != nil {
		return err
	}
	items := map[string]*fileItem{}
	hashes := map[string]bool{}
	var total int64
	for _, f := range files {
		if strings.HasSuffix(f.Path, ".page") {
			continue
		}
		if !hashes[f.Hash] {
			total += f.Size
			hashes[f.Hash] = true
		}
		item := &fileItem{Path: f.Path, Type: f.Type, Size: f.Size, Pages: []filePage{}}
		if f.CreatedAt != "" {
			item.CreatedAt = &f.CreatedAt
		}
		items[f.Path] = item
	}
	if len(items) > 0 {
		if err := collectFileRefs(s.Store.DB, scope, items); err != nil {
			return err
		}
	}
	needle := strings.ToLower(strings.TrimSpace(q.Get("q")))
	filtered := []*fileItem{}
	for _, item := range items {
		if item.Name == "" {
			item.Name = path.Base(item.Path)
		}
		item.Category = fileCategory(item.Name, item.Type)
		if category != "all" && item.Category != category && fileGroup(item.Category) != category {
			continue
		}
		if needle != "" && !strings.Contains(strings.ToLower(item.Name), needle) && !strings.Contains(strings.ToLower(item.Path), needle) {
			continue
		}
		filtered = append(filtered, item)
	}
	date := func(f *fileItem) string {
		if f.CreatedAt == nil {
			return ""
		}
		return *f.CreatedAt
	}
	slices.SortFunc(filtered, func(a, b *fileItem) int {
		first, second := cmp.Compare(b.Size, a.Size), cmp.Compare(date(b), date(a))
		if sort == "created_desc" {
			first, second = second, first
		}
		return cmp.Or(first, second, cmp.Compare(a.Path, b.Path))
	})
	offset = min(offset, len(filtered))
	end := min(offset+limit, len(filtered))
	var next any
	if end < len(filtered) {
		next = end
	}
	httpx.WriteJSON(w, 200, row{"scope": externalScope(scope), "totalCount": len(items), "filteredCount": len(filtered), "totalBytes": total, "items": filtered[offset:end], "hasMore": next != nil, "nextOffset": next})
	return nil
}
