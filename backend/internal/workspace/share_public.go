package workspace

import (
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"slices"
	"strings"
	"sync"

	"github.com/liu-zhengdong/heinote/backend/internal/core"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

// Check the target on every read, even on cache hits. Neither a formerly
// published position nor a stale placement pointer grants access by itself.
func (s *Service) shareTarget(q store.Querier, link shareRecord, owner store.User) (row, error) {
	who := store.Actor{User: owner}
	scope, page, err := s.locate(q, who, link.PageID)
	if err != nil {
		return nil, err
	}
	if scope != link.Scope || !s.Store.OwnsScopeQ(q, who, scope) || s.Store.KnowledgeBaseQ(q, scope) != nil {
		return nil, expiredShare()
	}
	// A subtree projected in isolation must still have a live root. For a
	// team page, check the owner's placement of the shared root as well.
	personal := "user:" + owner.ID
	seen := map[string]bool{}
	id, current := link.PageID, page
	for current != nil && !seen[id] {
		seen[id] = true
		if current["archived"] == true || current["purging"] == true || current["archived"] == float64(1) || current["purging"] == float64(1) {
			break
		}
		if shared, _ := current["share_space_id"].(string); shared != "" {
			if shared != scope || scope == personal {
				break
			}
			if archived, purging := s.Store.PageTrashStateQ(q, personal, id); archived || purging {
				break
			}
			return page, nil
		}
		id, _ = current["parent_id"].(string)
		if id == "" {
			if scope == personal {
				return page, nil
			}
			break
		}
		current, err = s.Store.RecordQ(q, scope, "pages", id)
		if err != nil {
			return nil, err
		}
	}
	return nil, expiredShare()
}

func (s *Service) publicRoot(q store.Querier, key string) (shareRecord, *store.User, row, error) {
	link, err := shareByKey(q, key)
	if err != nil {
		return link, nil, nil, err
	}
	owner, err := s.Store.UserByIDQ(q, link.OwnerID)
	if err != nil {
		return link, nil, nil, err
	}
	if owner == nil {
		return link, nil, nil, expiredShare()
	}
	root, err := s.shareTarget(q, link, *owner)
	if err != nil {
		if _, ok := err.(*httpx.APIError); ok {
			return link, nil, nil, expiredShare()
		}
		return link, nil, nil, err
	}
	return link, owner, root, nil
}

// The cache contains only the sanitized, viewer-independent page tree. Owner,
// membership, join status, chat visibility, and counts stay live.
type publicationKey struct {
	epoch, id, owner, scope, page string
	pages, blocks                 int64
}

type publishedTree struct {
	key   publicationKey
	title string
	pages json.RawMessage
	ids   string // JSON array for SQLite json_each
	refs  map[string]*core.StoredFile
}

type shareCache struct {
	mu      sync.Mutex
	entries []*publishedTree
	bytes   int
}

func (c *shareCache) get(key publicationKey) *publishedTree {
	c.mu.Lock()
	defer c.mu.Unlock()
	for i, entry := range c.entries {
		if entry.key == key {
			copy(c.entries[i:], c.entries[i+1:])
			c.entries[len(c.entries)-1] = entry
			return entry
		}
	}
	return nil
}

func (c *shareCache) put(t *publishedTree) {
	c.mu.Lock()
	defer c.mu.Unlock()
	// Bound both the number of shares and retained JSON bytes on small hosts.
	const maxBytes = 8 << 20
	c.entries = slices.DeleteFunc(c.entries, func(old *publishedTree) bool {
		if old.key.id != t.key.id {
			return false
		}
		c.bytes -= len(old.pages)
		return true
	})
	if len(t.pages) > maxBytes {
		return
	}
	for len(c.entries) >= 64 || c.bytes+len(t.pages) > maxBytes {
		c.bytes -= len(c.entries[0].pages)
		c.entries[0] = nil
		c.entries = c.entries[1:]
	}
	c.entries = append(c.entries, t)
	c.bytes += len(t.pages)
}

func (s *Service) publication(q store.Querier, link shareRecord) (*publishedTree, error) {
	key := publicationKey{epoch: s.Store.DBEpoch, id: link.ID, owner: link.OwnerID, scope: link.Scope, page: link.PageID}
	err := q.QueryRow(`SELECT COALESCE((SELECT seq FROM record_seq WHERE scope=? AND collection='pages'),0),
        COALESCE((SELECT seq FROM record_seq WHERE scope=? AND collection='blocks'),0)`, link.Scope, link.Scope).Scan(&key.pages, &key.blocks)
	if err != nil {
		return nil, err
	}
	if t := s.publishedCache.get(key); t != nil {
		return t, nil
	}
	t, err := buildPublishedTree(q, key)
	if err != nil {
		return nil, err
	}
	s.publishedCache.put(t)
	return t, nil
}

// Walk the visible subtree inside one scope via records_parent. UNION breaks
// legacy cycles. Fetch bodies once via records_page, with no versions/events.
func buildPublishedTree(q store.Querier, key publicationKey) (*publishedTree, error) {
	plane := core.EmptyPlane()
	rows, err := q.Query(`WITH RECURSIVE tree(id) AS (
        SELECT ? UNION
        SELECT r.id FROM tree p CROSS JOIN records r ON r.scope=? AND r.collection='pages'
          AND json_extract(r.value,'$.parent_id')=+p.id
        WHERE NOT COALESCE(json_extract(r.value,'$.archived'),0)
          AND NOT COALESCE(json_extract(r.value,'$.purging'),0)
          AND COALESCE(json_extract(r.value,'$.share_space_id'),?)=?
    )
    SELECT t.id,r.value FROM tree t JOIN records r ON r.scope=? AND r.collection='pages' AND r.id=t.id`,
		key.page, key.scope, key.scope, key.scope, key.scope)
	if err != nil {
		return nil, err
	}
	ids, err := readPublishedRows(rows, plane.Pages)
	if err != nil {
		return nil, err
	}
	root := plane.Pages[key.page]
	if root == nil {
		return nil, expiredShare()
	}
	// The real ancestor chain was checked by shareTarget. Anchor the local
	// projection at the public root without loading private ancestors.
	parent, _ := root["parent_id"].(string)
	delete(root, "parent_id")
	rawIDs, err := json.Marshal(ids)
	if err != nil {
		return nil, err
	}
	rows, err = q.Query(`SELECT id,value FROM records WHERE scope=? AND collection='blocks'
        AND json_extract(value,'$.page') IN (SELECT value FROM json_each(?))`, key.scope, string(rawIDs))
	if err != nil {
		return nil, err
	}
	if _, err = readPublishedRows(rows, plane.Blocks); err != nil {
		return nil, err
	}
	pages := core.NewProjector().Project(map[string]core.PlaneRecords{core.PersonalPlane: plane}, nil).Pages
	first := pages[key.page]
	if first == nil {
		return nil, expiredShare()
	}
	if parent != "" {
		first.ParentID = &parent
	}
	t := &publishedTree{key: key, title: first.Title, refs: map[string]*core.StoredFile{}}
	ordered := make([]*core.NotePage, 0, len(ids))
	publishedIDs := ids[:0]
	for _, id := range ids {
		page := pages[id]
		if page == nil {
			continue
		}
		sanitizePublished(page, pages)
		t.collectFiles(page)
		ordered = append(ordered, page)
		publishedIDs = append(publishedIDs, id)
	}
	if len(publishedIDs) != len(ids) {
		rawIDs, err = json.Marshal(publishedIDs)
		if err != nil {
			return nil, err
		}
	}
	t.ids = string(rawIDs)
	t.pages, err = core.MarshalJSONNoEscape(ordered)
	return t, err
}

func readPublishedRows(rows *sql.Rows, out map[string]core.Row) ([]string, error) {
	defer rows.Close()
	var ids []string
	for rows.Next() {
		var id string
		var raw []byte
		if err := rows.Scan(&id, &raw); err != nil {
			return nil, err
		}
		var value row
		if err := json.Unmarshal(raw, &value); err != nil {
			return nil, err
		}
		out[id] = value
		ids = append(ids, id)
	}
	return ids, rows.Err()
}

func sanitizePublished(page *core.NotePage, pages map[string]*core.NotePage) {
	if app := page.App; app != nil {
		page.App = nil
		if app.Enabled != nil && *app.Enabled != "" {
			page.App = &core.AppConfig{Enabled: app.Enabled}
		}
	}
	if page.Kind != "canvas" {
		return
	}
	if page.Canvas != nil && page.Canvas.Projection != nil {
		proj := page.Canvas.Projection
		private := func(id string) bool { return pages[id] == nil }
		if private(proj.RootPageID) {
			page.Canvas.Projection = nil
		} else {
			proj.CollapsedIDs = slices.DeleteFunc(proj.CollapsedIDs, private)
			proj.TimelineIDs = slices.DeleteFunc(proj.TimelineIDs, private)
			for id := range proj.Annotations {
				if private(id) {
					delete(proj.Annotations, id)
				}
			}
		}
	}
	for _, block := range page.BlockTree.ByID {
		if e := block.Excerpt; e != nil && pages[e.PageID] == nil {
			e.PageID, e.BlockID = "", ""
		}
	}
}

func (t *publishedTree) collectFiles(page *core.NotePage) {
	add := func(f *core.StoredFile) {
		if f == nil {
			return
		}
		for _, path := range []string{f.Path, f.Preview} {
			if path != "" && t.refs[path] == nil {
				copy := *f
				t.refs[path] = &copy
			}
		}
	}
	inline := func(content core.InlineContent) {
		for _, run := range content {
			if run.Mention != nil {
				add(run.Mention.File)
			}
		}
	}
	add(page.IconImage)
	add(page.CoverImage)
	inline(page.TitleContent)
	for _, files := range page.PropertyFiles {
		for i := range files {
			add(&files[i])
		}
	}
	for _, b := range page.BlockTree.ByID {
		add(b.File)
		inline(b.Content)
		if b.Table != nil {
			for _, r := range b.Table.Rows {
				for _, cell := range r.Cells {
					inline(cell)
				}
			}
		}
	}
}

func (t *publishedTree) chatCounts(q store.Querier, hidden bool) (map[string]int, error) {
	counts := map[string]int{}
	if hidden {
		return counts, nil
	}
	rows, err := q.Query(`SELECT page_id,COUNT(*) FROM page_messages WHERE scope=?
        AND page_id IN (SELECT value FROM json_each(?)) GROUP BY page_id`, t.key.scope, t.ids)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		var n int
		if err := rows.Scan(&id, &n); err != nil {
			return nil, err
		}
		counts[id] = n
	}
	return counts, rows.Err()
}

