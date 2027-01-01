package v1

import (
	"encoding/json"
	"net/http"
	"sort"
	"strings"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/collab"
	"github.com/liu-zhengdong/heinote/backend/internal/core"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/ot"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

func listScopePagesQ(q store.Querier, scope string) (map[string]*core.NotePage, error) {
	rows, err := q.Query("SELECT id, value FROM records WHERE scope=? AND collection='pages'", scope)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	pages := make(map[string]*core.NotePage)
	for rows.Next() {
		var pid, raw string
		if err := rows.Scan(&pid, &raw); err != nil {
			return nil, err
		}
		var m store.Row
		if json.Unmarshal([]byte(raw), &m) != nil {
			continue
		}
		if p := core.PageFieldsOfRecord(pid, m); p != nil {
			pages[pid] = p
		}
	}
	return pages, rows.Err()
}

func setPageOrderFieldQ(st *store.Store, q store.Querier, scope, pageID, field string, val float64) error {
	rec, err := st.RecordQ(q, scope, "pages", pageID)
	if err != nil || rec == nil {
		return httpx.Fail(404, "页面不存在。", "not_found")
	}
	next := make(store.Row, len(rec)+1)
	for k, v := range rec {
		next[k] = v
	}
	next[field] = val
	return st.PutQ(q, scope, "pages", pageID, next)
}

func extractPreservedBodyTree(page *core.NotePage, directChildIDs map[string]bool) *core.BlockTree {
	if page.BlockTree == nil {
		return nil
	}
	parentBlocks := map[string]bool{}
	for _, b := range page.BlockTree.ByID {
		if b.ParentID != nil && *b.ParentID != "" {
			parentBlocks[*b.ParentID] = true
		}
	}
	stripped := map[string]bool{}
	for _, b := range page.BlockTree.ByID {
		if (b.ParentID != nil && *b.ParentID != "") || parentBlocks[b.ID] {
			continue
		}
		if link := core.LineLink(b); link != nil && directChildIDs[link.PageID] {
			stripped[b.ID] = true
		}
	}
	var kept []*core.Block
	hasMeaningful := false
	for _, b := range page.BlockTree.ByID {
		if stripped[b.ID] {
			continue
		}
		kept = append(kept, b)
		if b.Kind != "text" || core.InlinePlainText(b.Content) != "" {
			hasMeaningful = true
		}
	}
	if !hasMeaningful {
		return nil
	}
	oldToNew := make(map[string]string, len(kept))
	for _, b := range kept {
		oldToNew[b.ID] = httpx.NewUUID()
	}
	byID := make(map[string]*core.Block, len(kept))
	for _, b := range kept {
		raw, _ := core.MarshalJSONNoEscape(b)
		var cp core.Block
		_ = json.Unmarshal(raw, &cp)
		cp.ID = oldToNew[b.ID]
		if b.ParentID != nil {
			if np, ok := oldToNew[*b.ParentID]; ok {
				cp.ParentID = &np
			} else {
				cp.ParentID = nil
			}
		}
		byID[cp.ID] = &cp
	}
	return &core.BlockTree{ByID: byID}
}

func (s *Service) convertDocumentToDatabaseTx(b *collab.Batch, actor store.Actor, found *LoadedPage, scopePages map[string]*core.NotePage) (Reply, error) {
	tx, st := b.Tx, s.deps.Store
	page, pageID := found.Page, found.Page.ID
	if page.Kind != "document" {
		return Reply{}, badReq("只有普通页面可以转为数据库。")
	}
	if kb := st.KnowledgeBaseQ(tx, found.Scope); kb != nil && kb.HomePageID == pageID {
		return Reply{}, badReq("团队知识库首页不能转为数据库。")
	}
	if page.ParentID != nil && scopePages[*page.ParentID] != nil && scopePages[*page.ParentID].Kind == "database" {
		return Reply{}, badReq("数据库行页面不能直接转为数据库，请先移出数据库。")
	}
	var directChildren []*core.NotePage
	childIDSet := map[string]bool{}
	for _, ch := range scopePages {
		if ch.ParentID == nil || *ch.ParentID != pageID || core.InTrash(scopePages, ch.ID) || core.IsPurging(scopePages, ch.ID) {
			continue
		}
		if ch.Kind != "document" {
			return Reply{}, badReq("请先将子数据库、应用或画布页面移出后再转为数据库。")
		}
		directChildren = append(directChildren, ch)
		childIDSet[ch.ID] = true
	}
	sort.Slice(directChildren, func(i, j int) bool {
		a, b := directChildren[i], directChildren[j]
		if (a.SidebarOrder != nil) != (b.SidebarOrder != nil) {
			return a.SidebarOrder != nil
		}
		if a.SidebarOrder != nil && b.SidebarOrder != nil && *a.SidebarOrder != *b.SidebarOrder {
			return *a.SidebarOrder < *b.SidebarOrder
		}
		if a.CreatedAt != b.CreatedAt {
			return a.CreatedAt < b.CreatedAt
		}
		return a.ID < b.ID
	})
	now, nowMs := httpx.NowISO(), float64(time.Now().UnixMilli())
	var bodyRowID string
	if preserved := extractPreservedBodyTree(page, childIDSet); preserved != nil {
		bodyTitle := page.Title
		if len(directChildren) > 0 {
			if page.Title != "" {
				bodyTitle = page.Title + "（原正文）"
			} else {
				bodyTitle = "原正文"
			}
		}
		pid := pageID
		rowPage := newNotePage(st.NewUniquePageIDQ(tx, found.Scope), "document", &pid, actor.User.ID, now, httpx.NewUUID())
		rowPage.Title, rowPage.BlockTree = bodyTitle, preserved
		rowPage.RowOrder, rowPage.SidebarOrder = floatPtrVal(nowMs), floatPtrVal(nowMs)
		if err := s.SavePageTx(b, &actor, found.Scope, rowPage, "将原正文保留为数据库行"); err != nil {
			return Reply{}, err
		}
		bodyRowID = rowPage.ID
	}
	for idx, ch := range directChildren {
		offset := float64(idx)
		if bodyRowID != "" {
			offset = float64(idx + 1)
		}
		if err := setPageOrderFieldQ(st, tx, found.Scope, ch.ID, "row_order", nowMs+offset); err != nil {
			return Reply{}, err
		}
	}
	bid := httpx.NewUUID()
	converted := *page
	converted.Kind = "database"
	dbCfg := newDatabaseConfig("table", httpx.NewUUID())
	converted.Database = &dbCfg
	converted.BlockTree = &core.BlockTree{ByID: map[string]*core.Block{bid: core.CreateBlock(bid, "text", core.CreateBlockOptions{})}}
	converted.UpdatedAt, converted.UpdatedBy = now, actor.User.ID
	if err := s.SavePageTx(b, &actor, found.Scope, &converted, "将页面转为数据库"); err != nil {
		return Reply{}, err
	}
	recordTokenEventQ(tx, actor.TokenID, "convert", pageID, converted.Title, nil)
	dto, err := s.PageDTOQ(tx, actor, pageID)
	if err != nil {
		return Reply{}, err
	}
	pageIDs := []string{pageID}
	body := map[string]any{"ok": true, "id": pageID, "kind": "database", "rowCount": len(directChildren), "page": dto}
	if bodyRowID != "" {
		body["rowCount"] = len(directChildren) + 1
		body["preservedBodyRowId"] = bodyRowID
		pageIDs = append(pageIDs, bodyRowID)
	}
	return Reply{Status: 200, Body: body, Scope: found.Scope, PageIDs: pageIDs}, nil
}

func (s *Service) handleConvertPage(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.actor(r)
	if err != nil {
		return err
	}
	pageID := r.PathValue("id")
	var input struct {
		RequestID  string `json:"requestId"`
		TargetKind string `json:"targetKind"`
	}
	if err := decodeBody(r, 64<<10, &input, true); err != nil {
		return err
	}
	if input.RequestID == "" || (input.TargetKind != "database" && input.TargetKind != "document") {
		return badReq("targetKind 必须是 database 或 document。")
	}
	return s.RunMutation(w, r, actor, input.RequestID, input,
		func(b *collab.Batch) (any, error) { return s.ActivePageQ(b.Tx, actor, pageID, true) },
		func(b *collab.Batch, target any) (Reply, error) {
			found := target.(*LoadedPage)
			tx, st := b.Tx, s.deps.Store
			scopePages, err := listScopePagesQ(tx, found.Scope)
			if err != nil {
				return Reply{}, err
			}
			if input.TargetKind == "database" {
				return s.convertDocumentToDatabaseTx(b, actor, found, scopePages)
			}
			page := found.Page
			if page.Kind != "database" {
				return Reply{}, badReq("只有数据库可以转为普通页面。")
			}
			now, nowMs := httpx.NowISO(), float64(time.Now().UnixMilli())
			rows := core.DatabaseRows(scopePages, pageID)
			for idx, row := range rows {
				if err := setPageOrderFieldQ(st, tx, found.Scope, row.ID, "sidebar_order", nowMs+float64(idx)*sidebarOrderStep); err != nil {
					return Reply{}, err
				}
			}
			converted := *page
			converted.Kind, converted.Database = "document", nil
			if converted.BlockTree == nil || len(converted.BlockTree.ByID) == 0 {
				bid := httpx.NewUUID()
				converted.BlockTree = &core.BlockTree{ByID: map[string]*core.Block{bid: core.CreateBlock(bid, "text", core.CreateBlockOptions{})}}
			}
			converted.UpdatedAt, converted.UpdatedBy = now, actor.User.ID
			if err := s.SavePageTx(b, &actor, found.Scope, &converted, "将数据库转为普通页面"); err != nil {
				return Reply{}, err
			}
			recordTokenEventQ(tx, actor.TokenID, "convert", pageID, converted.Title, nil)
			dto, err := s.PageDTOQ(tx, actor, pageID)
			if err != nil {
				return Reply{}, err
			}
			return Reply{
				Status:  200,
				Body:    map[string]any{"ok": true, "id": pageID, "kind": "document", "rowCount": len(rows), "page": dto},
				Scope:   found.Scope,
				PageIDs: []string{pageID},
			}, nil
		},
		nil,
	)
}

func (s *Service) resolveFromPagesSourceQ(tx store.Querier, actor store.Actor, uniqueIDs []string, hasParent bool, inputParent *string) ([]string, string, *string, *core.NotePage, error) {
	st := s.deps.Store
	personalScope := "user:" + actor.User.ID
	loaded := make(map[string]*LoadedPage)
	combined := make(map[string]*core.NotePage)
	scopeMaps := make(map[string]map[string]*core.NotePage)
	for _, pid := range uniqueIDs {
		entry, err := s.LoadPageQ(tx, actor, pid, false)
		if err != nil {
			return nil, "", nil, nil, err
		}
		loaded[pid] = entry
		if _, ok := scopeMaps[entry.Scope]; !ok {
			m, err := listScopePagesQ(tx, entry.Scope)
			if err != nil {
				return nil, "", nil, nil, err
			}
			scopeMaps[entry.Scope] = m
			for k, v := range m {
				combined[k] = v
			}
		}
	}
	normalizedIDs := core.NormalizeMovedPageIDs(combined, uniqueIDs)
	if len(normalizedIDs) == 0 {
		return nil, "", nil, nil, badReq("请至少选择一个普通页面。")
	}
	for _, pid := range normalizedIDs {
		entry := loaded[pid]
		kb := st.KnowledgeBaseQ(tx, entry.Scope)
		if entry.Page.Kind != "document" {
			return nil, "", nil, nil, badReq("仅支持将普通页面聚合为数据库。")
		}
		if entry.Page.ShareSpaceID != "" {
			return nil, "", nil, nil, badReq("已单独分享的根页面不能直接聚合为数据库。")
		}
		if kb != nil && kb.HomePageID == pid {
			return nil, "", nil, nil, badReq("团队知识库首页不能聚合为数据库。")
		}
		if entry.Page.Shelved != nil && *entry.Page.Shelved {
			return nil, "", nil, nil, badReq("已收纳的页面不能直接聚合为数据库。")
		}
	}
	var destParentID *string
	destScope := personalScope
	var destParentPage *core.NotePage
	if hasParent {
		if inputParent != nil {
			df, err := s.ActivePageQ(tx, actor, *inputParent, true)
			if err != nil {
				return nil, "", nil, nil, err
			}
			if df.Page.Kind != "document" {
				return nil, "", nil, nil, badReq("新数据库只能创建在普通页面或顶层下。")
			}
			dp := df.Page.ID
			destParentID, destScope, destParentPage = &dp, df.Scope, df.Page
		}
	} else {
		first := loaded[normalizedIDs[0]]
		sm := scopeMaps[first.Scope]
		cand := first.Page.ParentID
		for cand != nil && *cand != "" && sm[*cand] != nil && sm[*cand].Kind == "database" {
			cand = sm[*cand].ParentID
		}
		destParentID, destScope = cand, first.Scope
		if !strings.HasPrefix(destScope, "user:") && (destParentID == nil || *destParentID == "") {
			return nil, "", nil, nil, badReq("在共享空间或团队知识库中创建数据库时，请指定 parentId。")
		}
		if destParentID != nil && *destParentID != "" {
			df, err := s.ActivePageQ(tx, actor, *destParentID, true)
			if err != nil {
				return nil, "", nil, nil, err
			}
			destParentPage = df.Page
		}
	}
	if _, err := st.ScopeQ(tx, actor, externalScope(destScope), true); err != nil {
		return nil, "", nil, nil, err
	}
	if kb := st.KnowledgeBaseQ(tx, destScope); kb != nil && kb.Archived {
		return nil, "", nil, nil, httpx.Fail(403, "知识库已归档，仅可查看。", "archived")
	}
	return normalizedIDs, destScope, destParentID, destParentPage, nil
}

func (s *Service) handleCreateDatabaseFromPages(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.actor(r)
	if err != nil {
		return err
	}
	raw, err := decodeRawMap(r, 128<<10)
	if err != nil {
		return err
	}
	if err := checkAllowedKeys(raw, map[string]bool{"requestId": true, "pageIds": true, "title": true, "parentId": true}); err != nil {
		return err
	}
	reqID := strVal(raw["requestId"])
	if reqID == "" {
		return badReq("缺少 requestId。")
	}
	rawIDs, ok := raw["pageIds"].([]any)
	if !ok || len(rawIDs) == 0 || len(rawIDs) > 200 {
		return badReq("pageIds 必须包含 1-200 个页面 ID。")
	}
	pageIDs := make([]string, 0, len(rawIDs))
	for _, x := range rawIDs {
		xs := strVal(x)
		if xs == "" {
			return badReq("pageIds 包含无效 ID。")
		}
		pageIDs = append(pageIDs, xs)
	}
	title := strings.TrimSpace(strVal(raw["title"]))
	_, hasParent := raw["parentId"]
	var inputParent *string
	if hasParent && raw["parentId"] != nil {
		ps := strVal(raw["parentId"])
		if ps == "" {
			return badReq("parentId 无效。")
		}
		inputParent = &ps
	}

	return s.RunMutation(w, r, actor, reqID, raw,
		func(b *collab.Batch) (any, error) {
			seen := map[string]bool{}
			var unique []string
			for _, pid := range pageIDs {
				entry, err := s.ActivePageQ(b.Tx, actor, pid, true)
				if err != nil {
					return nil, err
				}
				cid := entry.Page.ID
				if seen[cid] {
					continue
				}
				seen[cid] = true
				unique = append(unique, cid)
			}
			if inputParent != nil {
				if _, err := s.ActivePageQ(b.Tx, actor, *inputParent, true); err != nil {
					return nil, err
				}
			}
			return unique, nil
		},
		func(b *collab.Batch, target any) (Reply, error) {
			tx, st := b.Tx, s.deps.Store
			personalScope := "user:" + actor.User.ID
			normalizedIDs, destScope, destParentID, destParentPage, err := s.resolveFromPagesSourceQ(tx, actor, target.([]string), hasParent, inputParent)
			if err != nil {
				return Reply{}, err
			}
			now, nowMs, dbID := httpx.NowISO(), float64(time.Now().UnixMilli()), st.NewUniquePageIDQ(tx, destScope)
			dbPage := newNotePage(dbID, "database", destParentID, actor.User.ID, now, httpx.NewUUID())
			dbPage.Title, dbPage.SidebarOrder = title, floatPtrVal(nowMs)
			dbCfg := newDatabaseConfig("table", httpx.NewUUID())
			dbPage.Database = &dbCfg
			if err := s.SavePageTx(b, &actor, destScope, dbPage, "从已有页面创建了数据库"); err != nil {
				return Reply{}, err
			}
			if destScope == personalScope && (destParentID == nil || *destParentID == "") {
				_ = updatePersonalRootsQ(st, tx, personalScope, "add", dbID)
			}
			if destParentPage != nil && destParentPage.Kind == "document" {
				if _, err := b.AppendServerOps(actor.ToCollab(), externalScope(destScope), destParentPage.ID, []ot.PageOp{{
					"type": "create_block",
					"block": ot.Record{
						"id":      httpx.NewUUID(),
						"page":    destParentPage.ID,
						"kind":    "text",
						"content": []any{map[string]any{"embed": map[string]any{"mention": map[string]any{"kind": "page", "page_id": dbID}}}},
					},
					"parentId": nil,
				}}); err != nil {
					return Reply{}, err
				}
			}
			for idx, pid := range normalizedIDs {
				targetDB := dbID
				if _, err := s.MovePageTreeTx(b, actor, pid, &targetDB, nil); err != nil {
					return Reply{}, err
				}
				if err := setPageOrderFieldQ(st, tx, destScope, pid, "row_order", nowMs+float64(idx)); err != nil {
					return Reply{}, err
				}
			}
			recordTokenEventQ(tx, actor.TokenID, "create_database_from_pages", dbID, title, nil)
			dto, err := s.PageDTOQ(tx, actor, dbID)
			if err != nil {
				return Reply{}, err
			}
			return Reply{
				Status: 201,
				Body: map[string]any{
					"id": dbID, "title": title, "movedPageIds": normalizedIDs,
					"rowCount": len(normalizedIDs), "page": dto,
				},
				Scope:   destScope,
				PageIDs: append([]string{dbID}, normalizedIDs...),
			}, nil
		},
		nil,
	)
}
