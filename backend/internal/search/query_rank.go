package search

import (
	"database/sql"
	"encoding/json"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/core"
	"github.com/liu-zhengdong/heinote/backend/internal/db"
)

func loadPageBlockTree(sqlDB *sql.DB, scope, pageID string) core.BlockTree {
	byID := make(map[string]*core.Block)
	rows, err := sqlDB.Query(
		"SELECT id, value FROM records WHERE scope=? AND collection='blocks' AND json_extract(value, '$.page')=?",
		scope, pageID,
	)
	if err == nil {
		for rows.Next() {
			var rid, raw string
			if rows.Scan(&rid, &raw) != nil {
				continue
			}
			_, bid, ok := core.ParseBlockRecordID(rid)
			if !ok {
				continue
			}
			var m map[string]any
			if json.Unmarshal([]byte(raw), &m) != nil {
				continue
			}
			if blk := core.BlockOfRecord(bid, m); blk != nil {
				byID[blk.ID] = blk
			}
		}
		rows.Close()
	}
	return core.BlockTree{ByID: byID}
}

func (e *searchEnv) prefetchTrees(pool []*searchCandidate, offset, limit int) {
	byScope := make(map[string][]string)
	seen := make(map[string]struct{})
	end := min(len(pool), offset+limit)
	for i := offset; i < end; i++ {
		c := pool[i]
		if c.kind == "ready" || c.page == nil {
			continue
		}
		key := c.page.Plane + "\x00" + c.page.ID
		if _, cached := e.treeCache[key]; cached {
			continue
		}
		if _, dup := seen[key]; dup {
			continue
		}
		seen[key] = struct{}{}
		byScope[c.page.Plane] = append(byScope[c.page.Plane], c.page.ID)
	}
	for scope, pageIDs := range byScope {
		grouped := make(map[string]map[string]*core.Block, len(pageIDs))
		for _, pid := range pageIDs {
			grouped[pid] = make(map[string]*core.Block)
		}
		_ = db.QueryInChunks(
			e.db,
			"SELECT id, value FROM records WHERE scope=? AND collection='blocks' AND json_extract(value, '$.page') IN (",
			")",
			[]any{scope},
			pageIDs,
			nil,
			func(rows *sql.Rows) error {
				var rid, raw string
				if rows.Scan(&rid, &raw) != nil {
					return nil
				}
				pid, bid, ok := core.ParseBlockRecordID(rid)
				if !ok {
					return nil
				}
				var m map[string]any
				if json.Unmarshal([]byte(raw), &m) != nil {
					return nil
				}
				if p, ok := m["page"].(string); ok && p != "" {
					pid = p
				}
				bucket := grouped[pid]
				if bucket == nil {
					return nil
				}
				if blk := core.BlockOfRecord(bid, m); blk != nil {
					bucket[blk.ID] = blk
				}
				return nil
			},
		)
		for pid, byID := range grouped {
			e.treeCache[scope+"\x00"+pid] = core.BlockTree{ByID: byID}
		}
	}
}

type searchCandidate struct {
	kind      string // "ready" | "lazy-doc" | "lazy-todo"
	hit       map[string]any
	page      *projectedMeta
	scope     string
	rank      int
	updated   string
	archived  bool
	chatMatch *ChatSearchMatch
}

type searchEnv struct {
	db            *sql.DB
	ctx           ScopeContext
	q             string
	qTag          string
	pages         map[string]*projectedMeta
	trashCache    map[string]bool
	shelvedCache  map[string]bool
	scopeCache    map[string]string
	treeCache     map[string]core.BlockTree
	titleCache    map[string]string
	textKeys      map[string]struct{}
	fileKeys      map[string]struct{}
	todoLinkedHit map[string]struct{}
	chatHitsByKey map[string]ChatSearchMatch
	untitledMatch bool
}

func (e *searchEnv) isTrashed(pageID string) bool {
	if v, ok := e.trashCache[pageID]; ok {
		return v
	}
	seen := make(map[string]struct{})
	cur := e.pages[pageID]
	res := false
	for cur != nil {
		if _, dup := seen[cur.ID]; dup {
			break
		}
		if cur.Archived || cur.Purging {
			res = true
			break
		}
		seen[cur.ID] = struct{}{}
		if cur.ParentID != nil {
			cur = e.pages[*cur.ParentID]
		} else {
			cur = nil
		}
	}
	e.trashCache[pageID] = res
	return res
}

