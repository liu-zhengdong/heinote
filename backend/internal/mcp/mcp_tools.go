package mcp

import (
	"encoding/json"
	"fmt"
	"net/url"
	"sort"
	"strconv"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/core"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/search"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

type mcpToolDef struct {
	name        string
	description string
	readOnly    bool
	annotations map[string]bool
	inputSchema map[string]any
	execute     func(s *Service, who store.Actor, args map[string]any) (any, error)
}

var (
	roAnnotations = map[string]bool{
		"readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false,
	}
	rwAnnotations = map[string]bool{
		"readOnlyHint": false, "destructiveHint": false, "idempotentHint": false, "openWorldHint": false,
	}
	rwDestructiveAnnotations = map[string]bool{
		"readOnlyHint": false, "destructiveHint": true, "idempotentHint": false, "openWorldHint": false,
	}
	coverIDList = []any{"slate", "dawn", "moss", "tide", "orchid", "clay", "ink", "paper", "", nil}
	colorList   = []any{"none", "gray", "brown", "orange", "yellow", "green", "blue", "purple", "pink", "red"}
)

var mcpTools []mcpToolDef
var mcpToolMap map[string]*mcpToolDef

func init() {
	mcpTools = append(buildReadTools(), buildWriteTools()...)
	mcpToolMap = make(map[string]*mcpToolDef, len(mcpTools))
	for i := range mcpTools {
		mcpToolMap[mcpTools[i].name] = &mcpTools[i]
	}
}

func findMCPTool(name string) *mcpToolDef {
	return mcpToolMap[name]
}

func checkAllowedArgs(args map[string]any, allowed ...string) error {
	set := make(map[string]bool, len(allowed))
	for _, k := range allowed {
		set[k] = true
	}
	for k := range args {
		if !set[k] {
			return badReq("不支持的参数：" + k)
		}
	}
	return nil
}

func intArg(args map[string]any, key string, def, minVal, maxVal int) (int, error) {
	v, ok := args[key]
	if !ok || v == nil {
		return def, nil
	}
	f, ok := v.(float64)
	if !ok || f != float64(int(f)) {
		return 0, badReq(key + " 必须为整数。")
	}
	n := int(f)
	if n < minVal || n > maxVal {
		return 0, badReq(fmt.Sprintf("%s 必须在 %d 到 %d 之间。", key, minVal, maxVal))
	}
	return n, nil
}

func buildReadTools() []mcpToolDef {
	return []mcpToolDef{
		{
			name:        "search",
			description: "在个人空间与可见团队知识库中按关键词搜索页面、数据库和闪念，返回标题、空间、路径面包屑和命中摘要。",
			readOnly:    true,
			annotations: roAnnotations,
			inputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"query":           map[string]any{"type": "string", "description": "搜索关键词（支持标题、正文与 #标签）"},
					"space":           map[string]any{"type": "string", "description": "可选：限定空间（'personal' 或团队空间 ID）"},
					"includeArchived": map[string]any{"oneOf": []any{map[string]any{"type": "boolean"}, map[string]any{"type": "string", "enum": []string{"true", "false", "only"}}}},
					"limit":           map[string]any{"type": "integer", "minimum": 1, "maximum": 100, "default": 12},
					"offset":          map[string]any{"type": "integer", "minimum": 0, "default": 0},
				},
				"required": []string{"query"},
			},
			execute: execToolSearch,
		},
		{
			name:        "list_pages",
			description: "列出可见空间列表及页面目录树摘要（支持按空间或父页面展开，默认排除回收站和已归档内容）。",
			readOnly:    true,
			annotations: roAnnotations,
			inputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"space":           map[string]any{"type": "string"},
					"parentId":        map[string]any{"type": "string"},
					"includeArchived": map[string]any{"type": "boolean", "default": false},
					"limit":           map[string]any{"type": "integer", "minimum": 1, "maximum": 200, "default": 50},
				},
			},
			execute: execToolListPages,
		},
		{
			name:        "read_page",
			description: "读取指定页面内容：文档页返回 Markdown 正文、修订号与直接子页面；画布页返回 canvas 配置、块列表与线性化 Markdown；数据库页返回字段定义与视图结构；闪念返回正文与批注。",
			readOnly:    true,
			annotations: roAnnotations,
			inputSchema: map[string]any{
				"type":       "object",
				"properties": map[string]any{"pageId": map[string]any{"type": "string"}},
				"required":   []string{"pageId"},
			},
			execute: execToolReadPage,
		},
		{
			name:        "query_database",
			description: "按视图、筛选条件、排序与标题关键词查询数据库条目，返回精简的条目标题与属性值映射。",
			readOnly:    true,
			annotations: roAnnotations,
			inputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"databaseId": map[string]any{"type": "string"},
					"viewId":     map[string]any{"type": "string"},
					"filters":    map[string]any{"type": "array"},
					"sorts":      map[string]any{"type": "array"},
					"query":      map[string]any{"type": "string"},
					"limit":      map[string]any{"type": "integer", "minimum": 1, "maximum": 100, "default": 30},
					"offset":     map[string]any{"type": "integer", "minimum": 0, "default": 0},
				},
				"required": []string{"databaseId"},
			},
			execute: execToolQueryDatabase,
		},
		{
			name:        "list_memos",
			description: "列出或按标签/关键词查询个人空间的闪念流（Memos）及批注。",
			readOnly:    true,
			annotations: roAnnotations,
			inputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"filter":      map[string]any{"type": "string", "enum": []string{"all", "pinned", "commented", "untagged", "trashed"}, "default": "all"},
					"tag":         map[string]any{"type": "string"},
					"query":       map[string]any{"type": "string"},
					"limit":       map[string]any{"type": "integer", "minimum": 1, "maximum": 50, "default": 20},
					"cursor":      map[string]any{"type": "string"},
					"includeTags": map[string]any{"type": "boolean", "default": false},
				},
			},
			execute: execToolListMemos,
		},
		{
			name:        "list_todos",
			description: "列出或搜索个人空间极简待办与完成日志日期树。仅支持个人空间。",
			readOnly:    true,
			annotations: roAnnotations,
			inputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"space":    map[string]any{"type": "string"},
					"status":   map[string]any{"type": "string", "enum": []string{"active", "completed", "all", "trashed"}},
					"date":     map[string]any{"type": "string"},
					"from":     map[string]any{"type": "string"},
					"to":       map[string]any{"type": "string"},
					"pageId":   map[string]any{"type": "string"},
					"color":    map[string]any{"type": "string", "enum": colorList},
					"q":        map[string]any{"type": "string"},
					"tzOffset": map[string]any{"type": "integer"},
					"limit":    map[string]any{"type": "integer", "minimum": 1, "maximum": 200},
				},
			},
			execute: execToolListTodos,
		},
		{
			name:        "list_page_chat",
			description: "读取指定页面的聊天室历史消息（支持分页、around 定位上下文、quotesOnly 获取正文引用锚点清单、搜索与置顶筛选），或在 unreadOnly=true / 不传 pageId 时返回全局未读讨论汇总。",
			readOnly:    true,
			annotations: roAnnotations,
			inputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"pageId":     map[string]any{"type": "string"},
					"unreadOnly": map[string]any{"type": "boolean"},
					"quotesOnly": map[string]any{"type": "boolean"},
					"query":      map[string]any{"type": "string"},
					"pinnedOnly": map[string]any{"type": "boolean"},
					"before":     map[string]any{"type": "string"},
					"around":     map[string]any{"type": "string"},
					"limit":      map[string]any{"type": "integer", "minimum": 1, "maximum": 100, "default": 50},
				},
			},
			execute: execToolListPageChat,
		},
		{
			name:        "list_agents",
			description: "发现当前实例或指定空间内可 @ 协作的 Agent 列表（含显示名、头像、归属人、是否允许共享触发与可见空间）。",
			readOnly:    true,
			annotations: roAnnotations,
			inputSchema: map[string]any{
				"type":       "object",
				"properties": map[string]any{"space": map[string]any{"type": "string"}},
			},
			execute: execToolListAgents,
		},
	}
}

