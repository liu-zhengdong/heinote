package v1

import (
	"net/http"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/collab"
	"github.com/liu-zhengdong/heinote/backend/internal/core"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/search"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

func (s *Service) handleCreateMemo(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.actor(r)
	if err != nil {
		return err
	}
	raw, err := decodeRawMap(r, 2<<20)
	if err != nil {
		return err
	}
	if err := checkAllowedKeys(raw, map[string]bool{
		"text": true, "markdown": true, "blockTree": true, "parentId": true,
		"pinned": true, "attachments": true, "mentionPageIds": true, "spaceId": true, "scope": true,
	}); err != nil {
		return err
	}
	formats := 0
	for _, k := range []string{"text", "markdown", "blockTree"} {
		if _, has := raw[k]; has {
			formats++
		}
	}
	if formats > 1 {
		return badReq("text、markdown 与 blockTree 只能提供一个。")
	}
	reqScope, spaceID := strVal(raw["scope"]), strVal(raw["spaceId"])
	if reqScope != "" && spaceID != "" && reqScope != spaceID {
		return badReq("指定空间不一致。")
	}
	wantedSpace := reqScope
	if wantedSpace == "" {
		wantedSpace = spaceID
	}
	bodyStr := strings.TrimRight(strVal(raw["markdown"]), " \t\r\n")
	if _, hasMD := raw["markdown"]; !hasMD {
		bodyStr = strings.TrimRight(strVal(raw["text"]), " \t\r\n")
	}
	atts, _ := raw["attachments"].([]any)
	if raw["blockTree"] == nil && strings.TrimSpace(bodyStr) == "" && len(atts) == 0 {
		return badReq("请输入闪念内容或添加附件。")
	}
	pinned, _ := raw["pinned"].(bool)
	parentID := strVal(raw["parentId"])
	mentionIDs := rowStringSlice(raw["mentionPageIds"])

	var out map[string]any
	var mutScope, mutID string
	var mutNext store.Row
	err = s.deps.Store.Collab.Transaction("", func(b *collab.Batch) error {
		tx := b.Tx
		st := s.deps.Store
		scope, err := s.requirePersonalScopeQ(tx, actor, true, wantedSpace, "闪念")
		if err != nil {
			return err
		}
		if parentID != "" {
			par, _ := st.RecordQ(tx, scope, "pages", parentID)
			if par == nil || strVal(par["kind"]) != "memo" || par["purging"] == true {
				return httpx.Fail(404, "闪念不存在。", "not_found")
			}
			if par["archived"] == true {
				return httpx.Fail(409, "回收站中的闪念不能添加批注。", "archived")
			}
			if strVal(par["parent_id"]) != "" {
				return badReq("批注仅支持一层嵌套。")
			}
			if pinned {
				return badReq("批注不支持置顶。")
			}
		}
		var tree core.BlockTree
		if raw["blockTree"] != nil {
			tree, err = s.ValidateStoredBlockTreeQ(tx, actor, scope, raw["blockTree"])
			if err != nil {
				return err
			}
			if !core.HasBlockTreeContent(tree) {
				return badReq("闪念内容不能为空。")
			}
		} else {
			tree, err = s.buildMemoBlockTreeQ(tx, actor, scope, bodyStr, atts, mentionIDs)
			if err != nil {
				return err
			}
		}
		now := httpx.NowISO()
		memoID := httpx.NewUUID()
		var pPtr *string
		if parentID != "" {
			pPtr = &parentID
		}
		page := newNotePage(memoID, "memo", pPtr, actor.User.ID, now, httpx.NewUUID())
		page.BlockTree = &tree
		page.Tags = extractTagsFromBlockTree(tree)
		if pinned && parentID == "" {
			page.Pinned = boolPtrVal(true)
		}
		lbl := "创建了闪念"
		if parentID != "" {
			lbl = "添加了闪念批注"
		}
		if err := s.SavePageTx(b, &actor, scope, page, lbl); err != nil {
			return err
		}
		saved, _ := st.RecordQ(tx, scope, "pages", memoID)
		mutScope, mutID, mutNext = scope, memoID, saved
		titleOf := s.pageTitleResolverQ(tx, actor)
		summary := search.MemoSummaryTitle(plainTextOfMemoTree(tree, titleOf))
		recordTokenEventQ(tx, actor.TokenID, "create", memoID, summary, nil)
		if parentID != "" {
			out = serializeMemoComment(saved, tree, titleOf)
		} else {
			out = serializeMemoDTO(saved, tree, nil, titleOf)
		}
		return nil
	})
	if err != nil {
		return err
	}
	s.emitPageMutation(actor, mutScope, mutID, nil, mutNext)
	httpx.WriteJSON(w, 201, out)
	return nil
}

func (s *Service) handleGetMemo(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.actor(r)
	if err != nil {
		return err
	}
	memoID := r.PathValue("id")
	var out map[string]any
	err = s.deps.Store.WithLock(func() error {
		st, db := s.deps.Store, s.deps.Store.DB
		scope, err := s.requirePersonalScopeQ(db, actor, false, "", "闪念")
		if err != nil {
			return err
		}
		row, _ := st.RecordQ(db, scope, "pages", memoID)
		if row == nil || strVal(row["kind"]) != "memo" || row["purging"] == true {
			return httpx.Fail(404, "闪念不存在。", "not_found")
		}
		titleOf := s.pageTitleResolverQ(db, actor)
		if strVal(row["parent_id"]) != "" {
			tree := loadBlockTreesByPageIDsQ(db, scope, []string{memoID}, false)[memoID]
			out = serializeMemoComment(row, tree, titleOf)
			return nil
		}
		_, commentsByParent, _ := loadAllPersonalMemoRowsQ(db, scope)
		cRows := commentsByParent[memoID]
		pageIDs := make([]string, 0, len(cRows)+1)
		pageIDs = append(pageIDs, memoID)
		for _, cr := range cRows {
			pageIDs = append(pageIDs, strVal(cr["id"]))
		}
		trees := loadBlockTreesByPageIDsQ(db, scope, pageIDs, false)
		comments := make([]struct {
			row  store.Row
			tree core.BlockTree
		}, len(cRows))
		for i, cr := range cRows {
			comments[i].row = cr
			comments[i].tree = trees[strVal(cr["id"])]
		}
		out = serializeMemoDTO(row, trees[memoID], comments, titleOf)
		return nil
	})
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, 200, out)
	return nil
}

