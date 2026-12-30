package search

import (
	"database/sql"
	"encoding/json"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/core"
	"github.com/liu-zhengdong/heinote/backend/internal/db"
)

func lookupTitleQ(q querier, scope, pageID string, cache map[string]string) string {
	key := scope + "\x00" + pageID
	if cached, ok := cache[key]; ok {
		return cached
	}
	var title string
	if err := q.QueryRow("SELECT title FROM search_pages WHERE scope=? AND page_id=?", scope, pageID).Scan(&title); err == nil && title != "" {
		cache[key] = title
		return title
	}
	title = ""
	_ = q.QueryRow("SELECT title FROM search_pages WHERE page_id=? AND title != '' LIMIT 1", pageID).Scan(&title)
	cache[key] = title
	return title
}

func lookupUserNameQ(q querier, userID string, cache map[string]string) string {
	if cached, ok := cache[userID]; ok {
		return cached
	}
	var name string
	_ = q.QueryRow("SELECT display_name FROM users WHERE id=?", userID).Scan(&name)
	cache[userID] = name
	return name
}

func extractTitleFromRawPage(raw map[string]any) string {
	if tc, exists := raw["title_content"]; exists && tc != nil {
		return core.InlinePlainText(core.ContentOfRuns(tc))
	}
	if s, ok := raw["title"].(string); ok {
		return s
	}
	return ""
}

func tableFromRawBlock(value any) *core.SimpleTable {
	m, ok := value.(map[string]any)
	if !ok {
		return nil
	}
	rawRows, ok := m["rows"].(map[string]any)
	if !ok {
		return nil
	}
	converted := make(map[string]any, len(m))
	for k, v := range m {
		converted[k] = v
	}
	rowsOut := make(map[string]any, len(rawRows))
	for rid, rv := range rawRows {
		rm, ok := rv.(map[string]any)
		if !ok {
			continue
		}
		rowCopy := make(map[string]any, len(rm))
		for k, v := range rm {
			rowCopy[k] = v
		}
		cellsOut := make(map[string]any)
		if cm, ok := rm["cells"].(map[string]any); ok {
			for col, cell := range cm {
				cellsOut[col] = core.ContentOfRuns(cell)
			}
		}
		rowCopy["cells"] = cellsOut
		rowsOut[rid] = rowCopy
	}
	converted["rows"] = rowsOut
	t := core.NormalizeSimpleTable(converted)
	return &t
}

func collectMentionPageIDs(content core.InlineContent) []string {
	seen := make(map[string]struct{})
	var ids []string
	for _, run := range content {
		if run.Mention != nil && run.Mention.Kind == "page" && run.Mention.PageID != "" {
			if _, dup := seen[run.Mention.PageID]; !dup {
				seen[run.Mention.PageID] = struct{}{}
				ids = append(ids, run.Mention.PageID)
			}
		}
	}
	return ids
}

func tablePlainText(tbl *core.SimpleTable) string {
	if tbl == nil {
		return ""
	}
	grid := core.TableGridOf(tbl)
	matrix := core.TableCells(grid)
	var parts []string
	for _, row := range matrix {
		for _, cell := range row {
			if t := core.InlinePlainText(cell); t != "" {
				parts = append(parts, t)
			}
		}
	}
	return strings.Join(parts, " · ")
}

func boolToInt(v any) int {
	switch b := v.(type) {
	case bool:
		if b {
			return 1
		}
	case float64:
		if b != 0 {
			return 1
		}
	}
	return 0
}