func execToolSearch(s *Service, who store.Actor, args map[string]any) (any, error) {
	if err := checkAllowedArgs(args, "query", "space", "includeArchived", "limit", "offset"); err != nil {
		return nil, err
	}
	q := strings.TrimSpace(strVal(args["query"]))
	if q == "" || len([]rune(q)) > 500 {
		return nil, badReq("请提供搜索关键词 query。")
	}
	limit, err := intArg(args, "limit", 12, 1, 100)
	if err != nil {
		return nil, err
	}
	offset, err := intArg(args, "offset", 0, 0, 100000)
	if err != nil {
		return nil, err
	}
	incArch := ""
	switch v := args["includeArchived"].(type) {
	case bool:
		if v {
			incArch = "true"
		} else {
			incArch = "false"
		}
	case string:
		incArch = v
	}
	wantedSpace := strings.TrimSpace(strVal(args["space"]))
	if wantedSpace != "" {
		if err := s.deps.Store.WithLock(func() error {
			_, err := s.deps.Store.ScopeQ(s.deps.Store.DB, who, wantedSpace, false)
			return err
		}); err != nil {
			return nil, err
		}
	}
	var res search.SearchResult
	err = s.deps.Store.WithLock(func() error {
		ctx, err := search.LoadScopeContext(s.deps.Store.DB, who.User.ID, func(sc string) bool {
			return s.deps.Store.ScopeAllowed(who, sc)
		}, wantedSpace)
		if err != nil {
			return err
		}
		res, err = search.SearchPages(s.deps.Store.DB, s.deps.Store.Search, ctx, search.Options{
			Query: q, IncludeArchived: incArch, Limit: limit, Offset: offset,
		})
		return err
	})
	return res, err
}

