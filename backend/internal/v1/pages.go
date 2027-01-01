package v1

import (
	"net/http"
	"sort"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/collab"
	"github.com/liu-zhengdong/heinote/backend/internal/core"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/ot"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

const appSourceBudgetBytes = 2 * 1024 * 1024

// ListSpaces mirrors server/agent-pages.ts listAgentSpaces.
func (s *Service) ListSpaces(actor store.Actor) ([]map[string]any, error) {
	var out []map[string]any
	err := s.deps.Store.WithLock(func() error {
		st := s.deps.Store
		out = make([]map[string]any, 0)
		if st.ScopeAllowed(actor, "personal") {
			out = append(out, map[string]any{
				"id":   "personal",
				"name": "个人空间",
				"kind": "personal",
				"role": "owner",
			})
		}
		rows, err := st.DB.Query(`
			SELECT s.id, s.name, m.role, kb.home_page_id, kb.archived
			FROM spaces s
			JOIN members m ON s.id = m.space_id
			LEFT JOIN knowledge_bases kb ON kb.space_id = s.id
			WHERE m.user_id = ?
			ORDER BY s.name`,
			actor.User.ID,
		)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var sid, name, role string
			var kbHome *string
			var kbArch *int
			if err := rows.Scan(&sid, &name, &role, &kbHome, &kbArch); err != nil {
				return err
			}
			if !st.ScopeAllowed(actor, sid) {
				continue
			}
			entry := map[string]any{
				"id":   sid,
				"name": name,
				"kind": "shared",
				"role": role,
			}
			if kbHome != nil {
				entry["kind"] = "knowledge_base"
				entry["homePageId"] = *kbHome
				entry["archived"] = kbArch != nil && *kbArch != 0
			}
			out = append(out, entry)
		}
		return rows.Err()
	})
	return out, err
}

func (s *Service) handleListSpaces(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.actor(r)
	if err != nil {
		return err
	}
	spaces, err := s.ListSpaces(actor)
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, 200, spaces)
	return nil
}

// ListPagesOptions configures ListPages.
type ListPagesOptions struct {
	Summary         bool
	Space           string
	ParentID        string
	HasParentFilter bool
	IncludeTrashed  bool
	ExcludeArchived bool
}

func parseBoolParam(v string) (bool, bool, error) {
	if v == "" {
		return false, false, nil
	}
	switch v {
	case "1", "true":
		return true, true, nil
	case "0", "false":
		return false, true, nil
	default:
		return false, false, badReq("布尔查询参数无效。")
	}
}

func resolvePageScopeFromMap(pages map[string]*core.NotePage, page *core.NotePage, userID string) string {
	cur := page
	seen := map[string]bool{}
	for cur.ShareSpaceID == "" && cur.ParentID != nil && *cur.ParentID != "" && !seen[cur.ID] {
		seen[cur.ID] = true
		p := pages[*cur.ParentID]
		if p == nil {
			break
		}
		cur = p
	}
	if cur.ShareSpaceID != "" {
		return cur.ShareSpaceID
	}
	return "user:" + userID
}

