package collab

import (
	"database/sql"
	"encoding/json"
	"slices"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/ot"
)

type query interface {
	QueryRow(string, ...any) *sql.Row
	Query(string, ...any) (*sql.Rows, error)
}

type access struct {
	scope, role            string
	knowledgeBase, canEdit bool
}

func canonical(userID, name string) string {
	if name == "personal" {
		return "user:" + userID
	}
	return name
}

func (a Actor) allows(name string) bool {
	return a.TokenAllowedScopes == nil || slices.Contains(a.TokenAllowedScopes, name)
}

// Resolve membership, token bounds and knowledge base state on the same
// connection as the read or write. A socket's cached role is never authority.
func authorize(q query, a Actor, name string, write bool) (access, error) {
	var p access
	if a.UserID == "" {
		return p, httpx.Fail(401, "请重新登录。", "unauthorized")
	}
	if !a.allows(name) {
		return p, httpx.Fail(403, "此令牌未被授权访问该空间。", "scope_forbidden")
	}
	p.scope = canonical(a.UserID, name)
	p.role = "owner"
	var archived bool
	if name != "personal" {
		if strings.HasPrefix(name, "user:") {
			return p, httpx.Fail(403, "没有此空间的访问权限。", "forbidden")
		}
		err := q.QueryRow(`SELECT m.role,k.space_id IS NOT NULL,COALESCE(k.archived,0)
   FROM members m LEFT JOIN knowledge_bases k ON k.space_id=m.space_id WHERE m.space_id=? AND m.user_id=?`, name, a.UserID).Scan(&p.role, &p.knowledgeBase, &archived)
		if err == sql.ErrNoRows {
			return p, httpx.Fail(403, "没有此空间的访问权限。", "forbidden")
		}
		if err != nil {
			return p, err
		}
	}
	p.canEdit = a.TokenAccess != "read" && p.role != "viewer" && !archived
	if write && !p.canEdit {
		if archived {
			return p, httpx.Fail(403, "知识库已归档，仅可查看。", "archived")
		}
		return p, httpx.Fail(403, "此空间仅可查看。", "read_only")
	}
	return p, nil
}

// SQLite's json_set(..., 1) produces a number, whereas JSON callers write true.
func isPurging(page ot.Record) bool {
	return page["purging"] == true || page["purging"] == float64(1)
}

func visible(page ot.Record, scope string) bool {
	_, pointer := page["share_space_id"].(string)
	return page != nil && !isPurging(page) && !(strings.HasPrefix(scope, "user:") && pointer)
}