func (e *searchEnv) isShelved(pageID string) bool {
	if v, ok := e.shelvedCache[pageID]; ok {
		return v
	}
	seen := make(map[string]struct{})
	cur := e.pages[pageID]
	res := false
	for cur != nil {
		if _, dup := seen[cur.ID]; dup {
			break
		}
		if cur.Shelved {
			res = true
			break
		}
		seen[cur.ID] = struct{}{}
		if cur.ParentID != nil {
			cur = e.pages[*cur.ParentID]
		} else {
			cur = nil
		}
	}
	e.shelvedCache[pageID] = res
	return res
}

func (e *searchEnv) scopeOf(page *projectedMeta) string {
	if v, ok := e.scopeCache[page.ID]; ok {
		return v
	}
	cur := page
	seen := make(map[string]struct{})
	for (cur.ShareSpaceID == nil || *cur.ShareSpaceID == "") && cur.ParentID != nil {
		if _, dup := seen[cur.ID]; dup {
			break
		}
		seen[cur.ID] = struct{}{}
		parent := e.pages[*cur.ParentID]
		if parent == nil {
			break
		}
		cur = parent
	}
	res := e.ctx.PersonalScope
	if cur.ShareSpaceID != nil && *cur.ShareSpaceID != "" {
		res = *cur.ShareSpaceID
	}
	e.scopeCache[page.ID] = res
	return res
}

func (e *searchEnv) loadTree(scope, pageID string) core.BlockTree {
	key := scope + "\x00" + pageID
	if t, ok := e.treeCache[key]; ok {
		return t
	}
	t := loadPageBlockTree(e.db, scope, pageID)
	e.treeCache[key] = t
	return t
}

func (e *searchEnv) resolvedPageName(page *projectedMeta) string {
	if page.Title != "" {
		return page.Title
	}
	if v, ok := e.titleCache[page.ID]; ok {
		return v
	}
	t := e.loadTree(page.Plane, page.ID)
	first := core.PageFirstLine(&core.NotePage{Kind: page.Kind, BlockTree: &t}, nil)
	if first == "" {
		first = "Untitled"
	}
	e.titleCache[page.ID] = first
	return first
}

func (e *searchEnv) readable() core.DescribeMention {
	return core.ReadableDescriber(func(pageID string) string {
		if target := e.pages[pageID]; target != nil {
			return e.resolvedPageName(target)
		}
		return ""
	})
}

func (e *searchEnv) crumbOf(page *projectedMeta) string {
	var trail []*projectedMeta
	seen := make(map[string]struct{})
	cur := page
	for cur != nil {
		if _, dup := seen[cur.ID]; dup {
			break
		}
		seen[cur.ID] = struct{}{}
		trail = append(trail, cur)
		if cur.ParentID != nil {
			cur = e.pages[*cur.ParentID]
		} else {
			cur = nil
		}
	}
	// trail is bottom-up; exclude self (index 0) and reverse.
	if len(trail) <= 1 {
		return ""
	}
	names := make([]string, 0, len(trail)-1)
	for i := len(trail) - 1; i >= 1; i-- {
		names = append(names, e.resolvedPageName(trail[i]))
	}
	return strings.Join(names, " / ")
}

func (e *searchEnv) buildDocHit(page *projectedMeta, scope, title string, archived bool, excerpt, blockID, chatMsgID string) map[string]any {
	_, isKB := e.ctx.KnowledgeBases[scope]
	spaceID := "personal"
	spaceLabel := "个人空间"
	if !strings.HasPrefix(scope, "user:") {
		if isKB {
			spaceID = scope
		}
		if name, ok := e.ctx.SpaceNames[scope]; ok && name != "" {
			spaceLabel = name
		} else {
			spaceLabel = scope
		}
	}
	hit := map[string]any{
		"id":      page.ID,
		"title":   title,
		"scope":   scope,
		"spaceId": spaceID,
		"icon":    page.Icon,
		"kind":    page.Kind,
		"space":   spaceLabel,
		"crumb":   e.crumbOf(page),
	}
	if excerpt != "" {
		hit["excerpt"] = excerpt
	}
	if blockID != "" {
		hit["blockId"] = blockID
	}
	if chatMsgID != "" {
		hit["chatMessageId"] = chatMsgID
		hit["chatMatch"] = true
	}
	if archived {
		hit["archived"] = true
	}
	return hit
}