func (s *Service) handleUpdateMemo(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.actor(r)
	if err != nil {
		return err
	}
	raw, err := decodeRawMap(r, 2<<20)
	if err != nil {
		return err
	}
	if err := checkAllowedKeys(raw, map[string]bool{
		"text": true, "markdown": true, "blockTree": true, "pinned": true, "attachments": true, "mentionPageIds": true,
	}); err != nil {
		return err
	}
	formats := 0
	for _, k := range []string{"text", "markdown", "blockTree"} {
		if _, has := raw[k]; has {
			formats++
		}
	}
	if formats > 1 {
		return badReq("text、markdown 与 blockTree 只能提供一个。")
	}
	if len(raw) == 0 {
		return badReq("没有要修改的内容。")
	}
	memoID := r.PathValue("id")
	var out map[string]any
	err = s.deps.Store.Collab.Transaction("", func(b *collab.Batch) error {
		tx := b.Tx
		st := s.deps.Store
		scope, err := s.requirePersonalScopeQ(tx, actor, true, "", "闪念")
		if err != nil {
			return err
		}
		existing, _ := st.RecordQ(tx, scope, "pages", memoID)
		if existing == nil || strVal(existing["kind"]) != "memo" || existing["purging"] == true {
			return httpx.Fail(404, "闪念不存在。", "not_found")
		}
		if existing["archived"] == true {
			return httpx.Fail(409, "回收站中的闪念不能修改，请先恢复。", "archived")
		}
		parentID := strVal(existing["parent_id"])
		isComment := parentID != ""
		if isComment && raw["pinned"] != nil {
			return badReq("批注不支持置顶。")
		}
		titleOf := s.pageTitleResolverQ(tx, actor)
		curTree := loadBlockTreesByPageIDsQ(tx, scope, []string{memoID}, true)[memoID]
		nextTree := curTree
		if raw["blockTree"] != nil {
			nextTree, err = s.ValidateStoredBlockTreeQ(tx, actor, scope, raw["blockTree"])
			if err != nil {
				return err
			}
			if !core.HasBlockTreeContent(nextTree) {
				return badReq("闪念内容不能为空。")
			}
		} else if _, hasMD := raw["markdown"]; hasMD || raw["text"] != nil || raw["attachments"] != nil {
			nextText := core.BlockTreeToMarkdown(curTree, titleOf, nil, nil)
			if hasMD {
				nextText = strings.TrimRight(strVal(raw["markdown"]), " \t\r\n")
			} else if _, hasTxt := raw["text"]; hasTxt {
				nextText = strings.TrimRight(strVal(raw["text"]), " \t\r\n")
			}
			var nextFiles []any
			if atts, ok := raw["attachments"].([]any); ok {
				nextFiles = atts
			} else {
				for _, f := range attachmentsFromTree(curTree) {
					nextFiles = append(nextFiles, f)
				}
			}
			if strings.TrimSpace(nextText) == "" && len(nextFiles) == 0 {
				return badReq("闪念内容不能为空。")
			}
			nextTree, err = s.buildMemoBlockTreeQ(tx, actor, scope, nextText, nextFiles, rowStringSlice(raw["mentionPageIds"]))
			if err != nil {
				return err
			}
		}

		page := core.PageFieldsOfRecord(memoID, existing)
		page.BlockTree = &nextTree
		page.Tags = extractTagsFromBlockTree(nextTree)
		if pv, hasPin := raw["pinned"]; hasPin {
			if pb, ok := pv.(bool); ok && pb {
				page.Pinned = boolPtrVal(true)
			} else {
				page.Pinned = nil
			}
		}
		page.UpdatedAt = httpx.NowISO()
		page.UpdatedBy = actor.AsAuthor()
		lbl := "修改了闪念"
		if isComment {
			lbl = "修改了闪念批注"
		}
		if err := s.SavePageTx(b, &actor, scope, page, lbl); err != nil {
			return err
		}
		saved, _ := st.RecordQ(tx, scope, "pages", memoID)
		recordTokenEventQ(tx, actor.TokenID, "edit", memoID, search.MemoSummaryTitle(plainTextOfMemoTree(nextTree, titleOf)), nil)
		if isComment {
			out = serializeMemoComment(saved, nextTree, titleOf)
			return nil
		}
		_, commentsByParent, _ := loadAllPersonalMemoRowsQ(tx, scope)
		cRows := commentsByParent[memoID]
		cIDs := make([]string, len(cRows))
		for i, c := range cRows {
			cIDs[i] = strVal(c["id"])
		}
		cTrees := loadBlockTreesByPageIDsQ(tx, scope, cIDs, true)
		entries := make([]struct {
			row  store.Row
			tree core.BlockTree
		}, len(cRows))
		for i, cr := range cRows {
			entries[i].row = cr
			entries[i].tree = cTrees[strVal(cr["id"])]
		}
		out = serializeMemoDTO(saved, nextTree, entries, titleOf)
		return nil
	})
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, 200, out)
	return nil
}

