package search

import (
	"database/sql"
	"strings"
	"sync"
)

const searchIndexSchemaVersion = "1"

// querier is satisfied by both *sql.DB and *sql.Tx.
type querier interface {
	Exec(query string, args ...any) (sql.Result, error)
	Query(query string, args ...any) (*sql.Rows, error)
	QueryRow(query string, args ...any) *sql.Row
}

// IndexedPageRow mirrors server/search-index.ts IndexedPageRow.
type IndexedPageRow struct {
	Scope             string
	PageID            string
	Kind              string
	ParentID          *string
	ShareSpaceID      *string
	Icon              string
	Archived          bool
	Purging           bool
	Shelved           bool
	CreatedAt         string
	UpdatedAt         string
	CompletedAt       *string
	Title             string
	FoldedTitle       string
	TagsJSON          string
	FoldedTags        string
	LinkedPageIDsJSON string
}

// ChatCandidateRow mirrors server/search-index.ts ChatCandidateRow.
type ChatCandidateRow struct {
	MessageID string
	Scope     string
	PageID    string
	CreatedAt string
}

// BlockMatches separates block text hits and attachment filename hits (keyed by "scope\x00pageID").
type BlockMatches struct {
	TextKeys map[string]struct{}
	FileKeys map[string]struct{}
}

// Index owns incremental SQLite FTS5 trigram indexing and queries.
// Mirrors server/search-index.ts SearchIndex.
type Index struct {
	mu          sync.Mutex
	db          *sql.DB
	schemaReady bool
}

// NewIndex creates a derived SearchIndex bound to an initialized HeiNote SQLite *sql.DB.
func NewIndex(db *sql.DB) *Index {
	return &Index{db: db}
}

func (idx *Index) withTx(fn func(tx *sql.Tx) error) error {
	tx, err := idx.db.Begin()
	if err != nil {
		return err
	}
	if err := fn(tx); err != nil {
		_ = tx.Rollback()
		return err
	}
	return tx.Commit()
}

// RebuildAll performs a full rebuild of all search tables from records and page_messages.
func (idx *Index) RebuildAll() error {
	idx.mu.Lock()
	defer idx.mu.Unlock()
	return idx.rebuildAllLocked()
}

func (idx *Index) rebuildAllLocked() error {
	return idx.withTx(func(tx *sql.Tx) error {
		if _, err := tx.Exec(`
			DELETE FROM search_cursors;
			DELETE FROM search_refs;
			DELETE FROM search_pages;
			DELETE FROM search_blocks;
			DELETE FROM search_chat;
			DELETE FROM search_chat_queue;
		`); err != nil {
			return err
		}

		touchedScopes := make(map[string]struct{})
		type recItem struct{ scope, id, val string }
		readCollection := func(collection string) ([]recItem, error) {
			rows, err := tx.Query("SELECT scope, id, value FROM records WHERE collection=?", collection)
			if err != nil {
				return nil, err
			}
			defer rows.Close()
			var out []recItem
			for rows.Next() {
				var it recItem
				if err := rows.Scan(&it.scope, &it.id, &it.val); err != nil {
					return nil, err
				}
				out = append(out, it)
			}
			return out, rows.Err()
		}

		pageItems, err := readCollection("pages")
		if err != nil {
			return err
		}
		for _, it := range pageItems {
			touchedScopes[it.scope] = struct{}{}
			if _, err := upsertPageRecordQ(tx, it.scope, it.id, it.val); err != nil {
				return err
			}
		}

		titleCache := make(map[string]string)
		blockItems, err := readCollection("blocks")
		if err != nil {
			return err
		}
		for _, it := range blockItems {
			touchedScopes[it.scope] = struct{}{}
			if err := upsertBlockRecordQ(tx, it.scope, it.id, it.val, titleCache); err != nil {
				return err
			}
		}

		userCache := make(map[string]string)
		chatRows, err := tx.Query("SELECT id, scope, page_id, body, quote_preview, created_at FROM page_messages")
		if err != nil {
			return err
		}
		var chats []rawChatMsg
		for chatRows.Next() {
			var msg rawChatMsg
			var quote sql.NullString
			if err := chatRows.Scan(&msg.ID, &msg.Scope, &msg.PageID, &msg.Body, &quote, &msg.CreatedAt); err != nil {
				chatRows.Close()
				return err
			}
			msg.QuotePreview = quote.String
			chats = append(chats, msg)
		}
		chatRows.Close()
		for _, msg := range chats {
			if err := upsertChatMessageQ(tx, msg, titleCache, userCache); err != nil {
				return err
			}
		}

		seqMap := make(map[string]int64)
		seqRows, err := tx.Query("SELECT scope, collection, seq FROM record_seq WHERE collection IN ('pages', 'blocks')")
		if err != nil {
			return err
		}
		for seqRows.Next() {
			var scope, col string
			var seq int64
			if err := seqRows.Scan(&scope, &col, &seq); err != nil {
				seqRows.Close()
				return err
			}
			touchedScopes[scope] = struct{}{}
			seqMap[scope+"\x00"+col] = seq
		}
		seqRows.Close()

		for scope := range touchedScopes {
			for _, col := range []string{"pages", "blocks"} {
				if _, err := tx.Exec(
					"INSERT INTO search_cursors(scope, collection, seq) VALUES(?,?,?) ON CONFLICT(scope, collection) DO UPDATE SET seq=excluded.seq",
					scope, col, seqMap[scope+"\x00"+col],
				); err != nil {
					return err
				}
			}
		}

		if _, err := tx.Exec(
			"INSERT INTO search_meta(key, value) VALUES('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
			searchIndexSchemaVersion,
		); err != nil {
			return err
		}
		idx.schemaReady = true
		return nil
	})
}