// PublicDocument builds the same payload for the JSON reader and a future
// server-rendered reader. No viewer state enters the shared cache.
func (s *Service) PublicDocument(ctx context.Context, key string, viewer *store.User) (row, error) {
	open, github := s.registrationOpen(), s.githubEnabled()
	tx, err := s.Store.DB.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	link, owner, _, err := s.publicRoot(tx, key)
	if err != nil {
		return nil, err
	}
	tree, err := s.publication(tx, link)
	if err != nil {
		return nil, err
	}
	counts, err := tree.chatCounts(tx, link.ChatMode == "hidden")
	if err != nil {
		return nil, err
	}
	view, err := viewerState(tx, link, viewer)
	if err != nil {
		return nil, err
	}
	var avatar *string
	if url := owner.AvatarURL; url != nil && (strings.HasPrefix(*url, "https://") || strings.HasPrefix(*url, "http://")) {
		avatar = url
	}
	return row{"title": tree.title, "pages": tree.pages, "viewer": view,
		"share": row{"token": link.Token, "slug": link.Slug, "pageId": link.PageID,
			"allowJoin": link.AllowJoin && link.Presentation != "site", "chatMode": link.ChatMode, "presentation": link.Presentation,
			"isSiteHome": link.Home, "chatCounts": counts, "registrationOpen": open, "githubEnabled": github,
			"owner": row{"handle": owner.Handle, "displayName": owner.DisplayName, "avatarUrl": avatar}}}, nil
}

