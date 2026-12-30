package search

import (
	"database/sql"
	"encoding/json"
	"sort"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/core"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
)

// KBInfo holds minimal knowledge-base flags needed by search ranking and archiving.
type KBInfo struct {
	Archived bool
}

// ScopeContext describes an actor's visible scopes and space metadata.
type ScopeContext struct {
	UserID           string
	PersonalScope    string
	AllVisibleScopes []string
	SpaceNames       map[string]string
	KnowledgeBases   map[string]KBInfo
	WantedScope      string // empty means search all visible scopes
}

// Options configures SearchPages (mirrors server/agent-search.ts SearchPagesOptions).
type Options struct {
	Query           string
	IncludeArchived string // "", "false", "0", "true", "1", "only"
	Limit           int
	Offset          int
}

// SearchResult matches the JSON payload returned by GET /api/v1/search.
type SearchResult struct {
	Hits          []map[string]any `json:"hits"`
	Total         int              `json:"total"`
	ArchivedTotal int              `json:"archivedTotal"`
	HasMore       bool             `json:"hasMore"`
	NextOffset    *int             `json:"nextOffset"`
}

// ChatSearchMatch mirrors server/page-chat-types.ts ChatSearchMatch.
type ChatSearchMatch struct {
	PageID     string
	Scope      string
	MessageID  string
	AuthorName string
	Excerpt    string
	CreatedAt  string
}