func (idx *Index) ensureInitializedLocked() error {
	if idx.schemaReady {
		// Verify schema_version wasn't wiped out-of-band (e.g. cold rebuild test).
		var v string
		if err := idx.db.QueryRow("SELECT value FROM search_meta WHERE key='schema_version'").Scan(&v); err == nil && v == searchIndexSchemaVersion {
			return nil
		}
		idx.schemaReady = false
	}
	var v string
	if err := idx.db.QueryRow("SELECT value FROM search_meta WHERE key='schema_version'").Scan(&v); err == nil && v == searchIndexSchemaVersion {
		idx.schemaReady = true
		return nil
	}
	return idx.rebuildAllLocked()
}

type syncWork struct {
	scope      string
	collection string
	rebuild    bool
	after      int64
	targetSeq  int64
}

// Sync incrementally catches up pages+blocks for scopes, plus pages for extraPageScopes, and queued chat mutations.
func (idx *Index) Sync(scopes []string, extraPageScopes ...string) error {
	idx.mu.Lock()
	defer idx.mu.Unlock()
	if err := idx.ensureInitializedLocked(); err != nil {
		return err
	}
	blockScopes := uniqueNonEmpty(scopes)
	pageScopes := uniqueNonEmpty(append(append([]string(nil), blockScopes...), extraPageScopes...))
	if len(pageScopes) == 0 {
		return idx.syncChatQueueLocked()
	}

	pageWork, blockWork, hasChatWork, err := idx.planSyncLocked(pageScopes, blockScopes)
	if err != nil {
		return err
	}
	if len(pageWork) == 0 && len(blockWork) == 0 && !hasChatWork {
		return nil
	}
	return idx.applySyncWorkLocked(pageWork, blockWork, hasChatWork)
}