func upsertPageRecordQ(q querier, scope, pageID, rawJSON string) (titleChanged bool, err error) {
	var raw map[string]any
	if err := json.Unmarshal([]byte(rawJSON), &raw); err != nil || raw == nil {
		return true, deletePageRecordQ(q, scope, pageID)
	}

	var prevTitle string
	hasPrev := q.QueryRow("SELECT title FROM search_pages WHERE scope=? AND page_id=?", scope, pageID).Scan(&prevTitle) == nil

	title := extractTitleFromRawPage(raw)
	foldedTitle := FoldSearch(title)
	kind, _ := raw["kind"].(string)
	if kind == "" {
		kind = "document"
	}
	var parentID any
	if s, ok := raw["parent_id"].(string); ok && s != "" {
		parentID = s
	}
	var shareSpaceID any
	if s, ok := raw["share_space_id"].(string); ok && s != "" {
		shareSpaceID = s
	}
	icon, _ := raw["icon"].(string)
	archived := boolToInt(raw["archived"])
	purging := boolToInt(raw["purging"])
	shelved := boolToInt(raw["shelved"])
	createdAt, _ := raw["created_at"].(string)
	updatedAt, _ := raw["updated_at"].(string)
	var completedAt any
	if s, ok := raw["completed_at"].(string); ok && s != "" {
		completedAt = s
	}

	tags := extractNonEmptyStrings(raw["tags"], false)
	tagsBytes, _ := core.MarshalJSONNoEscape(tags)
	foldedTags := ""
	if len(tags) > 0 {
		foldedTags = FoldSearch(strings.Join(tags, "\n"))
	}
	linkedIDs := extractNonEmptyStrings(raw["linked_page_ids"], true)
	linkedBytes, _ := core.MarshalJSONNoEscape(linkedIDs)

	_, err = q.Exec(`
		INSERT INTO search_pages(
			scope, page_id, kind, parent_id, share_space_id, icon,
			archived, purging, shelved, created_at, updated_at, completed_at,
			title, folded_title, tags_json, folded_tags, linked_page_ids_json
		) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
		ON CONFLICT(scope, page_id) DO UPDATE SET
			kind=excluded.kind,
			parent_id=excluded.parent_id,
			share_space_id=excluded.share_space_id,
			icon=excluded.icon,
			archived=excluded.archived,
			purging=excluded.purging,
			shelved=excluded.shelved,
			created_at=excluded.created_at,
			updated_at=excluded.updated_at,
			completed_at=excluded.completed_at,
			title=excluded.title,
			folded_title=excluded.folded_title,
			tags_json=excluded.tags_json,
			folded_tags=excluded.folded_tags,
			linked_page_ids_json=excluded.linked_page_ids_json
	`,
		scope, pageID, kind, parentID, shareSpaceID, icon,
		archived, purging, shelved, createdAt, updatedAt, completedAt,
		title, foldedTitle, string(tagsBytes), foldedTags, string(linkedBytes),
	)
	if err != nil {
		return false, err
	}

	if _, err := q.Exec("DELETE FROM search_refs WHERE scope=? AND source_kind='todo' AND source_id=?", scope, pageID); err != nil {
		return false, err
	}
	if kind == "todo" && len(linkedIDs) > 0 {
		for _, refID := range linkedIDs {
			if _, err := q.Exec(
				"INSERT OR IGNORE INTO search_refs(scope, source_kind, source_id, page_id, ref_page_id) VALUES(?,?,?,?,?)",
				scope, "todo", pageID, pageID, refID,
			); err != nil {
				return false, err
			}
		}
	}
	return hasPrev && prevTitle != title, nil
}

func extractNonEmptyStrings(raw any, dedup bool) []string {
	arr, ok := raw.([]any)
	if !ok {
		return []string{}
	}
	out := make([]string, 0, len(arr))
	var seen map[string]struct{}
	if dedup {
		seen = make(map[string]struct{}, len(arr))
	}
	for _, item := range arr {
		s, ok := item.(string)
		if !ok || s == "" {
			continue
		}
		if dedup {
			if _, dup := seen[s]; dup {
				continue
			}
			seen[s] = struct{}{}
		}
		out = append(out, s)
	}
	return out
}

func deletePageRecordQ(q querier, scope, pageID string) error {
	if _, err := q.Exec("DELETE FROM search_pages WHERE scope=? AND page_id=?", scope, pageID); err != nil {
		return err
	}
	_, err := q.Exec("DELETE FROM search_refs WHERE scope=? AND source_kind='todo' AND source_id=?", scope, pageID)
	return err
}