func (s *Service) handleDeleteMemo(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.actor(r)
	if err != nil {
		return err
	}
	memoID := r.PathValue("id")
	perm := r.URL.Query().Get("permanent") == "true" || r.URL.Query().Get("permanent") == "1"
	var out map[string]any
	err = s.deps.Store.Collab.Transaction("", func(b *collab.Batch) error {
		tx := b.Tx
		st := s.deps.Store
		scope, err := s.requirePersonalScopeQ(tx, actor, true, "", "闪念")
		if err != nil {
			return err
		}
		existing, _ := st.RecordQ(tx, scope, "pages", memoID)
		if existing == nil || strVal(existing["kind"]) != "memo" || existing["purging"] == true {
			return httpx.Fail(404, "闪念不存在。", "not_found")
		}
		if pid := strVal(existing["parent_id"]); pid != "" {
			if _, err := s.applyWritesTx(b, actor, []store.Write{{Scope: "personal", Collection: "pages", ID: memoID, Action: "delete", Base: existing}}); err != nil {
				return err
			}
			recordTokenEventQ(tx, actor.TokenID, "edit", pid, "删除闪念批注", nil)
			out = map[string]any{"ok": true, "id": memoID, "deleted": true}
			return nil
		}
		if perm {
			if existing["archived"] != true {
				return badReq("请先移入回收站再彻底删除。")
			}
			_, commentsByParent, _ := loadAllPersonalMemoRowsQ(tx, scope)
			var writes []store.Write
			for _, c := range commentsByParent[memoID] {
				writes = append(writes, store.Write{Scope: "personal", Collection: "pages", ID: strVal(c["id"]), Action: "delete", Base: c})
			}
			writes = append(writes, store.Write{Scope: "personal", Collection: "pages", ID: memoID, Action: "delete", Base: existing})
			if _, err := s.applyWritesTx(b, actor, writes); err != nil {
				return err
			}
			out = map[string]any{"ok": true, "id": memoID, "deleted": true}
			return nil
		}
		if existing["archived"] != true {
			next := make(store.Row, len(existing)+2)
			for k, v := range existing {
				next[k] = v
			}
			next["archived"] = true
			next["archived_at"] = httpx.NowISO()
			if err := st.PutQ(tx, scope, "pages", memoID, next); err != nil {
				return err
			}
			b.NoteScope(scope)
			recordTokenEventQ(tx, actor.TokenID, "edit", memoID, "闪念移入回收站", nil)
		}
		out = map[string]any{"ok": true, "id": memoID, "archived": true}
		return nil
	})
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, 200, out)
	return nil
}