func (s *Service) publicDocument(w http.ResponseWriter, r *http.Request) error {
	if err := s.publicReads.Consume(httpx.ClientIPFromRequest(r, s.TrustProxy), ""); err != nil {
		return err
	}
	var viewer *store.User
	if s.SessionUser != nil {
		viewer = s.SessionUser(r)
	}
	data, err := s.PublicDocument(r.Context(), r.PathValue("token"), viewer)
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, 200, data)
	return nil
}

func (t *publishedTree) chatFile(q store.Querier, path string) (*core.StoredFile, error) {
	var raw []byte
	err := q.QueryRow(`SELECT f.value FROM page_messages m, json_each(CASE WHEN json_valid(m.attachments_json)
        THEN m.attachments_json ELSE '[]' END) f WHERE m.scope=? AND m.page_id IN (SELECT value FROM json_each(?))
        AND f.type='object' AND (json_extract(f.value,'$.path')=? OR json_extract(f.value,'$.preview')=?) LIMIT 1`,
		t.key.scope, t.ids, path, path).Scan(&raw)
	if err == sql.ErrNoRows {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var file core.StoredFile
	if err = json.Unmarshal(raw, &file); err != nil {
		return nil, err
	}
	return &file, nil
}

func (s *Service) publishedFile(ctx context.Context, key, path string) (string, string, error) {
	tx, err := s.Store.DB.BeginTx(ctx, nil)
	if err != nil {
		return "", "", err
	}
	defer tx.Rollback()
	link, owner, _, err := s.publicRoot(tx, key)
	if err != nil {
		return "", "", err
	}
	tree, err := s.publication(tx, link)
	if err != nil {
		return "", "", err
	}
	file := tree.refs[path]
	if file == nil && link.ChatMode != "hidden" {
		file, err = tree.chatFile(tx, path)
		if err != nil {
			return "", "", err
		}
	}
	if file == nil || file.Owner == "" || file.Path == "" || path == "" {
		return "", "", httpx.Fail(404, "附件不属于此分享。")
	}
	name := file.Space
	if name == "" || name == "personal" {
		if file.Owner != owner.ID {
			return "", "", httpx.Fail(403, "此附件未移入分享空间。")
		}
		name = "personal"
	}
	scope, err := s.Store.ScopeQ(tx, store.Actor{User: *owner}, name, false)
	if err != nil {
		return "", "", err
	}
	if scope != link.Scope {
		return "", "", httpx.Fail(403, "附件必须先移入发布页面所在的空间。")
	}
	return scope, file.Name, nil
}

func (s *Service) publicFile(w http.ResponseWriter, r *http.Request) error {
	if err := s.publicReads.Consume(httpx.ClientIPFromRequest(r, s.TrustProxy), ""); err != nil {
		return err
	}
	query := r.URL.Query()
	path := query.Get("path")
	scope, name, err := s.publishedFile(r.Context(), r.PathValue("token"), path)
	if err != nil {
		return err
	}
	if query.Get("name") == "" && name != "" {
		query.Set("name", name)
		r = r.Clone(r.Context())
		r.URL.RawQuery = query.Encode()
	}
	return s.ServeFile(w, r, scope, path)
}
