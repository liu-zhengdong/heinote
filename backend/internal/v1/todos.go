package v1

import (
	"fmt"
	"net/http"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/collab"
	"github.com/liu-zhengdong/heinote/backend/internal/core"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

func resolveCreateTodoOrderQ(tx store.Querier, scope string, raw map[string]any) (float64, error) {
	if ov, has := raw["order"]; has {
		f, ok := asFiniteFloat(ov)
		if !ok {
			return 0, badReq("order 无效。")
		}
		return f, nil
	}
	minOrder, first := 1024.0, true
	for _, r := range loadAllPersonalTodoRowsQ(tx, scope) {
		if r["archived"] == true || strVal(r["completed_at"]) != "" {
			continue
		}
		o := todoOrderOf(r)
		if first || o < minOrder {
			minOrder, first = o, false
		}
	}
	return minOrder - 1024, nil
}

func parseCreateTodoColor(raw map[string]any) (string, error) {
	cv, has := raw["color"]
	if !has || cv == nil {
		return "", nil
	}
	cs, ok := cv.(string)
	if !ok {
		return "", badReq("无效的待办颜色。")
	}
	if cs == "" {
		return "", nil
	}
	col := core.NormalizeTodoColor(cs)
	if col == "" {
		return "", badReq("无效的待办颜色。")
	}
	return col, nil
}

func (s *Service) handleCreateTodo(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.actor(r)
	if err != nil {
		return err
	}
	raw, err := decodeRawMap(r, 2<<20)
	if err != nil {
		return err
	}
	if err := checkAllowedKeys(raw, map[string]bool{
		"title": true, "titleContent": true, "note": true, "blockTree": true, "attachments": true,
		"pinned": true, "order": true, "color": true, "linkedPageIds": true,
		"completed": true, "completedAt": true, "spaceId": true, "scope": true,
	}); err != nil {
		return err
	}
	reqScope, spaceID := strVal(raw["scope"]), strVal(raw["spaceId"])
	if reqScope != "" && spaceID != "" && reqScope != spaceID {
		return badReq("指定空间不一致。")
	}
	if raw["note"] != nil && raw["blockTree"] != nil {
		return badReq("note 与 blockTree 只能提供一个。")
	}
	if comp, ok := raw["completed"].(bool); ok && !comp && raw["completedAt"] != nil {
		return badReq("未完成待办不能同时指定完成时间。")
	}
	color, err := parseCreateTodoColor(raw)
	if err != nil {
		return err
	}
	wantedSpace := reqScope
	if wantedSpace == "" {
		wantedSpace = spaceID
	}
	var out map[string]any
	var mutScope, mutID string
	var mutNext store.Row
	err = s.deps.Store.Collab.Transaction("", func(b *collab.Batch) error {
		tx, st := b.Tx, s.deps.Store
		scope, err := s.requirePersonalScopeQ(tx, actor, true, wantedSpace, "待办")
		if err != nil {
			return err
		}
		linkedIDs, err := s.validateLinkedPageIDsQ(tx, actor, rowStringSlice(raw["linkedPageIds"]), nil)
		if err != nil {
			return err
		}
		atts, _ := raw["attachments"].([]any)
		var detailTree core.BlockTree
		if raw["blockTree"] != nil {
			base, err := s.ValidateStoredBlockTreeQ(tx, actor, scope, raw["blockTree"])
			if err != nil {
				return err
			}
			if detailTree, err = s.appendTodoAttachmentsQ(tx, actor, scope, base, atts); err != nil {
				return err
			}
		} else {
			note := strings.TrimRight(strVal(raw["note"]), " \t\r\n")
			base := core.BlockTree{ByID: map[string]*core.Block{}}
			if strings.TrimSpace(note) != "" {
				if base, err = s.AgentMarkdownToBlockTreeQ(tx, actor, scope, note); err != nil {
					return err
				}
			}
			if detailTree, err = s.appendTodoAttachmentsQ(tx, actor, scope, base, atts); err != nil {
				return err
			}
		}
		if !core.HasBlockTreeContent(detailTree) {
			detailTree = core.BlockTree{ByID: map[string]*core.Block{}}
		}
		titleRuns, err := normalizeTodoTitleInput(raw)
		if err != nil {
			return err
		}
		if len(titleRuns) == 0 && !core.HasBlockTreeContent(detailTree) {
			return badReq("请输入待办内容。")
		}
		titleOf := s.pageTitleResolverQ(tx, actor)
		if len(titleRuns) == 0 {
			titleRuns = fallbackTitleForTodo(detailTree, attachmentsFromTree(detailTree), titleOf)
		}
		finalTitle, now := core.InlinePlainText(titleRuns), httpx.NowISO()
		completedAt := ""
		if caStr, ok := raw["completedAt"].(string); ok {
			if completedAt, err = parseISOTimestamp(caStr); err != nil {
				return err
			}
		} else if comp, ok := raw["completed"].(bool); ok && comp {
			completedAt = now
		}
		order, err := resolveCreateTodoOrderQ(tx, scope, raw)
		if err != nil {
			return err
		}
		todoID := httpx.NewUUID()
		page := newNotePage(todoID, "todo", nil, actor.AsAuthor(), now, httpx.NewUUID())
		page.Title, page.TitleContent, page.BlockTree = finalTitle, titleRuns, &detailTree
		page.TodoOrder, page.Color, page.CompletedAt = floatPtrVal(order), color, completedAt
		if bPin, _ := raw["pinned"].(bool); bPin {
			page.Pinned = boolPtrVal(true)
		}
		if len(linkedIDs) > 0 {
			page.LinkedPageIDs = linkedIDs
		}
		if err := s.SavePageTx(b, &actor, scope, page, "创建了待办"); err != nil {
			return err
		}
		saved, _ := st.RecordQ(tx, scope, "pages", todoID)
		mutScope, mutID, mutNext = scope, todoID, saved
		recordTokenEventQ(tx, actor.TokenID, "create", todoID, finalTitle, nil)
		out = serializeTodoDTO(saved, detailTree, s.createLinkedPageResolverQ(tx, actor), titleOf)
		return nil
	})
	if err != nil {
		return err
	}
	s.emitPageMutation(actor, mutScope, mutID, nil, mutNext)
	httpx.WriteJSON(w, 201, out)
	return nil
}

func (s *Service) handleGetTodo(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.actor(r)
	if err != nil {
		return err
	}
	todoID := r.PathValue("id")
	var out map[string]any
	err = s.deps.Store.WithLock(func() error {
		st, db := s.deps.Store, s.deps.Store.DB
		scope, err := s.requirePersonalScopeQ(db, actor, false, "", "待办")
		if err != nil {
			return err
		}
		row, _ := st.RecordQ(db, scope, "pages", todoID)
		if row == nil || strVal(row["kind"]) != "todo" || row["purging"] == true {
			return httpx.Fail(404, "待办不存在。", "not_found")
		}
		tree := loadBlockTreesByPageIDsQ(db, scope, []string{todoID}, false)[todoID]
		out = serializeTodoDTO(row, tree, s.createLinkedPageResolverQ(db, actor), s.pageTitleResolverQ(db, actor))
		return nil
	})
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, 200, out)
	return nil
}