func (s *Service) handleRestoreMemo(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.actor(r)
	if err != nil {
		return err
	}
	memoID := r.PathValue("id")
	var out map[string]any
	err = s.deps.Store.Collab.Transaction("", func(b *collab.Batch) error {
		tx := b.Tx
		st := s.deps.Store
		scope, err := s.requirePersonalScopeQ(tx, actor, true, "", "闪念")
		if err != nil {
			return err
		}
		existing, _ := st.RecordQ(tx, scope, "pages", memoID)
		if existing == nil || strVal(existing["kind"]) != "memo" || existing["purging"] == true {
			return httpx.Fail(404, "闪念不存在。", "not_found")
		}
		if strVal(existing["parent_id"]) != "" {
			return badReq("批注不支持单独恢复。")
		}
		if existing["archived"] != true {
			return httpx.Fail(409, "该闪念不在回收站中。", "conflict")
		}
		next := make(store.Row, len(existing))
		for k, v := range existing {
			if k != "archived" && k != "archived_at" {
				next[k] = v
			}
		}
		if err := st.PutQ(tx, scope, "pages", memoID, next); err != nil {
			return err
		}
		b.NoteScope(scope)
		_, commentsByParent, _ := loadAllPersonalMemoRowsQ(tx, scope)
		cRows := commentsByParent[memoID]
		ids := []string{memoID}
		for _, c := range cRows {
			ids = append(ids, strVal(c["id"]))
		}
		trees := loadBlockTreesByPageIDsQ(tx, scope, ids, true)
		titleOf := s.pageTitleResolverQ(tx, actor)
		recordTokenEventQ(tx, actor.TokenID, "restore", memoID, search.MemoSummaryTitle(plainTextOfMemoTree(trees[memoID], titleOf)), nil)
		entries := make([]struct {
			row  store.Row
			tree core.BlockTree
		}, len(cRows))
		for i, cr := range cRows {
			entries[i].row = cr
			entries[i].tree = trees[strVal(cr["id"])]
		}
		out = serializeMemoDTO(next, trees[memoID], entries, titleOf)
		return nil
	})
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, 200, out)
	return nil
}

