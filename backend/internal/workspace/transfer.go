package workspace

import (
	"database/sql"
	"encoding/json"
	"net/http"
	"slices"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/collab"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/ot"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

type transferInput struct {
	Action         string   `json:"action"`
	SpaceID        string   `json:"spaceId"`
	TargetParentID *string  `json:"targetParentId"`
	SidebarOrder   *float64 `json:"sidebarOrder"`
}

func (in transferInput) place(page row) {
	if in.TargetParentID == nil {
		delete(page, "parent_id")
	} else {
		page["parent_id"] = *in.TargetParentID
	}
	if in.SidebarOrder != nil {
		page["sidebar_order"] = *in.SidebarOrder
	}
}

// SharePageTx promotes a personal page tree into spaceID inside an active collab.Batch.
func (s *Service) SharePageTx(b *collab.Batch, a store.Actor, id, spaceID string) error {
	_, err := s.transfer(b, a, id, transferInput{Action: "share", SpaceID: spaceID})
	return err
}

func (s *Service) handleTransfer(w http.ResponseWriter, r *http.Request) error {
	who, err := s.Actor(r)
	if err != nil {
		return err
	}
	var data map[string]json.RawMessage
	if err = httpx.ReadJSON(r, 1<<20, &data); err != nil {
		return err
	}
	var in transferInput
	if json.Unmarshal(data["action"], &in.Action) != nil {
		return badInput()
	}
	switch in.Action {
	case "share":
		if len(data) != 2 || json.Unmarshal(data["spaceId"], &in.SpaceID) != nil || in.SpaceID == "" || ot.UTF16Len(in.SpaceID) > 256 {
			return badInput()
		}
	case "stop-share":
		if len(data) != 1 {
			return badInput()
		}
	case "move":
		if json.Unmarshal(data["targetParentId"], &in.TargetParentID) != nil {
			return badInput()
		}
		if id := in.TargetParentID; id != nil && (*id == "" || ot.UTF16Len(*id) > 256) {
			return badInput()
		}
		if v, ok := data["sidebarOrder"]; ok {
			if json.Unmarshal(v, &in.SidebarOrder) != nil || in.SidebarOrder == nil {
				return badInput()
			}
			delete(data, "sidebarOrder")
		}
		if len(data) != 2 {
			return badInput()
		}
	default:
		return badInput()
	}
	var result row
	err = s.Store.Collab.Transaction("", func(b *collab.Batch) error {
		var e error
		result, e = s.transfer(b, who, r.PathValue("id"), in)
		return e
	})
	if err != nil {
		return err
	}
	if in.Action != "share" {
		s.notifyJoinRequestsUpdated(who.User.ID)
	}
	httpx.WriteJSON(w, 200, result)
	return nil
}

// Resolve a personal pointer to its live shared root. A pointer never grants
// membership, and a token restricted to a team cannot see the personal plane.
func (s *Service) locate(q store.Querier, a store.Actor, id string) (string, row, error) {
	personal := "user:" + a.User.ID
	var pointer string
	if s.Store.ScopeAllowed(a, "personal") {
		page, err := s.Store.RecordQ(q, personal, "pages", id)
		if err != nil {
			return "", nil, err
		}
		if page != nil {
			if _, purging := s.Store.PageTrashStateQ(q, personal, id); purging {
				return "", nil, missingPage()
			}
			pointer, _ = page["share_space_id"].(string)
			if pointer == "" {
				return personal, page, nil
			}
		}
	}
	rows, err := q.Query(`SELECT r.scope,r.value FROM members m JOIN records r ON r.scope=m.space_id AND r.collection='pages' AND r.id=?
  WHERE m.user_id=? AND (?='' OR m.space_id=?) ORDER BY m.rowid`, id, a.User.ID, pointer, pointer)
	if err != nil {
		return "", nil, err
	}
	var scope string
	var data []byte
	for rows.Next() {
		if err = rows.Scan(&scope, &data); err != nil {
			rows.Close()
			return "", nil, err
		}
		if s.Store.ScopeAllowed(a, scope) {
			break
		}
		scope = ""
	}
	rows.Close()
	if err = rows.Err(); err != nil {
		return "", nil, err
	}
	if scope == "" {
		return "", nil, missingPage()
	}
	if _, purging := s.Store.PageTrashStateQ(q, scope, id); purging {
		return "", nil, missingPage()
	}
	var page row
	if err = json.Unmarshal(data, &page); err != nil {
		return "", nil, err
	}
	return scope, page, nil
}

// CROSS JOIN fixes the recursive row as the outer loop. Unary + removes
// the TEXT affinity of t.id so SQLite can seek records_parent's JSON key
// (otherwise every step scans all pages). UNION bounds legacy cycles.
const treeSQL = `WITH RECURSIVE tree(id) AS (
 SELECT id FROM records WHERE scope=?1 AND collection='pages' AND id=?2
 UNION SELECT r.id FROM tree t CROSS JOIN records r
 ON r.scope=?1 AND r.collection='pages' AND json_extract(r.value,'$.parent_id')=+t.id
)`

func subtree(q store.Querier, scope, root string, forMove bool) ([]string, error) {
	query := treeSQL + " SELECT id,0,'' FROM tree"
	if forMove {
		query = treeSQL + ` SELECT t.id,COALESCE(json_extract(r.value,'$.purging'),0),COALESCE(json_extract(r.value,'$.share_space_id'),'')
    FROM tree t CROSS JOIN records r ON r.scope=?1 AND r.collection='pages' AND r.id=t.id`
	}
	rows, err := q.Query(query, scope, root)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var ids []string
	for rows.Next() {
		var id, share string
		var purging bool
		if err = rows.Scan(&id, &purging, &share); err != nil {
			return nil, err
		}
		if purging {
			return nil, httpx.Fail(409, "子页面正在删除中。", "purging")
		}
		if id != root && share != "" && share != scope {
			return nil, httpx.Fail(400, "子页面已处于独立分享空间，请先取消子页面分享。", "nested_share")
		}
		ids = append(ids, id)
	}
	return ids, rows.Err()
}

func knowledgeBoundary() error {
	return httpx.Fail(403, "页面不能迁入或迁出团队知识库。", "knowledge_base_boundary")
}
func ownerRequired() error {
	return httpx.Fail(403, "只有所有者可以执行此操作。", "owner_required")
}

func (s *Service) transfer(b *collab.Batch, who store.Actor, id string, in transferInput) (row, error) {
	tx := b.Tx
	from, page, err := s.locate(tx, who, id)
	if err != nil {
		return nil, err
	}
	if _, err = s.Store.ScopeQ(tx, who, externalScope(from), true); err != nil {
		return nil, err
	}
	kb := s.Store.KnowledgeBaseQ(tx, from)
	if kb != nil && in.Action != "move" {
		return nil, knowledgeBoundary()
	}
	personal := "user:" + who.User.ID
	to := personal
	result := func(n int) row {
		return row{"ok": true, "pageId": id, "sourceScope": externalScope(from), "targetScope": externalScope(to), "movedPages": n}
	}
	sharedRoot := from != personal && kb == nil && page["share_space_id"] == from
	switch in.Action {
	case "share":
		to, err = s.Store.ScopeQ(tx, who, in.SpaceID, true)
		if err != nil {
			return nil, err
		}
		if to == personal || s.Store.KnowledgeBaseQ(tx, to) != nil {
			return nil, knowledgeBoundary()
		}
		if !s.Store.OwnsScopeQ(tx, who, to) {
			return nil, ownerRequired()
		}
		if from == to && sharedRoot {
			return result(0), nil
		}
		if from != personal {
			return nil, httpx.Fail(409, "页面已处于其他协作空间。", "conflict")
		}
		page["share_space_id"] = to
	case "stop-share":
		if !sharedRoot {
			return nil, httpx.Fail(409, "目标页面不是已分享的根页面。", "conflict")
		}
		if !s.Store.OwnsScopeQ(tx, who, from) {
			return nil, ownerRequired()
		}
		pointer, err := s.Store.RecordQ(tx, to, "pages", id)
		if err != nil {
			return nil, err
		}
		delete(page, "share_space_id")
		if pointer != nil {
			if parent, ok := pointer["parent_id"].(string); ok {
				page["parent_id"] = parent
			} else {
				delete(page, "parent_id")
			}
		}
	case "move":
		to, err = s.moveTarget(tx, who, id, from, page, kb, in, sharedRoot)
		if err != nil {
			return nil, err
		}
		in.place(page)
		if sharedRoot {
			pointer, err := s.Store.RecordQ(tx, personal, "pages", id)
			if err != nil {
				return nil, err
			}
			if pointer == nil {
				pointer = page
			}
			in.place(pointer)
			pointer["share_space_id"] = from
			if err = s.Store.PutQ(tx, personal, "pages", id, pointer); err != nil {
				return nil, err
			}
			b.NoteScope(personal)
			to = from
		}
		if from == personal || to == personal || sharedRoot {
			if err = s.updateRoots(tx, personal, id, (to == personal || sharedRoot) && in.TargetParentID == nil); err != nil {
				return nil, err
			}
		}
		if to == from {
			if err = s.Store.PutQ(tx, from, "pages", id, page); err != nil {
				return nil, err
			}
			// Reordering within a scope leaves the document's OT history valid.
			b.NoteScope(from)
			return result(1), nil
		}
		delete(page, "share_space_id")
	default:
		return nil, badInput()
	}
	ids, err := subtree(tx, from, id, true)
	if err != nil {
		return nil, err
	}
	if len(ids) == 0 {
		return nil, missingPage()
	}
	if err = s.Store.PutQ(tx, to, "pages", id, page); err != nil {
		return nil, err
	}
	if in.Action == "share" {
		if err = s.Store.PutQ(tx, from, "pages", id, page); err != nil {
			return nil, err
		}
	} else if _, err = tx.Exec("DELETE FROM records WHERE scope=? AND collection='pages' AND id=?", from, id); err != nil {
		return nil, err
	}
	if err = s.moveRecords(tx, from, to, id, ids, in.Action == "share"); err != nil {
		return nil, err
	}
	switch in.Action {
	case "share":
		_, err = tx.Exec("UPDATE shares SET scope=? WHERE scope=? AND page_id IN (SELECT value FROM json_each(?))", to, from, encodedIDs(ids))
	case "stop-share":
		err = revokeSpace(tx, from)
		b.NotifyPermissionChange(collab.PermissionChangeFilter{Scope: from})
	case "move":
		err = removeLinks(tx, from, ids)
	}
	if err != nil {
		return nil, err
	}
	if err = b.MigrateScope(from, to, ids); err != nil {
		return nil, err
	}
	return result(len(ids)), nil
}

func (s *Service) moveTarget(tx *sql.Tx, a store.Actor, id, from string, page row, kb *store.KnowledgeBase, in transferInput, sharedRoot bool) (string, error) {
	if archived, _ := s.Store.PageTrashStateQ(tx, from, id); archived {
		return "", httpx.Fail(409, "回收站中的页面不能移动，请先恢复。", "archived")
	}
	personal := "user:" + a.User.ID
	to := personal
	if kb != nil && (id == kb.HomePageID || in.TargetParentID == nil) {
		return "", httpx.Fail(400, "知识库首页不能移动，子页面须位于知识库内。", "bad_request")
	}
	if in.TargetParentID != nil {
		parentID := *in.TargetParentID
		var parent row
		var err error
		to, parent, err = s.locate(tx, a, parentID)
		if err != nil {
			return "", err
		}
		if _, err = s.Store.ScopeQ(tx, a, externalScope(to), true); err != nil {
			return "", err
		}
		if from != to && (kb != nil || s.Store.KnowledgeBaseQ(tx, to) != nil) {
			return "", knowledgeBoundary()
		}
		if archived, _ := s.Store.PageTrashStateQ(tx, to, parentID); archived {
			return "", httpx.Fail(409, "目标父页面在回收站中。", "archived")
		}
		var cycle bool
		if err = tx.QueryRow(treeSQL+" SELECT EXISTS(SELECT 1 FROM tree WHERE id=?3)", from, id, parentID).Scan(&cycle); err != nil {
			return "", err
		}
		if cycle {
			return "", httpx.Fail(400, "页面不能形成循环。", "bad_request")
		}
		switch parent["kind"] {
		case "app", "canvas", "typst", "slides":
			return "", httpx.Fail(400, "不能移入该类型页面。", "bad_request")
		case "database":
			if page["kind"] != "document" || sharedRoot {
				return "", httpx.Fail(400, "只有普通页面可以移入数据库。", "bad_request")
			}
			page["row_order"] = time.Now().UnixMilli()
		}
	}
	if sharedRoot && to != personal {
		return "", httpx.Fail(400, "已共享的根页面只能在个人空间内调整位置。", "nested_share")
	}
	if from != to && (!s.Store.OwnsScopeQ(tx, a, from) || !s.Store.OwnsScopeQ(tx, a, to)) {
		return "", ownerRequired()
	}
	return to, nil
}

func (s *Service) updateRoots(q store.Querier, personal, id string, add bool) error {
	roots, err := s.Store.RecordQ(q, personal, "workspace_settings", "roots")
	if err != nil {
		return err
	}
	if roots == nil {
		roots = row{}
	}
	list, _ := roots["roots"].([]any)
	i := slices.Index(list, any(id))
	if (i >= 0) == add {
		return nil
	}
	if add {
		list = append(list, id)
	} else {
		list = slices.DeleteFunc(list, func(v any) bool { return v == id })
	}
	roots["roots"] = list
	return s.Store.PutQ(q, personal, "workspace_settings", "roots", roots)
}

func encodedIDs(ids []string) string { data, _ := json.Marshal(ids); return string(data) }