// ListPages mirrors server/agent-pages.ts listAgentPages.
func (s *Service) ListPages(actor store.Actor, opts ListPagesOptions) (any, error) {
	var result any
	err := s.deps.Store.WithLock(func() error {
		st := s.deps.Store
		q := st.DB
		var wantedScope string
		if opts.Space != "" {
			req := opts.Space
			if req == "personal" {
				req = "personal"
			}
			sc, err := st.ScopeQ(q, actor, req, false)
			if err != nil {
				return err
			}
			wantedScope = sc
		}
		if opts.HasParentFilter && opts.ParentID != "top" {
			if _, err := s.LoadPageQ(q, actor, opts.ParentID, false); err != nil {
				return err
			}
		}
		pages, err := s.ProjectPagesQ(q, actor, wantedScope)
		if err != nil {
			return err
		}
		purgingSet := core.PurgingPageIDs(pages)
		trashedSet := core.TrashedPageIDs(pages)
		shelvedSet := core.ShelvedPageIDs(pages)
		isPurging := func(id string) bool { _, ok := purgingSet[id]; return ok }
		inTrash := func(id string) bool { _, ok := trashedSet[id]; return ok }
		isShelved := func(id string) bool { _, ok := shelvedSet[id]; return ok }

		childCounts := make(map[string]int)
		for _, p := range pages {
			if p.Kind == "memo" || p.Kind == "todo" || isPurging(p.ID) {
				continue
			}
			if !opts.IncludeTrashed && inTrash(p.ID) {
				continue
			}
			if p.ParentID != nil && *p.ParentID != "" {
				childCounts[*p.ParentID]++
			}
		}
		var matched []*core.NotePage
		kbArchivedCache := make(map[string]bool)
		isKBArchived := func(scope string) bool {
			if v, ok := kbArchivedCache[scope]; ok {
				return v
			}
			kb := st.KnowledgeBaseQ(q, scope)
			archived := kb != nil && kb.Archived
			kbArchivedCache[scope] = archived
			return archived
		}
		filterParentID := opts.ParentID
		if opts.HasParentFilter && filterParentID != "" && filterParentID != "top" {
			resolved, rErr := s.resolvePageIDQ(q, actor, filterParentID)
			if rErr != nil {
				return rErr
			}
			filterParentID = resolved
		}
		for _, p := range pages {
			if p.Kind == "memo" || p.Kind == "todo" || isPurging(p.ID) {
				continue
			}
			if !opts.IncludeTrashed && inTrash(p.ID) {
				continue
			}
			ps := resolvePageScopeFromMap(pages, p, actor.User.ID)
			if wantedScope != "" && ps != wantedScope {
				continue
			}
			if opts.ExcludeArchived {
				if isShelved(p.ID) || isKBArchived(ps) {
					continue
				}
			}
			if opts.HasParentFilter {
				if filterParentID == "top" {
					if p.ParentID != nil && *p.ParentID != "" {
						continue
					}
				} else if p.ParentID == nil || *p.ParentID != filterParentID {
					continue
				}
			}
			matched = append(matched, p)
		}
		sort.Slice(matched, func(i, j int) bool { return matched[i].ID < matched[j].ID })
		if !opts.Summary {
			dtos := make([]*PageDTO, 0, len(matched))
			for _, p := range matched {
				dto, err := s.PageDTOQ(q, actor, p.ID)
				if err != nil {
					return err
				}
				dtos = append(dtos, dto)
			}
			result = dtos
			return nil
		}
		summaries := make([]map[string]any, 0, len(matched))
		for _, p := range matched {
			ps := resolvePageScopeFromMap(pages, p, actor.User.ID)
			var pid any
			if p.ParentID != nil {
				pid = *p.ParentID
			}
			summaries = append(summaries, map[string]any{
				"id":         p.ID,
				"title":      p.Title,
				"kind":       p.Kind,
				"parent_id":  pid,
				"scope":      ps,
				"spaceId":    externalScope(ps),
				"updated_at": p.UpdatedAt,
				"shelved":    isShelved(p.ID),
				"trashed":    inTrash(p.ID),
				"childCount": childCounts[p.ID],
			})
		}
		result = summaries
		return nil
	})
	return result, err
}

func (s *Service) handleListPages(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.actor(r)
	if err != nil {
		return err
	}
	qv := r.URL.Query()
	allowed := map[string]bool{"summary": true, "space": true, "parentId": true, "includeTrashed": true, "includeArchived": true}
	for k := range qv {
		if !allowed[k] {
			return badReq("未知查询参数：" + k)
		}
	}
	summary, _, err := parseBoolParam(qv.Get("summary"))
	if err != nil {
		return err
	}
	incTrash, _, err := parseBoolParam(qv.Get("includeTrashed"))
	if err != nil {
		return err
	}
	incArch, hasIncArch, err := parseBoolParam(qv.Get("includeArchived"))
	if err != nil {
		return err
	}
	opts := ListPagesOptions{
		Summary:         summary,
		Space:           qv.Get("space"),
		ParentID:        qv.Get("parentId"),
		HasParentFilter: qv.Has("parentId"),
		IncludeTrashed:  incTrash,
		ExcludeArchived: hasIncArch && !incArch,
	}
	out, err := s.ListPages(actor, opts)
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, 200, out)
	return nil
}

