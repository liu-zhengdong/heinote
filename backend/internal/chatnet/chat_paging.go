package chatnet

import (
	"slices"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

type messageWindow struct {
	rows       []messageRow
	hasMore    bool
	nextBefore *string
}

type listMessagesOpts struct {
	limit      int
	before     string
	after      string
	around     string
	q          string
	pinnedOnly bool
}

func queryAroundWindowQ(q store.Querier, scope, pageID, aroundID string, limit int) (messageWindow, error) {
	anchors, err := queryMessageRowsQ(q, "SELECT "+msgSelectCols+" FROM page_messages WHERE scope=? AND page_id=? AND id=?", scope, pageID, aroundID)
	if err != nil {
		return messageWindow{}, err
	}
	if len(anchors) == 0 {
		return messageWindow{}, httpx.Fail(404, "目标聊天消息不存在。", "not_found")
	}
	anchor := anchors[0]
	half := max(1, (limit-1)/2)
	beforeFetched, err := queryMessageRowsQ(q, `
		SELECT `+msgSelectCols+` FROM page_messages
		WHERE scope=? AND page_id=? AND (created_at < ? OR (created_at = ? AND id < ?))
		ORDER BY created_at DESC, id DESC LIMIT ?`,
		scope, pageID, anchor.createdAt, anchor.createdAt, anchor.id, half+1)
	if err != nil {
		return messageWindow{}, err
	}
	hasMore := len(beforeFetched) > half
	beforeRows := beforeFetched
	if hasMore {
		beforeRows = beforeFetched[:half]
	}
	slices.Reverse(beforeRows)
	afterLimit := max(0, limit-1-len(beforeRows))
	afterRows, err := queryMessageRowsQ(q, `
		SELECT `+msgSelectCols+` FROM page_messages
		WHERE scope=? AND page_id=? AND (created_at > ? OR (created_at = ? AND id > ?))
		ORDER BY created_at ASC, id ASC LIMIT ?`,
		scope, pageID, anchor.createdAt, anchor.createdAt, anchor.id, afterLimit)
	if err != nil {
		return messageWindow{}, err
	}
	rows := make([]messageRow, 0, len(beforeRows)+1+len(afterRows))
	rows = append(rows, beforeRows...)
	rows = append(rows, anchor)
	rows = append(rows, afterRows...)
	var nextBefore *string
	if hasMore && len(rows) > 0 {
		s := rows[0].id
		nextBefore = &s
	}
	return messageWindow{rows: rows, hasMore: hasMore, nextBefore: nextBefore}, nil
}

func queryBeforeWindowQ(q store.Querier, scope, pageID, beforeID string, limit int) (messageWindow, error) {
	var createdAt, id string
	if q.QueryRow("SELECT created_at, id FROM page_messages WHERE scope=? AND page_id=? AND id=?", scope, pageID, beforeID).Scan(&createdAt, &id) != nil {
		return messageWindow{}, nil
	}
	fetched, err := queryMessageRowsQ(q, `
		SELECT `+msgSelectCols+` FROM page_messages
		WHERE scope=? AND page_id=? AND (created_at < ? OR (created_at = ? AND id < ?))
		ORDER BY created_at DESC, id DESC LIMIT ?`,
		scope, pageID, createdAt, createdAt, id, limit+1)
	if err != nil {
		return messageWindow{}, err
	}
	hasMore := len(fetched) > limit
	if hasMore {
		fetched = fetched[:limit]
	}
	slices.Reverse(fetched)
	var nextBefore *string
	if hasMore && len(fetched) > 0 {
		s := fetched[0].id
		nextBefore = &s
	}
	return messageWindow{rows: fetched, hasMore: hasMore, nextBefore: nextBefore}, nil
}

func queryLatestWindowQ(q store.Querier, scope, pageID string, limit int) (messageWindow, error) {
	fetched, err := queryMessageRowsQ(q,
		"SELECT "+msgSelectCols+" FROM page_messages WHERE scope=? AND page_id=? ORDER BY created_at DESC, id DESC LIMIT ?",
		scope, pageID, limit+1)
	if err != nil {
		return messageWindow{}, err
	}
	hasMore := len(fetched) > limit
	if hasMore {
		fetched = fetched[:limit]
	}
	slices.Reverse(fetched)
	var nextBefore *string
	if hasMore && len(fetched) > 0 {
		s := fetched[0].id
		nextBefore = &s
	}
	return messageWindow{rows: fetched, hasMore: hasMore, nextBefore: nextBefore}, nil
}

func queryWorkspaceWindowQ(st *store.Store, q store.Querier, scope, pageID string, opts listMessagesOpts) (messageWindow, error) {
	if opts.pinnedOnly {
		rows, err := queryMessageRowsQ(q,
			"SELECT "+msgSelectCols+" FROM page_messages WHERE scope=? AND page_id=? AND pinned=1 ORDER BY pinned_at DESC, created_at DESC LIMIT ?",
			scope, pageID, opts.limit)
		return messageWindow{rows: rows}, err
	}
	if opts.around != "" {
		return queryAroundWindowQ(q, scope, pageID, opts.around, opts.limit)
	}
	if opts.q != "" {
		allRows, err := queryMessageRowsQ(q,
			"SELECT "+msgSelectCols+" FROM page_messages WHERE scope=? AND page_id=? ORDER BY created_at DESC, id DESC",
			scope, pageID)
		if err != nil {
			return messageWindow{}, err
		}
		userCache := map[string]*store.User{}
		getUser := func(uid string) *store.User {
			if u, ok := userCache[uid]; ok {
				return u
			}
			u := lookupUserQ(q, uid)
			userCache[uid] = u
			return u
		}
		var matched []messageRow
		for _, row := range allRows {
			plain := FormatChatPlainText(
				row.body,
				func(pid string) string {
					r, _ := st.RecordQ(q, scope, "pages", pid)
					return extractTitleFromRawPage(r)
				},
				func(uid, fb string) string {
					if u := getUser(uid); u != nil && u.DisplayName != "" {
						return u.DisplayName
					}
					return nonEmptyOr(fb, "用户")
				},
				nil,
			)
			if strings.Contains(foldSearch(plain), opts.q) ||
				strings.Contains(foldSearch(row.quotePreview.String), opts.q) ||
				strings.Contains(foldSearch(resolveAuthorNameQ(getUser, row)), opts.q) {
				matched = append(matched, row)
			}
		}
		hasMore := len(matched) > opts.limit
		if hasMore {
			matched = matched[:opts.limit]
		}
		slices.Reverse(matched)
		var nextBefore *string
		if hasMore && len(matched) > 0 {
			s := matched[0].id
			nextBefore = &s
		}
		return messageWindow{rows: matched, hasMore: hasMore, nextBefore: nextBefore}, nil
	}
	if opts.before != "" {
		return queryBeforeWindowQ(q, scope, pageID, opts.before, opts.limit)
	}
	if opts.after != "" {
		var createdAt, id string
		if q.QueryRow("SELECT created_at, id FROM page_messages WHERE scope=? AND page_id=? AND id=?", scope, pageID, opts.after).Scan(&createdAt, &id) != nil {
			return messageWindow{}, nil
		}
		rows, err := queryMessageRowsQ(q, `
			SELECT `+msgSelectCols+` FROM page_messages
			WHERE scope=? AND page_id=? AND (created_at > ? OR (created_at = ? AND id > ?))
			ORDER BY created_at ASC, id ASC LIMIT ?`,
			scope, pageID, createdAt, createdAt, id, opts.limit)
		return messageWindow{rows: rows}, err
	}
	return queryLatestWindowQ(q, scope, pageID, opts.limit)
}
