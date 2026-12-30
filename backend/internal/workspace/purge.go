package workspace

import (
	"database/sql"
	"net/http"
	"slices"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/collab"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/ot"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

type purgeRoot struct{ scope, id string }
type purgePlan struct {
	root purgeRoot
	ids  []string
}

func (s *Service) handlePurge(w http.ResponseWriter, r *http.Request) error {
	a, err := s.Actor(r)
	if err != nil {
		return err
	}
	var input struct {
		Scope *string `json:"scope"`
	}
	if err = strictObject(r, &input, true, "scope"); err != nil {
		return err
	}
	var name string
	if input.Scope != nil {
		name = *input.Scope
		if name == "" || ot.UTF16Len(name) > 256 {
			return badInput()
		}
	}
	result, err := s.EnqueuePurge(a, name, r.PathValue("id"))
	if err != nil {
		return err
	}
	s.notifyJoinRequestsUpdated(a.User.ID)
	httpx.WriteJSON(w, 202, result)
	return nil
}

func (s *Service) PendingPurges() int {
	var count int
	if err := s.Store.DB.QueryRow("SELECT COUNT(*) FROM purge_queue").Scan(&count); err != nil {
		return -1
	}
	return count
}

// EnqueuePurge only marks roots. The marker, permission revocation and durable
// queue entry commit together. Readers reject the entire subtree immediately.
func (s *Service) EnqueuePurge(a store.Actor, name, id string) (row, error) {
	var scope string
	var targets []purgeRoot
	queued := 0
	err := s.housekeeping(func(tx *sql.Tx) error {
		primary, page, err := s.purgePage(tx, a, name, id)
		if err != nil {
			return err
		}
		scope = primary
		kb := s.Store.KnowledgeBaseQ(tx, scope)
		shared := kb == nil && page["share_space_id"] == scope && !strings.HasPrefix(scope, "user:")
		if kb != nil {
			if id == kb.HomePageID {
				return httpx.Fail(403, "知识库首页不能删除。", "knowledge_base_home")
			}
			if _, err = s.Store.ManageQ(tx, a, scope); err != nil {
				return err
			}
		} else if shared && !s.Store.OwnsScopeQ(tx, a, scope) {
			return ownerRequired()
		}
		archived, purging := s.Store.PageTrashStateQ(tx, scope, id)
		if purging {
			return nil
		}
		if !archived {
			return httpx.Fail(409, "只能永久删除回收站中的页面。", "not_archived")
		}
		root := purgeRoot{scope, id}
		targets = append(targets, root)
		if shared {
			personal := "user:" + a.User.ID
			pointer, err := s.Store.RecordQ(tx, personal, "pages", id)
			if err != nil {
				return err
			}
			if pointer != nil && pointer["share_space_id"] == scope {
				targets = append(targets, purgeRoot{personal, id})
			}
		} else if scope == "user:"+a.User.ID {
			nested, err := s.nestedShares(tx, a, root)
			if err != nil {
				return err
			}
			targets = append(targets, nested...)
		}
		for _, t := range targets {
			cascade := shared && t == root || !shared && t != root
			added, err := s.markPurge(tx, t, cascade)
			if err != nil {
				return err
			}
			queued += added
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	for _, t := range targets {
		s.Store.Collab.NotifyRemoved(t.scope, []string{t.id})
		s.Store.Collab.NotifyPermissionChange(collab.PermissionChangeFilter{Scope: t.scope})
	}
	select {
	case s.wake <- struct{}{}:
	default:
	}
	return row{"ok": true, "status": "purging", "pageId": id, "scope": externalScope(scope), "queued": queued}, nil
}

func (s *Service) purgePage(tx *sql.Tx, a store.Actor, name, id string) (string, row, error) {
	if name == "" {
		actual, _, err := s.locate(tx, a, id)
		if err != nil {
			return "", nil, err
		}
		name = externalScope(actual)
	}
	scope, err := s.Store.ScopeQ(tx, a, name, true)
	if err != nil {
		return "", nil, err
	}
	p, err := s.Store.RecordQ(tx, scope, "pages", id)
	if err != nil {
		return "", nil, err
	}
	if p == nil {
		return "", nil, missingPage()
	}
	if share, ok := p["share_space_id"].(string); name == "personal" && ok && share != "" {
		if s.Store.KnowledgeBaseQ(tx, share) != nil {
			return "", nil, knowledgeBoundary()
		}
		if _, err = s.Store.ScopeQ(tx, a, share, true); err != nil {
			return "", nil, err
		}
		shared, err := s.Store.RecordQ(tx, share, "pages", id)
		if err != nil {
			return "", nil, err
		}
		if shared != nil {
			if shared["share_space_id"] != share {
				return "", nil, missingPage()
			}
			return share, shared, nil
		}
	}
	return scope, p, nil
}

func (s *Service) nestedShares(tx *sql.Tx, a store.Actor, root purgeRoot) ([]purgeRoot, error) {
	// Only walk ancestors of actual share pointers in a single recursive CTE.
	// A large private folder without shares needs no recursive traversal.
	rows, err := tx.Query(`WITH RECURSIVE walk(start_id, share_space_id, cur_id) AS (
 SELECT id, json_extract(value,'$.share_space_id'), id FROM records
 WHERE scope=? AND collection='pages' AND id<>?
   AND json_extract(value,'$.share_space_id') IS NOT NULL
   AND json_extract(value,'$.share_space_id') <> ''
 UNION
 SELECT w.start_id, w.share_space_id, json_extract(r.value,'$.parent_id')
 FROM walk w JOIN records r ON r.scope=? AND r.collection='pages' AND r.id=w.cur_id
 WHERE w.cur_id IS NOT NULL AND w.cur_id<>?
 ) SELECT DISTINCT start_id, share_space_id FROM walk WHERE cur_id=?`,
		root.scope, root.id, root.scope, root.id, root.id)
	if err != nil {
		return nil, err
	}
	var pointers []purgeRoot
	for rows.Next() {
		var p purgeRoot
		if err = rows.Scan(&p.id, &p.scope); err != nil {
			rows.Close()
			return nil, err
		}
		if p.scope != "" {
			pointers = append(pointers, p)
		}
	}
	rows.Close()
	if err = rows.Err(); err != nil {
		return nil, err
	}
	var nested []purgeRoot
	for _, p := range pointers {
		if s.Store.KnowledgeBaseQ(tx, p.scope) != nil {
			continue
		}
		if !s.Store.OwnsScopeQ(tx, a, p.scope) {
			return nil, ownerRequired()
		}
		page, err := s.Store.RecordQ(tx, p.scope, "pages", p.id)
		if err != nil {
			return nil, err
		}
		if page != nil && page["share_space_id"] == p.scope {
			nested = append(nested, p)
		}
	}
	return nested, nil
}

func (s *Service) markPurge(tx *sql.Tx, t purgeRoot, revoke bool) (int, error) {
	if _, err := tx.Exec(`UPDATE records SET value=json_set(value,'$.purging',json('true')) WHERE scope=? AND collection='pages' AND id=?`, t.scope, t.id); err != nil {
		return 0, err
	}
	res, err := tx.Exec("INSERT OR IGNORE INTO purge_queue(scope,root_id,created_at) VALUES(?,?,?)", t.scope, t.id, httpx.NowISO())
	if err != nil {
		return 0, err
	}
	count, err := res.RowsAffected()
	if err != nil {
		return 0, err
	}
	if _, err = tx.Exec("DELETE FROM collaboration_ops WHERE scope=? AND page_id=?", t.scope, t.id); err != nil {
		return 0, err
	}
	if _, err = tx.Exec("DELETE FROM collaboration_pages WHERE scope=? AND page_id=?", t.scope, t.id); err != nil {
		return 0, err
	}
	if revoke {
		err = revokeSpace(tx, t.scope)
	} else {
		err = removeLinks(tx, t.scope, []string{t.id})
	}
	if err != nil {
		return 0, err
	}
	if strings.HasPrefix(t.scope, "user:") {
		err = s.updateRoots(tx, t.scope, t.id, false)
	}
	return int(count), err
}

// PurgeStep deletes one bounded group of leaves. Only the root is persisted in
// the queue. After a restart the remaining plan is rebuilt from live records.
func (s *Service) PurgeStep() (int, bool, error) {
	s.purgeMu.Lock()
	defer s.purgeMu.Unlock()
	var root purgeRoot
	var batch []string
	var more bool
	err := s.housekeeping(func(tx *sql.Tx) error {
		err := tx.QueryRow("SELECT scope,root_id FROM purge_queue ORDER BY created_at,rowid LIMIT 1").Scan(&root.scope, &root.id)
		if err == sql.ErrNoRows {
			s.plan = purgePlan{}
			return nil
		}
		if err != nil {
			return err
		}
		if s.plan.root != root || len(s.plan.ids) == 0 {
			ids, err := subtree(tx, root.scope, root.id, false)
			if err != nil {
				return err
			}
			slices.Reverse(ids)
			s.plan = purgePlan{root, ids}
		}
		batch = s.plan.ids[:min(len(s.plan.ids), s.PurgeChunkSize)]
		done := len(batch) == len(s.plan.ids)
		if len(batch) > 0 {
			list := encodedIDs(batch)
			var stray bool
			err = tx.QueryRow(`SELECT EXISTS(SELECT 1 FROM records WHERE scope=?1 AND collection='pages'
    AND json_extract(value,'$.parent_id') IN (SELECT value FROM json_each(?2))
    AND id NOT IN (SELECT value FROM json_each(?2)))`, root.scope, list).Scan(&stray)
			if err != nil {
				return err
			}
			if stray {
				s.plan = purgePlan{}
				batch = nil
				more = true
				return nil
			}
			if err = deleteLeaves(tx, root.scope, list, batch); err != nil {
				return err
			}
		}
		if !done {
			more = true
			return nil
		}
		if _, err = tx.Exec("DELETE FROM purge_queue WHERE scope=? AND root_id=?", root.scope, root.id); err != nil {
			return err
		}
		return tx.QueryRow("SELECT EXISTS(SELECT 1 FROM purge_queue)").Scan(&more)
	})
	if err != nil {
		return 0, false, err
	}
	if len(batch) > 0 {
		s.plan.ids = s.plan.ids[len(batch):]
		if len(s.plan.ids) == 0 {
			s.plan = purgePlan{}
		}
		s.Store.Collab.NotifyRemoved(root.scope, batch)
	}
	return len(batch), more, nil
}

func deleteLeaves(tx *sql.Tx, scope, list string, ids []string) error {
	const match = " IN (SELECT value FROM json_each(?))"
	for _, collection := range []string{"blocks", "versions", "page_events"} {
		if _, err := tx.Exec("DELETE FROM records WHERE scope=? AND collection=? AND json_extract(value,'$.page')"+match, scope, collection, list); err != nil {
			return err
		}
	}
	if _, err := tx.Exec("DELETE FROM records WHERE scope=? AND collection='pages' AND id"+match, scope, list); err != nil {
		return err
	}
	for _, table := range []string{"collaboration_ops", "collaboration_pages", "page_messages", "page_chat_reads"} {
		if _, err := tx.Exec("DELETE FROM "+table+" WHERE scope=? AND page_id"+match, scope, list); err != nil {
			return err
		}
	}
	return removeLinks(tx, scope, ids)
}