func (idx *Index) planSyncLocked(pageScopes, blockScopes []string) (pageWork, blockWork []syncWork, hasChatWork bool, err error) {
	marks, args := placeholders(pageScopes)
	type seqInfo struct{ seq, prunedBefore int64 }
	seqByKey := make(map[string]seqInfo)
	rows, err := idx.db.Query(
		"SELECT scope, collection, seq, pruned_before FROM record_seq WHERE collection IN ('pages', 'blocks') AND scope IN ("+marks+")",
		args...,
	)
	if err != nil {
		return nil, nil, false, err
	}
	for rows.Next() {
		var scope, col string
		var seq, pruned int64
		if err := rows.Scan(&scope, &col, &seq, &pruned); err != nil {
			rows.Close()
			return nil, nil, false, err
		}
		seqByKey[scope+"\x00"+col] = seqInfo{seq: seq, prunedBefore: pruned}
	}
	rows.Close()

	cursorByKey := make(map[string]int64)
	cRows, err := idx.db.Query(
		"SELECT scope, collection, seq FROM search_cursors WHERE collection IN ('pages', 'blocks') AND scope IN ("+marks+")",
		args...,
	)
	if err != nil {
		return nil, nil, false, err
	}
	for cRows.Next() {
		var scope, col string
		var seq int64
		if err := cRows.Scan(&scope, &col, &seq); err != nil {
			cRows.Close()
			return nil, nil, false, err
		}
		cursorByKey[scope+"\x00"+col] = seq
	}
	cRows.Close()

	blockSet := make(map[string]struct{}, len(blockScopes))
	for _, s := range blockScopes {
		blockSet[s] = struct{}{}
	}
	for _, scope := range pageScopes {
		cols := []string{"pages"}
		if _, ok := blockSet[scope]; ok {
			cols = []string{"pages", "blocks"}
		}
		for _, col := range cols {
			key := scope + "\x00" + col
			info := seqByKey[key]
			cursor, hasCursor := cursorByKey[key]
			var work *syncWork
			if !hasCursor || cursor < info.prunedBefore {
				work = &syncWork{scope: scope, collection: col, rebuild: true, targetSeq: info.seq}
			} else if info.seq > cursor {
				work = &syncWork{scope: scope, collection: col, rebuild: false, after: cursor, targetSeq: info.seq}
			}
			if work != nil {
				if col == "pages" {
					pageWork = append(pageWork, *work)
				} else {
					blockWork = append(blockWork, *work)
				}
			}
		}
	}

	var dummy int
	hasChatWork = idx.db.QueryRow("SELECT 1 FROM search_chat_queue LIMIT 1").Scan(&dummy) == nil
	return pageWork, blockWork, hasChatWork, nil
}

func (idx *Index) applySyncWorkLocked(pageWork, blockWork []syncWork, hasChatWork bool) error {
	return idx.withTx(func(tx *sql.Tx) error {
		renamed := make(map[string]struct{})
		titleCache := make(map[string]string)

		for _, work := range pageWork {
			if work.rebuild {
				if err := rebuildScopeCollectionQ(tx, work.scope, "pages", titleCache); err != nil {
					return err
				}
			} else {
				if err := applyDeltaPagesQ(tx, work.scope, work.after, renamed); err != nil {
					return err
				}
			}
			if _, err := tx.Exec(
				"INSERT INTO search_cursors(scope, collection, seq) VALUES(?,?,?) ON CONFLICT(scope, collection) DO UPDATE SET seq=excluded.seq",
				work.scope, "pages", work.targetSeq,
			); err != nil {
				return err
			}
		}

		for _, work := range blockWork {
			if work.rebuild {
				if err := rebuildScopeCollectionQ(tx, work.scope, "blocks", titleCache); err != nil {
					return err
				}
			} else {
				if err := applyDeltaBlocksQ(tx, work.scope, work.after, titleCache); err != nil {
					return err
				}
			}
			if _, err := tx.Exec(
				"INSERT INTO search_cursors(scope, collection, seq) VALUES(?,?,?) ON CONFLICT(scope, collection) DO UPDATE SET seq=excluded.seq",
				work.scope, "blocks", work.targetSeq,
			); err != nil {
				return err
			}
		}

		if hasChatWork {
			if err := applyChatQueueQ(tx, titleCache); err != nil {
				return err
			}
		}
		if len(renamed) > 0 {
			if err := refreshDependentsOfRenamedPagesQ(tx, renamed); err != nil {
				return err
			}
		}
		return nil
	})
}

func applyDeltaPagesQ(tx *sql.Tx, scope string, after int64, renamed map[string]struct{}) error {
	rows, err := tx.Query(`
		SELECT c.id, c.deleted, r.value
		FROM record_changes c
		LEFT JOIN records r ON r.scope=c.scope AND r.collection=c.collection AND r.id=c.id
		WHERE c.scope=? AND c.collection='pages' AND c.seq > ?
		ORDER BY c.seq ASC
	`, scope, after)
	if err != nil {
		return err
	}
	type chg struct {
		id      string
		deleted int
		val     sql.NullString
	}
	var changes []chg
	for rows.Next() {
		var c chg
		if err := rows.Scan(&c.id, &c.deleted, &c.val); err != nil {
			rows.Close()
			return err
		}
		changes = append(changes, c)
	}
	rows.Close()
	for _, c := range changes {
		if c.deleted != 0 || !c.val.Valid {
			if err := deletePageRecordQ(tx, scope, c.id); err != nil {
				return err
			}
			renamed[c.id] = struct{}{}
		} else {
			changed, err := upsertPageRecordQ(tx, scope, c.id, c.val.String)
			if err != nil {
				return err
			}
			if changed {
				renamed[c.id] = struct{}{}
			}
		}
	}
	return nil
}

