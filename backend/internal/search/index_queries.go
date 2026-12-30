package search

import (
	"database/sql"
	"strings"
)

/* ── Indexed query helpers (mirrors server/search-index.ts query methods) ─── */

// PagesInScopes reads lightweight indexed page metadata for scopes.
func (idx *Index) PagesInScopes(scopes []string) ([]IndexedPageRow, error) {
	if len(scopes) == 0 {
		return nil, nil
	}
	marks, args := placeholders(scopes)
	rows, err := idx.db.Query(
		`SELECT scope, page_id, kind, parent_id, share_space_id, icon,
		        archived, purging, shelved, created_at, updated_at, completed_at,
		        title, folded_title, tags_json, folded_tags, linked_page_ids_json
		 FROM search_pages
		 WHERE scope IN (`+marks+`)`,
		args...,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]IndexedPageRow, 0)
	for rows.Next() {
		var r IndexedPageRow
		var parentID, shareSpaceID, completedAt sql.NullString
		var archived, purging, shelved int
		if err := rows.Scan(
			&r.Scope, &r.PageID, &r.Kind, &parentID, &shareSpaceID, &r.Icon,
			&archived, &purging, &shelved, &r.CreatedAt, &r.UpdatedAt, &completedAt,
			&r.Title, &r.FoldedTitle, &r.TagsJSON, &r.FoldedTags, &r.LinkedPageIDsJSON,
		); err != nil {
			return nil, err
		}
		if parentID.Valid {
			s := parentID.String
			r.ParentID = &s
		}
		if shareSpaceID.Valid {
			s := shareSpaceID.String
			r.ShareSpaceID = &s
		}
		if completedAt.Valid {
			s := completedAt.String
			r.CompletedAt = &s
		}
		r.Archived = archived != 0
		r.Purging = purging != 0
		r.Shelved = shelved != 0
		out = append(out, r)
	}
	return out, rows.Err()
}

// FindBlockMatches returns "scope\x00pageID" sets separately for block text hits and filename hits.
func (idx *Index) FindBlockMatches(scopes []string, foldedQuery string) (BlockMatches, error) {
	res := BlockMatches{
		TextKeys: make(map[string]struct{}),
		FileKeys: make(map[string]struct{}),
	}
	if len(scopes) == 0 || foldedQuery == "" {
		return res, nil
	}
	marks, scopeArgs := placeholders(scopes)

	var rows *sql.Rows
	var err error
	if CanUseTrigram(foldedQuery) {
		phrase := FTSPhrase(foldedQuery)
		args := make([]any, 0, 3+len(scopeArgs))
		args = append(args, foldedQuery, foldedQuery, phrase)
		args = append(args, scopeArgs...)
		rows, err = idx.db.Query(`
			SELECT b.scope || char(0) || b.page_id,
			       MAX(instr(b.folded_text, ?) > 0)
			         | (MAX(b.file_name_folded != '' AND instr(b.file_name_folded, ?) > 0) << 1)
			FROM search_blocks_fts f
			JOIN search_blocks b ON b.rowid = f.rowid
			WHERE search_blocks_fts MATCH ?
			  AND b.scope IN (`+marks+`)
			GROUP BY b.scope, b.page_id
		`, args...)
	}
	if rows == nil || err != nil {
		args := make([]any, 0, 4+len(scopeArgs))
		args = append(args, foldedQuery, foldedQuery)
		args = append(args, scopeArgs...)
		args = append(args, foldedQuery, foldedQuery)
		rows, err = idx.db.Query(`
			SELECT scope || char(0) || page_id,
			       MAX(instr(folded_text, ?) > 0)
			         | (MAX(file_name_folded != '' AND instr(file_name_folded, ?) > 0) << 1)
			FROM search_blocks
			WHERE scope IN (`+marks+`)
			  AND (instr(folded_text, ?) > 0 OR (file_name_folded != '' AND instr(file_name_folded, ?) > 0))
			GROUP BY scope, page_id
		`, args...)
		if err != nil {
			return res, err
		}
	}
	defer rows.Close()

	for rows.Next() {
		var key string
		var mask int
		if err := rows.Scan(&key, &mask); err != nil {
			return res, err
		}
		if mask&1 != 0 {
			res.TextKeys[key] = struct{}{}
		}
		if mask&2 != 0 {
			res.FileKeys[key] = struct{}{}
		}
	}
	return res, rows.Err()
}