func loadPage(q query, scope, pageID string) (ot.Record, error) {
	var raw []byte
	err := q.QueryRow("SELECT value FROM records WHERE scope=? AND collection='pages' AND id=?", scope, pageID).Scan(&raw)
	if err == sql.ErrNoRows {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var page ot.Record
	err = json.Unmarshal(raw, &page)
	return page, err
}

func accessiblePage(q query, a Actor, name, id string, write bool) (access, ot.Record, error) {
	p, err := authorize(q, a, name, write)
	if err != nil {
		return p, nil, err
	}
	page, err := loadPage(q, p.scope, id)
	if err != nil {
		return p, nil, err
	}
	// A queued purge hides the complete subtree, even before the worker has
	// deleted its descendants. UNION bounds traversal on legacy parent cycles.
	purging := isPurging(page)
	if parent, _ := page["parent_id"].(string); parent != "" && !purging {
		err = q.QueryRow(`WITH RECURSIVE ancestors(id) AS (
   SELECT ? UNION SELECT json_extract(r.value,'$.parent_id') FROM ancestors a
   JOIN records r ON r.id=a.id AND r.scope=? AND r.collection='pages'
  ) SELECT EXISTS(SELECT 1 FROM ancestors a JOIN records r ON r.id=a.id AND r.scope=?
    AND r.collection='pages' WHERE json_extract(r.value,'$.purging')=1)`, parent, p.scope, p.scope).Scan(&purging)
		if err != nil {
			return p, nil, err
		}
	}
	if purging && write {
		return p, nil, httpx.Fail(409, "页面正在删除中，无法修改。", "purging")
	}
	if purging || !visible(page, p.scope) {
		return p, nil, httpx.Fail(404, "页面已移走或不存在。", "not_found")
	}
	return p, page, nil
}

func loadBlocks(q query, scope, pageID string) ([]ot.RecordRow, error) {
	rows, err := q.Query("SELECT id,value FROM records WHERE scope=? AND collection='blocks' AND json_extract(value,'$.page')=? ORDER BY id", scope, pageID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []ot.RecordRow{}
	for rows.Next() {
		var r ot.RecordRow
		var raw []byte
		if err = rows.Scan(&r.ID, &raw); err != nil {
			return nil, err
		}
		if err = json.Unmarshal(raw, &r.Value); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

func loadRecords(q query, scope, pageID string) (ot.Records, error) {
	page, err := loadPage(q, scope, pageID)
	if err != nil || page == nil {
		return ot.Records{}, err
	}
	blocks, err := loadBlocks(q, scope, pageID)
	return ot.Records{Page: page, Blocks: blocks}, err
}

func (s *CollaborationStore) revision(data ot.Records) string {
	return s.callbacks.Revision(data.Page, data.Blocks)
}

// PageCursor never allocates a cursor for an unedited page.
func PageCursor(q query, scope, pageID string) (PageMeta, error) {
	var m PageMeta
	err := q.QueryRow("SELECT epoch,seq,pruned_before FROM collaboration_pages WHERE scope=? AND page_id=?", scope, pageID).Scan(&m.Epoch, &m.Seq, &m.PrunedBefore)
	if err == sql.ErrNoRows {
		return PageMeta{Epoch: DefaultEpoch}, nil
	}
	return m, err
}

func (s *CollaborationStore) PageMeta(scope, pageID string) (PageMeta, error) {
	return PageCursor(s.db, scope, pageID)
}

func (s *CollaborationStore) Permission(a Actor, name, id string) (canEdit bool, err error) {
	p, _, err := accessiblePage(s.db, a, name, id, false)
	return p.canEdit && err == nil, err
}

func (s *CollaborationStore) Snapshot(a Actor, name, id string) (*DocumentSnapshot, error) {
	tx, err := s.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	p, page, err := accessiblePage(tx, a, name, id, false)
	if err != nil {
		return nil, err
	}
	blocks, err := loadBlocks(tx, p.scope, id)
	if err != nil {
		return nil, err
	}
	meta, err := PageCursor(tx, p.scope, id)
	if err != nil {
		return nil, err
	}
	data := ot.Records{Page: page, Blocks: blocks}
	return &DocumentSnapshot{Scope: name, PageID: id, PageMeta: meta, Generation: meta.Epoch,
		CanEdit: p.canEdit, Revision: s.revision(data), Records: data}, nil
}

func readLog(q query, scope, id string, after int64, m PageMeta) ([]LoggedOps, error) {
	out := []LoggedOps{}
	if after == m.Seq {
		return out, nil
	}
	rows, err := q.Query(`SELECT seq,epoch,COALESCE(request_id,''),COALESCE(actor_id,''),ops FROM collaboration_ops
 WHERE scope=? AND page_id=? AND seq>? ORDER BY seq`, scope, id, after)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var item LoggedOps
		var raw []byte
		if err = rows.Scan(&item.Seq, &item.Epoch, &item.RequestID, &item.ActorID, &raw); err != nil {
			return nil, err
		}
		if item.Seq != after+1 || item.Epoch != m.Epoch {
			return nil, nil
		}
		if err = json.Unmarshal(raw, &item.Ops); err != nil {
			return nil, err
		}
		out = append(out, item)
		after = item.Seq
	}
	if err = rows.Err(); err != nil {
		return nil, err
	}
	if after != m.Seq {
		return nil, nil
	}
	return out, nil
}

func (s *CollaborationStore) OpsSince(a Actor, name, id string, after int64, epoch string) (*OpsSinceResponse, error) {
	tx, err := s.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	p, _, err := accessiblePage(tx, a, name, id, false)
	if err != nil {
		return nil, err
	}
	m, err := PageCursor(tx, p.scope, id)
	if err != nil {
		return nil, err
	}
	result := &OpsSinceResponse{Scope: name, PageID: id, PageMeta: m}
	if (epoch == "" || epoch == m.Epoch) && after >= m.PrunedBefore && after <= m.Seq && m.Seq-after <= opsSinceLimit {
		result.Ops, err = readLog(tx, p.scope, id, after, m)
		if err != nil {
			return nil, err
		}
	}
	if result.Ops == nil {
		result.Reset = true
		result.Ops = []LoggedOps{}
	}
	return result, nil
}
