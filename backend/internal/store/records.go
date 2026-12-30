package store

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/collab"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
)

const (
	HistoryLimit       = 20
	PinnedVersionLimit = 10
	HistoryAge         = 30 * 24 * time.Hour
	HistoryBudgetBytes = 10 * 1024 * 1024
	EventsLimit        = 300
)

var allowedCollectionFields = map[string]map[string]bool{
	"pages": {
		"id": true, "title_content": true, "icon": true, "kind": true,
		"pinned": true, "tags": true, "completed_at": true, "linked_page_ids": true,
		"todo_order": true, "color": true, "parent_id": true, "properties": true,
		"property_files": true, "database": true, "app": true, "canvas": true,
		"slides": true, "created_at": true, "updated_at": true, "created_by": true,
		"updated_by": true, "archived": true, "archived_at": true, "shelved": true,
		"shelved_at": true, "purging": true, "row_order": true, "sidebar_order": true,
		"share_space_id": true, "cover": true, "cover_image": true, "icon_image": true,
		"full_width": true, "font": true, "source_file": true,
	},
	"blocks": {
		"page": true, "id": true, "kind": true, "parent_id": true, "order": true,
		"checked": true, "language": true, "color": true, "icon": true, "file": true,
		"name": true, "width": true, "align": true, "table": true, "embed": true,
		"frame": true, "shape": true, "edge": true, "ink": true, "excerpt": true,
		"slide": true, "content": true, "edited_at": true, "edited_by": true,
	},
	"versions": {
		"page": true, "version": true, "generation": true, "created_at": true,
		"part": true, "parts": true, "payload": true, "pinned": true,
	},
	"workspace_settings": {
		"theme": true, "default_full_width": true, "sidebar_width": true,
		"sidebar_collapsed": true, "database_views": true, "favorites": true,
		"sidebar_view": true, "sidebar_sort": true, "graph": true, "roots": true,
		"pinned_memo_tags": true, "todo_color_labels": true,
	},
}

func isValidWriteCollection(c string) bool {
	return c == "pages" || c == "blocks" || c == "versions" || c == "workspace_settings"
}

func validateStrictFields(collection string, row Row) error {
	allowed, ok := allowedCollectionFields[collection]
	if !ok {
		return httpx.Fail(400, "无效的集合类型。", "bad_request")
	}
	for k := range row {
		if !allowed[k] {
			return httpx.Fail(400, fmt.Sprintf("未知字段：%s", k), "bad_request")
		}
	}
	return nil
}

// Patched applies a JSON Merge Patch with strict per-field optimistic concurrency
// checking against base, matching server/store.ts patched().
func Patched(current, patch, base Row) (Row, error) {
	next := make(Row, len(current)+len(patch))
	for k, v := range current {
		next[k] = v
	}
	for key, val := range patch {
		if key == "__proto__" || key == "prototype" || key == "constructor" {
			return nil, httpx.Fail(400, "无效字段。")
		}
		if subPatch, ok := val.(map[string]any); ok {
			curSub, _ := current[key].(map[string]any)
			if curSub == nil {
				curSub = Row{}
			}
			baseSub, _ := base[key].(map[string]any)
			if baseSub == nil {
				baseSub = Row{}
			}
			merged, err := Patched(curSub, subPatch, baseSub)
			if err != nil {
				return nil, err
			}
			next[key] = merged
			continue
		}
		curVal, curExists := current[key]
		baseVal, baseExists := base[key]
		var desired any = val
		desiredExists := val != nil
		if !desiredExists {
			desired = nil
		}
		sameAsBase := (curExists == baseExists) && JSONDeepEqual(curVal, baseVal)
		sameAsDesired := (curExists == desiredExists) && JSONDeepEqual(curVal, desired)
		if !sameAsBase && !sameAsDesired {
			return nil, httpx.Fail(409, "内容已被其他人修改。请保留草稿后重新读取。", "conflict")
		}
		if val == nil {
			delete(next, key)
		} else {
			next[key] = val
		}
	}
	return next, nil
}

func comparableRow(collection string, row Row) Row {
	if row == nil || collection != "blocks" {
		return row
	}
	out := make(Row, len(row))
	for k, v := range row {
		if k == "edited_at" || k == "edited_by" {
			continue
		}
		out[k] = v
	}
	return out
}

func (s *Store) recordQ(q querier, scope, collection, id string) (Row, error) {
	var raw string
	err := q.QueryRow("SELECT value FROM records WHERE scope=? AND collection=? AND id=?", scope, collection, id).Scan(&raw)
	if err == sql.ErrNoRows {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var out Row
	if err := json.Unmarshal([]byte(raw), &out); err != nil {
		return nil, err
	}
	return out, nil
}

func (s *Store) putQ(q querier, scope, collection, id string, val Row) error {
	raw, err := MarshalCanonicalJSON(val)
	if err != nil {
		return err
	}
	_, err = q.Exec(
		"INSERT INTO records(scope,collection,id,value) VALUES(?,?,?,?) ON CONFLICT(scope,collection,id) DO UPDATE SET value=excluded.value",
		scope, collection, id, string(raw),
	)
	return err
}

func (s *Store) watermarkStateQ(q querier, scope, collection string) (latest, prunedBefore int64) {
	err := q.QueryRow("SELECT seq, pruned_before FROM record_seq WHERE scope=? AND collection=?", scope, collection).
		Scan(&latest, &prunedBefore)
	if err == nil {
		return latest, prunedBefore
	}
	_, _ = q.Exec("INSERT INTO record_seq(scope,collection,seq) SELECT ?,?,1 WHERE NOT EXISTS(SELECT 1 FROM record_seq WHERE scope=? AND collection=?)",
		scope, collection, scope, collection)
	return 1, 0
}

func buildExcludeKindsClause(excludeKinds []string) (string, []any) {
	if len(excludeKinds) == 0 {
		return "", nil
	}
	marks := make([]string, len(excludeKinds))
	args := make([]any, len(excludeKinds))
	for i, k := range excludeKinds {
		marks[i] = "?"
		args[i] = k
	}
	return " AND coalesce(json_extract(value,'$.kind'),'') NOT IN (" + strings.Join(marks, ",") + ")", args
}

func (s *Store) RecordsRawJSON(scope, collection string, excludeKinds ...string) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.recordsRawJSONQ(s.DB, scope, collection, excludeKinds)
}

func (s *Store) recordsRawJSONQ(q querier, scope, collection string, excludeKinds []string) (string, error) {
	filter, extra := buildExcludeKindsClause(excludeKinds)
	args := append([]any{scope, collection}, extra...)
	var raw string
	err := q.QueryRow(
		`SELECT '[' || coalesce(group_concat('{"id":' || json_quote(id) || ',"value":' || value || '}', ',' ORDER BY id), '') || ']' FROM records WHERE scope=? AND collection=?`+filter,
		args...,
	).Scan(&raw)
	if err != nil {
		return "[]", err
	}
	return raw, nil
}