// FindBlockMatchedPageKeys returns "scope\x00pageID" keys whose blocks match foldedQuery.
func (idx *Index) FindBlockMatchedPageKeys(scopes []string, foldedQuery string, includeFileNames bool) (map[string]struct{}, error) {
	out := make(map[string]struct{})
	if len(scopes) == 0 || foldedQuery == "" {
		return out, nil
	}
	marks, scopeArgs := placeholders(scopes)

	var rows *sql.Rows
	var err error
	if CanUseTrigram(foldedQuery) {
		phrase := FTSPhrase(foldedQuery)
		if includeFileNames {
			args := make([]any, 0, 3+len(scopeArgs))
			args = append(args, phrase)
			args = append(args, scopeArgs...)
			args = append(args, foldedQuery, foldedQuery)
			rows, err = idx.db.Query(`
				SELECT DISTINCT b.scope || char(0) || b.page_id
				FROM search_blocks_fts f
				JOIN search_blocks b ON b.rowid = f.rowid
				WHERE search_blocks_fts MATCH ?
				  AND b.scope IN (`+marks+`)
				  AND (instr(b.folded_text, ?) > 0 OR instr(b.file_name_folded, ?) > 0)
			`, args...)
		} else {
			args := make([]any, 0, 2+len(scopeArgs))
			args = append(args, "folded_text : "+phrase)
			args = append(args, scopeArgs...)
			args = append(args, foldedQuery)
			rows, err = idx.db.Query(`
				SELECT DISTINCT b.scope || char(0) || b.page_id
				FROM search_blocks_fts f
				JOIN search_blocks b ON b.rowid = f.rowid
				WHERE search_blocks_fts MATCH ?
				  AND b.scope IN (`+marks+`)
				  AND instr(b.folded_text, ?) > 0
			`, args...)
		}
	}
	if rows == nil || err != nil {
		if includeFileNames {
			args := make([]any, 0, 2+len(scopeArgs))
			args = append(args, scopeArgs...)
			args = append(args, foldedQuery, foldedQuery)
			rows, err = idx.db.Query(`
				SELECT DISTINCT scope || char(0) || page_id
				FROM search_blocks
				WHERE scope IN (`+marks+`)
				  AND (instr(folded_text, ?) > 0 OR instr(file_name_folded, ?) > 0)
			`, args...)
		} else {
			args := make([]any, 0, 1+len(scopeArgs))
			args = append(args, scopeArgs...)
			args = append(args, foldedQuery)
			rows, err = idx.db.Query(`
				SELECT DISTINCT scope || char(0) || page_id
				FROM search_blocks
				WHERE scope IN (`+marks+`)
				  AND instr(folded_text, ?) > 0
			`, args...)
		}
		if err != nil {
			return out, err
		}
	}
	defer rows.Close()

	for rows.Next() {
		var key string
		if err := rows.Scan(&key); err != nil {
			return out, err
		}
		out[key] = struct{}{}
	}
	return out, rows.Err()
}

// FindBlockMatchedPageIDsInScope syncs scope and returns matching page IDs inside it.
func (idx *Index) FindBlockMatchedPageIDsInScope(scope, foldedQuery string, includeFileNames bool) (map[string]struct{}, error) {
	if err := idx.Sync([]string{scope}); err != nil {
		return nil, err
	}
	keys, err := idx.FindBlockMatchedPageKeys([]string{scope}, foldedQuery, includeFileNames)
	if err != nil {
		return nil, err
	}
	out := make(map[string]struct{}, len(keys))
	prefix := scope + "\x00"
	for k := range keys {
		if strings.HasPrefix(k, prefix) {
			out[k[len(prefix):]] = struct{}{}
		}
	}
	return out, nil
}

// FindPageIDsMentioning returns page IDs inside scope whose blocks mention refPageID (backlinks).
func (idx *Index) FindPageIDsMentioning(scope, refPageID string) (map[string]struct{}, error) {
	if err := idx.Sync([]string{scope}); err != nil {
		return nil, err
	}
	out := make(map[string]struct{})
	if refPageID == "" {
		return out, nil
	}
	rows, err := idx.db.Query(
		"SELECT DISTINCT page_id FROM search_refs WHERE scope=? AND source_kind='block' AND ref_page_id=?",
		scope, refPageID,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var pid string
		if err := rows.Scan(&pid); err != nil {
			return nil, err
		}
		out[pid] = struct{}{}
	}
	return out, rows.Err()
}

// FindTodoIDsWithMatchingLinkedTitle finds todos in scope linking to any page whose title contains foldedQuery.
func (idx *Index) FindTodoIDsWithMatchingLinkedTitle(scope, foldedQuery string) (map[string]struct{}, error) {
	out := make(map[string]struct{})
	if foldedQuery == "" {
		return out, nil
	}
	rows, err := idx.db.Query(`
		SELECT DISTINCT r.source_id
		FROM search_refs r
		JOIN search_pages p ON p.page_id = r.ref_page_id
		WHERE r.scope = ? AND r.source_kind = 'todo' AND instr(p.folded_title, ?) > 0
	`, scope, foldedQuery)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		out[id] = struct{}{}
	}
	return out, rows.Err()
}

// FindChatCandidates finds chat messages matching foldedQuery across scopes, newest first.
func (idx *Index) FindChatCandidates(scopes []string, foldedQuery string) ([]ChatCandidateRow, error) {
	if len(scopes) == 0 || foldedQuery == "" {
		return nil, nil
	}
	if err := idx.Sync(scopes); err != nil {
		return nil, err
	}
	marks, scopeArgs := placeholders(scopes)

	var rows *sql.Rows
	var err error
	if CanUseTrigram(foldedQuery) {
		phrase := FTSPhrase(foldedQuery)
		args := make([]any, 0, 2+len(scopeArgs))
		args = append(args, phrase)
		args = append(args, scopeArgs...)
		args = append(args, foldedQuery)
		rows, err = idx.db.Query(`
			SELECT c.message_id, c.scope, c.page_id, c.created_at
			FROM search_chat_fts f
			JOIN search_chat c ON c.rowid = f.rowid
			WHERE search_chat_fts MATCH ?
			  AND c.scope IN (`+marks+`)
			  AND instr(c.folded_text, ?) > 0
			ORDER BY c.created_at DESC
		`, args...)
	}
	if rows == nil || err != nil {
		args := make([]any, 0, 1+len(scopeArgs))
		args = append(args, scopeArgs...)
		args = append(args, foldedQuery)
		rows, err = idx.db.Query(`
			SELECT message_id, scope, page_id, created_at
			FROM search_chat
			WHERE scope IN (`+marks+`)
			  AND instr(folded_text, ?) > 0
			ORDER BY created_at DESC
		`, args...)
		if err != nil {
			return nil, err
		}
	}
	defer rows.Close()

	out := make([]ChatCandidateRow, 0)
	for rows.Next() {
		var r ChatCandidateRow
		if err := rows.Scan(&r.MessageID, &r.Scope, &r.PageID, &r.CreatedAt); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}
