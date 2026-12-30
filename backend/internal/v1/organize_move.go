package v1

import (
	"encoding/json"
	"strings"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/collab"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

func collectSubtreeQ(q store.Querier, scope, rootID string) ([]string, map[string]store.Row, error) {
	rows, err := q.Query("SELECT id, value FROM records WHERE scope=? AND collection='pages'", scope)
	if err != nil {
		return nil, nil, err
	}
	defer rows.Close()
	byID := make(map[string]store.Row)
	children := make(map[string][]string)
	for rows.Next() {
		var id, raw string
		if err := rows.Scan(&id, &raw); err != nil {
			return nil, nil, err
		}
		var m store.Row
		if json.Unmarshal([]byte(raw), &m) != nil {
			continue
		}
		byID[id] = m
		if pid, _ := m["parent_id"].(string); pid != "" {
			children[pid] = append(children[pid], id)
		}
	}
	if byID[rootID] == nil {
		return nil, nil, httpx.Fail(404, "页面不存在。", "not_found")
	}
	seen := map[string]bool{rootID: true}
	queue := []string{rootID}
	var ids []string
	for len(queue) > 0 {
		cur := queue[0]
		queue = queue[1:]
		ids = append(ids, cur)
		for _, cid := range children[cur] {
			if !seen[cid] {
				seen[cid] = true
				queue = append(queue, cid)
			}
		}
	}
	return ids, byID, nil
}

func updatePersonalRootsQ(st *store.Store, q store.Querier, personalScope, mode, pageID string) error {
	rec, _ := st.RecordQ(q, personalScope, "workspace_settings", "roots")
	var current []string
	if rec != nil {
		if arr, ok := rec["roots"].([]any); ok {
			for _, x := range arr {
				if xs, ok := x.(string); ok {
					current = append(current, xs)
				}
			}
		}
	}
	next := make([]string, 0, len(current)+1)
	if mode == "add" {
		exists := false
		for _, id := range current {
			next = append(next, id)
			if id == pageID {
				exists = true
			}
		}
		if !exists {
			next = append(next, pageID)
		}
	} else {
		for _, id := range current {
			if id != pageID {
				next = append(next, id)
			}
		}
	}
	out := make(store.Row, len(rec)+1)
	for k, v := range rec {
		out[k] = v
	}
	out["roots"] = next
	return st.PutQ(q, personalScope, "workspace_settings", "roots", out)
}

// MovePageTreeTx implements server/tree-transfer.ts transferPageTree(action="move")
func cloneRowMap(src store.Row) store.Row {
	out := make(store.Row, len(src)+2)
	for k, v := range src {
		out[k] = v
	}
	return out
}

func (s *Service) validateMoveTargetQ(tx store.Querier, actor store.Actor, pageID, sourceScope string, sourceKB *store.KnowledgeBase, sourceRoot store.Row, subtreeIDs []string, targetParentID *string) (string, store.Row, error) {
	st := s.deps.Store
	personalScope := "user:" + actor.User.ID
	if targetParentID == nil || *targetParentID == "" {
		if sourceKB != nil {
			if sourceKB.HomePageID == pageID {
				return "", nil, badReq("团队知识库首页不能移动。")
			}
			return "", nil, badReq("团队知识库页面必须位于知识库目录内。")
		}
		return personalScope, nil, nil
	}
	tpid := *targetParentID
	for _, sid := range subtreeIDs {
		if sid == tpid {
			return "", nil, badReq("页面不能形成循环。")
		}
	}
	pFound, err := s.LoadPageQ(tx, actor, tpid, false)
	if err != nil {
		return "", nil, err
	}
	targetScope := pFound.Scope
	if _, err := st.ScopeQ(tx, actor, externalScope(targetScope), true); err != nil {
		return "", nil, err
	}
	targetKB := st.KnowledgeBaseQ(tx, targetScope)
	if (sourceKB != nil || targetKB != nil) && sourceScope != targetScope {
		return "", nil, httpx.Fail(403, "页面不能迁入或迁出团队知识库。", "knowledge_base_boundary")
	}
	if sourceKB != nil {
		if sourceKB.HomePageID == pageID {
			return "", nil, badReq("团队知识库首页不能移动。")
		}
		if sourceKB.Archived {
			return "", nil, httpx.Fail(403, "知识库已归档，仅可查看。", "archived")
		}
	}
	tArch, tPurging := st.PageTrashStateQ(tx, targetScope, tpid)
	if tPurging {
		return "", nil, httpx.Fail(409, "目标父页面正在删除中。", "purging")
	}
	if tArch {
		return "", nil, httpx.Fail(409, "目标父页面在回收站中。", "archived")
	}
	targetParent, _ := st.RecordQ(tx, targetScope, "pages", tpid)
	if targetParent == nil {
		return "", nil, httpx.Fail(404, "目标父页面不存在。", "not_found")
	}
	switch strVal(targetParent["kind"]) {
	case "app":
		return "", nil, badReq("不能将页面移入应用页面。")
	case "canvas":
		return "", nil, badReq("不能将页面移入画布页面。")
	case "typst":
		return "", nil, badReq("不能将页面移入 Typst 页面。")
	case "slides":
		return "", nil, badReq("不能将页面移入演示文稿页面。")
	case "database":
		if strVal(sourceRoot["kind"]) != "document" {
			return "", nil, badReq("只有普通页面可以移入数据库。")
		}
	}
	return targetScope, targetParent, nil
}

func (s *Service) moveSharedRootTx(b *collab.Batch, actor store.Actor, pageID, sourceScope, targetScope, personalScope string, sourceRoot, targetParent store.Row, targetParentID *string, sidebarOrder *float64) (*TransferMoveResult, error) {
	st, tx := s.deps.Store, b.Tx
	if role, _ := st.RoleQ(tx, actor, sourceScope); role != "owner" {
		return nil, httpx.Fail(403, "只有所有者可以移动已共享的根页面。", "owner_required")
	}
	if targetScope != personalScope {
		return nil, httpx.Fail(400, "已共享的根页面只能在个人空间内调整位置，不能移入其他共享空间。", "nested_share")
	}
	if targetParent != nil && strVal(targetParent["kind"]) == "database" {
		return nil, badReq("已共享的根页面不能直接移入数据库。")
	}
	nextShared := cloneRowMap(sourceRoot)
	if targetParentID == nil || *targetParentID == "" {
		delete(nextShared, "parent_id")
	} else {
		nextShared["parent_id"] = *targetParentID
	}
	if sidebarOrder != nil {
		nextShared["sidebar_order"] = *sidebarOrder
	}
	ptr, _ := st.RecordQ(tx, personalScope, "pages", pageID)
	if ptr == nil {
		ptr = nextShared
	}
	nextPtr := cloneRowMap(ptr)
	nextPtr["share_space_id"] = sourceScope
	if targetParentID == nil || *targetParentID == "" {
		delete(nextPtr, "parent_id")
	} else {
		nextPtr["parent_id"] = *targetParentID
	}
	if sidebarOrder != nil {
		nextPtr["sidebar_order"] = *sidebarOrder
	}
	if err := st.PutQ(tx, sourceScope, "pages", pageID, nextShared); err != nil {
		return nil, err
	}
	if err := st.PutQ(tx, personalScope, "pages", pageID, nextPtr); err != nil {
		return nil, err
	}
	rootMode := "remove"
	if targetParentID == nil || *targetParentID == "" {
		rootMode = "add"
	}
	_ = updatePersonalRootsQ(st, tx, personalScope, rootMode, pageID)
	b.NoteScope(sourceScope)
	b.NoteScope(personalScope)
	return &TransferMoveResult{
		OK: true, PageID: pageID,
		SourceScope: externalScope(sourceScope), TargetScope: externalScope(sourceScope), MovedPages: 1,
	}, nil
}

// inside an active collab.Batch transaction (also used as fallback when Deps.TransferMove is nil).
func (s *Service) MovePageTreeTx(b *collab.Batch, actor store.Actor, pageID string, targetParentID *string, sidebarOrder *float64) (*TransferMoveResult, error) {
	if s.deps.TransferMove != nil {
		return s.deps.TransferMove(b, actor, pageID, targetParentID, sidebarOrder)
	}
	st, tx := s.deps.Store, b.Tx
	found, err := s.LoadPageQ(tx, actor, pageID, false)
	if err != nil {
		return nil, err
	}
	sourceScope, personalScope := found.Scope, "user:"+actor.User.ID
	if _, err := st.ScopeQ(tx, actor, externalScope(sourceScope), true); err != nil {
		return nil, err
	}
	arch, purging := st.PageTrashStateQ(tx, sourceScope, pageID)
	if purging {
		return nil, httpx.Fail(404, "页面不存在。", "not_found")
	}
	if arch {
		return nil, httpx.Fail(409, "回收站中的页面不能移动，请先恢复。", "archived")
	}
	sourceKB := st.KnowledgeBaseQ(tx, sourceScope)
	sourceRoot, err := st.RecordQ(tx, sourceScope, "pages", pageID)
	if err != nil || sourceRoot == nil {
		return nil, httpx.Fail(404, "页面不存在。", "not_found")
	}
	subtreeIDs, sourceRows, err := collectSubtreeQ(tx, sourceScope, pageID)
	if err != nil {
		return nil, err
	}
	targetScope, targetParent, err := s.validateMoveTargetQ(tx, actor, pageID, sourceScope, sourceKB, sourceRoot, subtreeIDs, targetParentID)
	if err != nil {
		return nil, err
	}
	if !strings.HasPrefix(sourceScope, "user:") && sourceKB == nil && sourceRoot["share_space_id"] == sourceScope {
		return s.moveSharedRootTx(b, actor, pageID, sourceScope, targetScope, personalScope, sourceRoot, targetParent, targetParentID, sidebarOrder)
	}
	if sourceScope == targetScope {
		nextRoot := cloneRowMap(sourceRoot)
		if targetParentID == nil || *targetParentID == "" {
			delete(nextRoot, "parent_id")
		} else {
			nextRoot["parent_id"] = *targetParentID
		}
		if targetParent != nil && strVal(targetParent["kind"]) == "database" {
			nextRoot["row_order"] = float64(time.Now().UnixMilli())
		}
		if sidebarOrder != nil {
			nextRoot["sidebar_order"] = *sidebarOrder
		}
		if err := st.PutQ(tx, sourceScope, "pages", pageID, nextRoot); err != nil {
			return nil, err
		}
		if sourceScope == personalScope {
			rootMode := "remove"
			if targetParentID == nil || *targetParentID == "" {
				rootMode = "add"
			}
			_ = updatePersonalRootsQ(st, tx, personalScope, rootMode, pageID)
		}
		b.NoteScope(sourceScope)
		return &TransferMoveResult{
			OK: true, PageID: pageID,
			SourceScope: externalScope(sourceScope), TargetScope: externalScope(targetScope), MovedPages: 1,
		}, nil
	}
	if !st.OwnsScopeQ(tx, actor, sourceScope) {
		return nil, httpx.Fail(403, "不能将他人共享空间的页面移出，请使用拷贝功能。", "owner_required")
	}
	if !st.OwnsScopeQ(tx, actor, targetScope) {
		return nil, httpx.Fail(403, "不能将页面移入他人共享的空间，请使用拷贝功能。", "owner_required")
	}
	for _, sid := range subtreeIDs[1:] {
		if row := sourceRows[sid]; row != nil {
			if ssid := strVal(row["share_space_id"]); ssid != "" && ssid != targetScope {
				return nil, httpx.Fail(400, "子页面已处于独立分享空间，请先取消子页面分享。", "nested_share")
			}
		}
	}
	movedRoot := cloneRowMap(sourceRoot)
	delete(movedRoot, "share_space_id")
	if targetParentID == nil || *targetParentID == "" {
		delete(movedRoot, "parent_id")
	} else {
		movedRoot["parent_id"] = *targetParentID
	}
	if targetParent != nil && strVal(targetParent["kind"]) == "database" {
		movedRoot["row_order"] = float64(time.Now().UnixMilli())
	}
	if sidebarOrder != nil {
		movedRoot["sidebar_order"] = *sidebarOrder
	}
	if err := st.PutQ(tx, targetScope, "pages", pageID, movedRoot); err != nil {
		return nil, err
	}
	if err := moveSubtreeRecordsBulkQ(tx, sourceScope, targetScope, subtreeIDs[1:], subtreeIDs); err != nil {
		return nil, err
	}
	if _, err := tx.Exec("DELETE FROM records WHERE scope=? AND collection='pages' AND id=?", sourceScope, pageID); err != nil {
		return nil, err
	}
	if sourceScope == personalScope {
		_ = updatePersonalRootsQ(st, tx, personalScope, "remove", pageID)
	}
	if targetScope == personalScope {
		rootMode := "remove"
		if targetParentID == nil || *targetParentID == "" {
			rootMode = "add"
		}
		_ = updatePersonalRootsQ(st, tx, personalScope, rootMode, pageID)
	}
	b.NoteScope(sourceScope)
	b.NoteScope(targetScope)
	if err := b.MigrateScope(sourceScope, targetScope, subtreeIDs); err != nil {
		return nil, err
	}
	return &TransferMoveResult{
		OK: true, PageID: pageID,
		SourceScope: externalScope(sourceScope), TargetScope: externalScope(targetScope), MovedPages: len(subtreeIDs),
	}, nil
}

func moveSubtreeRecordsBulkQ(q store.Querier, fromScope, toScope string, descendants, allIDs []string) error {
	for i := 0; i < len(descendants); i += 400 {
		chunk := descendants[i:min(i+400, len(descendants))]
		marks, idArgs := sqlPlaceholders(chunk)
		args := append([]any{toScope, fromScope}, idArgs...)
		if _, err := q.Exec(
			"INSERT INTO records(scope,collection,id,value) SELECT ?,collection,id,value FROM records WHERE scope=? AND collection='pages' AND id IN ("+marks+") ON CONFLICT(scope,collection,id) DO UPDATE SET value=excluded.value",
			args...,
		); err != nil {
			return err
		}
		delArgs := append([]any{fromScope}, idArgs...)
		if _, err := q.Exec("DELETE FROM records WHERE scope=? AND collection='pages' AND id IN ("+marks+")", delArgs...); err != nil {
			return err
		}
	}
	for _, col := range []string{"blocks", "versions", "page_events"} {
		for i := 0; i < len(allIDs); i += 400 {
			chunk := allIDs[i:min(i+400, len(allIDs))]
			marks, idArgs := sqlPlaceholders(chunk)
			args := append([]any{toScope, fromScope, col}, idArgs...)
			if _, err := q.Exec(
				"INSERT INTO records(scope,collection,id,value) SELECT ?,collection,id,value FROM records WHERE scope=? AND collection=? AND json_extract(value,'$.page') IN ("+marks+") ON CONFLICT(scope,collection,id) DO UPDATE SET value=excluded.value",
				args...,
			); err != nil {
				return err
			}
			delArgs := append([]any{fromScope, col}, idArgs...)
			if _, err := q.Exec("DELETE FROM records WHERE scope=? AND collection=? AND json_extract(value,'$.page') IN ("+marks+")", delArgs...); err != nil {
				return err
			}
		}
	}
	for i := 0; i < len(allIDs); i += 400 {
		chunk := allIDs[i:min(i+400, len(allIDs))]
		marks, idArgs := sqlPlaceholders(chunk)
		_, _ = q.Exec("UPDATE page_messages SET scope=? WHERE scope=? AND page_id IN ("+marks+")", append([]any{toScope, fromScope}, idArgs...)...)
		_, _ = q.Exec("DELETE FROM shares WHERE scope=? AND page_id IN ("+marks+")", append([]any{fromScope}, idArgs...)...)
	}
	return nil
}

func sqlPlaceholders(items []string) (string, []any) {
	marks := make([]string, len(items))
	args := make([]any, len(items))
	for i, s := range items {
		marks[i] = "?"
		args[i] = s
	}
	return strings.Join(marks, ","), args
}