func upsertBlockRecordQ(q querier, scope, recordID, rawJSON string, titleCache map[string]string) error {
	parsedPageID, blockID, valid := core.ParseBlockRecordID(recordID)
	if !valid {
		return deleteBlockRecordQ(q, scope, recordID)
	}
	var raw map[string]any
	if err := json.Unmarshal([]byte(rawJSON), &raw); err != nil || raw == nil {
		return deleteBlockRecordQ(q, scope, recordID)
	}
	pageID := parsedPageID
	if p, ok := raw["page"].(string); ok && p != "" {
		pageID = p
	}
	kind, _ := raw["kind"].(string)
	if kind == "" {
		kind = "text"
	}
	readable := core.ReadableDescriber(func(refPageID string) string {
		return lookupTitleQ(q, scope, refPageID, titleCache)
	})

	var text string
	var mentionIDs []string
	if kind == "table" {
		text = tablePlainText(tableFromRawBlock(raw["table"]))
	} else {
		content := core.ContentOfRuns(raw["content"])
		mentionIDs = collectMentionPageIDs(content)
		text = core.InlineReadableText(content, readable)
	}

	fileNameFolded := ""
	if kind == "file" {
		if fm, ok := raw["file"].(map[string]any); ok {
			if name, ok := fm["name"].(string); ok && name != "" {
				fileNameFolded = FoldSearch(name)
			}
		}
	}
	foldedText := FoldSearch(text)

	var rowid int64
	err := q.QueryRow("SELECT rowid FROM search_blocks WHERE scope=? AND record_id=?", scope, recordID).Scan(&rowid)
	if err == nil {
		_, err = q.Exec(
			"UPDATE search_blocks SET page_id=?, block_id=?, folded_text=?, file_name_folded=? WHERE rowid=?",
			pageID, blockID, foldedText, fileNameFolded, rowid,
		)
	} else {
		_, err = q.Exec(
			"INSERT INTO search_blocks(scope, record_id, page_id, block_id, folded_text, file_name_folded) VALUES(?,?,?,?,?,?)",
			scope, recordID, pageID, blockID, foldedText, fileNameFolded,
		)
	}
	if err != nil {
		return err
	}

	if _, err := q.Exec("DELETE FROM search_refs WHERE scope=? AND source_kind='block' AND source_id=?", scope, recordID); err != nil {
		return err
	}
	for _, refID := range mentionIDs {
		if _, err := q.Exec(
			"INSERT OR IGNORE INTO search_refs(scope, source_kind, source_id, page_id, ref_page_id) VALUES(?,?,?,?,?)",
			scope, "block", recordID, pageID, refID,
		); err != nil {
			return err
		}
	}
	return nil
}

func deleteBlockRecordQ(q querier, scope, recordID string) error {
	if _, err := q.Exec("DELETE FROM search_blocks WHERE scope=? AND record_id=?", scope, recordID); err != nil {
		return err
	}
	_, err := q.Exec("DELETE FROM search_refs WHERE scope=? AND source_kind='block' AND source_id=?", scope, recordID)
	return err
}

type rawChatMsg struct {
	ID           string
	Scope        string
	PageID       string
	Body         string
	QuotePreview string
	CreatedAt    string
}

