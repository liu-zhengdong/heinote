package v1

import (
	"encoding/json"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/collab"
	"github.com/liu-zhengdong/heinote/backend/internal/core"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

var reNumericValue = regexp.MustCompile(`^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$`)

// LoadedDatabase mirrors server/agent-databases.ts Database.
type LoadedDatabase struct {
	Page      *core.NotePage
	Scope     string
	ScopeName string
	Config    core.DatabaseConfig
	Rows      []*core.NotePage
	Pages     map[string]*core.NotePage
}

func (s *Service) loadDatabaseQ(q store.Querier, actor store.Actor, pageID string, write bool) (*LoadedDatabase, error) {
	if !isSafeKey(pageID) {
		return nil, badReq("无效的数据库 ID。")
	}
	found, err := s.ActivePageQ(q, actor, pageID, write)
	if err != nil {
		return nil, err
	}
	if found.Page.Kind != "database" {
		return nil, badReq("目标页面不是 Database。")
	}
	cfg := core.DatabaseConfig{
		Properties: []core.DatabaseProperty{},
		Views:      []core.DatabaseView{{ID: "table", Name: "Table", Kind: "table"}},
	}
	if found.Page.Database != nil {
		cfg = *found.Page.Database
		if cfg.Properties == nil {
			cfg.Properties = []core.DatabaseProperty{}
		}
	}
	pages, err := s.ProjectPagesQ(q, actor, "")
	if err != nil {
		return nil, err
	}
	return &LoadedDatabase{
		Page:      found.Page,
		Scope:     found.Scope,
		ScopeName: externalScope(found.Scope),
		Config:    cfg,
		Rows:      core.DatabaseRows(pages, pageID),
		Pages:     pages,
	}, nil
}

func scalarToString(v any) (string, error) {
	switch x := v.(type) {
	case string:
		if len([]rune(x)) > 100000 {
			return "", badReq("属性值过长。")
		}
		return x, nil
	case float64:
		return strconv.FormatFloat(x, 'f', -1, 64), nil
	case bool:
		if x {
			return "true", nil
		}
		return "false", nil
	case []any:
		if len(x) > 1000 {
			return "", badReq("数组属性值过长。")
		}
		items := make([]string, len(x))
		for i, item := range x {
			s, err := scalarToString(item)
			if err != nil {
				return "", err
			}
			items[i] = s
		}
		b, _ := core.MarshalJSONNoEscape(items)
		return string(b), nil
	default:
		return "", badReq("属性值格式无效。")
	}
}

func (s *Service) checkRevisionQ(q store.Querier, scope, pageID, expected string) error {
	rev, err := s.PageRevisionQ(q, scope, pageID)
	if err != nil {
		return err
	}
	if rev != expected {
		return httpx.Fail(409, "内容已被修改。请重新读取。", "conflict")
	}
	return nil
}

func (s *Service) pagePatchWriteQ(q store.Querier, actor store.Actor, scope, pageID string, patch store.Row) (store.Write, error) {
	base, err := s.deps.Store.RecordQ(q, scope, "pages", pageID)
	if err != nil || base == nil {
		return store.Write{}, httpx.Fail(404, "页面不存在。", "not_found")
	}
	p := make(store.Row, len(patch)+2)
	for k, v := range patch {
		p[k] = v
	}
	p["updated_at"] = httpx.NowISO()
	p["updated_by"] = actor.AsAuthor()
	return store.Write{
		Scope: externalScope(scope), Collection: "pages", ID: pageID,
		Action: "patch", Base: base, Patch: p,
	}, nil
}

func (s *Service) computeMirrorDeltaQ(q store.Querier, actor store.Actor, sourceID, sourceTitle string, prop core.DatabaseProperty, allowRename bool) (*mirrorDelta, error) {
	if prop.RelationDatabase == "" {
		return nil, nil
	}
	target, err := s.loadDatabaseQ(q, actor, prop.RelationDatabase, false)
	if err != nil {
		return nil, err
	}
	var mirror *core.DatabaseProperty
	for i := range target.Config.Properties {
		if target.Config.Properties[i].Type == "relation" && target.Config.Properties[i].RelationOrigin == prop.ID {
			p := target.Config.Properties[i]
			mirror = &p
			break
		}
	}
	d := &mirrorDelta{target: target}
	twoWay := prop.RelationTwoWay != nil && *prop.RelationTwoWay
	if twoWay && mirror == nil {
		taken := make([]string, len(target.Config.Properties))
		for i, p := range target.Config.Properties {
			taken[i] = p.Name
		}
		m := relationMirrorProperty(prop, sourceID, sourceTitle, "property_"+httpx.NewUUID(), taken)
		d.add = &m
	} else if mirror != nil && !twoWay {
		d.removeID = mirror.ID
	} else if mirror != nil && allowRename && prop.RelationBacklinkName != "" {
		name := strings.TrimSpace(prop.RelationBacklinkName)
		if name == "" {
			name = strings.TrimSpace(sourceTitle)
		}
		if name == "" {
			name = "Relation"
		}
		if name != mirror.Name {
			d.renameID = mirror.ID
			d.renameTo = name
		}
	}
	if d.add == nil && d.removeID == "" && d.renameID == "" {
		return d, nil
	}
	if target.Page.ID != sourceID {
		wTarget, err := s.loadDatabaseQ(q, actor, prop.RelationDatabase, true)
		if err != nil {
			return nil, err
		}
		d.target = wTarget
	}
	return d, nil
}

func applyMirrorDelta(cfg core.DatabaseConfig, d *mirrorDelta) core.DatabaseConfig {
	next := cfg
	if d.removeID != "" {
		next = removeProperty(next, d.removeID)
	}
	if d.renameID != "" {
		props := append([]core.DatabaseProperty(nil), next.Properties...)
		for i := range props {
			if props[i].ID == d.renameID {
				props[i].Name = d.renameTo
			}
		}
		next.Properties = props
	}
	if d.add != nil {
		next.Properties = append(append([]core.DatabaseProperty(nil), next.Properties...), *d.add)
	}
	return next
}

func configToRowMap(cfg core.DatabaseConfig) store.Row {
	if cfg.Properties == nil {
		cfg.Properties = []core.DatabaseProperty{}
	}
	if cfg.Views == nil {
		cfg.Views = []core.DatabaseView{}
	}
	b, _ := core.MarshalJSONNoEscape(cfg)
	var m store.Row
	_ = json.Unmarshal(b, &m)
	return m
}

func (s *Service) createDBPageTx(b *collab.Batch, actor store.Actor, scope, kind string, parentID *string, title string, text *string, extra store.Row, markdown *string) (string, error) {
	now := httpx.NowISO()
	pageID := s.deps.Store.NewUniquePageIDQ(b.Tx, scope)
	firstBlockID := httpx.NewUUID()
	page := newNotePage(pageID, kind, parentID, actor.AsAuthor(), now, firstBlockID)
	page.Title = title
	pageRow := core.PageRecordOf(*page)
	pageRow["title_content"] = []any{map[string]any{"text": title}}
	for k, v := range extra {
		pageRow[k] = v
	}
	writes := []store.Write{{
		Scope: externalScope(scope), Collection: "pages", ID: pageID, Action: "put", Value: pageRow,
	}}
	if markdown != nil {
		tree, err := s.AgentMarkdownToBlockTreeQ(b.Tx, actor, scope, *markdown)
		if err != nil {
			return "", err
		}
		for _, blk := range tree.ByID {
			writes = append(writes, store.Write{
				Scope: externalScope(scope), Collection: "blocks",
				ID: store.BlockRecordID(pageID, blk.ID), Action: "put",
				Value: blockRecordOf(pageID, *blk),
			})
		}
	} else {
		t := ""
		if text != nil {
			t = *text
		}
		for _, blk := range page.BlockTree.ByID {
			blk.Content = core.InlineContent{{Text: t}}
			writes = append(writes, store.Write{
				Scope: externalScope(scope), Collection: "blocks",
				ID: store.BlockRecordID(pageID, blk.ID), Action: "put",
				Value: blockRecordOf(pageID, *blk),
			})
			break
		}
	}
	if _, err := s.applyWritesTx(b, actor, writes); err != nil {
		return "", err
	}
	return pageID, nil
}

// GetDatabaseSummary mirrors server/agent-databases.ts getDatabaseSummary.
func (s *Service) GetDatabaseSummary(actor store.Actor, databaseID string) (map[string]any, error) {
	var out map[string]any
	err := s.deps.Store.WithLock(func() error {
		q := s.deps.Store.DB
		db, err := s.loadDatabaseQ(q, actor, databaseID, false)
		if err != nil {
			return err
		}
		rev, err := s.PageRevisionQ(q, db.Scope, db.Page.ID)
		if err != nil {
			return err
		}
		var pid any
		if db.Page.ParentID != nil {
			pid = *db.Page.ParentID
		}
		out = map[string]any{
			"id":       db.Page.ID,
			"title":    db.Page.Title,
			"kind":     db.Page.Kind,
			"scope":    db.Scope,
			"spaceId":  db.ScopeName,
			"parentId": pid,
			"revision": rev,
			"database": db.Config,
			"rowCount": len(db.Rows),
		}
		return nil
	})
	return out, err
}

// QueryDatabaseRows mirrors server/agent-databases.ts queryDatabaseRows.
func (s *Service) QueryDatabaseRows(actor store.Actor, databaseID string, raw map[string]any) (map[string]any, error) {
	if raw == nil {
		raw = map[string]any{}
	}
	if err := checkAllowedKeys(raw, map[string]bool{"viewId": true, "filter": true, "filters": true, "sorts": true, "query": true, "offset": true, "limit": true}); err != nil {
		return nil, err
	}
	var out map[string]any
	err := s.deps.Store.WithLock(func() error {
		q := s.deps.Store.DB
		db, err := s.loadDatabaseQ(q, actor, databaseID, false)
		if err != nil {
			return err
		}
		view := core.ActiveView(db.Config, "")
		if vid := strVal(raw["viewId"]); vid != "" {
			found := false
			for _, v := range db.Config.Views {
				if v.ID == vid {
					view = v
					found = true
					break
				}
			}
			if !found {
				return httpx.Fail(404, "视图不存在。", "not_found")
			}
		}
		if fv, has := raw["filters"]; has && fv != nil {
			var fs []core.ViewFilter
			b, _ := core.MarshalJSONNoEscape(fv)
			if err := json.Unmarshal(b, &fs); err != nil {
				return badReq("filters 格式无效。")
			}
			if err := checkFilters(fs, db.Config); err != nil {
				return err
			}
			view.Filter = nil
			view.Filters = fs
		} else if fv, has := raw["filter"]; has {
			if fv == nil {
				view.Filter = nil
			} else {
				var lf core.LegacyFilter
				b, _ := core.MarshalJSONNoEscape(fv)
				if err := json.Unmarshal(b, &lf); err != nil {
					return badReq("filter 格式无效。")
				}
				if err := checkLegacyFilter(&lf, db.Config); err != nil {
					return err
				}
				view.Filter = &lf
			}
		}
		if sv, has := raw["sorts"]; has && sv != nil {
			var ss []core.ViewSort
			b, _ := core.MarshalJSONNoEscape(sv)
			if err := json.Unmarshal(b, &ss); err != nil {
				return badReq("sorts 格式无效。")
			}
			if err := checkSorts(ss, db.Config); err != nil {
				return err
			}
			view.Sorts = ss
		}
		offset := 0
		if ov, has := raw["offset"]; has {
			n, ok := asNonNegInt(ov)
			if !ok {
				return badReq("offset 无效。")
			}
			offset = n
		}
		limit := 100
		if lv, has := raw["limit"]; has {
			n, ok := asNonNegInt(lv)
			if !ok || n < 1 || n > 100 {
				return badReq("limit 必须在 1-100 之间。")
			}
			limit = n
		}
		queryText := strVal(raw["query"])
		titleOf := func(pid string) string {
			if p := db.Pages[pid]; p != nil {
				return p.Title
			}
			return ""
		}
		rows := core.ViewRows(db.Rows, view, db.Config.Properties, queryText, titleOf, time.Now().UTC())
		end := min(offset+limit, len(rows))
		var selected []*core.NotePage
		if offset < len(rows) {
			selected = rows[offset:end]
		}
		dtos := make([]map[string]any, 0, len(selected))
		for _, r := range selected {
			d, err := s.rowDTOQ(q, actor, r.ID, db.Config)
			if err != nil {
				return err
			}
			dtos = append(dtos, d)
		}
		hasMore := offset+len(selected) < len(rows)
		var nextOffset any
		if hasMore {
			nextOffset = offset + len(selected)
		}
		rev, err := s.PageRevisionQ(q, db.Scope, db.Page.ID)
		if err != nil {
			return err
		}
		out = map[string]any{
			"databaseId": db.Page.ID,
			"revision":   rev,
			"rows":       dtos,
			"total":      len(rows),
			"hasMore":    hasMore,
			"nextOffset": nextOffset,
		}
		return nil
	})
	return out, err
}

func (s *Service) handleCreateDatabase(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.actor(r)
	if err != nil {
		return err
	}
	raw, err := decodeRawMap(r, 512<<10)
	if err != nil {
		return err
	}
	if err := checkAllowedKeys(raw, map[string]bool{"requestId": true, "title": true, "parentId": true, "spaceId": true, "database": true}); err != nil {
		return err
	}
	reqID := strVal(raw["requestId"])
	if reqID == "" {
		return fieldBadReq("requestId", "缺少 requestId。")
	}
	title := strVal(raw["title"])
	parentID := strVal(raw["parentId"])
	spaceID := strVal(raw["spaceId"])

	return s.RunMutation(w, r, actor, reqID, raw,
		func(b *collab.Batch) (any, error) {
			st := s.deps.Store
			var parent *LoadedPage
			var err error
			if parentID != "" {
				parent, err = s.ActivePageQ(b.Tx, actor, parentID, true)
				if err != nil {
					return nil, err
				}
				parentID = parent.Page.ID
			}
			scope := ""
			if parent != nil {
				scope = parent.Scope
			} else {
				req := spaceID
				if req == "" {
					req = "personal"
				}
				scope, err = st.ScopeQ(b.Tx, actor, req, true)
				if err != nil {
					return nil, err
				}
			}
			if parent != nil && spaceID != "" {
				s2, err := st.ScopeQ(b.Tx, actor, spaceID, true)
				if err != nil {
					return nil, err
				}
				if s2 != scope {
					return nil, badReq("父页面与指定空间不一致。")
				}
			}
			kb := st.KnowledgeBaseQ(b.Tx, scope)
			if parent == nil && !strings.HasPrefix(scope, "user:") && kb == nil && !st.OwnsScopeQ(b.Tx, actor, scope) {
				return nil, httpx.Fail(403, "只有所有者可以在共享空间顶层创建数据库。", "owner_required")
			}
			return scope, nil
		},
		func(b *collab.Batch, target any) (Reply, error) {
			scope := target.(string)
			tx := b.Tx
			supplied := core.DatabaseConfig{Properties: []core.DatabaseProperty{}}
			if dbRaw, ok := raw["database"]; ok && dbRaw != nil {
				dbMap, isObj := dbRaw.(map[string]any)
				if !isObj {
					return Reply{}, badReq("database 配置格式无效。")
				}
				if err := decodeStrictValue(dbRaw, &supplied); err != nil {
					return Reply{}, err
				}
				if _, hasViews := dbMap["views"]; hasViews && len(supplied.Views) == 0 {
					return Reply{}, badReq("数据库至少需要一个视图。")
				}
				if supplied.Properties == nil {
					supplied.Properties = []core.DatabaseProperty{}
				}
			}
			propIDs := make([]string, len(supplied.Properties))
			for i := range supplied.Properties {
				if len(supplied.Properties[i].StatusOptions) > 0 {
					supplied.Properties[i].StatusOptions = sortStatusOptionsByGroup(supplied.Properties[i].StatusOptions)
				}
				propIDs[i] = supplied.Properties[i].ID
				if err := checkProperty(supplied.Properties[i]); err != nil {
					return Reply{}, err
				}
				if supplied.Properties[i].Type == "relation" {
					if supplied.Properties[i].RelationTwoWay != nil && *supplied.Properties[i].RelationTwoWay {
						return Reply{}, badReq("新建数据库上的关联暂不支持双向：先建库，再加属性。")
					}
					if _, err := s.loadDatabaseQ(tx, actor, supplied.Properties[i].RelationDatabase, false); err != nil {
						return Reply{}, err
					}
				}
			}
			if err := checkDistinctStrings(propIDs, "属性标识"); err != nil {
				return Reply{}, err
			}
			viewsIn := supplied.Views
			if len(viewsIn) == 0 {
				viewsIn = []core.DatabaseView{{ID: "table", Name: "Table", Kind: "table"}}
			}
			cfg := supplied
			cfg.Views = []core.DatabaseView{}
			for _, v := range viewsIn {
				for _, ex := range cfg.Views {
					if ex.ID == v.ID {
						return Reply{}, badReq("视图标识不能重复。")
					}
				}
				nextCfg, madeView := createView(v.ID, v.Kind, cfg)
				merged := mergeViewFields(madeView, v)
				cfg = nextCfg
				cfg.Views[len(cfg.Views)-1] = merged
			}
			if len(cfg.Properties) > 100 {
				return Reply{}, badReq("数据库最多包含 100 个属性。")
			}
			for _, v := range cfg.Views {
				if err := checkView(v, cfg); err != nil {
					return Reply{}, err
				}
			}
			var effParent *string
			if parentID != "" {
				effParent = &parentID
			} else if kb := s.deps.Store.KnowledgeBaseQ(tx, scope); kb != nil {
				hp := kb.HomePageID
				effParent = &hp
			}
			extra := store.Row{"database": configToRowMap(cfg)}
			if effParent == nil && !strings.HasPrefix(scope, "user:") {
				extra["share_space_id"] = scope
			}
			empty := ""
			pageID, err := s.createDBPageTx(b, actor, scope, "database", effParent, title, &empty, extra, nil)
			if err != nil {
				return Reply{}, err
			}
			recordTokenEventQ(tx, actor.TokenID, "database", pageID, title, nil)
			dto, err := s.PageDTOQ(tx, actor, pageID)
			if err != nil {
				return Reply{}, err
			}
			return Reply{Status: 201, Body: dto, Scope: scope, PageIDs: []string{pageID}}, nil
		},
		nil,
	)
}

func (s *Service) handleGetDatabase(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.actor(r)
	if err != nil {
		return err
	}
	var dto *PageDTO
	err = s.deps.Store.WithLock(func() error {
		db, err := s.loadDatabaseQ(s.deps.Store.DB, actor, r.PathValue("id"), false)
		if err != nil {
			return err
		}
		dto, err = s.PageDTOQ(s.deps.Store.DB, actor, db.Page.ID)
		return err
	})
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, 200, dto)
	return nil
}

func (s *Service) handleQueryDatabase(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.actor(r)
	if err != nil {
		return err
	}
	raw, err := decodeRawMap(r, 256<<10)
	if err != nil {
		return err
	}
	out, err := s.QueryDatabaseRows(actor, r.PathValue("id"), raw)
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, 200, out)
	return nil
}