func (s *Service) applyPageAppearanceQ(q store.Querier, actor store.Actor, scope string, page *core.NotePage, raw map[string]any) error {
	iconVal, hasIcon := raw["icon"]
	iconImgVal, hasIconImg := raw["iconImage"]
	coverVal, hasCover := raw["cover"]
	coverImgVal, hasCoverImg := raw["coverImage"]

	iconStr, _ := iconVal.(string)
	if len(iconStr) > 100 {
		return badReq("图标文本过长。")
	}
	settingIconText := hasIcon && iconStr != ""
	settingIconImage := hasIconImg && iconImgVal != nil
	if settingIconText && settingIconImage {
		return badReq("icon 与 iconImage 不能同时设置。")
	}
	coverStr, _ := coverVal.(string)
	if hasCover && coverVal != nil && coverStr != "" && !coverIDSet[coverStr] {
		return badReq("无效的封面预设。")
	}
	settingCoverPreset := hasCover && coverStr != ""
	settingCoverImage := hasCoverImg && coverImgVal != nil
	if settingCoverPreset && settingCoverImage {
		return badReq("cover 与 coverImage 不能同时设置。")
	}

	if settingIconImage {
		sf, err := s.CheckedStoredFileQ(q, actor, scope, iconImgVal, true)
		if err != nil {
			return err
		}
		page.IconImage = sf
		page.Icon = ""
	} else if hasIcon {
		page.Icon = iconStr
		page.IconImage = nil
	} else if hasIconImg && iconImgVal == nil {
		page.IconImage = nil
	}

	if settingCoverImage {
		sf, err := s.CheckedStoredFileQ(q, actor, scope, coverImgVal, true)
		if err != nil {
			return err
		}
		page.CoverImage = sf
		page.Cover = ""
	} else if hasCover {
		page.Cover = coverStr
		page.CoverImage = nil
	} else if hasCoverImg && coverImgVal == nil {
		page.CoverImage = nil
	}
	return nil
}

func (s *Service) assertProjectionSameScopeQ(q store.Querier, actor store.Actor, canvasScope string, rawCanvas any) error {
	cm, ok := rawCanvas.(map[string]any)
	if !ok {
		return nil
	}
	pm, ok := cm["projection"].(map[string]any)
	if !ok {
		return nil
	}
	rootID, _ := pm["root_page_id"].(string)
	if rootID == "" {
		return nil
	}
	target, err := s.LoadPageQ(q, actor, rootID, false)
	if err != nil {
		return err
	}
	if target.Scope != canvasScope {
		return badReq("活导图投影根节点必须与当前画布属于同一空间。")
	}
	arch, purging := s.deps.Store.PageTrashStateQ(q, target.Scope, rootID)
	if arch || purging {
		return httpx.Fail(409, "活导图投影根节点已在回收站中。", "archived")
	}
	return nil
}

func (s *Service) resolveTargetScopeForCreateQ(q store.Querier, actor store.Actor, parentID, spaceID, reqScope string) (string, *LoadedPage, error) {
	st := s.deps.Store
	var parent *LoadedPage
	var err error
	if parentID != "" {
		parent, err = s.LoadPageQ(q, actor, parentID, false)
		if err != nil {
			return "", nil, err
		}
	}
	requested := reqScope
	if requested == "" {
		requested = spaceID
	}
	var explicitScope string
	if requested != "" {
		explicitScope, err = st.ScopeQ(q, actor, requested, true)
		if err != nil {
			return "", nil, err
		}
	}
	if reqScope != "" && spaceID != "" {
		s2, err := st.ScopeQ(q, actor, spaceID, true)
		if err != nil {
			return "", nil, err
		}
		if s2 != explicitScope {
			return "", nil, badReq("指定空间不一致。")
		}
	}
	if parent != nil && explicitScope != "" && parent.Scope != explicitScope {
		return "", nil, badReq("父页面与指定空间不一致。")
	}
	scope := ""
	switch {
	case parent != nil:
		scope = parent.Scope
	case explicitScope != "":
		scope = explicitScope
	default:
		scope, err = st.ScopeQ(q, actor, "personal", true)
		if err != nil {
			return "", nil, err
		}
	}
	if _, err := st.ScopeQ(q, actor, externalScope(scope), true); err != nil {
		return "", nil, err
	}
	return scope, parent, nil
}

var createPageAllowedKeys = map[string]bool{
	"requestId": true, "title": true, "text": true, "markdown": true,
	"kind": true, "canvas": true, "slides": true, "deck": true,
	"icon": true, "iconImage": true, "cover": true, "coverImage": true,
	"parentId": true, "spaceId": true, "scope": true,
}