func projectVisiblePagesQ(st *store.Store, db store.Querier, who store.Actor, wanted string, memberSpaces []string) (map[string]*core.NotePage, error) {
	proj := core.NewProjector()
	planes := map[string]core.PlaneRecords{}
	loadedCols := map[string]map[string]bool{}
	personal := "user:" + who.User.ID
	loadPlane := func(scope, planeName string) error {
		recs, err := st.RecordsQ(db, scope, "pages")
		if err != nil {
			return err
		}
		p := core.EmptyPlane()
		for _, r := range recs {
			p.Pages[r.ID] = r.Value
		}
		planes[planeName] = p
		loadedCols[planeName] = map[string]bool{"pages": true}
		return nil
	}
	if wanted != "" {
		planeName := wanted
		if wanted == personal {
			planeName = core.PersonalPlane
		}
		if err := loadPlane(wanted, planeName); err != nil {
			return nil, err
		}
	} else {
		if st.ScopeAllowed(who, "personal") {
			_ = loadPlane(personal, core.PersonalPlane)
		}
		for _, sid := range memberSpaces {
			if st.ScopeAllowed(who, sid) {
				_ = loadPlane(sid, sid)
			}
		}
	}
	return proj.Project(planes, loadedCols).Pages, nil
}

func execToolListPages(s *Service, who store.Actor, args map[string]any) (any, error) {
	if err := checkAllowedArgs(args, "space", "parentId", "includeArchived", "limit"); err != nil {
		return nil, err
	}
	limit, err := intArg(args, "limit", 50, 1, 200)
	if err != nil {
		return nil, err
	}
	includeArchived, _ := args["includeArchived"].(bool)
	spaceArg := strings.TrimSpace(strVal(args["space"]))
	parentID := strings.TrimSpace(strVal(args["parentId"]))

	st := s.deps.Store
	var out map[string]any
	err = st.WithLock(func() error {
		db := st.DB
		var wanted string
		if spaceArg != "" {
			if wanted, err = st.ScopeQ(db, who, spaceArg, false); err != nil {
				return err
			}
		}
		if parentID != "" {
			if _, err := s.v1Svc.LoadPageQ(db, who, parentID, false); err != nil {
				return err
			}
		}

		spaces := []map[string]any{{"id": "personal", "name": "个人空间", "kind": "personal"}}
		spaceNames := map[string]string{}
		var memberSpaces []string
		rows, err := db.Query("SELECT s.id, s.name FROM spaces s JOIN members m ON s.id=m.space_id WHERE m.user_id=? ORDER BY s.name", who.User.ID)
		if err != nil {
			return err
		}
		for rows.Next() {
			var sid, sname string
			if rows.Scan(&sid, &sname) == nil {
				memberSpaces = append(memberSpaces, sid)
				spaceNames[sid] = sname
			}
		}
		rows.Close()
		kbArchived := map[string]bool{}
		for _, sid := range memberSpaces {
			kb := st.KnowledgeBaseQ(db, sid)
			entry := map[string]any{"id": sid, "name": spaceNames[sid], "kind": "shared"}
			if kb != nil {
				entry["kind"] = "knowledge_base"
				if kb.Archived {
					entry["archived"] = true
					kbArchived[sid] = true
				}
			}
			spaces = append(spaces, entry)
		}

		pagesMap, err := projectVisiblePagesQ(st, db, who, wanted, memberSpaces)
		if err != nil {
			return err
		}
		childCounts := map[string]int{}
		for _, p := range pagesMap {
			if p.Kind != "memo" && p.Kind != "todo" && !core.InTrash(pagesMap, p.ID) && p.ParentID != nil && *p.ParentID != "" {
				childCounts[*p.ParentID]++
			}
		}

		matched := make([]map[string]any, 0)
		for _, p := range pagesMap {
			if p.Kind == "memo" || p.Kind == "todo" || core.InTrash(pagesMap, p.ID) {
				continue
			}
			scope := resolveProjectedScope(pagesMap, p, who.User.ID)
			if (wanted != "" && scope != wanted) || (parentID != "" && (p.ParentID == nil || *p.ParentID != parentID)) {
				continue
			}
			arch := core.IsShelved(pagesMap, p.ID) || kbArchived[scope]
			if !includeArchived && arch {
				continue
			}
			spaceID := externalScope(scope)
			spaceLabel := "个人空间"
			if spaceID != "personal" {
				spaceLabel = nonEmptyOr(spaceNames[spaceID], spaceID)
			}
			var pid any
			if p.ParentID != nil && *p.ParentID != "" {
				pid = *p.ParentID
			}
			item := map[string]any{
				"id": p.ID, "title": core.PageName(p, nil), "kind": p.Kind,
				"parentId": pid, "spaceId": spaceID, "space": spaceLabel,
				"updatedAt": p.UpdatedAt, "childCount": childCounts[p.ID],
			}
			if arch {
				item["archived"] = true
			}
			matched = append(matched, item)
		}
		sort.SliceStable(matched, func(i, j int) bool {
			ri, rj := 1, 1
			if matched[i]["parentId"] == nil {
				ri = 0
			}
			if matched[j]["parentId"] == nil {
				rj = 0
			}
			if ri != rj {
				return ri < rj
			}
			return strVal(matched[i]["updatedAt"]) > strVal(matched[j]["updatedAt"])
		})
		total := len(matched)
		if len(matched) > limit {
			matched = matched[:limit]
		}
		out = map[string]any{"spaces": spaces, "pages": matched, "total": total, "truncated": total > len(matched)}
		return nil
	})
	return out, err
}