func (s *Store) RecordsColdDeltaRawJSON(scope, collection string, excludeKinds ...string) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	latest, _ := s.watermarkStateQ(s.DB, scope, collection)
	rowsJSON, err := s.recordsRawJSONQ(s.DB, scope, collection, excludeKinds)
	if err != nil {
		return "", err
	}
	epochJSON, _ := json.Marshal(s.DBEpoch)
	return fmt.Sprintf(`{"latest":%d,"epoch":%s,"rows":%s,"deleted":[]}`, latest, string(epochJSON), rowsJSON), nil
}

func (s *Store) RecordsSince(scope, collection string, after int64, excludeKinds ...string) (RecordsDelta, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	latest, prunedBefore := s.watermarkStateQ(s.DB, scope, collection)
	if after <= 0 {
		rows, err := s.recordsQ(s.DB, scope, collection, excludeKinds)
		return RecordsDelta{Latest: latest, Epoch: s.DBEpoch, Rows: rows, Deleted: []string{}}, err
	}
	if after <= prunedBefore {
		return RecordsDelta{Latest: latest, Epoch: s.DBEpoch, Reset: true, Rows: []RecordRow{}, Deleted: []string{}}, nil
	}
	excluded := make(map[string]bool, len(excludeKinds))
	for _, k := range excludeKinds {
		excluded[k] = true
	}
	qRows, err := s.DB.Query(`
		SELECT c.id, c.deleted, r.value
		FROM record_changes c
		LEFT JOIN records r ON r.scope=c.scope AND r.collection=c.collection AND r.id=c.id
		WHERE c.scope=? AND c.collection=? AND c.seq>?
		ORDER BY c.seq
	`, scope, collection, after)
	if err != nil {
		return RecordsDelta{}, err
	}
	defer qRows.Close()

	rows := make([]RecordRow, 0)
	deleted := make([]string, 0)
	for qRows.Next() {
		var rid string
		var del int
		var val sql.NullString
		if err := qRows.Scan(&rid, &del, &val); err != nil {
			return RecordsDelta{}, err
		}
		if del != 0 || !val.Valid {
			deleted = append(deleted, rid)
			continue
		}
		var m Row
		if err := json.Unmarshal([]byte(val.String), &m); err != nil {
			return RecordsDelta{}, err
		}
		if kind, _ := m["kind"].(string); excluded[kind] {
			continue
		}
		rows = append(rows, RecordRow{ID: rid, Value: m})
	}
	return RecordsDelta{Latest: latest, Epoch: s.DBEpoch, Rows: rows, Deleted: deleted}, qRows.Err()
}

func (s *Store) recordsQ(q querier, scope, collection string, excludeKinds []string) ([]RecordRow, error) {
	filter, extra := buildExcludeKindsClause(excludeKinds)
	args := append([]any{scope, collection}, extra...)
	qRows, err := q.Query("SELECT id, value FROM records WHERE scope=? AND collection=?"+filter+" ORDER BY id", args...)
	if err != nil {
		return nil, err
	}
	defer qRows.Close()
	out := make([]RecordRow, 0)
	for qRows.Next() {
		var id, raw string
		if err := qRows.Scan(&id, &raw); err != nil {
			return nil, err
		}
		var m Row
		if err := json.Unmarshal([]byte(raw), &m); err != nil {
			return nil, err
		}
		out = append(out, RecordRow{ID: id, Value: m})
	}
	return out, qRows.Err()
}