// LoadScopeContext loads an actor's visible spaces and knowledge bases directly from SQLite.
// Pass scopeAllowed == nil when the actor has unrestricted access to all personal + joined spaces.
func LoadScopeContext(db *sql.DB, userID string, scopeAllowed func(scope string) bool, wantedSpace string) (ScopeContext, error) {
	allowed := func(s string) bool {
		return scopeAllowed == nil || scopeAllowed(s)
	}
	personalScope := "user:" + userID
	ctx := ScopeContext{
		UserID:         userID,
		PersonalScope:  personalScope,
		SpaceNames:     make(map[string]string),
		KnowledgeBases: make(map[string]KBInfo),
	}
	if allowed("personal") {
		ctx.AllVisibleScopes = append(ctx.AllVisibleScopes, personalScope)
	}

	rows, err := db.Query(
		"SELECT s.id, s.name FROM spaces s JOIN members m ON s.id=m.space_id WHERE m.user_id=?",
		userID,
	)
	if err != nil {
		return ctx, err
	}
	for rows.Next() {
		var sid, name string
		if err := rows.Scan(&sid, &name); err != nil {
			rows.Close()
			return ctx, err
		}
		ctx.SpaceNames[sid] = name
		if allowed(sid) {
			ctx.AllVisibleScopes = append(ctx.AllVisibleScopes, sid)
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return ctx, err
	}

	kbRows, err := db.Query("SELECT space_id, archived FROM knowledge_bases")
	if err == nil {
		for kbRows.Next() {
			var sid string
			var arch int
			if kbRows.Scan(&sid, &arch) == nil {
				ctx.KnowledgeBases[sid] = KBInfo{Archived: arch != 0}
			}
		}
		kbRows.Close()
	}

	if wantedSpace != "" {
		if wantedSpace == "personal" {
			ctx.WantedScope = personalScope
		} else {
			ctx.WantedScope = wantedSpace
		}
	}
	return ctx, nil
}

// SearchWorkspaceChatMessages mirrors server/page-chat-queries.ts searchWorkspaceChatMessages.
func SearchWorkspaceChatMessages(db *sql.DB, idx *Index, scopes []string, query string) ([]ChatSearchMatch, error) {
	q := FoldSearch(strings.TrimSpace(query))
	if q == "" || len(scopes) == 0 {
		return nil, nil
	}
	candidates, err := idx.FindChatCandidates(scopes, q)
	if err != nil || len(candidates) == 0 {
		return nil, err
	}

	type msgRow struct {
		id, scope, pageID, authorUserID string
		authorTokenID                   sql.NullString
		authorName, body                string
		quotePreview                    sql.NullString
		createdAt                       string
	}
	rowsByID := make(map[string]msgRow, len(candidates))
	ids := make([]string, len(candidates))
	for i, c := range candidates {
		ids[i] = c.MessageID
	}
	for i := 0; i < len(ids); i += 400 {
		end := min(i+400, len(ids))
		marks, args := placeholders(ids[i:end])
		rows, err := db.Query(`
			SELECT id, scope, page_id, author_user_id, author_token_id, author_name, body, quote_preview, created_at
			FROM page_messages
			WHERE id IN (`+marks+`)
		`, args...)
		if err != nil {
			return nil, err
		}
		for rows.Next() {
			var r msgRow
			if err := rows.Scan(&r.id, &r.scope, &r.pageID, &r.authorUserID, &r.authorTokenID, &r.authorName, &r.body, &r.quotePreview, &r.createdAt); err != nil {
				rows.Close()
				return nil, err
			}
			rowsByID[r.id] = r
		}
		rows.Close()
	}

	titleCache := make(map[string]string)
	resolveTitle := func(scope, pid string) string {
		key := scope + "\x00" + pid
		if v, ok := titleCache[key]; ok {
			return v
		}
		var raw string
		title := ""
		if db.QueryRow("SELECT value FROM records WHERE scope=? AND collection='pages' AND id=?", scope, pid).Scan(&raw) == nil {
			var m map[string]any
			if json.Unmarshal([]byte(raw), &m) == nil {
				title = extractTitleFromRawPage(m)
			}
		}
		titleCache[key] = title
		return title
	}
	userCache := make(map[string]string)
	resolveUser := func(uid, fb string) string {
		name := lookupUserNameQ(db, uid, userCache)
		if name != "" {
			return name
		}
		if fb != "" {
			return fb
		}
		return "用户"
	}

	var matches []ChatSearchMatch
	bestByPage := make(map[string]struct{})
	for _, cand := range candidates {
		key := cand.Scope + "\x00" + cand.PageID
		if _, done := bestByPage[key]; done {
			continue
		}
		row, ok := rowsByID[cand.MessageID]
		if !ok {
			continue
		}
		searchable := FormatChatPlainText(row.body, func(pid string) string { return resolveTitle(row.scope, pid) }, resolveUser)
		hitSource := ""
		if strings.Contains(FoldSearch(searchable), q) {
			hitSource = searchable
		} else if row.quotePreview.Valid && strings.Contains(FoldSearch(row.quotePreview.String), q) {
			hitSource = row.quotePreview.String
		}
		if hitSource == "" {
			continue
		}
		bestByPage[key] = struct{}{}
		author := row.authorName
		if !row.authorTokenID.Valid && row.authorUserID != "" {
			if dn := lookupUserNameQ(db, row.authorUserID, userCache); dn != "" {
				author = dn
			}
		}
		matches = append(matches, ChatSearchMatch{
			PageID:     row.pageID,
			Scope:      row.scope,
			MessageID:  row.id,
			AuthorName: author,
			Excerpt:    sliceUTF16(hitSource, 100),
			CreatedAt:  row.createdAt,
		})
	}
	return matches, nil
}

type projectedMeta struct {
	ID            string
	Plane         string
	Kind          string
	ParentID      *string
	ShareSpaceID  *string
	Icon          string
	Archived      bool
	Purging       bool
	Shelved       bool
	CreatedAt     string
	UpdatedAt     string
	CompletedAt   *string
	Title         string
	FoldedTitle   string
	Tags          []string
	LinkedPageIDs []string
}

func parseJSONStringSlice(raw string) []string {
	if raw == "" || raw == "[]" {
		return []string{}
	}
	var arr []any
	if err := json.Unmarshal([]byte(raw), &arr); err != nil {
		return []string{}
	}
	return extractNonEmptyStrings(arr, false)
}

func rowToMeta(r IndexedPageRow, plane string) *projectedMeta {
	kind := r.Kind
	if kind == "" {
		kind = "document"
	}
	return &projectedMeta{
		ID:            r.PageID,
		Plane:         plane,
		Kind:          kind,
		ParentID:      r.ParentID,
		ShareSpaceID:  r.ShareSpaceID,
		Icon:          r.Icon,
		Archived:      r.Archived,
		Purging:       r.Purging,
		Shelved:       r.Shelved,
		CreatedAt:     r.CreatedAt,
		UpdatedAt:     r.UpdatedAt,
		CompletedAt:   r.CompletedAt,
		Title:         r.Title,
		FoldedTitle:   r.FoldedTitle,
		Tags:          parseJSONStringSlice(r.TagsJSON),
		LinkedPageIDs: parseJSONStringSlice(r.LinkedPageIDsJSON),
	}
}

func projectPageMeta(rows []IndexedPageRow, personalScope string, orderedScopes []string) map[string]*projectedMeta {
	byScope := make(map[string][]IndexedPageRow)
	for _, r := range rows {
		byScope[r.Scope] = append(byScope[r.Scope], r)
	}
	chosen := make(map[string]*projectedMeta)
	hasPersonal := false
	for _, s := range orderedScopes {
		if s == personalScope {
			hasPersonal = true
			break
		}
	}
	if hasPersonal {
		for _, r := range byScope[personalScope] {
			chosen[r.PageID] = rowToMeta(r, personalScope)
		}
	}

	for _, scope := range orderedScopes {
		if scope == personalScope {
			continue
		}
		scopeRows := byScope[scope]
		if len(scopeRows) == 0 {
			continue
		}
		read := make(map[string]IndexedPageRow, len(scopeRows))
		for _, r := range scopeRows {
			read[r.PageID] = r
		}
		claimed := func(id string) bool {
			own, ok := chosen[id]
			if !ok {
				return false
			}
			return !(own.Plane == personalScope && own.ShareSpaceID != nil && *own.ShareSpaceID == scope)
		}
		admitted := make(map[string]IndexedPageRow)
		var frontier []string
		for id, r := range read {
			if r.ShareSpaceID != nil && *r.ShareSpaceID == scope && !claimed(id) {
				admitted[id] = r
				frontier = append(frontier, id)
			}
		}
		for len(frontier) > 0 {
			parents := make(map[string]struct{}, len(frontier))
			for _, id := range frontier {
				parents[id] = struct{}{}
			}
			frontier = nil
			for id, r := range read {
				if _, ok := admitted[id]; ok || claimed(id) || r.ShareSpaceID != nil || r.ParentID == nil {
					continue
				}
				if _, under := parents[*r.ParentID]; !under {
					continue
				}
				admitted[id] = r
				frontier = append(frontier, id)
			}
		}
		for id, r := range admitted {
			own := chosen[id]
			meta := rowToMeta(r, scope)
			if r.ShareSpaceID != nil && *r.ShareSpaceID == scope {
				if own != nil {
					meta.ParentID = own.ParentID
				} else {
					meta.ParentID = nil
				}
			}
			chosen[id] = meta
		}
	}

	// withoutUnhomed
	var lost []string
	for id := range chosen {
		var trail []*projectedMeta
		seen := make(map[string]struct{})
		cur := chosen[id]
		for cur != nil {
			if _, dup := seen[cur.ID]; dup {
				break
			}
			seen[cur.ID] = struct{}{}
			trail = append(trail, cur)
			if cur.ParentID != nil {
				cur = chosen[*cur.ParentID]
			} else {
				cur = nil
			}
		}
		if len(trail) == 0 {
			lost = append(lost, id)
			continue
		}
		top := trail[len(trail)-1]
		hasShared := false
		for _, item := range trail {
			if item.ShareSpaceID != nil && *item.ShareSpaceID != "" {
				hasShared = true
				break
			}
		}
		if top.ParentID != nil && *top.ParentID != "" && !hasShared {
			lost = append(lost, id)
		}
	}
	for _, id := range lost {
		delete(chosen, id)
	}
	return chosen
}

// SearchPages mirrors server/agent-search.ts searchPages.
func SearchPages(db *sql.DB, idx *Index, ctx ScopeContext, opts Options) (SearchResult, error) {
	q := FoldSearch(strings.TrimSpace(opts.Query))
	if q == "" {
		return SearchResult{}, httpx.Fail(400, "请提供搜索关键词 q。", "bad_request")
	}

	limit := opts.Limit
	if limit <= 0 {
		limit = 12
	}
	if limit > 100 {
		limit = 100
	}
	offset := max(0, opts.Offset)

	archivedMode := "exclude"
	switch strings.ToLower(strings.TrimSpace(opts.IncludeArchived)) {
	case "only":
		archivedMode = "only"
	case "1", "true":
		archivedMode = "include"
	}

	var activeScopes []string
	if ctx.WantedScope != "" {
		for _, s := range ctx.AllVisibleScopes {
			if s == ctx.WantedScope {
				activeScopes = []string{ctx.WantedScope}
				break
			}
		}
	} else {
		activeScopes = ctx.AllVisibleScopes
	}
	if len(activeScopes) == 0 {
		return SearchResult{Hits: []map[string]any{}}, nil
	}

	if err := idx.Sync(activeScopes, ctx.AllVisibleScopes...); err != nil {
		return SearchResult{}, err
	}
	pageRows, err := idx.PagesInScopes(activeScopes)
	if err != nil {
		return SearchResult{}, err
	}
	pages := projectPageMeta(pageRows, ctx.PersonalScope, activeScopes)

	matches, err := idx.FindBlockMatches(activeScopes, q)
	if err != nil {
		return SearchResult{}, err
	}
	todoLinkedHit := make(map[string]struct{})
	for _, s := range activeScopes {
		if s == ctx.PersonalScope {
			todoLinkedHit, err = idx.FindTodoIDsWithMatchingLinkedTitle(ctx.PersonalScope, q)
			if err != nil {
				return SearchResult{}, err
			}
			break
		}
	}
	chatHitsByKey := make(map[string]ChatSearchMatch)
	chatMatches, err := SearchWorkspaceChatMessages(db, idx, activeScopes, opts.Query)
	if err != nil {
		return SearchResult{}, err
	}
	for _, m := range chatMatches {
		chatHitsByKey[m.Scope+"\x00"+m.PageID] = m
	}

	env := &searchEnv{
		db:            db,
		ctx:           ctx,
		q:             q,
		qTag:          strings.TrimPrefix(q, "#"),
		pages:         pages,
		trashCache:    make(map[string]bool),
		shelvedCache:  make(map[string]bool),
		scopeCache:    make(map[string]string),
		treeCache:     make(map[string]core.BlockTree),
		titleCache:    make(map[string]string),
		textKeys:      matches.TextKeys,
		fileKeys:      matches.FileKeys,
		todoLinkedHit: todoLinkedHit,
		chatHitsByKey: chatHitsByKey,
		untitledMatch: strings.Contains("untitled", q),
	}

	var activeCandidates, archivedCandidates []*searchCandidate
	for _, page := range pages {
		cand := env.classifyPage(page)
		if cand == nil {
			continue
		}
		if cand.archived {
			archivedCandidates = append(archivedCandidates, cand)
		} else {
			activeCandidates = append(activeCandidates, cand)
		}
	}

	sortCandidates := func(list []*searchCandidate) {
		sort.SliceStable(list, func(i, j int) bool {
			if list[i].rank != list[j].rank {
				return list[i].rank < list[j].rank
			}
			return list[i].updated > list[j].updated
		})
	}
	sortCandidates(activeCandidates)
	sortCandidates(archivedCandidates)

	var pool []*searchCandidate
	switch archivedMode {
	case "only":
		pool = archivedCandidates
	case "include":
		pool = make([]*searchCandidate, 0, len(activeCandidates)+len(archivedCandidates))
		pool = append(pool, activeCandidates...)
		pool = append(pool, archivedCandidates...)
	default:
		pool = activeCandidates
	}

	total := len(pool)
	hits := make([]map[string]any, 0)
	for i := offset; i < len(pool) && len(hits) < limit; i++ {
		if h := env.hydrate(pool[i]); h != nil {
			hits = append(hits, h)
		}
	}
	hasMore := offset+len(hits) < total
	var nextOffset *int
	if hasMore {
		n := offset + len(hits)
		nextOffset = &n
	}
	return SearchResult{
		Hits:          hits,
		Total:         total,
		ArchivedTotal: len(archivedCandidates),
		HasMore:       hasMore,
		NextOffset:    nextOffset,
	}, nil
}