func (e *searchEnv) classifyPage(page *projectedMeta) *searchCandidate {
	if e.isTrashed(page.ID) {
		return nil
	}
	scope := e.scopeOf(page)
	if e.ctx.WantedScope != "" && scope != e.ctx.WantedScope {
		return nil
	}
	pageKey := page.Plane + "\x00" + page.ID

	switch page.Kind {
	case "memo":
		return e.classifyMemo(page, scope, pageKey)
	case "todo":
		return e.classifyTodo(page, scope, pageKey)
	default:
		return e.classifyDoc(page, scope, pageKey)
	}
}

func (e *searchEnv) classifyMemo(page *projectedMeta, scope, pageKey string) *searchCandidate {
	if !strings.HasPrefix(scope, "user:") {
		return nil
	}
	if page.ParentID != nil && *page.ParentID != "" {
		parent := e.pages[*page.ParentID]
		if parent == nil || parent.Kind != "memo" || e.isTrashed(parent.ID) {
			return nil
		}
	}
	matchedTag := ""
	if e.qTag != "" {
		for _, tag := range page.Tags {
			if strings.Contains(FoldSearch(tag), e.qTag) {
				matchedTag = tag
				break
			}
		}
	}
	_, blockMatched := e.textKeys[pageKey]
	if !blockMatched && matchedTag == "" {
		return nil
	}
	tree := e.loadTree(page.Plane, page.ID)
	desc := e.readable()
	ordered := core.OrderedBlocks(tree, nil)
	lines := make([]string, len(ordered))
	matchedLine := ""
	for i, blk := range ordered {
		l := core.InlineReadableText(blk.Content, desc)
		lines[i] = l
		if matchedLine == "" && strings.Contains(FoldSearch(l), e.q) {
			matchedLine = l
		}
	}
	if matchedLine == "" && matchedTag == "" {
		return nil
	}
	summary := MemoSummaryTitle(strings.Join(lines, "\n"))
	isComment := page.ParentID != nil && *page.ParentID != ""
	foldedSummary := FoldSearch(summary)
	rank := 2
	if strings.HasPrefix(foldedSummary, e.q) {
		rank = 0
	} else if strings.Contains(foldedSummary, e.q) || matchedTag != "" {
		rank = 1
	}
	archived := e.ctx.KnowledgeBases[scope].Archived
	title := summary
	if isComment {
		src := summary
		if matchedLine != "" {
			src = matchedLine
		}
		title = sliceUTF16(src, 60)
	}
	crumb := "闪念"
	if isComment {
		crumb = "闪念 / 批注"
	} else if len(page.Tags) > 0 {
		capN := min(3, len(page.Tags))
		crumb = "闪念 · #" + strings.Join(page.Tags[:capN], " #")
	}
	hit := map[string]any{
		"id":        page.ID,
		"title":     title,
		"scope":     scope,
		"spaceId":   "personal",
		"icon":      "",
		"kind":      page.Kind,
		"space":     "个人空间",
		"crumb":     crumb,
		"tags":      page.Tags,
		"createdAt": page.CreatedAt,
	}
	if isComment {
		hit["memoParentId"] = *page.ParentID
		hit["memoComment"] = true
	}
	if matchedLine != "" {
		hit["excerpt"] = sliceUTF16(matchedLine, 90)
	} else if matchedTag != "" {
		hit["excerpt"] = "#" + matchedTag
	}
	if archived {
		hit["archived"] = true
	}
	return &searchCandidate{kind: "ready", hit: hit, rank: rank, updated: page.UpdatedAt, archived: archived}
}