func resolveProjectedScope(pages map[string]*core.NotePage, page *core.NotePage, userID string) string {
	cur := page
	seen := map[string]bool{}
	for cur != nil && cur.ShareSpaceID == "" && cur.ParentID != nil && *cur.ParentID != "" && !seen[cur.ID] {
		seen[cur.ID] = true
		cur = pages[*cur.ParentID]
	}
	if cur != nil && cur.ShareSpaceID != "" {
		return cur.ShareSpaceID
	}
	return "user:" + userID
}

func execToolReadPage(s *Service, who store.Actor, args map[string]any) (any, error) {
	if err := checkAllowedArgs(args, "pageId"); err != nil {
		return nil, err
	}
	pageID := strings.TrimSpace(strVal(args["pageId"]))
	if pageID == "" {
		return nil, badReq("缺少 pageId。")
	}

	var loaded *v1LoadedInfo
	err := s.deps.Store.WithLock(func() error {
		lp, err := s.v1Svc.LoadPageQ(s.deps.Store.DB, who, pageID, false)
		if err != nil {
			return err
		}
		rev := pageRevisionQ(s.deps.Store, s.deps.Store.DB, lp.Scope, pageID)
		loaded = &v1LoadedInfo{page: lp.Page, scope: lp.Scope, revision: rev}
		return nil
	})
	if err != nil {
		return nil, err
	}

	switch loaded.page.Kind {
	case "database":
		return s.callInternal(who, "GET", "/api/v1/databases/"+url.PathEscape(pageID), nil)
	case "memo":
		m, err := s.callInternal(who, "GET", "/api/v1/memos/"+url.PathEscape(pageID), nil)
		if err != nil {
			return nil, err
		}
		m["kind"] = "memo"
		return m, nil
	case "todo":
		td, err := s.callInternal(who, "GET", "/api/v1/todos/"+url.PathEscape(pageID), nil)
		if err != nil {
			return nil, err
		}
		td["kind"] = "todo"
		return td, nil
	case "app":
		var pid any
		if loaded.page.ParentID != nil {
			pid = *loaded.page.ParentID
		}
		dbs := []core.AppDatabaseAccess{}
		hasEnabled, hasDraft := false, false
		if loaded.page.App != nil {
			hasEnabled = loaded.page.App.Enabled != nil && *loaded.page.App.Enabled != ""
			hasDraft = loaded.page.App.Draft != nil && *loaded.page.App.Draft != ""
			if loaded.page.App.Databases != nil {
				dbs = loaded.page.App.Databases
			}
		}
		return map[string]any{
			"id": loaded.page.ID, "title": loaded.page.Title, "kind": "app",
			"scope": loaded.scope, "spaceId": externalScope(loaded.scope), "parentId": pid,
			"revision": loaded.revision, "hasEnabled": hasEnabled, "hasDraft": hasDraft, "databases": dbs,
		}, nil
	}

	md, err := s.callInternal(who, "GET", "/api/v1/pages/"+url.PathEscape(pageID)+"/markdown", nil)
	if err != nil {
		return nil, err
	}
	children := make([]map[string]any, 0)
	_ = s.deps.Store.WithLock(func() error {
		rows, err := s.deps.Store.DB.Query(
			"SELECT id, value FROM records WHERE scope=? AND collection='pages' AND json_extract(value,'$.parent_id')=?",
			loaded.scope, pageID,
		)
		if err != nil {
			return nil
		}
		defer rows.Close()
		for rows.Next() {
			var cid, raw string
			if rows.Scan(&cid, &raw) != nil {
				continue
			}
			var m store.Row
			if parseJSONRow(raw, &m) != nil || m["archived"] == true || m["purging"] == true {
				continue
			}
			k := strVal(m["kind"])
			if k == "memo" || k == "todo" {
				continue
			}
			p := core.PageFieldsOfRecord(cid, m)
			if p != nil {
				children = append(children, map[string]any{"id": cid, "title": core.PageName(p, nil), "kind": p.Kind})
			}
		}
		return nil
	})

	md["kind"] = loaded.page.Kind
	md["spaceId"] = externalScope(loaded.scope)
	var pid any
	if loaded.page.ParentID != nil {
		pid = *loaded.page.ParentID
	}
	md["parentId"] = pid
	md["children"] = children
	if loaded.page.Kind == "canvas" {
		if loaded.page.Canvas != nil {
			md["canvas"] = loaded.page.Canvas
		} else {
			md["canvas"] = map[string]any{"background": "dot"}
		}
		blocks := make([]*core.Block, 0)
		if loaded.page.BlockTree != nil {
			for _, b := range loaded.page.BlockTree.ByID {
				blocks = append(blocks, b)
			}
		}
		md["blocks"] = blocks
	}
	if loaded.page.Kind == "slides" {
		if deck, err := s.callInternal(who, "GET", "/api/v1/pages/"+url.PathEscape(pageID)+"/slides", nil); err == nil {
			md["deck"] = deck
		}
	}
	return md, nil
}