func (s *Service) resolveUpdatedTodoTreeQ(tx store.Querier, actor store.Actor, scope string, curTree core.BlockTree, raw map[string]any) (core.BlockTree, error) {
	atts, hasAtts := raw["attachments"].([]any)
	nextTree := curTree
	var err error
	switch {
	case raw["blockTree"] != nil:
		var base core.BlockTree
		if base, err = s.ValidateStoredBlockTreeQ(tx, actor, scope, raw["blockTree"]); err == nil {
			nextTree, err = s.appendTodoAttachmentsQ(tx, actor, scope, base, atts)
		}
	case raw["note"] != nil:
		note := strings.TrimRight(strVal(raw["note"]), " \t\r\n")
		base := core.BlockTree{ByID: map[string]*core.Block{}}
		if strings.TrimSpace(note) != "" {
			if base, err = s.AgentMarkdownToBlockTreeQ(tx, actor, scope, note); err != nil {
				return core.BlockTree{}, err
			}
		}
		nextTree, err = s.appendTodoAttachmentsQ(tx, actor, scope, base, atts)
	case hasAtts:
		nextTree, err = s.appendTodoAttachmentsQ(tx, actor, scope, stripStandaloneAttachmentBlocks(curTree), atts)
	}
	if err != nil {
		return core.BlockTree{}, err
	}
	if !core.HasBlockTreeContent(nextTree) {
		return core.BlockTree{ByID: map[string]*core.Block{}}, nil
	}
	return nextTree, nil
}

