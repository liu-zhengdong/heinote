package store

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/db"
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
	marks, args := db.InPlaceholders(excludeKinds)
	return " AND coalesce(json_extract(value,'$.kind'),'') NOT IN (" + marks + ")", args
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

// RecordsColdPagesRawJSON returns a cold page-scoped RecordsDelta JSON payload
// directly from SQLite without intermediate JSON unmarshal/marshal churn.
func (s *Store) RecordsColdPagesRawJSON(scope, collection string, pageIDs []string) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	latest, _ := s.watermarkStateQ(s.DB, scope, collection)
	epochJSON, _ := json.Marshal(s.DBEpoch)
	cleanIDs := make([]string, 0, len(pageIDs))
	seen := make(map[string]struct{}, len(pageIDs))
	for _, pid := range pageIDs {
		if pid == "" {
			continue
		}
		if _, dup := seen[pid]; dup {
			continue
		}
		seen[pid] = struct{}{}
		cleanIDs = append(cleanIDs, pid)
	}
	if len(cleanIDs) == 0 {
		return fmt.Sprintf(`{"latest":%d,"epoch":%s,"reset":false,"rows":[],"deleted":[]}`, latest, string(epochJSON)), nil
	}
	marks, idArgs := db.InPlaceholders(cleanIDs)
	globs := make([]string, len(cleanIDs))
	args := make([]any, 0, 4+len(cleanIDs)*3)
	args = append(args, scope, collection)
	args = append(args, idArgs...)
	args = append(args, scope, collection)
	for i, pid := range cleanIDs {
		globs[i] = "id GLOB ?"
		args = append(args, PageScopedPrefix(pid)+"*")
	}
	args = append(args, idArgs...)
	var rowsJSON string
	err := s.DB.QueryRow(
		`SELECT '[' || coalesce(group_concat('{"id":' || json_quote(id) || ',"value":' || value || '}', ','), '') || ']' FROM (`+
			`SELECT id, value FROM records WHERE scope=? AND collection=? AND json_extract(value,'$.page') IN (`+marks+`) `+
			`UNION ALL `+
			`SELECT id, value FROM records WHERE scope=? AND collection=? AND (`+strings.Join(globs, " OR ")+`) AND coalesce(json_extract(value,'$.page'),'') NOT IN (`+marks+`)`+
			`)`,
		args...,
	).Scan(&rowsJSON)
	if err != nil {
		return "", err
	}
	return fmt.Sprintf(`{"latest":%d,"epoch":%s,"reset":false,"rows":%s,"deleted":[]}`, latest, string(epochJSON), rowsJSON), nil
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
	unique := make([]string, 0, len(ids))
	seen := make(map[string]struct{}, len(ids))
	for _, id := range ids {
		if _, ok := seen[id]; ok {
			continue
		}
		seen[id] = struct{}{}
		unique = append(unique, id)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]RecordRow, 0, len(unique))
	err := db.QueryInChunks(
		s.DB,
		"SELECT id, value FROM records WHERE scope=? AND collection=? AND id IN (",
		")",
		[]any{scope, collection},
		unique,
		nil,
		func(qRows *sql.Rows) error {
			var id, raw string
			if err := qRows.Scan(&id, &raw); err != nil {
				return err
			}
			var m Row
			if err := json.Unmarshal([]byte(raw), &m); err != nil {
				return err
			}
			out = append(out, RecordRow{ID: id, Value: m})
			return nil
		},
	)
	return out, err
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
		marks, idArgs := db.InPlaceholders(pageIDs)
		args := append([]any{scope, collection}, idArgs...)
		rows := make([]RecordRow, 0)
		foundIDs := make(map[string]bool)
		qRows, err := s.DB.Query("SELECT id, value FROM records WHERE scope=? AND collection=? AND json_extract(value,'$.page') IN ("+marks+")", args...)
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
	resolvedID, sc, sp, err := s.ResolvePageID(actor, pageID)
	if err != nil || resolvedID == "" {
		return "", "", false
	}
	return sc, sp, true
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