func (e *searchEnv) buildTodoHit(page *projectedMeta, scope, title string, archived bool, excerpt string) map[string]any {
	if title == "" {
		title = "无标题待办"
	}
	completed := page.CompletedAt != nil && *page.CompletedAt != ""
	crumb := "待办"
	if completed {
		crumb = "待办 · 已完成"
	}
	hit := map[string]any{
		"id":          page.ID,
		"title":       title,
		"scope":       scope,
		"spaceId":     "personal",
		"icon":        "",
		"kind":        page.Kind,
		"space":       "个人空间",
		"crumb":       crumb,
		"completed":   completed,
		"completedAt": page.CompletedAt,
		"createdAt":   page.CreatedAt,
	}
	if excerpt != "" {
		hit["excerpt"] = excerpt
	}
	if archived {
		hit["archived"] = true
	}
	return hit
}

func (e *searchEnv) classifyTodo(page *projectedMeta, scope, pageKey string) *searchCandidate {
	if !strings.HasPrefix(scope, "user:") {
		return nil
	}
	archived := e.ctx.KnowledgeBases[scope].Archived
	if page.Title != "" {
		if strings.HasPrefix(page.FoldedTitle, e.q) {
			return &searchCandidate{kind: "ready", rank: 0, updated: page.UpdatedAt, archived: archived, hit: e.buildTodoHit(page, scope, page.Title, archived, "")}
		}
		if strings.Contains(page.FoldedTitle, e.q) {
			return &searchCandidate{kind: "ready", rank: 1, updated: page.UpdatedAt, archived: archived, hit: e.buildTodoHit(page, scope, page.Title, archived, "")}
		}
	}
	_, textHit := e.textKeys[pageKey]
	_, fileHit := e.fileKeys[pageKey]
	_, linkHit := e.todoLinkedHit[page.ID]
	bodyHit := textHit || fileHit || linkHit
	if !bodyHit && !(page.Title == "" && e.untitledMatch) {
		return nil
	}
	if page.Title == "" {
		rawTitle := e.resolvedPageName(page)
		foldedTitle := FoldSearch(rawTitle)
		if strings.HasPrefix(foldedTitle, e.q) {
			return &searchCandidate{kind: "ready", rank: 0, updated: page.UpdatedAt, archived: archived, hit: e.buildTodoHit(page, scope, rawTitle, archived, "")}
		}
		if strings.Contains(foldedTitle, e.q) {
			return &searchCandidate{kind: "ready", rank: 1, updated: page.UpdatedAt, archived: archived, hit: e.buildTodoHit(page, scope, rawTitle, archived, "")}
		}
		if !bodyHit {
			return nil
		}
	}
	return &searchCandidate{kind: "lazy-todo", page: page, scope: scope, rank: 2, updated: page.UpdatedAt, archived: archived}
}

func (e *searchEnv) classifyDoc(page *projectedMeta, scope, pageKey string) *searchCandidate {
	archived := e.isShelved(page.ID) || e.ctx.KnowledgeBases[scope].Archived
	var chatPtr *ChatSearchMatch
	if cm, ok := e.chatHitsByKey[scope+"\x00"+page.ID]; ok {
		cp := cm
		chatPtr = &cp
	}
	_, bodyMatched := e.textKeys[pageKey]

	if page.Title != "" {
		if strings.HasPrefix(page.FoldedTitle, e.q) {
			return &searchCandidate{kind: "ready", rank: 0, updated: page.UpdatedAt, archived: archived, hit: e.buildDocHit(page, scope, page.Title, archived, "", "", "")}
		}
		if strings.Contains(page.FoldedTitle, e.q) {
			return &searchCandidate{kind: "ready", rank: 1, updated: page.UpdatedAt, archived: archived, hit: e.buildDocHit(page, scope, page.Title, archived, "", "", "")}
		}
		if bodyMatched {
			return &searchCandidate{kind: "lazy-doc", page: page, scope: scope, rank: 2, updated: page.UpdatedAt, archived: archived, chatMatch: chatPtr}
		}
		if chatPtr != nil {
			ex := sliceUTF16(chatPtr.AuthorName+": "+chatPtr.Excerpt, 90)
			return &searchCandidate{kind: "ready", rank: 3, updated: page.UpdatedAt, archived: archived, hit: e.buildDocHit(page, scope, page.Title, archived, ex, "", chatPtr.MessageID)}
		}
		return nil
	}

	if !bodyMatched && chatPtr == nil && !e.untitledMatch {
		return nil
	}
	effectiveTitle := e.resolvedPageName(page)
	foldedEffective := FoldSearch(effectiveTitle)
	if strings.HasPrefix(foldedEffective, e.q) {
		return &searchCandidate{kind: "ready", rank: 0, updated: page.UpdatedAt, archived: archived, hit: e.buildDocHit(page, scope, effectiveTitle, archived, "", "", "")}
	}
	if strings.Contains(foldedEffective, e.q) {
		return &searchCandidate{kind: "ready", rank: 1, updated: page.UpdatedAt, archived: archived, hit: e.buildDocHit(page, scope, effectiveTitle, archived, "", "", "")}
	}
	if bodyMatched {
		return &searchCandidate{kind: "lazy-doc", page: page, scope: scope, rank: 2, updated: page.UpdatedAt, archived: archived, chatMatch: chatPtr}
	}
	if chatPtr != nil {
		ex := sliceUTF16(chatPtr.AuthorName+": "+chatPtr.Excerpt, 90)
		return &searchCandidate{kind: "ready", rank: 3, updated: page.UpdatedAt, archived: archived, hit: e.buildDocHit(page, scope, effectiveTitle, archived, ex, "", chatPtr.MessageID)}
	}
	return nil
}