func (s *Service) initNewPageBodyQ(tx store.Querier, actor store.Actor, scope string, page *core.NotePage, raw map[string]any, hasText, hasMD bool, textStr, mdStr string) error {
	switch page.Kind {
	case "canvas":
		page.BlockTree = &core.BlockTree{ByID: map[string]*core.Block{}}
		if err := s.assertProjectionSameScopeQ(tx, actor, scope, raw["canvas"]); err != nil {
			return err
		}
		cfg := core.NormalizeCanvasConfig(raw["canvas"])
		if cfg == nil {
			cfg = &core.CanvasConfig{Background: "dot"}
		}
		page.Canvas = cfg
	case "typst":
		src := defaultTypstStarter
		if hasText {
			src = textStr
		}
		bid := httpx.NewUUID()
		page.BlockTree = &core.BlockTree{ByID: map[string]*core.Block{
			bid: core.CreateTypstSourceBlock(bid, src, defaultTypstMainFile, core.BlockOrderStep),
		}}
	case "slides":
		cfg := core.NormalizeSlidesConfig(raw["slides"])
		if cfg == nil {
			cfg = &core.SlidesConfig{Theme: "paper", Ratio: "16:9", Transition: "fade"}
		}
		page.Slides = cfg
		if deckRaw, ok := raw["deck"]; ok && deckRaw != nil {
			specs, err := parseSlideSpecs(deckRaw)
			if err != nil {
				return err
			}
			page.BlockTree = &core.BlockTree{ByID: buildDeckBlocksFromSpecs(specs)}
		} else {
			page.BlockTree = &core.BlockTree{ByID: createDefaultDeckBlocks(httpx.NewUUID(), page.Title)}
		}
	default:
		if hasMD {
			tree, err := s.AgentMarkdownToBlockTreeQ(tx, actor, scope, mdStr)
			if err != nil {
				return err
			}
			if len(tree.ByID) == 0 {
				bid := httpx.NewUUID()
				tree.ByID[bid] = core.CreateBlock(bid, "text", core.CreateBlockOptions{})
			}
			page.BlockTree = &tree
		} else if page.Kind == "document" {
			for _, blk := range page.BlockTree.ByID {
				blk.Content = core.InlineContent{{Text: textStr}}
				break
			}
		}
	}
	return nil
}

func (s *Service) createDocumentPageTx(b *collab.Batch, actor store.Actor, raw map[string]any) (*PageDTO, string, string, error) {
	if err := checkAllowedKeys(raw, createPageAllowedKeys); err != nil {
		return nil, "", "", err
	}
	kind := strVal(raw["kind"])
	if kind == "" {
		kind = "document"
	}
	if kind != "document" && kind != "app" && kind != "canvas" && kind != "typst" && kind != "slides" {
		return nil, "", "", badReq("不支持的页面类型。")
	}
	title := strVal(raw["title"])
	if len([]rune(title)) > 500 {
		return nil, "", "", badReq("标题过长。")
	}
	_, hasText := raw["text"]
	_, hasMD := raw["markdown"]
	textStr, mdStr := strVal(raw["text"]), strVal(raw["markdown"])
	if hasText && hasMD {
		return nil, "", "", badReq("text 与 markdown 只能提供一个。")
	}
	if kind == "app" && (textStr != "" || mdStr != "") {
		return nil, "", "", badReq("应用页面没有正文。")
	}
	if kind == "canvas" && (textStr != "" || mdStr != "") {
		return nil, "", "", badReq("画布页面请通过 operations 写入元素，不支持 text 或 markdown。")
	}
	if kind == "typst" && hasMD {
		return nil, "", "", badReq("Typst 页面请通过 text 写入 Typst 源码，不支持 markdown。")
	}
	if kind == "slides" && (textStr != "" || mdStr != "") {
		return nil, "", "", badReq("演示文稿页面请通过 deck 或 /slides 接口写入幻灯片，不支持 text 或 markdown。")
	}
	if kind != "canvas" && raw["canvas"] != nil {
		return nil, "", "", badReq("只有画布页面接受 canvas 配置。")
	}
	if kind != "slides" && (raw["slides"] != nil || raw["deck"] != nil) {
		return nil, "", "", badReq("只有演示文稿页面接受 slides 或 deck 字段。")
	}

	tx, st := b.Tx, s.deps.Store
	parentID := strVal(raw["parentId"])
	scope, parent, err := s.resolveTargetScopeForCreateQ(tx, actor, parentID, strVal(raw["spaceId"]), strVal(raw["scope"]))
	if err != nil {
		return nil, "", "", err
	}
	if parent != nil {
		arch, purging := st.PageTrashStateQ(tx, parent.Scope, parent.Page.ID)
		if purging {
			return nil, "", "", httpx.Fail(404, "父页面不存在。", "not_found")
		}
		if arch {
			return nil, "", "", httpx.Fail(409, "父页面在回收站中。", "archived")
		}
		if parent.Page.Kind == "database" {
			return nil, "", "", badReq("数据库行请通过数据库接口创建。")
		}
	}
	kb := st.KnowledgeBaseQ(tx, scope)
	if parent == nil && !strings.HasPrefix(scope, "user:") && kb == nil && !st.OwnsScopeQ(tx, actor, scope) {
		return nil, "", "", httpx.Fail(403, "只有所有者可以在共享空间顶层创建页面。", "owner_required")
	}

	var effectiveParent *string
	if parent != nil {
		pid := parent.Page.ID
		effectiveParent = &pid
	} else if kb != nil {
		hp := kb.HomePageID
		effectiveParent = &hp
	}
	page := newNotePage(st.NewUniquePageIDQ(tx, scope), kind, effectiveParent, actor.User.ID, httpx.NowISO(), httpx.NewUUID())
	page.Title = title
	if err := s.applyPageAppearanceQ(tx, actor, scope, page, raw); err != nil {
		return nil, "", "", err
	}
	if err := s.initNewPageBodyQ(tx, actor, scope, page, raw, hasText, hasMD, textStr, mdStr); err != nil {
		return nil, "", "", err
	}
	if parent == nil && !strings.HasPrefix(scope, "user:") && kb == nil {
		page.ShareSpaceID = scope
	}
	if err := s.SavePageTx(b, &actor, scope, page, "创建了页面"); err != nil {
		return nil, "", "", err
	}
	// Child document page also appears as a collapsed page mention at the end of its parent document
	// via AppendServerOps so active editors receive space_delta + parent op in the same commit.
	if parent != nil && parent.Page.Kind == "document" {
		if _, err := b.AppendServerOps(actor.ToCollab(), externalScope(scope), parent.Page.ID, []ot.PageOp{{
			"type": "create_block",
			"block": ot.Record{
				"id":      httpx.NewUUID(),
				"page":    parent.Page.ID,
				"kind":    "text",
				"content": []any{map[string]any{"embed": map[string]any{"mention": map[string]any{"kind": "page", "page_id": page.ID}}}},
			},
			"parentId": nil,
		}}); err != nil {
			return nil, "", "", err
		}
	}
	recordTokenEventQ(tx, actor.TokenID, "create", page.ID, page.Title, nil)
	dto, err := s.PageDTOQ(tx, actor, page.ID)
	if err != nil {
		return nil, "", "", err
	}
	return dto, scope, page.ID, nil
}

