package v1

import (
	"encoding/json"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/core"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/search"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

func (s *Service) requirePersonalScopeQ(q store.Querier, actor store.Actor, write bool, requestedSpace, kindLabel string) (string, error) {
	if requestedSpace != "" && requestedSpace != "personal" {
		return "", badReq(kindLabel + "仅支持个人空间。")
	}
	return s.deps.Store.ScopeQ(q, actor, "personal", write)
}

func parseBlockTreeRows(pageID string, rows []store.RecordRow, fallbackRoot bool) core.BlockTree {
	byID := make(map[string]any, len(rows))
	for _, r := range rows {
		rawID := strVal(r.Value["id"])
		if rawID == "" {
			rawID = r.ID
		}
		m := make(map[string]any, len(r.Value))
		for k, v := range r.Value {
			if k != "page" {
				m[k] = v
			}
		}
		m["id"] = rawID
		m["content"] = core.ContentOfRuns(r.Value["content"])
		byID[rawID] = m
	}
	tree := core.NormalizeBlockTree(map[string]any{"by_id": byID})
	if len(tree.ByID) == 0 && fallbackRoot {
		rid := "block_" + pageID + "_root"
		tree.ByID[rid] = core.CreateBlock(rid, "text", core.CreateBlockOptions{})
	}
	return tree
}

func loadBlockTreesByPageIDsQ(q store.Querier, scope string, pageIDs []string, fallbackRoot bool) map[string]core.BlockTree {
	grouped := make(map[string][]store.RecordRow, len(pageIDs))
	for _, pid := range pageIDs {
		grouped[pid] = nil
	}
	for i := 0; i < len(pageIDs); i += 400 {
		chunk := pageIDs[i:min(i+400, len(pageIDs))]
		marks, idArgs := sqlPlaceholders(chunk)
		args := append([]any{scope}, idArgs...)
		rows, err := q.Query(
			"SELECT id, value FROM records WHERE scope=? AND collection='blocks' AND json_extract(value,'$.page') IN ("+marks+")",
			args...,
		)
		if err != nil {
			continue
		}
		for rows.Next() {
			var rid, raw string
			if rows.Scan(&rid, &raw) != nil {
				continue
			}
			var m store.Row
			if json.Unmarshal([]byte(raw), &m) != nil {
				continue
			}
			if pid := strVal(m["page"]); pid != "" {
				grouped[pid] = append(grouped[pid], store.RecordRow{ID: rid, Value: m})
			}
		}
		rows.Close()
	}
	out := make(map[string]core.BlockTree, len(pageIDs))
	for _, pid := range pageIDs {
		out[pid] = parseBlockTreeRows(pid, grouped[pid], fallbackRoot)
	}
	return out
}

func attachmentsFromTree(tree core.BlockTree) []*core.StoredFile {
	files := make([]*core.StoredFile, 0)
	seen := map[string]bool{}
	for _, blk := range core.BlocksInOrder(tree, nil) {
		if blk.Kind == "file" && blk.File != nil && !seen[blk.File.Path] {
			seen[blk.File.Path] = true
			files = append(files, blk.File)
		}
		for _, run := range blk.Content {
			if run.Mention != nil && (run.Mention.Kind == "image" || run.Mention.Kind == "file") && run.Mention.File != nil && !seen[run.Mention.File.Path] {
				seen[run.Mention.File.Path] = true
				files = append(files, run.Mention.File)
			}
		}
	}
	return files
}

func mentionsFromTree(tree core.BlockTree, titleOf func(string) string) []map[string]any {
	out := make([]map[string]any, 0)
	seen := map[string]bool{}
	for _, blk := range core.BlocksInOrder(tree, nil) {
		for _, run := range blk.Content {
			if run.Mention == nil || run.Mention.Kind != "page" || seen[run.Mention.PageID] {
				continue
			}
			seen[run.Mention.PageID] = true
			t := titleOf(run.Mention.PageID)
			if t == "" {
				t = "Untitled"
			}
			out = append(out, map[string]any{"pageId": run.Mention.PageID, "title": t})
		}
	}
	return out
}

func (s *Service) pageTitleResolverQ(q store.Querier, actor store.Actor) func(string) string {
	cache := map[string]string{}
	return func(pid string) string {
		if v, ok := cache[pid]; ok {
			return v
		}
		rec, _ := s.PageRecordQ(q, actor, pid)
		t := ""
		if rec != nil {
			t = core.InlinePlainText(core.ContentOfRuns(rec["title_content"]))
		}
		cache[pid] = t
		return t
	}
}

func plainTextOfMemoTree(tree core.BlockTree, titleOf func(string) string) string {
	desc := core.ReadableDescriber(titleOf)
	blocks := core.BlocksInOrder(tree, nil)
	lines := make([]string, len(blocks))
	for i, blk := range blocks {
		words := core.InlineReadableText(blk.Content, desc)
		if blk.Kind == "todo" {
			chk := " "
			if blk.Checked != nil && *blk.Checked {
				chk = "x"
			}
			lines[i] = "- [" + chk + "] " + words
		} else {
			lines[i] = words
		}
	}
	return strings.Join(lines, "\n")
}

func personalFileHref(f *core.StoredFile) string {
	return "/api/v1/files/personal?path=" + url.QueryEscape(f.Path)
}

func rowStringSlice(v any) []string {
	arr, ok := v.([]any)
	if !ok {
		return []string{}
	}
	out := make([]string, 0, len(arr))
	for _, x := range arr {
		if xs, ok := x.(string); ok {
			out = append(out, xs)
		}
	}
	return out
}

func serializeMemoComment(row store.Row, tree core.BlockTree, titleOf func(string) string) map[string]any {
	return map[string]any{
		"id":          strVal(row["id"]),
		"parentId":    strVal(row["parent_id"]),
		"text":        plainTextOfMemoTree(tree, titleOf),
		"markdown":    core.BlockTreeToMarkdown(tree, titleOf, personalFileHref, nil),
		"blockTree":   tree,
		"tags":        rowStringSlice(row["tags"]),
		"attachments": attachmentsFromTree(tree),
		"createdAt":   strVal(row["created_at"]),
		"updatedAt":   strVal(row["updated_at"]),
	}
}

func serializeMemoDTO(row store.Row, tree core.BlockTree, comments []struct {
	row  store.Row
	tree core.BlockTree
}, titleOf func(string) string) map[string]any {
	text := plainTextOfMemoTree(tree, titleOf)
	md := core.BlockTreeToMarkdown(tree, titleOf, personalFileHref, nil)
	sumSrc := text
	if sumSrc == "" {
		sumSrc = md
	}
	cDTOs := make([]map[string]any, len(comments))
	for i, c := range comments {
		cDTOs[i] = serializeMemoComment(c.row, c.tree, titleOf)
	}
	var archAt any
	if s := strVal(row["archived_at"]); s != "" {
		archAt = s
	}
	pinned, _ := row["pinned"].(bool)
	archived, _ := row["archived"].(bool)
	return map[string]any{
		"id":           strVal(row["id"]),
		"parentId":     nil,
		"text":         text,
		"markdown":     md,
		"blockTree":    tree,
		"summary":      search.MemoSummaryTitle(sumSrc),
		"tags":         rowStringSlice(row["tags"]),
		"pinned":       pinned,
		"archived":     archived,
		"archivedAt":   archAt,
		"attachments":  attachmentsFromTree(tree),
		"mentions":     mentionsFromTree(tree, titleOf),
		"comments":     cDTOs,
		"commentCount": len(cDTOs),
		"createdAt":    strVal(row["created_at"]),
		"updatedAt":    strVal(row["updated_at"]),
	}
}

func (s *Service) buildMemoBlockTreeQ(q store.Querier, actor store.Actor, scope, bodyText string, attachments []any, mentionIDs []string) (core.BlockTree, error) {
	tree := core.BlockTree{ByID: map[string]*core.Block{}}
	if bodyText != "" {
		var err error
		tree, err = s.AgentMarkdownToBlockTreeQ(q, actor, scope, bodyText)
		if err != nil {
			return tree, err
		}
	}
	if len(mentionIDs) > 0 {
		valid := map[string]bool{}
		for _, pid := range mentionIDs {
			rec, _ := s.PageRecordQ(q, actor, pid)
			if rec == nil {
				continue
			}
			k := strVal(rec["kind"])
			arch, _ := rec["archived"].(bool)
			purg, _ := rec["purging"].(bool)
			if k != "memo" && k != "todo" && !arch && !purg {
				valid[pid] = true
			}
		}
		if len(valid) > 0 {
			for _, blk := range tree.ByID {
				if blk.Kind == "code" || blk.Kind == "equation" {
					continue
				}
				var expanded core.InlineContent
				for _, run := range blk.Content {
					if run.Mention != nil || (run.Marks != nil && run.Marks.Code) {
						expanded = append(expanded, run)
						continue
					}
					locs := reMemoPageToken.FindAllStringSubmatchIndex(run.Text, -1)
					cursor := 0
					for _, loc := range locs {
						pid := run.Text[loc[2]:loc[3]]
						if !valid[pid] {
							continue
						}
						if loc[0] > cursor {
							expanded = append(expanded, core.InlineRun{Text: run.Text[cursor:loc[0]], Marks: run.Marks.Clone()})
						}
						expanded = append(expanded, core.InlineRun{Text: core.MentionChar, Mention: &core.Mention{Kind: "page", PageID: pid}})
						cursor = loc[1]
					}
					if cursor < len(run.Text) {
						expanded = append(expanded, core.InlineRun{Text: run.Text[cursor:], Marks: run.Marks.Clone()})
					}
				}
				if len(expanded) > 0 {
					blk.Content = expanded
				}
			}
		}
	}
	if len(attachments) > 0 {
		order := core.LastRootOrder(tree) + core.BlockOrderStep
		for _, rawFile := range attachments {
			sf, err := s.CheckedStoredFileQ(q, actor, scope, rawFile, false)
			if err != nil {
				return core.BlockTree{}, err
			}
			bid := httpx.NewUUID()
			if core.IsImageType(sf.Type) {
				b := core.CreateBlock(bid, "text", core.CreateBlockOptions{Order: &order})
				b.Content = core.InlineContent{{Text: core.MentionChar, Mention: &core.Mention{Kind: "image", File: sf}}}
				tree.ByID[bid] = b
			} else {
				b := core.CreateBlock(bid, "file", core.CreateBlockOptions{Order: &order})
				b.File = sf
				tree.ByID[bid] = b
			}
			order += core.BlockOrderStep
		}
	}
	if len(tree.ByID) == 0 {
		bid := httpx.NewUUID()
		tree.ByID[bid] = core.CreateBlock(bid, "text", core.CreateBlockOptions{})
	}
	return tree, nil
}

func loadAllPersonalMemoRowsQ(q store.Querier, scope string) (topRows []store.Row, commentsByParent map[string][]store.Row, byID map[string]store.Row) {
	commentsByParent = map[string][]store.Row{}
	byID = map[string]store.Row{}
	rows, err := q.Query("SELECT value FROM records WHERE scope=? AND collection='pages' AND json_extract(value,'$.kind')='memo'", scope)
	if err != nil {
		return
	}
	defer rows.Close()
	for rows.Next() {
		var raw string
		if rows.Scan(&raw) != nil {
			continue
		}
		var m store.Row
		if json.Unmarshal([]byte(raw), &m) != nil {
			continue
		}
		if purg, _ := m["purging"].(bool); purg {
			continue
		}
		id := strVal(m["id"])
		byID[id] = m
		if pid := strVal(m["parent_id"]); pid != "" {
			commentsByParent[pid] = append(commentsByParent[pid], m)
		} else {
			topRows = append(topRows, m)
		}
	}
	for _, list := range commentsByParent {
		sort.Slice(list, func(i, j int) bool {
			ci, cj := strVal(list[i]["created_at"]), strVal(list[j]["created_at"])
			if ci != cj {
				return ci < cj
			}
			return strVal(list[i]["id"]) < strVal(list[j]["id"])
		})
	}
	return
}

func sortMemoPool(pool []store.Row, filter string) {
	if filter == "trashed" {
		sort.Slice(pool, func(i, j int) bool {
			ai, aj := strVal(pool[i]["archived_at"]), strVal(pool[j]["archived_at"])
			if ai == "" {
				ai = strVal(pool[i]["created_at"])
			}
			if aj == "" {
				aj = strVal(pool[j]["created_at"])
			}
			if ai != aj {
				return ai > aj
			}
			return strVal(pool[i]["id"]) > strVal(pool[j]["id"])
		})
		return
	}
	sort.Slice(pool, func(i, j int) bool {
		pi, pj := 0, 0
		if b, _ := pool[i]["pinned"].(bool); b {
			pi = 1
		}
		if b, _ := pool[j]["pinned"].(bool); b {
			pj = 1
		}
		if pi != pj {
			return pi > pj
		}
		if ci, cj := strVal(pool[i]["created_at"]), strVal(pool[j]["created_at"]); ci != cj {
			return ci > cj
		}
		return strVal(pool[i]["id"]) > strVal(pool[j]["id"])
	})
}

func filterMemosByQueryQ(db store.Querier, scope string, pool []store.Row, commentsByParent map[string][]store.Row, q string, matchedBlockIDs map[string]struct{}, titleOf func(string) string) ([]store.Row, map[string]core.BlockTree) {
	qTag := strings.TrimPrefix(q, "#")
	hasTagMatch := func(r store.Row) bool {
		if qTag == "" {
			return false
		}
		for _, t := range rowStringSlice(r["tags"]) {
			if strings.Contains(search.FoldSearch(t), qTag) {
				return true
			}
		}
		return false
	}
	var filtered []store.Row
	if matchedBlockIDs != nil {
		for _, r := range pool {
			rid := strVal(r["id"])
			hit := hasTagMatch(r)
			if !hit {
				_, hit = matchedBlockIDs[rid]
			}
			if !hit {
				for _, c := range commentsByParent[rid] {
					if _, ok := matchedBlockIDs[strVal(c["id"])]; ok {
						hit = true
						break
					}
				}
			}
			if hit {
				filtered = append(filtered, r)
			}
		}
		return filtered, nil
	}
	var allIDs []string
	for _, r := range pool {
		rid := strVal(r["id"])
		allIDs = append(allIDs, rid)
		for _, c := range commentsByParent[rid] {
			allIDs = append(allIDs, strVal(c["id"]))
		}
	}
	preloaded := loadBlockTreesByPageIDsQ(db, scope, allIDs, true)
	for _, r := range pool {
		rid := strVal(r["id"])
		hit := strings.Contains(search.FoldSearch(plainTextOfMemoTree(preloaded[rid], titleOf)), q) || hasTagMatch(r)
		if !hit {
			for _, c := range commentsByParent[rid] {
				if strings.Contains(search.FoldSearch(plainTextOfMemoTree(preloaded[strVal(c["id"])], titleOf)), q) {
					hit = true
					break
				}
			}
		}
		if hit {
			filtered = append(filtered, r)
		}
	}
	return filtered, preloaded
}

func paginateMemoPool(pool []store.Row, filter, cursor, around string, limit int) ([]store.Row, any, bool) {
	keyOf := func(r store.Row) string {
		if filter == "trashed" {
			at := strVal(r["archived_at"])
			if at == "" {
				at = strVal(r["created_at"])
			}
			return at + "|" + strVal(r["id"])
		}
		return memoCursorKey(r)
	}
	startIdx := 0
	if cursor != "" {
		for i, r := range pool {
			if keyOf(r) == cursor {
				startIdx = i + 1
				break
			}
		}
	}
	endIdx := min(startIdx+limit, len(pool))
	var slice []store.Row
	if startIdx < len(pool) {
		slice = append([]store.Row(nil), pool[startIdx:endIdx]...)
	}
	hasMore := startIdx+len(slice) < len(pool)
	var nextCursor any
	if hasMore && len(slice) > 0 {
		nextCursor = keyOf(slice[len(slice)-1])
	}
	if around != "" {
		hasAround := false
		for _, r := range slice {
			if strVal(r["id"]) == around {
				hasAround = true
				break
			}
		}
		if !hasAround {
			for _, r := range pool {
				if strVal(r["id"]) == around {
					slice = append(slice, r)
					break
				}
			}
		}
	}
	return slice, nextCursor, hasMore
}

func (s *Service) ListPersonalMemos(actor store.Actor, space, filter, tag, queryText, cursor, around string, limit int) (map[string]any, error) {
	if limit <= 0 {
		limit = 30
	}
	if limit > 100 {
		limit = 100
	}
	if filter == "" {
		filter = "all"
	}
	tagFilter := normalizeMemoTag(tag)
	q := search.FoldSearch(strings.TrimSpace(queryText))

	personalScope := "user:" + actor.User.ID
	var matchedBlockIDs map[string]struct{}
	if q != "" && !strings.Contains(q, "\n") {
		if err := s.deps.Store.Search.Sync([]string{personalScope}); err != nil {
			return nil, err
		}
		var err error
		if matchedBlockIDs, err = s.deps.Store.Search.FindBlockMatchedPageIDsInScope(personalScope, q, false); err != nil {
			return nil, err
		}
	}

	var out map[string]any
	err := s.deps.Store.WithLock(func() error {
		db := s.deps.Store.DB
		scope, err := s.requirePersonalScopeQ(db, actor, false, space, "闪念")
		if err != nil {
			return err
		}
		topRows, commentsByParent, _ := loadAllPersonalMemoRowsQ(db, scope)
		var activeRows, trashedRows []store.Row
		pinnedCount, commentedCount, untaggedCount := 0, 0, 0
		for _, r := range topRows {
			if arch, _ := r["archived"].(bool); arch {
				trashedRows = append(trashedRows, r)
				continue
			}
			activeRows = append(activeRows, r)
			if b, _ := r["pinned"].(bool); b {
				pinnedCount++
			}
			if len(commentsByParent[strVal(r["id"])]) > 0 {
				commentedCount++
			}
			if len(rowStringSlice(r["tags"])) == 0 {
				untaggedCount++
			}
		}
		counts := map[string]int{
			"all": len(activeRows), "pinned": pinnedCount, "commented": commentedCount,
			"untagged": untaggedCount, "trashed": len(trashedRows),
		}
		var pool []store.Row
		switch filter {
		case "trashed":
			pool = append([]store.Row(nil), trashedRows...)
		case "pinned":
			for _, r := range activeRows {
				if b, _ := r["pinned"].(bool); b {
					pool = append(pool, r)
				}
			}
		case "commented":
			for _, r := range activeRows {
				if len(commentsByParent[strVal(r["id"])]) > 0 {
					pool = append(pool, r)
				}
			}
		case "untagged":
			for _, r := range activeRows {
				if len(rowStringSlice(r["tags"])) == 0 {
					pool = append(pool, r)
				}
			}
		default:
			pool = append([]store.Row(nil), activeRows...)
		}
		if tagFilter != "" {
			var filtered []store.Row
			for _, r := range pool {
				if memoMatchesTag(rowStringSlice(r["tags"]), tagFilter) {
					filtered = append(filtered, r)
				}
			}
			pool = filtered
		}
		sortMemoPool(pool, filter)
		titleOf := s.pageTitleResolverQ(db, actor)
		var preloaded map[string]core.BlockTree
		if q != "" {
			pool, preloaded = filterMemosByQueryQ(db, scope, pool, commentsByParent, q, matchedBlockIDs, titleOf)
		}
		slice, nextCursor, hasMore := paginateMemoPool(pool, filter, cursor, around, limit)
		var needed []string
		for _, r := range slice {
			rid := strVal(r["id"])
			needed = append(needed, rid)
			for _, c := range commentsByParent[rid] {
				needed = append(needed, strVal(c["id"]))
			}
		}
		trees := preloaded
		if trees == nil {
			trees = loadBlockTreesByPageIDsQ(db, scope, needed, true)
		}
		memos := make([]map[string]any, 0, len(slice))
		for _, r := range slice {
			rid := strVal(r["id"])
			cRows := commentsByParent[rid]
			entries := make([]struct {
				row  store.Row
				tree core.BlockTree
			}, len(cRows))
			for i, cr := range cRows {
				entries[i].row, entries[i].tree = cr, trees[strVal(cr["id"])]
			}
			memos = append(memos, serializeMemoDTO(r, trees[rid], entries, titleOf))
		}
		out = map[string]any{"memos": memos, "nextCursor": nextCursor, "hasMore": hasMore, "counts": counts}
		return nil
	})
	return out, err
}

func (s *Service) handleListMemos(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.actor(r)
	if err != nil {
		return err
	}
	qv := r.URL.Query()
	space := qv.Get("space")
	if space == "" {
		space = qv.Get("scope")
	}
	limit, _ := strconv.Atoi(qv.Get("limit"))
	out, err := s.ListPersonalMemos(actor, space, qv.Get("filter"), qv.Get("tag"), qv.Get("q"), qv.Get("cursor"), qv.Get("around"), limit)
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, 200, out)
	return nil
}