func (s *Service) handleUpdateTodo(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.actor(r)
	if err != nil {
		return err
	}
	raw, err := decodeRawMap(r, 2<<20)
	if err != nil {
		return err
	}
	if err := checkAllowedKeys(raw, map[string]bool{
		"title": true, "titleContent": true, "note": true, "blockTree": true, "attachments": true,
		"pinned": true, "order": true, "color": true, "linkedPageIds": true,
		"completed": true, "completedAt": true,
	}); err != nil {
		return err
	}
	if len(raw) == 0 {
		return badReq("没有要修改的内容。")
	}
	if raw["note"] != nil && raw["blockTree"] != nil {
		return badReq("note 与 blockTree 只能提供一个。")
	}
	if comp, ok := raw["completed"].(bool); ok && !comp && raw["completedAt"] != nil {
		return badReq("未完成待办不能同时指定完成时间。")
	}
	todoID := r.PathValue("id")
	var out map[string]any
	var mutScope string
	var mutPrev, mutNext store.Row
	err = s.deps.Store.Collab.Transaction("", func(b *collab.Batch) error {
		tx, st := b.Tx, s.deps.Store
		scope, err := s.requirePersonalScopeQ(tx, actor, true, "", "待办")
		if err != nil {
			return err
		}
		existing, _ := st.RecordQ(tx, scope, "pages", todoID)
		if existing == nil || strVal(existing["kind"]) != "todo" || existing["purging"] == true {
			return httpx.Fail(404, "待办不存在。", "not_found")
		}
		if existing["archived"] == true {
			return httpx.Fail(409, "回收站中的待办不能修改，请先恢复。", "archived")
		}
		curTree := loadBlockTreesByPageIDsQ(tx, scope, []string{todoID}, false)[todoID]
		nextTitleContent := titleContentOfTodoRow(existing)
		if raw["title"] != nil || raw["titleContent"] != nil {
			if nextTitleContent, err = normalizeTodoTitleInput(raw); err != nil {
				return err
			}
		}
		nextTitle := core.InlinePlainText(nextTitleContent)
		if nextTitle == "" {
			return badReq("待办内容不能为空。")
		}
		nextTree, err := s.resolveUpdatedTodoTreeQ(tx, actor, scope, curTree, raw)
		if err != nil {
			return err
		}
		nextLinked := normalizeLinkedPageIDs(existing["linked_page_ids"])
		if raw["linkedPageIds"] != nil {
			exSet := map[string]bool{}
			for _, id := range nextLinked {
				exSet[id] = true
			}
			if nextLinked, err = s.validateLinkedPageIDsQ(tx, actor, rowStringSlice(raw["linkedPageIds"]), exSet); err != nil {
				return err
			}
		}
		now := httpx.NowISO()
		nextCompleted := strVal(existing["completed_at"])
		if comp, ok := raw["completed"].(bool); ok && !comp {
			nextCompleted = ""
		} else if caVal, hasCA := raw["completedAt"]; hasCA {
			if caVal == nil {
				nextCompleted = ""
			} else if caStr, ok := caVal.(string); ok {
				if nextCompleted, err = parseISOTimestamp(caStr); err != nil {
					return err
				}
			}
		} else if comp, ok := raw["completed"].(bool); ok && comp && nextCompleted == "" {
			nextCompleted = now
		}

		page := core.PageFieldsOfRecord(todoID, existing)
		page.ParentID, page.Title, page.TitleContent, page.BlockTree = nil, nextTitle, nextTitleContent, &nextTree
		order := todoOrderOf(existing)
		if ov, has := raw["order"]; has {
			if f, ok := asFiniteFloat(ov); ok {
				order = f
			}
		}
		page.TodoOrder = floatPtrVal(order)
		if pv, has := raw["pinned"]; has {
			if pb, ok := pv.(bool); ok && pb {
				page.Pinned = boolPtrVal(true)
			} else {
				page.Pinned = nil
			}
		}
		if cv, has := raw["color"]; has {
			if cv == nil {
				page.Color = ""
			} else {
				cs, ok := cv.(string)
				if !ok {
					return badReq("无效的待办颜色。")
				}
				if cs == "" {
					page.Color = ""
				} else {
					col := core.NormalizeTodoColor(cs)
					if col == "" {
						return badReq("无效的待办颜色。")
					}
					page.Color = col
				}
			}
		}
		page.LinkedPageIDs, page.CompletedAt = nextLinked, nextCompleted
		page.UpdatedAt, page.UpdatedBy = now, actor.AsAuthor()
		if err := s.SavePageTx(b, &actor, scope, page, "更新了待办"); err != nil {
			return err
		}
		saved, _ := st.RecordQ(tx, scope, "pages", todoID)
		mutScope, mutPrev, mutNext = scope, existing, saved
		recordTokenEventQ(tx, actor.TokenID, "edit", todoID, nextTitle, nil)
		out = serializeTodoDTO(saved, nextTree, s.createLinkedPageResolverQ(tx, actor), s.pageTitleResolverQ(tx, actor))
		return nil
	})
	if err != nil {
		return err
	}
	s.emitPageMutation(actor, mutScope, todoID, mutPrev, mutNext)
	httpx.WriteJSON(w, 200, out)
	return nil
}