func (e *searchEnv) lookupVisiblePageTitle(pageID string) string {
	if len(e.ctx.AllVisibleScopes) == 0 {
		return ""
	}
	marks, args := placeholders(e.ctx.AllVisibleScopes)
	args = append(args, pageID)
	var raw string
	if e.db.QueryRow(
		"SELECT value FROM records WHERE scope IN ("+marks+") AND collection='pages' AND id=? LIMIT 1",
		args...,
	).Scan(&raw) == nil {
		var m map[string]any
		if json.Unmarshal([]byte(raw), &m) == nil {
			return extractTitleFromRawPage(m)
		}
	}
	return ""
}

func (e *searchEnv) hydrate(c *searchCandidate) map[string]any {
	if c.kind == "ready" {
		return c.hit
	}
	desc := e.readable()
	if c.kind == "lazy-todo" {
		tree := e.loadTree(c.page.Plane, c.page.ID)
		matchedNote := ""
		for _, blk := range core.OrderedBlocks(tree, nil) {
			text := core.InlineReadableText(blk.Content, desc)
			line := text
			if blk.Kind == "file" && blk.File != nil {
				if text != "" {
					line = text + " " + blk.File.Name
				} else {
					line = blk.File.Name
				}
			}
			if line != "" && strings.Contains(FoldSearch(line), e.q) {
				matchedNote = line
				break
			}
		}
		matchedLink := ""
		if matchedNote == "" {
			for _, pid := range c.page.LinkedPageIDs {
				name := ""
				if target := e.pages[pid]; target != nil {
					name = e.resolvedPageName(target)
				} else {
					name = e.lookupVisiblePageTitle(pid)
				}
				if name != "" && strings.Contains(FoldSearch(name), e.q) {
					matchedLink = name
					break
				}
			}
		}
		if matchedNote == "" && matchedLink == "" {
			return nil
		}
		excerpt := "@" + sliceUTF16(matchedLink, 88)
		if matchedNote != "" {
			excerpt = sliceUTF16(matchedNote, 90)
		}
		return e.buildTodoHit(c.page, c.scope, e.resolvedPageName(c.page), c.archived, excerpt)
	}

	// lazy-doc
	tree := e.loadTree(c.page.Plane, c.page.ID)
	matchedLine, matchedBlockID := "", ""
	for _, blk := range core.BlocksInOrder(tree, nil) {
		var line string
		if blk.Kind == "table" {
			line = tablePlainText(blk.Table)
		} else {
			line = core.InlineReadableText(blk.Content, desc)
		}
		if line != "" && strings.Contains(FoldSearch(line), e.q) {
			matchedLine = line
			matchedBlockID = blk.ID
			break
		}
	}
	title := e.resolvedPageName(c.page)
	if matchedLine != "" {
		return e.buildDocHit(c.page, c.scope, title, c.archived, sliceUTF16(matchedLine, 90), matchedBlockID, "")
	}
	if c.chatMatch != nil {
		ex := sliceUTF16(c.chatMatch.AuthorName+": "+c.chatMatch.Excerpt, 90)
		return e.buildDocHit(c.page, c.scope, title, c.archived, ex, "", c.chatMatch.MessageID)
	}
	return nil
}