func upsertChatMessageQ(q querier, row rawChatMsg, titleCache, userCache map[string]string) error {
	refPageIDs := ExtractMentionedPageIDs(row.Body)
	plain := FormatChatPlainText(
		row.Body,
		func(pid string) string { return lookupTitleQ(q, row.Scope, pid, titleCache) },
		func(uid, fb string) string {
			if name := lookupUserNameQ(q, uid, userCache); name != "" {
				return name
			}
			if fb != "" {
				return fb
			}
			return "用户"
		},
	)
	combined := plain
	if row.QuotePreview != "" {
		combined = plain + "\n" + row.QuotePreview
	}
	foldedText := FoldSearch(combined)

	var rowid int64
	err := q.QueryRow("SELECT rowid FROM search_chat WHERE message_id=?", row.ID).Scan(&rowid)
	if err == nil {
		_, err = q.Exec(
			"UPDATE search_chat SET scope=?, page_id=?, created_at=?, folded_text=? WHERE rowid=?",
			row.Scope, row.PageID, row.CreatedAt, foldedText, rowid,
		)
	} else {
		_, err = q.Exec(
			"INSERT INTO search_chat(message_id, scope, page_id, created_at, folded_text) VALUES(?,?,?,?,?)",
			row.ID, row.Scope, row.PageID, row.CreatedAt, foldedText,
		)
	}
	if err != nil {
		return err
	}
	if _, err := q.Exec("DELETE FROM search_refs WHERE source_kind='chat' AND source_id=?", row.ID); err != nil {
		return err
	}
	for _, refID := range refPageIDs {
		if _, err := q.Exec(
			"INSERT OR IGNORE INTO search_refs(scope, source_kind, source_id, page_id, ref_page_id) VALUES(?,?,?,?,?)",
			row.Scope, "chat", row.ID, row.PageID, refID,
		); err != nil {
			return err
		}
	}
	return nil
}

func deleteChatMessageQ(q querier, messageID string) error {
	if _, err := q.Exec("DELETE FROM search_chat WHERE message_id=?", messageID); err != nil {
		return err
	}
	_, err := q.Exec("DELETE FROM search_refs WHERE source_kind='chat' AND source_id=?", messageID)
	return err
}

func refreshDependentsOfRenamedPagesQ(q querier, renamed map[string]struct{}) error {
	if len(renamed) == 0 {
		return nil
	}
	ids := make([]string, 0, len(renamed))
	for id := range renamed {
		ids = append(ids, id)
	}
	titleCache := make(map[string]string)
	userCache := make(map[string]string)

	type refRow struct{ scope, kind, id string }
	var refs []refRow
	if err := db.QueryInChunks(
		q,
		"SELECT DISTINCT scope, source_kind, source_id FROM search_refs WHERE ref_page_id IN (",
		")",
		nil,
		ids,
		nil,
		func(rows *sql.Rows) error {
			var r refRow
			if err := rows.Scan(&r.scope, &r.kind, &r.id); err != nil {
				return err
			}
			refs = append(refs, r)
			return nil
		},
	); err != nil {
		return err
	}
	if len(refs) == 0 {
		return nil
	}

	blockScopes := make([]string, 0)
	blockScopeSeen := make(map[string]bool)
	blockIDs := make([]string, 0)
	blockIDSeen := make(map[string]bool)
	chatIDs := make([]string, 0)
	chatIDSeen := make(map[string]bool)
	for _, ref := range refs {
		switch ref.kind {
		case "block":
			if !blockScopeSeen[ref.scope] {
				blockScopeSeen[ref.scope] = true
				blockScopes = append(blockScopes, ref.scope)
			}
			if !blockIDSeen[ref.id] {
				blockIDSeen[ref.id] = true
				blockIDs = append(blockIDs, ref.id)
			}
		case "chat":
			if !chatIDSeen[ref.id] {
				chatIDSeen[ref.id] = true
				chatIDs = append(chatIDs, ref.id)
			}
		}
	}

	blockVals := make(map[[2]string]string, len(blockIDs))
	if len(blockIDs) > 0 {
		scopeMarks, scopeArgs := db.InPlaceholders(blockScopes)
		if err := db.QueryInChunks(
			q,
			"SELECT scope, id, value FROM records WHERE scope IN ("+scopeMarks+") AND collection='blocks' AND id IN (",
			")",
			scopeArgs,
			blockIDs,
			nil,
			func(rows *sql.Rows) error {
				var sc, bid, val string
				if err := rows.Scan(&sc, &bid, &val); err != nil {
					return err
				}
				blockVals[[2]string{sc, bid}] = val
				return nil
			},
		); err != nil {
			return err
		}
	}

	chatMsgs := make(map[string]rawChatMsg, len(chatIDs))
	if len(chatIDs) > 0 {
		if err := db.QueryInChunks(
			q,
			"SELECT id, scope, page_id, body, quote_preview, created_at FROM page_messages WHERE id IN (",
			")",
			nil,
			chatIDs,
			nil,
			func(rows *sql.Rows) error {
				var msg rawChatMsg
				var quote sql.NullString
				if err := rows.Scan(&msg.ID, &msg.Scope, &msg.PageID, &msg.Body, &quote, &msg.CreatedAt); err != nil {
					return err
				}
				msg.QuotePreview = quote.String
				chatMsgs[msg.ID] = msg
				return nil
			},
		); err != nil {
			return err
		}
	}

	for _, ref := range refs {
		switch ref.kind {
		case "block":
			if val, ok := blockVals[[2]string{ref.scope, ref.id}]; ok {
				if err := upsertBlockRecordQ(q, ref.scope, ref.id, val, titleCache); err != nil {
					return err
				}
			} else if err := deleteBlockRecordQ(q, ref.scope, ref.id); err != nil {
				return err
			}
		case "chat":
			if msg, ok := chatMsgs[ref.id]; ok {
				if err := upsertChatMessageQ(q, msg, titleCache, userCache); err != nil {
					return err
				}
			} else if err := deleteChatMessageQ(q, ref.id); err != nil {
				return err
			}
		}
	}
	return nil
}