func (s *Service) handlePromoteMemo(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.actor(r)
	if err != nil {
		return err
	}
	var input struct {
		Title string `json:"title,omitempty"`
	}
	if err := decodeBody(r, 64<<10, &input, true); err != nil {
		return err
	}
	memoID := r.PathValue("id")
	var out map[string]any
	err = s.deps.Store.Collab.Transaction("", func(b *collab.Batch) error {
		tx := b.Tx
		st := s.deps.Store
		scope, err := s.requirePersonalScopeQ(tx, actor, true, "", "闪念")
		if err != nil {
			return err
		}
		existing, _ := st.RecordQ(tx, scope, "pages", memoID)
		if existing == nil || strVal(existing["kind"]) != "memo" || existing["purging"] == true {
			return httpx.Fail(404, "闪念不存在。", "not_found")
		}
		if strVal(existing["parent_id"]) != "" {
			return badReq("批注不能直接转为正式页面。")
		}
		if existing["archived"] == true {
			return httpx.Fail(409, "回收站中的闪念请先恢复后再转正。", "archived")
		}
		_, commentsByParent, _ := loadAllPersonalMemoRowsQ(tx, scope)
		cRows := commentsByParent[memoID]
		ids := []string{memoID}
		for _, c := range cRows {
			ids = append(ids, strVal(c["id"]))
		}
		trees := loadBlockTreesByPageIDsQ(tx, scope, ids, true)
		parentTree := trees[memoID]
		titleOf := s.pageTitleResolverQ(tx, actor)
		derivedTitle := strings.TrimSpace(input.Title)
		if derivedTitle == "" {
			derivedTitle = search.MemoSummaryTitle(plainTextOfMemoTree(parentTree, titleOf))
		}
		if len(cRows) > 0 {
			nextOrd := core.LastRootOrder(parentTree) + core.BlockOrderStep
			divID, hID := httpx.NewUUID(), httpx.NewUUID()
			parentTree.ByID[divID] = core.CreateBlock(divID, "divider", core.CreateBlockOptions{Order: &nextOrd})
			nextOrd += core.BlockOrderStep
			hb := core.CreateBlock(hID, "heading3", core.CreateBlockOptions{Order: &nextOrd})
			hb.Content = core.InlineContent{{Text: "批注记录"}}
			parentTree.ByID[hID] = hb
			nextOrd += core.BlockOrderStep
			for _, cr := range cRows {
				stamp := strings.Replace(strVal(cr["created_at"]), "T", " ", 1)
				if len(stamp) > 16 {
					stamp = stamp[:16]
				}
				sid := httpx.NewUUID()
				sb := core.CreateBlock(sid, "text", core.CreateBlockOptions{Order: &nextOrd})
				sb.Content = core.InlineContent{{Text: stamp, Marks: &core.InlineMarks{Bold: true}}}
				parentTree.ByID[sid] = sb
				nextOrd += core.BlockOrderStep
				cTree := trees[strVal(cr["id"])]
				ordered := core.BlocksInOrder(cTree, nil)
				idMap := make(map[string]string, len(ordered))
				for _, blk := range ordered {
					idMap[blk.ID] = httpx.NewUUID()
				}
				for _, blk := range ordered {
					cp := *blk
					cp.ID = idMap[blk.ID]
					if blk.ParentID != nil {
						if np, ok := idMap[*blk.ParentID]; ok {
							cp.ParentID = &np
						} else {
							cp.ParentID = nil
						}
					}
					if cp.ParentID == nil {
						cp.Order = nextOrd
						nextOrd += core.BlockOrderStep
					}
					parentTree.ByID[cp.ID] = &cp
				}
			}
		}

		promoted := core.PageFieldsOfRecord(memoID, existing)
		promoted.Kind = "document"
		promoted.ParentID = nil
		promoted.Title = derivedTitle
		promoted.TitleContent = core.InlineContent{{Text: derivedTitle}}
		promoted.BlockTree = &parentTree
		promoted.Pinned = nil
		promoted.Tags = nil
		promoted.UpdatedAt = httpx.NowISO()
		promoted.UpdatedBy = actor.AsAuthor()
		if err := s.SavePageTx(b, &actor, scope, promoted, "由闪念转为正式页面"); err != nil {
			return err
		}
		if len(cRows) > 0 {
			var delWrites []store.Write
			for _, cr := range cRows {
				delWrites = append(delWrites, store.Write{Scope: "personal", Collection: "pages", ID: strVal(cr["id"]), Action: "delete", Base: cr})
			}
			if _, err := s.applyWritesTx(b, actor, delWrites); err != nil {
				return err
			}
		}
		recordTokenEventQ(tx, actor.TokenID, "edit", memoID, derivedTitle, nil)
		dto, err := s.PageDTOQ(tx, actor, memoID)
		if err != nil {
			return err
		}
		out = map[string]any{"page": dto, "mergedComments": len(cRows)}
		return nil
	})
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, 200, out)
	return nil
}