func (s *Store) RecordsByIDs(scope, collection string, ids []string) ([]RecordRow, error) {
	if len(ids) == 0 {
		return []RecordRow{}, nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	marks := make([]string, len(ids))
	args := make([]any, 0, len(ids)+2)
	args = append(args, scope, collection)
	for i, id := range ids {
		marks[i] = "?"
		args = append(args, id)
	}
	qRows, err := s.DB.Query("SELECT id, value FROM records WHERE scope=? AND collection=? AND id IN ("+strings.Join(marks, ",")+")", args...)
	if err != nil {
		return nil, err
	}
	defer qRows.Close()
	out := make([]RecordRow, 0)
	for qRows.Next() {
		var id, raw string
		if err := qRows.Scan(&id, &raw); err != nil {
			return nil, err
		}
		var m Row
		if err := json.Unmarshal([]byte(raw), &m); err != nil {
			return nil, err
		}
		out = append(out, RecordRow{ID: id, Value: m})
	}
	return out, qRows.Err()
}

func (s *Store) PageAncestors(scope, pageID string) (RecordsDelta, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	latest, _ := s.watermarkStateQ(s.DB, scope, "pages")
	rows := make([]RecordRow, 0)
	seen := make(map[string]bool)
	cur := pageID
	for cur != "" && !seen[cur] {
		seen[cur] = true
		val, err := s.recordQ(s.DB, scope, "pages", cur)
		if err != nil {
			return RecordsDelta{}, err
		}
		if val == nil {
			break
		}
		rows = append(rows, RecordRow{ID: cur, Value: val})
		next, _ := val["parent_id"].(string)
		cur = next
	}
	return RecordsDelta{Latest: latest, Epoch: s.DBEpoch, Rows: rows, Deleted: []string{}}, nil
}

func (s *Store) RecordsSincePages(scope, collection string, pageIDs []string, after int64) (RecordsDelta, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	latest, prunedBefore := s.watermarkStateQ(s.DB, scope, collection)
	if after > 0 && after <= prunedBefore {
		return RecordsDelta{Latest: latest, Epoch: s.DBEpoch, Reset: true, Rows: []RecordRow{}, Deleted: []string{}}, nil
	}
	wanted := make(map[string]bool, len(pageIDs))
	for _, pid := range pageIDs {
		wanted[pid] = true
	}
	inPage := func(rid string, val Row) bool {
		if val != nil {
			if p, ok := val["page"].(string); ok {
				return wanted[p]
			}
		}
		if pid, _, ok := parsePageScopedID(rid); ok {
			return wanted[pid]
		}
		return false
	}
	if after <= 0 {
		if len(pageIDs) == 0 {
			return RecordsDelta{Latest: latest, Epoch: s.DBEpoch, Rows: []RecordRow{}, Deleted: []string{}}, nil
		}
		marks := make([]string, len(pageIDs))
		args := make([]any, 0, len(pageIDs)+2)
		args = append(args, scope, collection)
		for i, pid := range pageIDs {
			marks[i] = "?"
			args = append(args, pid)
		}
		rows := make([]RecordRow, 0)
		foundIDs := make(map[string]bool)
		qRows, err := s.DB.Query("SELECT id, value FROM records WHERE scope=? AND collection=? AND json_extract(value,'$.page') IN ("+strings.Join(marks, ",")+")", args...)
		if err != nil {
			return RecordsDelta{}, err
		}
		for qRows.Next() {
			var rid, raw string
			if err := qRows.Scan(&rid, &raw); err != nil {
				qRows.Close()
				return RecordsDelta{}, err
			}
			var m Row
			_ = json.Unmarshal([]byte(raw), &m)
			foundIDs[rid] = true
			rows = append(rows, RecordRow{ID: rid, Value: m})
		}
		qRows.Close()

		// Prefix fallback using GLOB so SQLite uses PK prefix range scan (ISS-13).
		globs := make([]string, len(pageIDs))
		globArgs := make([]any, 0, len(pageIDs)+2)
		globArgs = append(globArgs, scope, collection)
		for i, pid := range pageIDs {
			globs[i] = "id GLOB ?"
			globArgs = append(globArgs, PageScopedPrefix(pid)+"*")
		}
		qExtra, err := s.DB.Query("SELECT id, value FROM records WHERE scope=? AND collection=? AND ("+strings.Join(globs, " OR ")+")", globArgs...)
		if err != nil {
			return RecordsDelta{}, err
		}
		for qExtra.Next() {
			var rid, raw string
			if err := qExtra.Scan(&rid, &raw); err != nil {
				qExtra.Close()
				return RecordsDelta{}, err
			}
			if foundIDs[rid] {
				continue
			}
			var m Row
			_ = json.Unmarshal([]byte(raw), &m)
			rows = append(rows, RecordRow{ID: rid, Value: m})
		}
		qExtra.Close()
		return RecordsDelta{Latest: latest, Epoch: s.DBEpoch, Rows: rows, Deleted: []string{}}, nil
	}

	qRows, err := s.DB.Query(`
		SELECT c.id, c.deleted, r.value
		FROM record_changes c
		LEFT JOIN records r ON r.scope=c.scope AND r.collection=c.collection AND r.id=c.id
		WHERE c.scope=? AND c.collection=? AND c.seq>?
		ORDER BY c.seq
	`, scope, collection, after)
	if err != nil {
		return RecordsDelta{}, err
	}
	defer qRows.Close()

	rows := make([]RecordRow, 0)
	deleted := make([]string, 0)
	for qRows.Next() {
		var rid string
		var del int
		var val sql.NullString
		if err := qRows.Scan(&rid, &del, &val); err != nil {
			return RecordsDelta{}, err
		}
		if del != 0 || !val.Valid {
			if inPage(rid, nil) {
				deleted = append(deleted, rid)
			}
			continue
		}
		var m Row
		_ = json.Unmarshal([]byte(val.String), &m)
		if inPage(rid, m) {
			rows = append(rows, RecordRow{ID: rid, Value: m})
		}
	}
	return RecordsDelta{Latest: latest, Epoch: s.DBEpoch, Rows: rows, Deleted: deleted}, qRows.Err()
}

func (s *Store) pageTrashStateQ(q querier, scope, pageID string) (archived, purging bool) {
	seen := make(map[string]bool)
	cur := pageID
	for cur != "" && !seen[cur] {
		seen[cur] = true
		val, err := s.recordQ(q, scope, "pages", cur)
		if err != nil || val == nil {
			break
		}
		if b, _ := val["archived"].(bool); b {
			archived = true
		}
		if b, _ := val["purging"].(bool); b {
			purging = true
		}
		if archived && purging {
			break
		}
		cur, _ = val["parent_id"].(string)
	}
	return archived, purging
}

func (s *Store) LocatePage(actor Actor, pageID string) (scope, spaceID string, found bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	personal := "user:" + actor.User.ID
	if s.ScopeAllowed(actor, "personal") {
		if rec, _ := s.recordQ(s.DB, personal, "pages", pageID); rec != nil {
			if _, purging := s.pageTrashStateQ(s.DB, personal, pageID); !purging {
				return "personal", "personal", true
			}
		}
	}
	rows, err := s.DB.Query("SELECT space_id FROM members WHERE user_id=?", actor.User.ID)
	if err != nil {
		return "", "", false
	}
	var spaceIDs []string
	for rows.Next() {
		var sid string
		if rows.Scan(&sid) == nil {
			spaceIDs = append(spaceIDs, sid)
		}
	}
	rows.Close()
	for _, sid := range spaceIDs {
		if !s.ScopeAllowed(actor, sid) {
			continue
		}
		if rec, _ := s.recordQ(s.DB, sid, "pages", pageID); rec != nil {
			if _, purging := s.pageTrashStateQ(s.DB, sid, pageID); !purging {
				nav := "personal"
				if s.KnowledgeBaseQ(s.DB, sid) != nil {
					nav = sid
				}
				return sid, nav, true
			}
		}
	}
	return "", "", false
}

func (s *Store) blocksOfQ(q querier, scope, pageID string) ([]RecordRow, error) {
	qRows, err := q.Query("SELECT id, value FROM records WHERE scope=? AND collection='blocks' AND json_extract(value,'$.page')=?", scope, pageID)
	if err != nil {
		return nil, err
	}
	defer qRows.Close()
	out := make([]RecordRow, 0)
	for qRows.Next() {
		var rid, raw string
		if err := qRows.Scan(&rid, &raw); err != nil {
			return nil, err
		}
		var m Row
		_ = json.Unmarshal([]byte(raw), &m)
		out = append(out, RecordRow{ID: rid, Value: m})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out, qRows.Err()
}

// CollabSnapshot builds the DocumentSnapshot for GET /api/collaboration/:scope/:pageId.
func (s *Store) CollabSnapshot(actor Actor, requestedScope, pageID string) (*DocumentSnapshot, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	scope, err := s.ScopeQ(s.DB, actor, requestedScope, false)
	if err != nil {
		return nil, err
	}
	page, err := s.recordQ(s.DB, scope, "pages", pageID)
	if err != nil {
		return nil, err
	}
	if page == nil {
		return nil, httpx.Fail(404, "页面不存在。", "not_found")
	}
	blocks, err := s.blocksOfQ(s.DB, scope, pageID)
	if err != nil {
		return nil, err
	}
	var epoch string
	var seq, prunedBefore int64
	err = s.DB.QueryRow("SELECT epoch, seq, pruned_before FROM collaboration_pages WHERE scope=? AND page_id=?", scope, pageID).
		Scan(&epoch, &seq, &prunedBefore)
	if err == sql.ErrNoRows {
		epoch = httpx.NewUUID()
		_, _ = s.DB.Exec("INSERT OR IGNORE INTO collaboration_pages(scope,page_id,epoch,seq,pruned_before) VALUES(?,?,?,0,0)", scope, pageID, epoch)
		_ = s.DB.QueryRow("SELECT epoch, seq, pruned_before FROM collaboration_pages WHERE scope=? AND page_id=?", scope, pageID).
			Scan(&epoch, &seq, &prunedBefore)
	}
	_, editErr := s.ScopeQ(s.DB, actor, requestedScope, true)
	return &DocumentSnapshot{
		Scope:        requestedScope,
		PageID:       pageID,
		Generation:   epoch,
		Epoch:        epoch,
		Seq:          seq,
		PrunedBefore: prunedBefore,
		Revision:     PageRevision(page, blocks),
		CanEdit:      editErr == nil,
		Records:      SnapshotRecords{Page: page, Blocks: blocks},
	}, nil
}

// --- ApplyBatch (transactional writes with concurrency, idempotency, plane validation) ---

func (s *Store) assertPageLocationQ(q querier, scope, pageID string, actor *Actor) error {
	targetIsLib := s.KnowledgeBaseQ(q, scope) != nil
	rows, err := q.Query("SELECT r.scope, k.space_id FROM records r LEFT JOIN knowledge_bases k ON k.space_id=r.scope WHERE r.collection='pages' AND r.id=?", pageID)
	if err != nil {
		return err
	}
	type existingRow struct {
		scope   string
		kbSpace sql.NullString
	}
	var existing []existingRow
	for rows.Next() {
		var r existingRow
		if rows.Scan(&r.scope, &r.kbSpace) == nil {
			existing = append(existing, r)
		}
	}
	rows.Close()

	for _, e := range existing {
		if e.scope != scope && (targetIsLib || e.kbSpace.Valid) {
			return httpx.Fail(403, "页面不能迁入或迁出团队知识库。", "knowledge_base_boundary")
		}
	}
	if actor == nil || len(existing) == 0 {
		return nil
	}
	for _, e := range existing {
		if e.scope == scope {
			return nil
		}
	}
	var visible []string
	for _, e := range existing {
		if e.scope == "user:"+actor.User.ID {
			visible = append(visible, e.scope)
		} else if !strings.HasPrefix(e.scope, "user:") {
			var ok int
			_ = q.QueryRow("SELECT EXISTS(SELECT 1 FROM members WHERE space_id=? AND user_id=?)", e.scope, actor.User.ID).Scan(&ok)
			if ok == 1 {
				visible = append(visible, e.scope)
			}
		}
	}
	if len(visible) == 0 {
		return nil
	}
	if !s.OwnsScopeQ(q, *actor, scope) {
		return httpx.Fail(403, "只有空间所有者可以跨空间移动页面。", "owner_required")
	}
	for _, vs := range visible {
		if !s.OwnsScopeQ(q, *actor, vs) {
			return httpx.Fail(403, "只有空间所有者可以跨空间移动页面。", "owner_required")
		}
	}
	return nil
}

func (s *Store) canManageSpaceVersionsQ(q querier, actor Actor, scope string) bool {
	if scope == "user:"+actor.User.ID {
		return true
	}
	if strings.HasPrefix(scope, "user:") {
		return false
	}
	role, err := s.RoleQ(q, actor, scope)
	return err == nil && (role == "owner" || role == "admin")
}

func (s *Store) assertCanModifyVersionRecordQ(q querier, actor Actor, scope string, current Row) error {
	pinned, _ := current["pinned"].(bool)
	if !pinned || s.canManageSpaceVersionsQ(q, actor, scope) {
		return nil
	}
	pageID, _ := current["page"].(string)
	verID, _ := current["version"].(string)
	rows, err := q.Query(
		"SELECT value FROM records WHERE scope=? AND collection='versions' AND json_extract(value,'$.page')=? AND json_extract(value,'$.version')=?",
		scope, pageID, verID,
	)
	if err != nil {
		return err
	}
	type partItem struct {
		part    int
		payload string
	}
	var parts []partItem
	for rows.Next() {
		var raw string
		if rows.Scan(&raw) == nil {
			var m Row
			if json.Unmarshal([]byte(raw), &m) == nil {
				p, _ := m["payload"].(string)
				parts = append(parts, partItem{part: intFromAny(m["part"]), payload: p})
			}
		}
	}
	rows.Close()
	sort.Slice(parts, func(i, j int) bool { return parts[i].part < parts[j].part })
	var sb strings.Builder
	for _, p := range parts {
		sb.WriteString(p.payload)
	}
	var full struct {
		AuthorID string `json:"author_id"`
	}
	if json.Unmarshal([]byte(sb.String()), &full) != nil || full.AuthorID != actor.User.ID {
		return httpx.Fail(403, "只能删除自己保存的版本，或由空间管理员删除。", "forbidden")
	}
	return nil
}

func (s *Store) eventPageOfQ(q querier, scope, recordID string, deleted bool, prior Row) (eventPage string, isRow bool) {
	page := prior
	if !deleted {
		page, _ = s.recordQ(q, scope, "pages", recordID)
	}
	if page != nil {
		if parentID, ok := page["parent_id"].(string); ok && parentID != "" {
			if parent, _ := s.recordQ(q, scope, "pages", parentID); parent != nil && parent["kind"] == "database" {
				return parentID, true
			}
		}
	}
	return recordID, false
}

func (s *Store) hasPendingPurgeQ(q querier, scope string) bool {
	var ok int
	_ = q.QueryRow("SELECT EXISTS(SELECT 1 FROM purge_queue WHERE scope=? LIMIT 1)", scope).Scan(&ok)
	return ok == 1
}

type planeTouch struct {
	putPages     map[string]bool
	deletedPages map[string]bool
	putBlocks    map[string]Row
	putVersions  map[string]Row
}

func (s *Store) ApplyBatch(actor Actor, writes []Write, requestID string, pageOps ...collab.PageOpSubmission) (*BatchResult, error) {
	if (len(writes) == 0 && len(pageOps) == 0) || len(writes) > 10000 || len(pageOps) > 1000 {
		return nil, httpx.Fail(400, "写入数量无效。")
	}

	var out BatchResult
	err := s.Collab.Transaction(requestID, func(b *collab.Batch) error {
		tx := b.Tx
		var digest string
		if requestID != "" {
			opsForDigest := pageOps
			if opsForDigest == nil {
				opsForDigest = []collab.PageOpSubmission{}
			}
			writesForDigest := writes
			if writesForDigest == nil {
				writesForDigest = []Write{}
			}
			rawReq, _ := MarshalCanonicalJSON(map[string]any{"requested": writesForDigest, "pageOps": opsForDigest})
			digest = httpx.SHA256BytesHex(rawReq)
			var cachedDigest, cachedResult string
			err := tx.QueryRow("SELECT digest, result FROM requests WHERE user_id=? AND request_id=?", actor.User.ID, requestID).
				Scan(&cachedDigest, &cachedResult)
			if err == nil {
				for _, w := range writes {
					if _, err := s.ScopeQ(tx, actor, w.Scope, true); err != nil {
						return err
					}
				}
				for _, sub := range pageOps {
					if _, err := s.ScopeQ(tx, actor, sub.Scope, true); err != nil {
						return err
					}
				}
				if cachedDigest != digest {
					return httpx.Fail(409, "请求 ID 已用于其他内容。", "request_id_conflict")
				}
				var arr []Row
				if json.Unmarshal([]byte(cachedResult), &arr) == nil {
					out = BatchResult{Writes: arr, PageResults: []collab.PageOpCommitResult{}}
					return nil
				}
				if err := json.Unmarshal([]byte(cachedResult), &out); err != nil {
					return err
				}
				if out.PageResults == nil {
					out.PageResults = []collab.PageOpCommitResult{}
				}
				return nil
			}
		}

		// Pre-validate ownership, purging state, and share root protections.
		for _, w := range writes {
			if w.Scope == "" || len(w.Scope) > 256 || w.ID == "" || len(w.ID) > 512 || !isValidWriteCollection(w.Collection) {
				return httpx.Fail(400, "输入格式无效。", "bad_request")
			}
			scope, err := s.ScopeQ(tx, actor, w.Scope, true)
			if err != nil {
				return err
			}
			var pageID string
			switch w.Collection {
			case "pages":
				pageID = w.ID
			case "blocks":
				if pid, _, ok := ParseBlockRecordID(w.ID); ok {
					pageID = pid
				}
			case "versions":
				if pid, _, _, ok := ParseHistoryID(w.ID); ok {
					pageID = pid
				}
			}
			if pageID != "" {
				if err := s.assertPageLocationQ(tx, scope, pageID, &actor); err != nil {
					return err
				}
			}
			if w.Collection == "pages" {
				if w.Action == "patch" && w.Patch != nil {
					if _, has := w.Patch["purging"]; has {
						return httpx.Fail(403, "不能直接修改删除状态。", "forbidden")
					}
				}
				if w.Action == "put" && w.Value != nil {
					if pv, has := w.Value["purging"]; has {
						existing, _ := s.recordQ(tx, scope, "pages", w.ID)
						exPurging, _ := existing["purging"].(bool)
						nvPurging, _ := pv.(bool)
						if nvPurging != exPurging {
							return httpx.Fail(403, "不能直接修改删除状态。", "forbidden")
						}
					}
				}
				if !strings.HasPrefix(scope, "user:") && s.KnowledgeBaseQ(tx, scope) == nil && (w.Action == "patch" || w.Action == "put") {
					existing, _ := s.recordQ(tx, scope, "pages", w.ID)
					if existing != nil && existing["share_space_id"] == scope {
						nextArch, _ := existing["archived"].(bool)
						nextShelved, _ := existing["shelved"].(bool)
						curParent, _ := existing["parent_id"].(string)
						nextParent := curParent
						if w.Action == "put" && w.Value != nil {
							nextArch, _ = w.Value["archived"].(bool)
							nextShelved, _ = w.Value["shelved"].(bool)
							nextParent, _ = w.Value["parent_id"].(string)
						} else if w.Action == "patch" && w.Patch != nil {
							if v, ok := w.Patch["archived"]; ok {
								nextArch, _ = v.(bool)
							}
							if v, ok := w.Patch["shelved"]; ok {
								nextShelved, _ = v.(bool)
							}
							if v, ok := w.Patch["parent_id"]; ok {
								nextParent, _ = v.(string)
							}
						}
						curArch, _ := existing["archived"].(bool)
						curShelved, _ := existing["shelved"].(bool)
						if nextArch != curArch || nextShelved != curShelved || nextParent != curParent {
							if role, _ := s.RoleQ(tx, actor, scope); role != "owner" {
								return httpx.Fail(403, "只有所有者可以移入、归档或恢复共享根页面。", "owner_required")
							}
						}
					}
				}
				if s.hasPendingPurgeQ(tx, scope) {
					if _, p := s.pageTrashStateQ(tx, scope, w.ID); p {
						return httpx.Fail(409, "页面正在删除中，无法修改。", "purging")
					}
				}
			} else if pageID != "" && s.hasPendingPurgeQ(tx, scope) && (w.Collection == "blocks" || w.Collection == "versions") {
				if _, p := s.pageTrashStateQ(tx, scope, pageID); p {
					return httpx.Fail(409, "页面正在删除中，无法修改。", "purging")
				}
			}
		}

		for _, sub := range pageOps {
			scope, err := s.ScopeQ(tx, actor, sub.Scope, true)
			if err != nil {
				return err
			}
			if err := s.assertPageLocationQ(tx, scope, sub.PageID, &actor); err != nil {
				return err
			}
			if s.hasPendingPurgeQ(tx, scope) {
				if _, p := s.pageTrashStateQ(tx, scope, sub.PageID); p {
					return httpx.Fail(409, "页面正在删除中，无法修改。", "purging")
				}
			}
		}

		opOutcome, err := b.ApplyPageOps(actor.ToCollab(), pageOps)
		if err != nil {
			return err
		}

		results := make([]Row, 0, len(writes))
		touches := make(map[string]*planeTouch)
		getTouch := func(scope string) *planeTouch {
			t, ok := touches[scope]
			if !ok {
				t = &planeTouch{
					putPages:     make(map[string]bool),
					deletedPages: make(map[string]bool),
					putBlocks:    make(map[string]Row),
					putVersions:  make(map[string]Row),
				}
				touches[scope] = t
			}
			return t
		}
		type rawPageEntry struct {
			scope, pageID, action string
		}
		rawPages := make(map[string]*rawPageEntry)
		rawPageOrder := make([]string, 0)
		markRawPage := func(scope, pageID, action string) {
			if pageID == "" {
				return
			}
			k := scope + "\x00" + pageID
			prev, ok := rawPages[k]
			if !ok {
				rawPages[k] = &rawPageEntry{scope: scope, pageID: pageID, action: action}
				rawPageOrder = append(rawPageOrder, k)
				return
			}
			if action == "deleted" {
				prev.action = "deleted"
				return
			}
			if prev.action != "created" || action == "updated" {
				prev.action = "updated"
			}
		}

		type pageEventTouch struct {
			scope   string
			pageID  string
			targets []string
			labels  []string
			deleted bool
		}
		eventTouches := make(map[string]*pageEventTouch)
		eventOrder := make([]string, 0)
		addEventTouch := func(scope, pageID, target, label string, deleted bool) {
			k := scope + "\x00" + pageID
			et, ok := eventTouches[k]
			if !ok {
				et = &pageEventTouch{scope: scope, pageID: pageID}
				eventTouches[k] = et
				eventOrder = append(eventOrder, k)
			}
			if deleted {
				et.deleted = true
			}
			et.targets = append(et.targets, target)
			et.labels = append(et.labels, label)
		}
		for _, item := range opOutcome.Touches {
			for _, tgt := range item.Targets {
				for _, lbl := range item.Labels {
					addEventTouch(item.Scope, item.PageID, tgt, lbl, false)
				}
			}
		}

		touchedVersionPages := make(map[string]map[string]bool)
		touchedPinnedPages := make(map[string]map[string]bool)

		for _, w := range writes {
			scope, err := s.ScopeQ(tx, actor, w.Scope, true)
			if err != nil {
				return err
			}
			if scope != "user:"+actor.User.ID && w.Collection == "workspace_settings" {
				return httpx.Fail(403, "设置仅属于个人。")
			}
			current, err := s.recordQ(tx, scope, w.Collection, w.ID)
			if err != nil {
				return err
			}
			kb := s.KnowledgeBaseQ(tx, scope)
			if kb != nil && w.Collection == "pages" && w.Action == "delete" {
				if w.ID == kb.HomePageID {
					return httpx.Fail(403, "知识库首页不能删除。", "knowledge_base_home")
				}
				role, _ := s.RoleQ(tx, actor, scope)
				if role != "owner" && role != "admin" {
					return httpx.Fail(403, "永久删除需要知识库管理权限。", "forbidden")
				}
			}

			var next Row
			switch w.Action {
			case "put":
				if w.Value == nil {
					return httpx.Fail(400, "缺少记录内容。")
				}
				if current != nil && !JSONDeepEqual(comparableRow(w.Collection, current), comparableRow(w.Collection, w.Base)) && !JSONDeepEqual(comparableRow(w.Collection, current), comparableRow(w.Collection, w.Value)) {
					return httpx.Fail(409, "记录已修改。", "conflict")
				}
				next = make(Row, len(w.Value))
				for k, v := range w.Value {
					next[k] = v
				}
				if w.Collection == "blocks" && current != nil {
					if _, has := next["edited_by"]; !has {
						if v, ok := current["edited_at"]; ok {
							next["edited_at"] = v
						}
						if v, ok := current["edited_by"]; ok {
							next["edited_by"] = v
						}
					}
				}
			case "patch":
				if current == nil {
					return httpx.Fail(409, "记录已删除。", "conflict")
				}
				if w.Patch == nil || w.Base == nil {
					return httpx.Fail(400, "修改必须携带原记录。")
				}
				next, err = Patched(current, w.Patch, w.Base)
				if err != nil {
					return err
				}
			case "delete":
				if w.Collection == "versions" && current != nil {
					if err := s.assertCanModifyVersionRecordQ(tx, actor, scope, current); err != nil {
						return err
					}
				}
				if current != nil && !JSONDeepEqual(comparableRow(w.Collection, current), comparableRow(w.Collection, w.Base)) {
					return httpx.Fail(409, "记录已修改，无法删除。", "conflict")
				}
			default:
				return httpx.Fail(400, "无效的写入操作。", "bad_request")
			}

			pt := getTouch(scope)
			if next != nil {
				if err := validateStrictFields(w.Collection, next); err != nil {
					return err
				}
				if w.Collection == "versions" && current != nil {
					if err := s.assertCanModifyVersionRecordQ(tx, actor, scope, current); err != nil {
						return err
					}
				}
				if w.Collection == "pages" {
					kind, _ := next["kind"].(string)
					if kind == "memo" && !strings.HasPrefix(scope, "user:") {
						return httpx.Fail(400, "闪念仅支持个人空间。", "bad_request")
					}
					if kind == "todo" && !strings.HasPrefix(scope, "user:") {
						return httpx.Fail(400, "待办仅支持个人空间。", "bad_request")
					}
					if next["id"] != w.ID {
						return httpx.Fail(400, "页面 ID 不一致。")
					}
					if ssid, ok := next["share_space_id"].(string); ok && ssid != "" {
						if strings.HasPrefix(scope, "user:") && s.KnowledgeBaseQ(tx, ssid) != nil {
							return httpx.Fail(403, "团队知识库不使用个人分享指针。", "knowledge_base_boundary")
						}
						curSSID, _ := current["share_space_id"].(string)
						if current == nil || curSSID != ssid {
							if role, err := s.RoleQ(tx, actor, ssid); err != nil {
								return err
							} else if role != "owner" {
								return httpx.Fail(403, "只有所有者可设置分享位置。", "owner_required")
							}
						}
						if scope != "user:"+actor.User.ID && ssid != scope {
							return httpx.Fail(400, "分享空间不一致。")
						}
					}
					if current != nil {
						markRawPage(scope, w.ID, "updated")
					} else {
						markRawPage(scope, w.ID, "created")
					}
					pt.putPages[w.ID] = true
					delete(pt.deletedPages, w.ID)
				} else if w.Collection == "blocks" {
					pid, _ := next["page"].(string)
					if prev, ok := rawPages[scope+"\x00"+pid]; ok && prev.action == "created" {
						markRawPage(scope, pid, "created")
					} else {
						markRawPage(scope, pid, "updated")
					}
					pt.putBlocks[w.ID] = next
				} else if w.Collection == "versions" {
					pt.putVersions[w.ID] = next
					if verPage, _ := next["page"].(string); verPage != "" {
						if touchedVersionPages[scope] == nil {
							touchedVersionPages[scope] = make(map[string]bool)
						}
						touchedVersionPages[scope][verPage] = true
						if pinned, _ := next["pinned"].(bool); pinned {
							if touchedPinnedPages[scope] == nil {
								touchedPinnedPages[scope] = make(map[string]bool)
							}
							touchedPinnedPages[scope][verPage] = true
						}
					}
				}
				if err := s.putQ(tx, scope, w.Collection, w.ID, next); err != nil {
					return err
				}
			} else {
				if _, err := tx.Exec("DELETE FROM records WHERE scope=? AND collection=? AND id=?", scope, w.Collection, w.ID); err != nil {
					return err
				}
				if w.Collection == "pages" && current != nil {
					_, _ = tx.Exec("DELETE FROM records WHERE scope=? AND collection='blocks' AND json_extract(value,'$.page')=?", scope, w.ID)
					_, _ = tx.Exec("DELETE FROM records WHERE scope=? AND collection='versions' AND json_extract(value,'$.page')=?", scope, w.ID)
					_, _ = tx.Exec("DELETE FROM records WHERE scope=? AND collection='page_events' AND json_extract(value,'$.page')=?", scope, w.ID)
					markRawPage(scope, w.ID, "deleted")
					pt.deletedPages[w.ID] = true
					delete(pt.putPages, w.ID)

					if current["share_space_id"] == scope {
						role, err := s.RoleQ(tx, actor, scope)
						if err != nil {
							return err
						}
						if role != "owner" {
							return httpx.Fail(403, "只有所有者可以结束页面分享。", "owner_required")
						}
						_, _ = tx.Exec("DELETE FROM members WHERE space_id=? AND role!='owner'", scope)
						_, _ = tx.Exec("UPDATE invitations SET status='revoked' WHERE space_id=? AND status='pending'", scope)
						_, _ = tx.Exec("UPDATE share_join_requests SET status='revoked', resolved_at=? WHERE status='pending' AND share_id IN (SELECT id FROM shares WHERE scope=?)", httpx.NowISO(), scope)
						_, _ = tx.Exec("DELETE FROM site_settings WHERE key='publicHomeShareId' AND value IN (SELECT id FROM shares WHERE scope=?)", scope)
						_, _ = tx.Exec("DELETE FROM shares WHERE scope=?", scope)
						b.NotifyPermissionChange(collab.PermissionChangeFilter{Scope: scope})
					}
				} else if w.Collection == "blocks" && current != nil {
					pid, _ := current["page"].(string)
					markRawPage(scope, pid, "updated")
					delete(pt.putBlocks, w.ID)
				} else if w.Collection == "versions" {
					delete(pt.putVersions, w.ID)
				}
			}
			b.NoteScope(scope)

			// Track timeline page_events (routing database row writes to their parent database).
			if w.Collection == "pages" {
				eventPage, isRow := s.eventPageOfQ(tx, scope, w.ID, next == nil, current)
				if next != nil {
					label := "修改了页面属性"
					if isRow {
						label = "修改了行属性"
					}
					if current == nil {
						if isRow {
							label = "新增了一行"
						} else {
							label = "创建了页面"
						}
					} else if w.Patch != nil {
						if _, ok := w.Patch["title_content"]; ok {
							if isRow {
								label = "修改了行名"
							} else {
								label = "修改了标题"
							}
						}
					}
					addEventTouch(scope, eventPage, w.ID, label, false)
				} else if current != nil {
					if isRow {
						addEventTouch(scope, eventPage, w.ID, "删除了一行", false)
					} else {
						addEventTouch(scope, w.ID, w.ID, "删除了页面", true)
					}
				}
			} else if w.Collection == "blocks" {
				if pid, bid, ok := ParseBlockRecordID(w.ID); ok {
					if next != nil {
						label := "编辑了段落"
						if current == nil {
							label = "新增了段落"
						}
						addEventTouch(scope, pid, bid, label, false)
					} else if current != nil {
						addEventTouch(scope, pid, bid, "删除了段落", false)
					}
				}
			}

			results = append(results, next)
		}

		// Notify collaboration layer of non-OT raw page/block writes.
		for _, k := range rawPageOrder {
			entry := rawPages[k]
			if err := b.HandleRawPageMutation(entry.scope, entry.pageID, entry.action); err != nil {
				return err
			}
		}

		// Validate plane invariants per touched scope.
		for scope, pt := range touches {
			if err := s.validatePlaneQ(tx, &actor, scope, pt); err != nil {
				return err
			}
		}

		// Check pinned version limits.
		for scope, pageSet := range touchedPinnedPages {
			for pageID := range pageSet {
				var count int
				_ = tx.QueryRow("SELECT COUNT(DISTINCT json_extract(value,'$.version')) FROM records WHERE scope=? AND collection='versions' AND json_extract(value,'$.page')=? AND json_extract(value,'$.pinned')=1", scope, pageID).Scan(&count)
				if count > PinnedVersionLimit {
					return httpx.Fail(409, fmt.Sprintf("每页最多手动保存 %d 个固定版本，请先删除旧的固定版本。", PinnedVersionLimit), "pinned_limit_reached")
				}
			}
		}
		for scope, pageSet := range touchedVersionPages {
			for pageID := range pageSet {
				s.pruneHistoryPageQ(tx, scope, pageID)
			}
		}

		// Record timeline events.
		for _, k := range eventOrder {
			et := eventTouches[k]
			if et.deleted {
				continue
			}
			s.recordPageEventQ(tx, actor, et.scope, et.pageID, et.labels, et.targets)
			s.pruneEventsQ(tx, et.scope, et.pageID)
		}

		out = BatchResult{Writes: results, PageResults: opOutcome.Results}
		if requestID != "" {
			resJSON, _ := MarshalCanonicalJSON(out)
			_, err := tx.Exec("INSERT INTO requests(user_id,request_id,digest,result,created_at) VALUES(?,?,?,?,?)",
				actor.User.ID, requestID, digest, string(resJSON), httpx.NowISO())
			if err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return &out, nil
}

func (s *Store) validatePlaneQ(q querier, actor *Actor, scope string, pt *planeTouch) error {
	kb := s.KnowledgeBaseQ(q, scope)
	cache := make(map[string]Row)
	getPage := func(pageID string) Row {
		if r, ok := cache[pageID]; ok {
			return r
		}
		r, _ := s.recordQ(q, scope, "pages", pageID)
		cache[pageID] = r
		return r
	}
	if kb != nil {
		home := getPage(kb.HomePageID)
		if home == nil || home["parent_id"] != nil || home["share_space_id"] != scope {
			return httpx.Fail(403, "知识库首页不能删除、归档或移动。", "knowledge_base_home")
		}
		if arch, _ := home["archived"].(bool); arch {
			return httpx.Fail(403, "知识库首页不能删除、归档或移动。", "knowledge_base_home")
		}
		if shelved, _ := home["shelved"].(bool); shelved {
			return httpx.Fail(403, "知识库首页不能删除、归档或移动。", "knowledge_base_home")
		}
	}

	for pageID := range pt.putPages {
		page := getPage(pageID)
		if page == nil {
			continue
		}
		if kb != nil && pageID != kb.HomePageID {
			if _, has := page["share_space_id"]; has {
				return httpx.Fail(400, "知识库页面必须继承首页的空间。", "knowledge_base_boundary")
			}
		}
		seen := map[string]bool{pageID: true}
		cur := page
		reachedShareRoot := cur["share_space_id"] == scope
		for {
			parentID, ok := cur["parent_id"].(string)
			if !ok || parentID == "" {
				break
			}
			if seen[parentID] {
				return httpx.Fail(400, "页面不能形成循环。")
			}
			seen[parentID] = true
			parent := getPage(parentID)
			if parent == nil {
				if cur["share_space_id"] == scope {
					break
				}
				return httpx.Fail(400, "父页面必须位于同一空间。")
			}
			cur = parent
			if cur["share_space_id"] == scope {
				reachedShareRoot = true
			}
		}
		if kb != nil && !seen[kb.HomePageID] {
			return httpx.Fail(400, "知识库页面必须位于首页下。", "knowledge_base_boundary")
		}
		if !strings.HasPrefix(scope, "user:") && !reachedShareRoot {
			return httpx.Fail(400, "空间页面必须属于已分享的页面树。")
		}
		if actor != nil && scope == "user:"+actor.User.ID {
			if ssid, ok := page["share_space_id"].(string); ok && ssid != "" {
				if _, err := s.RoleQ(q, *actor, ssid); err != nil {
					return err
				}
			}
		}
	}

	if len(pt.deletedPages) > 0 {
		delList := make([]string, 0, len(pt.deletedPages))
		for id := range pt.deletedPages {
			delList = append(delList, id)
		}
		marks := make([]string, len(delList))
		args := make([]any, 0, len(delList)+1)
		args = append(args, scope)
		for i, id := range delList {
			marks[i] = "?"
			args = append(args, id)
		}
		inClause := strings.Join(marks, ",")
		rows, err := q.Query("SELECT value FROM records WHERE scope=? AND collection='pages' AND json_extract(value,'$.parent_id') IN ("+inClause+")", args...)
		if err == nil {
			for rows.Next() {
				var raw string
				if rows.Scan(&raw) == nil {
					var child Row
					_ = json.Unmarshal([]byte(raw), &child)
					if child["share_space_id"] != scope {
						rows.Close()
						return httpx.Fail(400, "父页面必须位于同一空间。")
					}
				}
			}
			rows.Close()
		}
		for _, coll := range []string{"blocks", "versions"} {
			cArgs := make([]any, 0, len(delList)+2)
			cArgs = append(cArgs, scope, coll)
			for _, id := range delList {
				cArgs = append(cArgs, id)
			}
			var stray int
			_ = q.QueryRow("SELECT EXISTS(SELECT 1 FROM records WHERE scope=? AND collection=? AND json_extract(value,'$.page') IN ("+inClause+") LIMIT 1)", cArgs...).Scan(&stray)
			if stray == 1 {
				return httpx.Fail(400, "记录必须属于当前空间的页面。")
			}
		}
	}

	for rid, val := range pt.putBlocks {
		pageID, _ := val["page"].(string)
		if getPage(pageID) == nil {
			return httpx.Fail(400, "记录必须属于当前空间的页面。")
		}
		parsedPage, parsedBlock, ok := ParseBlockRecordID(rid)
		blockID, _ := val["id"].(string)
		if !ok || parsedPage != pageID || parsedBlock != blockID {
			return httpx.Fail(400, "段落 ID 与页面不一致。")
		}
	}
	for rid, val := range pt.putVersions {
		pageID, _ := val["page"].(string)
		if getPage(pageID) == nil {
			return httpx.Fail(400, "记录必须属于当前空间的页面。")
		}
		parsedPage, parsedVer, parsedPart, ok := ParseHistoryID(rid)
		verID, _ := val["version"].(string)
		partNum := intFromAny(val["part"])
		if !ok || parsedPage != pageID || parsedVer != verID || parsedPart != partNum {
			return httpx.Fail(400, "历史 ID 与页面不一致。")
		}
	}
	return nil
}

func intFromAny(v any) int {
	switch n := v.(type) {
	case float64:
		return int(n)
	case int:
		return n
	case int64:
		return int(n)
	case json.Number:
		i, _ := strconv.Atoi(n.String())
		return i
	}
	return -1
}

func (s *Store) recordPageEventQ(q querier, actor Actor, scope, pageID string, labels, targets []string) {
	author := actor.AsAuthor()
	dedup := func(in []string) []string {
		seen := make(map[string]bool)
		out := make([]string, 0, len(in))
		for _, x := range in {
			if x != "" && !seen[x] {
				seen[x] = true
				out = append(out, x)
			}
		}
		return out
	}
	labels = dedup(labels)
	targets = dedup(targets)

	var latestID, latestRaw string
	err := q.QueryRow(
		"SELECT id, value FROM records WHERE scope=? AND collection='page_events' AND json_extract(value,'$.page')=? ORDER BY json_extract(value,'$.created_at') DESC LIMIT 1",
		scope, pageID,
	).Scan(&latestID, &latestRaw)
	if err == nil {
		var prev Row
		if json.Unmarshal([]byte(latestRaw), &prev) == nil {
			prevAuthorID, _ := prev["author_id"].(string)
			prevAuthorName, _ := prev["author_name"].(string)
			prevCreated, _ := prev["created_at"].(string)
			if t, tErr := time.Parse(time.RFC3339Nano, prevCreated); tErr == nil && prevAuthorID == actor.User.ID && prevAuthorName == author && time.Since(t) < 5*time.Minute {
				prevLabel, _ := prev["label"].(string)
				mergedLabels := dedup(append(strings.Split(prevLabel, "、"), labels...))
				labelStr := "多处编辑"
				if len(mergedLabels) <= 3 {
					labelStr = strings.Join(mergedLabels, "、")
				}
				var prevTargets []string
				if rawT, ok := prev["targets"].([]any); ok {
					for _, x := range rawT {
						if xs, ok := x.(string); ok {
							prevTargets = append(prevTargets, xs)
						}
					}
				}
				mergedTargets := dedup(append(prevTargets, targets...))
				if len(mergedTargets) > 50 {
					mergedTargets = mergedTargets[:50]
				}
				prev["label"] = labelStr
				prev["targets"] = mergedTargets
				prev["merged"] = intFromAny(prev["merged"]) + 1
				_ = s.putQ(q, scope, "page_events", latestID, prev)
				return
			}
		}
	}

	evID := httpx.NewUUID()
	labelStr := "编辑了页面"
	if len(labels) > 0 {
		if len(labels) > 3 {
			labels = labels[:3]
		}
		labelStr = strings.Join(labels, "、")
	}
	if len(targets) > 50 {
		targets = targets[:50]
	}
	ev := Row{
		"page":        pageID,
		"event":       evID,
		"created_at":  httpx.NowISO(),
		"author_id":   actor.User.ID,
		"author_name": author,
		"label":       labelStr,
		"targets":     targets,
		"merged":      1,
	}
	if actor.Avatar != "" {
		ev["author_avatar_url"] = actor.Avatar
	}
	_ = s.putQ(q, scope, "page_events", EventID(pageID, evID), ev)
}

func (s *Store) pruneEventsQ(q querier, scope, pageID string) {
	rows, err := q.Query("SELECT id, json_extract(value,'$.created_at') FROM records WHERE scope=? AND collection='page_events' AND json_extract(value,'$.page')=?", scope, pageID)
	if err != nil {
		return
	}
	type item struct{ id, created string }
	var items []item
	for rows.Next() {
		var it item
		if rows.Scan(&it.id, &it.created) == nil {
			items = append(items, it)
		}
	}
	rows.Close()
	sort.Slice(items, func(i, j int) bool { return items[i].created > items[j].created })
	cutoff := time.Now().Add(-HistoryAge)
	for idx, it := range items {
		t, err := time.Parse(time.RFC3339Nano, it.created)
		if idx >= EventsLimit || (err == nil && t.Before(cutoff)) {
			_, _ = q.Exec("DELETE FROM records WHERE scope=? AND collection='page_events' AND id=?", scope, it.id)
		}
	}
}

func (s *Store) pruneHistoryPageQ(q querier, scope, pageID string) {
	rows, err := q.Query("SELECT id, value FROM records WHERE scope=? AND collection='versions' AND json_extract(value,'$.page')=?", scope, pageID)
	if err != nil {
		return
	}
	type verGroup struct {
		ids     []string
		created string
		bytes   int
		pinned  bool
	}
	groups := make(map[string]*verGroup)
	for rows.Next() {
		var rid, raw string
		if rows.Scan(&rid, &raw) != nil {
			continue
		}
		var m Row
		if json.Unmarshal([]byte(raw), &m) != nil {
			continue
		}
		ver, _ := m["version"].(string)
		g, ok := groups[ver]
		if !ok {
			created, _ := m["created_at"].(string)
			g = &verGroup{created: created}
			groups[ver] = g
		}
		g.ids = append(g.ids, rid)
		g.bytes += len(raw)
		if p, _ := m["pinned"].(bool); p {
			g.pinned = true
		}
	}
	rows.Close()

	var unpinned []*verGroup
	for _, g := range groups {
		if !g.pinned {
			unpinned = append(unpinned, g)
		}
	}
	sort.Slice(unpinned, func(i, j int) bool { return unpinned[i].created > unpinned[j].created })
	cutoff := time.Now().Add(-HistoryAge)
	totalBytes := 0
	for idx, g := range unpinned {
		totalBytes += g.bytes
		t, err := time.Parse(time.RFC3339Nano, g.created)
		if idx >= HistoryLimit || totalBytes > HistoryBudgetBytes || (err == nil && t.Before(cutoff)) {
			for _, rid := range g.ids {
				_, _ = q.Exec("DELETE FROM records WHERE scope=? AND collection='versions' AND id=?", scope, rid)
			}
		}
	}
}