type v1LoadedInfo struct {
	page     *core.NotePage
	scope    string
	revision string
}

func execToolQueryDatabase(s *Service, who store.Actor, args map[string]any) (any, error) {
	if err := checkAllowedArgs(args, "databaseId", "viewId", "filters", "sorts", "query", "limit", "offset"); err != nil {
		return nil, err
	}
	dbID := strings.TrimSpace(strVal(args["databaseId"]))
	if dbID == "" {
		return nil, badReq("缺少 databaseId。")
	}
	limit, err := intArg(args, "limit", 30, 1, 100)
	if err != nil {
		return nil, err
	}
	offset, err := intArg(args, "offset", 0, 0, 100000)
	if err != nil {
		return nil, err
	}
	reqBody := map[string]any{"limit": limit, "offset": offset}
	for _, k := range []string{"viewId", "filters", "sorts", "query"} {
		if v, ok := args[k]; ok && v != nil {
			reqBody[k] = v
		}
	}
	res, err := s.callInternal(who, "POST", "/api/v1/databases/"+url.PathEscape(dbID)+"/query", reqBody)
	if err != nil {
		return nil, err
	}
	rawRows, _ := res["rows"].([]any)
	slimRows := make([]map[string]any, 0, len(rawRows))
	for _, item := range rawRows {
		rm, _ := item.(map[string]any)
		if rm == nil {
			continue
		}
		var upd any
		if pm, ok := rm["page"].(map[string]any); ok {
			upd = pm["updated_at"]
		}
		slimRows = append(slimRows, map[string]any{
			"id": rm["id"], "title": rm["title"], "revision": rm["revision"],
			"values": rm["values"], "updatedAt": upd,
		})
	}
	return map[string]any{
		"databaseId": res["databaseId"], "revision": res["revision"],
		"rows": slimRows, "total": res["total"], "hasMore": res["hasMore"], "nextOffset": res["nextOffset"],
	}, nil
}