func (s *Service) handleDeleteTodo(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.actor(r)
	if err != nil {
		return err
	}
	todoID := r.PathValue("id")
	perm := r.URL.Query().Get("permanent") == "true" || r.URL.Query().Get("permanent") == "1"
	var out map[string]any
	err = s.deps.Store.Collab.Transaction("", func(b *collab.Batch) error {
		tx := b.Tx
		st := s.deps.Store
		scope, err := s.requirePersonalScopeQ(tx, actor, true, "", "待办")
		if err != nil {
			return err
		}
		existing, _ := st.RecordQ(tx, scope, "pages", todoID)
		if existing == nil || strVal(existing["kind"]) != "todo" || existing["purging"] == true {
			return httpx.Fail(404, "待办不存在。", "not_found")
		}
		if perm {
			if existing["archived"] != true {
				return badReq("请先移入回收站再彻底删除。")
			}
			if _, err := s.applyWritesTx(b, actor, []store.Write{{Scope: "personal", Collection: "pages", ID: todoID, Action: "delete", Base: existing}}); err != nil {
				return err
			}
			out = map[string]any{"ok": true, "id": todoID, "deleted": true}
			return nil
		}
		if existing["archived"] != true {
			next := make(store.Row, len(existing)+2)
			for k, v := range existing {
				next[k] = v
			}
			next["archived"] = true
			next["archived_at"] = httpx.NowISO()
			if err := st.PutQ(tx, scope, "pages", todoID, next); err != nil {
				return err
			}
			b.NoteScope(scope)
			t := titleOfTodoRow(existing)
			if t == "" {
				t = "待办移入回收站"
			}
			recordTokenEventQ(tx, actor.TokenID, "edit", todoID, t, nil)
		}
		out = map[string]any{"ok": true, "id": todoID, "archived": true}
		return nil
	})
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, 200, out)
	return nil
}

func (s *Service) handleRestoreTodo(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.actor(r)
	if err != nil {
		return err
	}
	todoID := r.PathValue("id")
	var out map[string]any
	err = s.deps.Store.Collab.Transaction("", func(b *collab.Batch) error {
		tx := b.Tx
		st := s.deps.Store
		scope, err := s.requirePersonalScopeQ(tx, actor, true, "", "待办")
		if err != nil {
			return err
		}
		existing, _ := st.RecordQ(tx, scope, "pages", todoID)
		if existing == nil || strVal(existing["kind"]) != "todo" || existing["purging"] == true {
			return httpx.Fail(404, "待办不存在。", "not_found")
		}
		if existing["archived"] != true {
			return httpx.Fail(409, "该待办不在回收站中。", "conflict")
		}
		next := make(store.Row, len(existing))
		for k, v := range existing {
			if k != "archived" && k != "archived_at" {
				next[k] = v
			}
		}
		if err := st.PutQ(tx, scope, "pages", todoID, next); err != nil {
			return err
		}
		b.NoteScope(scope)
		tree := loadBlockTreesByPageIDsQ(tx, scope, []string{todoID}, false)[todoID]
		t := titleOfTodoRow(next)
		if t == "" {
			t = "恢复待办"
		}
		recordTokenEventQ(tx, actor.TokenID, "restore", todoID, t, nil)
		out = serializeTodoDTO(next, tree, s.createLinkedPageResolverQ(tx, actor), s.pageTitleResolverQ(tx, actor))
		return nil
	})
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, 200, out)
	return nil
}

func (s *Service) handlePutTodoColorLabels(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.actor(r)
	if err != nil {
		return err
	}
	var input struct {
		Labels map[string]*string `json:"labels"`
	}
	if err := decodeBody(r, 64<<10, &input, true); err != nil {
		return err
	}
	for k, v := range input.Labels {
		if !core.IsColorName(k) {
			return badReq("颜色名无效：" + k)
		}
		if v != nil && len([]rune(strings.TrimSpace(*v))) > todoColorLabelMaxLen {
			return badReq(fmt.Sprintf("颜色类型名称不能超过 %d 个字符。", todoColorLabelMaxLen))
		}
	}
	var saved map[string]string
	err = s.deps.Store.Collab.Transaction("", func(b *collab.Batch) error {
		tx := b.Tx
		st := s.deps.Store
		scope, err := s.requirePersonalScopeQ(tx, actor, true, "", "待办")
		if err != nil {
			return err
		}
		next := readTodoColorLabelsQ(st, tx, scope)
		for k, v := range input.Labels {
			if v == nil || strings.TrimSpace(*v) == "" {
				delete(next, k)
			} else {
				next[k] = strings.TrimSpace(*v)
			}
		}
		cur, _ := st.RecordQ(tx, scope, "workspace_settings", "preferences")
		pref := make(store.Row, len(cur)+1)
		for k, v := range cur {
			pref[k] = v
		}
		saved = normalizeTodoColorLabels(next)
		pref["todo_color_labels"] = saved
		return st.PutQ(tx, scope, "workspace_settings", "preferences", pref)
	})
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, 200, map[string]any{"colorLabels": saved})
	return nil
}