// CreateDocumentPage creates a page (exported for MCP/internal reuse).
func (s *Service) CreateDocumentPage(actor store.Actor, raw map[string]any) (*PageDTO, error) {
	var dto *PageDTO
	err := s.deps.Store.Collab.Transaction(strVal(raw["requestId"]), func(b *collab.Batch) error {
		var err error
		dto, _, _, err = s.createDocumentPageTx(b, actor, raw)
		return err
	})
	return dto, err
}

func (s *Service) handleCreatePage(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.actor(r)
	if err != nil {
		return err
	}
	raw, err := decodeRawMap(r, 2<<20)
	if err != nil {
		return err
	}
	reqID := strVal(raw["requestId"])
	if reqID == "" {
		dto, err := s.CreateDocumentPage(actor, raw)
		if err != nil {
			return err
		}
		httpx.WriteJSON(w, 201, dto)
		return nil
	}
	return s.RunMutation(w, r, actor, reqID, raw,
		func(b *collab.Batch) (any, error) {
			sc, _, err := s.resolveTargetScopeForCreateQ(b.Tx, actor, strVal(raw["parentId"]), strVal(raw["spaceId"]), strVal(raw["scope"]))
			return sc, err
		},
		func(b *collab.Batch, _ any) (Reply, error) {
			dto, scope, pid, err := s.createDocumentPageTx(b, actor, raw)
			if err != nil {
				return Reply{}, err
			}
			return Reply{Status: 201, Body: dto, Scope: scope, PageIDs: []string{pid}}, nil
		},
		nil,
	)
}

func (s *Service) handleGetPage(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.actor(r)
	if err != nil {
		return err
	}
	var dto *PageDTO
	err = s.deps.Store.WithLock(func() error {
		var e error
		dto, e = s.PageDTOQ(s.deps.Store.DB, actor, r.PathValue("id"))
		return e
	})
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, 200, dto)
	return nil
}

func (s *Service) handleExportMarkdown(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.actor(r)
	if err != nil {
		return err
	}
	out, err := s.ExportPageMarkdown(actor, r.PathValue("id"))
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, 200, out)
	return nil
}

func (s *Service) handleExportRaw(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.actor(r)
	if err != nil {
		return err
	}
	out, err := s.ExportPageRaw(actor, r.PathValue("id"))
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, 200, out)
	return nil
}

var patchPageAllowedKeys = map[string]bool{
	"title": true, "text": true, "markdown": true, "baseRevision": true,
	"app": true, "canvas": true, "slides": true,
	"icon": true, "iconImage": true, "cover": true, "coverImage": true,
}

// PatchDocumentPage mirrors server/agent-pages.ts patchDocumentPage.
