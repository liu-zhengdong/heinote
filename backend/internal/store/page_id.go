package store

import (
	"database/sql"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/db"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
)

// ShortPageIDMinPrefix is the minimum prefix length allowed for Git-style
// legacy page ID prefix resolution (e.g. first 8 chars of a 36-char UUID).
const ShortPageIDMinPrefix = 8

// NewUniquePageIDQ generates an 8-character lowercase Base36 page ID and checks
// a batch of candidates against scope in a single primary-key query.
func (s *Store) NewUniquePageIDQ(q querier, scope string) string {
	const batch = 8
	candidates := make([]string, batch)
	for i := range candidates {
		candidates[i] = httpx.NewPageID()
	}
	if scope == "" || q == nil {
		return candidates[0]
	}
	taken := make(map[string]bool, batch)
	args := make([]any, 0, batch+1)
	args = append(args, scope)
	for _, id := range candidates {
		args = append(args, id)
	}
	rows, err := q.Query(
		"SELECT id FROM records WHERE scope=? AND collection='pages' AND id IN (?,?,?,?,?,?,?,?)",
		args...,
	)
	if err == nil {
		for rows.Next() {
			var id string
			if rows.Scan(&id) == nil {
				taken[id] = true
			}
		}
		rows.Close()
	}
	for _, id := range candidates {
		if !taken[id] {
			return id
		}
	}
	return httpx.NewPageID()
}

type visiblePageScope struct {
	storage string
	ext     string
	spaceID string
}

func (s *Store) visiblePageScopesQ(q querier, actor Actor) []visiblePageScope {
	scopes := make([]visiblePageScope, 0, 4)
	if s.ScopeAllowed(actor, "personal") {
		scopes = append(scopes, visiblePageScope{
			storage: "user:" + actor.User.ID,
			ext:     "personal",
			spaceID: "personal",
		})
	}
	rows, err := q.Query("SELECT space_id FROM members WHERE user_id=?", actor.User.ID)
	if err != nil {
		return scopes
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
		nav := "personal"
		if s.KnowledgeBaseQ(q, sid) != nil {
			nav = sid
		}
		scopes = append(scopes, visiblePageScope{storage: sid, ext: sid, spaceID: nav})
	}
	return scopes
}

func isValidShortPrefix(raw string) bool {
	if len(raw) < ShortPageIDMinPrefix || len(raw) > 256 {
		return false
	}
	for i := 0; i < len(raw); i++ {
		c := raw[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '-' || c == '_') {
			return false
		}
	}
	return true
}

func prefixUpperBound(prefix string) (string, bool) {
	b := []byte(prefix)
	for i := len(b) - 1; i >= 0; i-- {
		if b[i] < 0xff {
			b[i]++
			return string(b[:i+1]), true
		}
	}
	return "", false
}

// ResolvePageIDQ locates a page across visible scopes by exact ID first, then
// falls back to unique prefix matching when rawID has at least 8 valid ID chars.
// Returns ("", "", "", nil) when not found, or HTTP 409 when multiple pages match.
func (s *Store) ResolvePageIDQ(q querier, actor Actor, rawID string) (resolvedID, scope, spaceID string, err error) {
	if rawID == "" {
		return "", "", "", nil
	}
	scopes := s.visiblePageScopesQ(q, actor)
	if len(scopes) == 0 {
		return "", "", "", nil
	}
	for _, sc := range scopes {
		if rec, _ := s.recordQ(q, sc.storage, "pages", rawID); rec != nil {
			if _, purging := s.pageTrashStateQ(q, sc.storage, rawID); !purging {
				return rawID, sc.ext, sc.spaceID, nil
			}
		}
	}
	if !isValidShortPrefix(rawID) {
		return "", "", "", nil
	}

	lower := strings.ToLower(rawID)
	lowerUpper, ok := prefixUpperBound(lower)
	if !ok {
		return "", "", "", nil
	}
	suffixSQL := ") AND collection='pages' AND id >= ? AND id < ?"
	suffixArgs := []any{lower, lowerUpper}
	if rawID != lower {
		if rawUpper, ok := prefixUpperBound(rawID); ok {
			suffixSQL = ") AND collection='pages' AND ((id >= ? AND id < ?) OR (id >= ? AND id < ?))"
			suffixArgs = []any{lower, lowerUpper, rawID, rawUpper}
		}
	}

	scopeOrder := make([]string, len(scopes))
	scopeInfo := make(map[string]visiblePageScope, len(scopes))
	scopeRank := make(map[string]int, len(scopes))
	for i, sc := range scopes {
		scopeOrder[i] = sc.storage
		scopeInfo[sc.storage] = sc
		scopeRank[sc.storage] = i
	}

	type candidate struct {
		scope string
		id    string
	}
	var hits []candidate
	_ = db.QueryInChunks(
		q,
		"SELECT scope, id FROM records WHERE scope IN (",
		suffixSQL,
		nil,
		scopeOrder,
		suffixArgs,
		func(rows *sql.Rows) error {
			var sc, id string
			if rows.Scan(&sc, &id) == nil {
				hits = append(hits, candidate{scope: sc, id: id})
			}
			return nil
		},
	)

	var matchedID string
	bestRank := len(scopes) + 1
	var matchedScope visiblePageScope
	for _, h := range hits {
		if _, purging := s.pageTrashStateQ(q, h.scope, h.id); purging {
			continue
		}
		if matchedID != "" && matchedID != h.id {
			return "", "", "", httpx.Fail(409, "短页面 ID 匹配到多个页面，请提供更长前缀或完整 ID。", "ambiguous_page_id")
		}
		rank := scopeRank[h.scope]
		if matchedID == "" || rank < bestRank {
			matchedID = h.id
			bestRank = rank
			matchedScope = scopeInfo[h.scope]
		}
	}
	if matchedID != "" {
		return matchedID, matchedScope.ext, matchedScope.spaceID, nil
	}
	return "", "", "", nil
}

// ResolvePageID is the lock-acquiring variant of ResolvePageIDQ.
func (s *Store) ResolvePageID(actor Actor, rawID string) (resolvedID, scope, spaceID string, err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.ResolvePageIDQ(s.DB, actor, rawID)
}