func applyDeltaBlocksQ(tx *sql.Tx, scope string, after int64, titleCache map[string]string) error {
	rows, err := tx.Query(`
		SELECT c.id, c.deleted, r.value
		FROM record_changes c
		LEFT JOIN records r ON r.scope=c.scope AND r.collection=c.collection AND r.id=c.id
		WHERE c.scope=? AND c.collection='blocks' AND c.seq > ?
		ORDER BY c.seq ASC
	`, scope, after)
	if err != nil {
		return err
	}
	type chg struct {
		id      string
		deleted int
		val     sql.NullString
	}
	var changes []chg
	for rows.Next() {
		var c chg
		if err := rows.Scan(&c.id, &c.deleted, &c.val); err != nil {
			rows.Close()
			return err
		}
		changes = append(changes, c)
	}
	rows.Close()
	for _, c := range changes {
		if c.deleted != 0 || !c.val.Valid {
			if err := deleteBlockRecordQ(tx, scope, c.id); err != nil {
				return err
			}
		} else if err := upsertBlockRecordQ(tx, scope, c.id, c.val.String, titleCache); err != nil {
			return err
		}
	}
	return nil
}

// SyncChatQueue flushes queued page_messages mutations into search_chat.
func (idx *Index) SyncChatQueue() error {
	idx.mu.Lock()
	defer idx.mu.Unlock()
	if err := idx.ensureInitializedLocked(); err != nil {
		return err
	}
	return idx.syncChatQueueLocked()
}

func (idx *Index) syncChatQueueLocked() error {
	var dummy int
	if err := idx.db.QueryRow("SELECT 1 FROM search_chat_queue LIMIT 1").Scan(&dummy); err != nil {
		return nil
	}
	return idx.withTx(func(tx *sql.Tx) error {
		return applyChatQueueQ(tx, make(map[string]string))
	})
}

func applyChatQueueQ(tx *sql.Tx, titleCache map[string]string) error {
	rows, err := tx.Query("SELECT message_id, deleted FROM search_chat_queue")
	if err != nil {
		return err
	}
	type qItem struct {
		id      string
		deleted int
	}
	var queued []qItem
	for rows.Next() {
		var it qItem
		if err := rows.Scan(&it.id, &it.deleted); err != nil {
			rows.Close()
			return err
		}
		queued = append(queued, it)
	}
	rows.Close()
	if len(queued) == 0 {
		return nil
	}
	userCache := make(map[string]string)
	for _, it := range queued {
		if it.deleted != 0 {
			if err := deleteChatMessageQ(tx, it.id); err != nil {
				return err
			}
			continue
		}
		msg, ok, err := readChatMsgQ(tx, it.id)
		if err != nil {
			return err
		}
		if ok {
			if err := upsertChatMessageQ(tx, msg, titleCache, userCache); err != nil {
				return err
			}
		} else if err := deleteChatMessageQ(tx, it.id); err != nil {
			return err
		}
	}
	_, err = tx.Exec("DELETE FROM search_chat_queue")
	return err
}

func uniqueNonEmpty(items []string) []string {
	seen := make(map[string]struct{}, len(items))
	out := make([]string, 0, len(items))
	for _, s := range items {
		if s == "" {
			continue
		}
		if _, dup := seen[s]; dup {
			continue
		}
		seen[s] = struct{}{}
		out = append(out, s)
	}
	return out
}

func placeholders(items []string) (string, []any) {
	marks := make([]string, len(items))
	args := make([]any, len(items))
	for i, v := range items {
		marks[i] = "?"
		args[i] = v
	}
	return strings.Join(marks, ","), args
}