func execToolListMemos(s *Service, who store.Actor, args map[string]any) (any, error) {
	if err := checkAllowedArgs(args, "filter", "tag", "query", "limit", "cursor", "includeTags"); err != nil {
		return nil, err
	}
	limit, err := intArg(args, "limit", 20, 1, 50)
	if err != nil {
		return nil, err
	}
	q := url.Values{}
	q.Set("filter", nonEmptyOr(strVal(args["filter"]), "all"))
	q.Set("limit", strconv.Itoa(limit))
	if t := strVal(args["tag"]); t != "" {
		q.Set("tag", t)
	}
	if qs := strVal(args["query"]); qs != "" {
		q.Set("q", qs)
	}
	if c := strVal(args["cursor"]); c != "" {
		q.Set("cursor", c)
	}
	res, err := s.callInternal(who, "GET", "/api/v1/memos?"+q.Encode(), nil)
	if err != nil {
		return nil, err
	}
	out := map[string]any{
		"memos": res["memos"], "counts": res["counts"],
		"hasMore": res["hasMore"], "nextCursor": res["nextCursor"],
	}
	if inc, _ := args["includeTags"].(bool); inc {
		if tags, err := s.callInternal(who, "GET", "/api/v1/memos/tags", nil); err == nil {
			out["tags"] = tags
		}
	}
	return out, nil
}