func readChatMsgQ(q querier, messageID string) (rawChatMsg, bool, error) {
	var msg rawChatMsg
	var quote sql.NullString
	err := q.QueryRow(
		"SELECT id, scope, page_id, body, quote_preview, created_at FROM page_messages WHERE id=?",
		messageID,
	).Scan(&msg.ID, &msg.Scope, &msg.PageID, &msg.Body, &quote, &msg.CreatedAt)
	if err == sql.ErrNoRows {
		return rawChatMsg{}, false, nil
	}
	if err != nil {
		return rawChatMsg{}, false, err
	}
	msg.QuotePreview = quote.String
	return msg, true, nil
}

func rebuildScopeCollectionQ(q querier, scope, collection string, titleCache map[string]string) error {
	if collection == "pages" {
		if _, err := q.Exec("DELETE FROM search_pages WHERE scope=?", scope); err != nil {
			return err
		}
		if _, err := q.Exec("DELETE FROM search_refs WHERE scope=? AND source_kind='todo'", scope); err != nil {
			return err
		}
		rows, err := q.Query("SELECT id, value FROM records WHERE scope=? AND collection='pages'", scope)
		if err != nil {
			return err
		}
		type item struct{ id, val string }
		var items []item
		for rows.Next() {
			var it item
			if err := rows.Scan(&it.id, &it.val); err != nil {
				rows.Close()
				return err
			}
			items = append(items, it)
		}
		rows.Close()
		for _, it := range items {
			if _, err := upsertPageRecordQ(q, scope, it.id, it.val); err != nil {
				return err
			}
		}
		return nil
	}
	if _, err := q.Exec("DELETE FROM search_blocks WHERE scope=?", scope); err != nil {
		return err
	}
	if _, err := q.Exec("DELETE FROM search_refs WHERE scope=? AND source_kind='block'", scope); err != nil {
		return err
	}
	rows, err := q.Query("SELECT id, value FROM records WHERE scope=? AND collection='blocks'", scope)
	if err != nil {
		return err
	}
	type item struct{ id, val string }
	var items []item
	for rows.Next() {
		var it item
		if err := rows.Scan(&it.id, &it.val); err != nil {
			rows.Close()
			return err
		}
		items = append(items, it)
	}
	rows.Close()
	for _, it := range items {
		if err := upsertBlockRecordQ(q, scope, it.id, it.val, titleCache); err != nil {
			return err
		}
	}
	return nil
}