func execToolListTodos(s *Service, who store.Actor, args map[string]any) (any, error) {
	if err := checkAllowedArgs(args, "space", "status", "date", "from", "to", "pageId", "color", "q", "tzOffset", "limit"); err != nil {
		return nil, err
	}
	q := url.Values{}
	for _, k := range []string{"space", "status", "date", "from", "to", "pageId", "color", "q"} {
		if v := strVal(args[k]); v != "" {
			q.Set(k, v)
		}
	}
	if v, ok := args["tzOffset"].(float64); ok {
		q.Set("tzOffset", strconv.Itoa(int(v)))
	}
	if v, ok := args["limit"].(float64); ok {
		q.Set("limit", strconv.Itoa(int(v)))
	}
	path := "/api/v1/todos"
	if enc := q.Encode(); enc != "" {
		path += "?" + enc
	}
	return s.callInternal(who, "GET", path, nil)
}

func execToolListPageChat(s *Service, who store.Actor, args map[string]any) (any, error) {
	if err := checkAllowedArgs(args, "pageId", "unreadOnly", "quotesOnly", "query", "pinnedOnly", "before", "around", "limit"); err != nil {
		return nil, err
	}
	unreadOnly, _ := args["unreadOnly"].(bool)
	pageID := strings.TrimSpace(strVal(args["pageId"]))
	if unreadOnly || pageID == "" {
		return s.callInternal(who, "GET", "/api/v1/chat/unread", nil)
	}
	if quotesOnly, _ := args["quotesOnly"].(bool); quotesOnly {
		return s.callInternal(who, "GET", "/api/v1/pages/"+url.PathEscape(pageID)+"/chat/quotes", nil)
	}
	limit, err := intArg(args, "limit", 50, 1, 100)
	if err != nil {
		return nil, err
	}
	q := url.Values{}
	q.Set("limit", strconv.Itoa(limit))
	if v := strVal(args["before"]); v != "" {
		q.Set("before", v)
	}
	if v := strVal(args["around"]); v != "" {
		q.Set("around", v)
	}
	if v := strVal(args["query"]); v != "" {
		q.Set("q", v)
	}
	if pinned, _ := args["pinnedOnly"].(bool); pinned {
		q.Set("pinned", "true")
	}
	return s.callInternal(who, "GET", "/api/v1/pages/"+url.PathEscape(pageID)+"/messages?"+q.Encode(), nil)
}

func execToolListAgents(s *Service, who store.Actor, args map[string]any) (any, error) {
	if err := checkAllowedArgs(args, "space"); err != nil {
		return nil, err
	}
	path := "/api/v1/agents"
	if sp := strings.TrimSpace(strVal(args["space"])); sp != "" {
		path += "?space=" + url.QueryEscape(sp)
	}
	return s.callInternal(who, "GET", path, nil)
}

func pageRevisionQ(st *store.Store, q store.Querier, scope, pageID string) string {
	rec, _ := st.RecordQ(q, scope, "pages", pageID)
	if rec == nil {
		return ""
	}
	blocks, _ := st.BlocksOfQ(q, scope, pageID)
	return store.PageRevision(rec, blocks)
}

func parseJSONRow(raw string, dst *store.Row) error {
	return json.Unmarshal([]byte(raw), dst)
}

// Keep httpx referenced for shared error helpers.
var _ = httpx.Fail
