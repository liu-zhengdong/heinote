package v1

import (
	"encoding/json"
	"net/http"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/core"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/search"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

const todoColorLabelMaxLen = 24

var (
	reDateKey         = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}$`)
	reGenericFileName = regexp.MustCompile(`(?i)^(?:image|pasted[-_ ]?image|blob|file)(?:\.[a-z0-9]{1,8})?$`)
)

func parseISOTimestamp(raw string) (string, error) {
	for _, layout := range []string{time.RFC3339Nano, time.RFC3339} {
		if t, err := time.Parse(layout, raw); err == nil {
			return t.UTC().Format("2006-01-02T15:04:05.000Z"), nil
		}
	}
	return "", badReq("时间格式无效，请提供合法的 ISO 时间。")
}

func localDateKey(iso string, tzOffsetMinutes int) string {
	var t time.Time
	var err error
	for _, layout := range []string{time.RFC3339Nano, time.RFC3339} {
		t, err = time.Parse(layout, iso)
		if err == nil {
			break
		}
	}
	if err != nil {
		return ""
	}
	// Matches JS Date.getTimezoneOffset(): (UTC - local) in minutes, so UTC+8 is -480.
	shifted := t.UTC().Add(-time.Duration(tzOffsetMinutes) * time.Minute)
	return shifted.Format("2006-01-02")
}

func normalizeLinkedPageIDs(raw any) []string {
	arr, ok := raw.([]any)
	if !ok {
		if ss, ok2 := raw.([]string); ok2 {
			arr = make([]any, len(ss))
			for i, s := range ss {
				arr[i] = s
			}
		} else {
			return []string{}
		}
	}
	out := make([]string, 0, len(arr))
	seen := map[string]bool{}
	for _, x := range arr {
		s, ok := x.(string)
		if !ok {
			continue
		}
		t := strings.TrimSpace(s)
		if t != "" && !seen[t] {
			seen[t] = true
			out = append(out, t)
		}
	}
	return out
}

func normalizeTodoColorLabels(raw any) map[string]string {
	out := map[string]string{}
	m, ok := raw.(map[string]any)
	if !ok {
		if ms, ok2 := raw.(map[string]string); ok2 {
			for k, v := range ms {
				t := strings.TrimSpace(v)
				if core.IsColorName(k) && t != "" {
					if r := []rune(t); len(r) > todoColorLabelMaxLen {
						t = string(r[:todoColorLabelMaxLen])
					}
					out[k] = t
				}
			}
		}
		return out
	}
	for k, v := range m {
		s, ok := v.(string)
		if !ok || !core.IsColorName(k) {
			continue
		}
		t := strings.TrimSpace(s)
		if t == "" {
			continue
		}
		if r := []rune(t); len(r) > todoColorLabelMaxLen {
			t = string(r[:todoColorLabelMaxLen])
		}
		out[k] = t
	}
	return out
}

func trimTodoTitleContent(content core.InlineContent) core.InlineContent {
	norm := core.TitleRuns(content)
	plain := core.InlinePlainText(norm)
	trimmed := strings.TrimSpace(plain)
	if trimmed == "" {
		return core.InlineContent{}
	}
	// Strip leading/trailing whitespace by character count in UTF-16 units.
	start := len(plain) - len(strings.TrimLeft(plain, " \t\n\r"))
	end := len(strings.TrimRight(plain, " \t\n\r"))
	u16Start := utf16LenLocal(plain[:start])
	u16End := utf16LenLocal(plain[:end])
	return core.TitleRuns(core.SliceInlineContent(norm, u16Start, u16End))
}

func utf16LenLocal(s string) int {
	n := 0
	for _, r := range s {
		if r >= 0x10000 {
			n += 2
		} else {
			n++
		}
	}
	return n
}

func titleContentOfTodoRow(row store.Row) core.InlineContent {
	runs := core.TitleRuns(core.ContentOfRuns(row["title_content"]))
	if len(runs) > 0 {
		return runs
	}
	if t := strVal(row["title"]); t != "" {
		return core.TitleRuns(core.InlineFromText(t, nil))
	}
	return core.InlineContent{}
}

func titleOfTodoRow(row store.Row) string {
	if t := core.InlinePlainText(titleContentOfTodoRow(row)); t != "" {
		return t
	}
	return strVal(row["title"])
}

func plainTextOfTodoTree(tree core.BlockTree, titleOf func(string) string) string {
	if !core.HasBlockTreeContent(tree) {
		return ""
	}
	desc := core.ReadableDescriber(titleOf)
	var lines []string
	for _, blk := range core.BlocksInOrder(tree, nil) {
		words := core.InlineReadableText(blk.Content, desc)
		switch {
		case blk.Kind == "todo":
			chk := " "
			if blk.Checked != nil && *blk.Checked {
				chk = "x"
			}
			lines = append(lines, "- ["+chk+"] "+words)
		case blk.Kind == "file" && blk.File != nil:
			if words != "" {
				lines = append(lines, words+" ("+blk.File.Name+")")
			} else {
				lines = append(lines, blk.File.Name)
			}
		case words != "":
			lines = append(lines, words)
		}
	}
	return strings.Join(lines, "\n")
}

func (s *Service) validateLinkedPageIDsQ(q store.Querier, actor store.Actor, rawIDs []string, allowedExisting map[string]bool) ([]string, error) {
	uniq := normalizeLinkedPageIDs(rawIDs)
	if len(uniq) > 30 {
		return nil, badReq("单条待办最多关联 30 篇页面。")
	}
	for _, pid := range uniq {
		if allowedExisting[pid] {
			continue
		}
		rec, sc := s.PageRecordQ(q, actor, pid)
		if rec == nil || strVal(rec["kind"]) == "memo" || strVal(rec["kind"]) == "todo" || rec["purging"] == true {
			return nil, badReq("关联页面不存在或不可引用。")
		}
		if _, purging := s.deps.Store.PageTrashStateQ(q, sc, pid); purging {
			return nil, badReq("关联页面正在清理，无法引用。")
		}
	}
	return uniq, nil
}

func (s *Service) createLinkedPageResolverQ(q store.Querier, actor store.Actor) func([]string) []map[string]any {
	cache := map[string]map[string]any{}
	resolveOne := func(pid string) map[string]any {
		if dto, ok := cache[pid]; ok {
			return dto
		}
		rec, sc := s.PageRecordQ(q, actor, pid)
		var dto map[string]any
		if rec == nil || strVal(rec["kind"]) == "memo" || strVal(rec["kind"]) == "todo" || rec["purging"] == true {
			dto = map[string]any{"pageId": pid, "title": "已删除页面", "icon": "", "status": "deleted"}
		} else {
			arch, purging := s.deps.Store.PageTrashStateQ(q, sc, pid)
			if purging {
				dto = map[string]any{"pageId": pid, "title": "已删除页面", "icon": "", "status": "deleted"}
			} else {
				status := "active"
				if arch {
					status = "trashed"
				}
				title := titleOfTodoRow(rec)
				if title == "" {
					title = "Untitled"
				}
				dto = map[string]any{"pageId": pid, "title": title, "icon": strVal(rec["icon"]), "status": status}
			}
		}
		cache[pid] = dto
		return dto
	}
	return func(ids []string) []map[string]any {
		uniq := normalizeLinkedPageIDs(ids)
		out := make([]map[string]any, len(uniq))
		for i, id := range uniq {
			out[i] = resolveOne(id)
		}
		return out
	}
}

func todoOrderOf(row store.Row) float64 {
	if f, ok := asFiniteFloat(row["todo_order"]); ok {
		return f
	}
	return 0
}

func (s *Service) appendTodoAttachmentsQ(q store.Querier, actor store.Actor, scope string, tree core.BlockTree, atts []any) (core.BlockTree, error) {
	if len(atts) == 0 {
		return tree, nil
	}
	byID := make(map[string]*core.Block, len(tree.ByID)+len(atts))
	for k, v := range tree.ByID {
		byID[k] = v
	}
	order := core.LastRootOrder(tree) + core.BlockOrderStep
	for _, rawFile := range atts {
		sf, err := s.CheckedStoredFileQ(q, actor, scope, rawFile, false)
		if err != nil {
			return core.BlockTree{}, err
		}
		bid := httpx.NewUUID()
		if core.IsImageType(sf.Type) {
			b := core.CreateBlock(bid, "text", core.CreateBlockOptions{Order: &order})
			b.Content = core.InlineContent{{Text: core.MentionChar, Mention: &core.Mention{Kind: "image", File: sf}}}
			byID[bid] = b
		} else {
			b := core.CreateBlock(bid, "file", core.CreateBlockOptions{Order: &order})
			b.File = sf
			byID[bid] = b
		}
		order += core.BlockOrderStep
	}
	return core.BlockTree{ByID: byID}, nil
}

func stripStandaloneAttachmentBlocks(tree core.BlockTree) core.BlockTree {
	nextByID := make(map[string]*core.Block, len(tree.ByID))
	for bid, blk := range tree.ByID {
		if blk.Kind == "file" {
			continue
		}
		onlyMedia := len(blk.Content) > 0
		for _, r := range blk.Content {
			if r.Mention != nil && (r.Mention.Kind == "image" || r.Mention.Kind == "file") {
				continue
			}
			if r.Mention == nil && strings.TrimSpace(r.Text) == "" {
				continue
			}
			onlyMedia = false
			break
		}
		if onlyMedia {
			continue
		}
		nextByID[bid] = blk
	}
	return core.BlockTree{ByID: nextByID}
}

func normalizeTodoTitleInput(raw map[string]any) (core.InlineContent, error) {
	if tc, has := raw["titleContent"]; has && tc != nil {
		runs := trimTodoTitleContent(core.ContentOfRuns(tc))
		if len([]rune(core.InlinePlainText(runs))) > 500 {
			return nil, badReq("待办标题不能超过 500 个字符。")
		}
		return runs, nil
	}
	if tv, has := raw["title"]; has {
		ts := strings.TrimSpace(strVal(tv))
		if len([]rune(ts)) > 500 {
			return nil, badReq("待办标题不能超过 500 个字符。")
		}
		if ts == "" {
			return core.InlineContent{}, nil
		}
		linked := core.LinkifyContent(core.InlineFromText(ts, nil), 0, utf16LenLocal(ts))
		return trimTodoTitleContent(linked), nil
	}
	return core.InlineContent{}, nil
}

func fallbackTitleForTodo(tree core.BlockTree, atts []*core.StoredFile, titleOf func(string) string) core.InlineContent {
	if len(atts) > 0 {
		first := atts[0]
		clean := strings.TrimSpace(first.Name)
		label := "附件待办"
		if clean != "" && !reGenericFileName.MatchString(clean) {
			r := []rune(clean)
			label = string(r[:min(120, len(r))])
		} else if core.IsImageType(first.Type) {
			label = "图片待办"
		}
		return core.TitleRuns(core.InlineFromText(label, nil))
	}
	for _, line := range strings.Split(plainTextOfTodoTree(tree, titleOf), "\n") {
		if t := strings.TrimSpace(line); t != "" {
			r := []rune(t)
			return core.TitleRuns(core.InlineFromText(string(r[:min(120, len(r))]), nil))
		}
	}
	return core.TitleRuns(core.InlineFromText("待办", nil))
}

func loadAllPersonalTodoRowsQ(q store.Querier, scope string) []store.Row {
	rows, err := q.Query("SELECT value FROM records WHERE scope=? AND collection='pages' AND json_extract(value,'$.kind')='todo'", scope)
	if err != nil {
		return nil
	}
	defer rows.Close()
	var out []store.Row
	for rows.Next() {
		var raw string
		if rows.Scan(&raw) != nil {
			continue
		}
		var m store.Row
		if json.Unmarshal([]byte(raw), &m) != nil || m["purging"] == true {
			continue
		}
		out = append(out, m)
	}
	return out
}

func serializeTodoDTO(row store.Row, tree core.BlockTree, resolveLinked func([]string) []map[string]any, titleOf func(string) string) map[string]any {
	linkedIDs := normalizeLinkedPageIDs(row["linked_page_ids"])
	var completedAt any
	completed := false
	if ca := strVal(row["completed_at"]); ca != "" {
		completedAt = ca
		completed = true
	}
	titleContent := titleContentOfTodoRow(row)
	title := core.InlinePlainText(titleContent)
	if title == "" {
		title = titleOfTodoRow(row)
	}
	effTree := core.BlockTree{ByID: map[string]*core.Block{}}
	noteMD := ""
	if core.HasBlockTreeContent(tree) {
		effTree = tree
		noteMD = core.BlockTreeToMarkdown(effTree, titleOf, personalFileHref, nil)
	}
	var colorVal any
	if c := core.NormalizeTodoColor(strVal(row["color"])); c != "" {
		colorVal = c
	}
	var archAt any
	if s := strVal(row["archived_at"]); s != "" {
		archAt = s
	}
	pinned, _ := row["pinned"].(bool)
	archived, _ := row["archived"].(bool)
	return map[string]any{
		"id":            strVal(row["id"]),
		"title":         title,
		"titleContent":  titleContent,
		"note":          plainTextOfTodoTree(effTree, titleOf),
		"noteMarkdown":  noteMD,
		"blockTree":     effTree,
		"attachments":   attachmentsFromTree(effTree),
		"pinned":        pinned,
		"order":         todoOrderOf(row),
		"color":         colorVal,
		"linkedPageIds": linkedIDs,
		"linkedPages":   resolveLinked(linkedIDs),
		"completed":     completed,
		"completedAt":   completedAt,
		"archived":      archived,
		"archivedAt":    archAt,
		"createdAt":     strVal(row["created_at"]),
		"updatedAt":     strVal(row["updated_at"]),
	}
}

func readTodoColorLabelsQ(st *store.Store, q store.Querier, scope string) map[string]string {
	rec, _ := st.RecordQ(q, scope, "workspace_settings", "preferences")
	if rec == nil {
		return map[string]string{}
	}
	return normalizeTodoColorLabels(rec["todo_color_labels"])
}

// ListPersonalTodosOptions configures ListPersonalTodos.
type ListPersonalTodosOptions struct {
	Space    string
	Status   string
	Date     string
	From     string
	To       string
	PageID   string
	Color    string
	Query    string
	TzOffset int
	Limit    int
}

func buildTodoPool(status string, opts ListPersonalTodosOptions, activeRows, completedRows, trashedRows []store.Row, mentioningIDs map[string]struct{}) []store.Row {
	sortActive := func(list []store.Row) {
		sort.Slice(list, func(i, j int) bool {
			pi, pj := 0, 0
			if list[i]["pinned"] == true {
				pi = 1
			}
			if list[j]["pinned"] == true {
				pj = 1
			}
			if pi != pj {
				return pi > pj
			}
			if oi, oj := todoOrderOf(list[i]), todoOrderOf(list[j]); oi != oj {
				return oi < oj
			}
			if ci, cj := strVal(list[i]["created_at"]), strVal(list[j]["created_at"]); ci != cj {
				return ci > cj
			}
			return strVal(list[i]["id"]) < strVal(list[j]["id"])
		})
	}
	sortCompleted := func(list []store.Row) {
		sort.Slice(list, func(i, j int) bool {
			if ai, aj := strVal(list[i]["completed_at"]), strVal(list[j]["completed_at"]); ai != aj {
				return ai > aj
			}
			if ci, cj := strVal(list[i]["created_at"]), strVal(list[j]["created_at"]); ci != cj {
				return ci > cj
			}
			return strVal(list[i]["id"]) < strVal(list[j]["id"])
		})
	}
	var pool []store.Row
	switch {
	case status == "trashed":
		pool = append([]store.Row(nil), trashedRows...)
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
	case status == "active":
		pool = append([]store.Row(nil), activeRows...)
		sortActive(pool)
	case status == "completed" || opts.Date != "" || opts.From != "" || opts.To != "":
		pool = append([]store.Row(nil), completedRows...)
		sortCompleted(pool)
	default:
		a, c := append([]store.Row(nil), activeRows...), append([]store.Row(nil), completedRows...)
		sortActive(a)
		sortCompleted(c)
		pool = append(a, c...)
	}
	if opts.Date != "" || opts.From != "" || opts.To != "" {
		var filtered []store.Row
		for _, r := range pool {
			ca := strVal(r["completed_at"])
			key := localDateKey(ca, opts.TzOffset)
			if ca == "" || key == "" || (opts.Date != "" && key != opts.Date) || (opts.From != "" && key < opts.From) || (opts.To != "" && key > opts.To) {
				continue
			}
			filtered = append(filtered, r)
		}
		pool = filtered
	}
	if opts.Color != "" {
		var filtered []store.Row
		for _, r := range pool {
			c := core.NormalizeTodoColor(strVal(r["color"]))
			if (opts.Color == "none" && c == "") || c == opts.Color {
				filtered = append(filtered, r)
			}
		}
		pool = filtered
	}
	if opts.PageID != "" {
		var filtered []store.Row
		for _, r := range pool {
			if slices.Contains(normalizeLinkedPageIDs(r["linked_page_ids"]), opts.PageID) {
				filtered = append(filtered, r)
			} else if _, ok := mentioningIDs[strVal(r["id"])]; ok {
				filtered = append(filtered, r)
			}
		}
		pool = filtered
	}
	return pool
}

func filterTodosByQueryQ(db store.Querier, scope string, pool []store.Row, q string, matchedBlockIDs map[string]struct{}, resolveLinked func([]string) []map[string]any, titleOf func(string) string) ([]store.Row, map[string]core.BlockTree) {
	hasLinkedTitle := func(r store.Row) bool {
		for _, ref := range resolveLinked(normalizeLinkedPageIDs(r["linked_page_ids"])) {
			if strings.Contains(search.FoldSearch(strVal(ref["title"])), q) {
				return true
			}
		}
		return false
	}
	var filtered []store.Row
	if matchedBlockIDs != nil {
		for _, r := range pool {
			rid := strVal(r["id"])
			hit := strings.Contains(search.FoldSearch(titleOfTodoRow(r)), q)
			if !hit {
				_, hit = matchedBlockIDs[rid]
			}
			if !hit {
				hit = hasLinkedTitle(r)
			}
			if hit {
				filtered = append(filtered, r)
			}
		}
		return filtered, nil
	}
	ids := make([]string, len(pool))
	for i, r := range pool {
		ids[i] = strVal(r["id"])
	}
	preloaded := loadBlockTreesByPageIDsQ(db, scope, ids, false)
	for _, r := range pool {
		rid := strVal(r["id"])
		hit := strings.Contains(search.FoldSearch(titleOfTodoRow(r)), q) ||
			strings.Contains(search.FoldSearch(plainTextOfTodoTree(preloaded[rid], titleOf)), q) ||
			hasLinkedTitle(r)
		if !hit {
			for _, f := range attachmentsFromTree(preloaded[rid]) {
				if strings.Contains(search.FoldSearch(f.Name), q) {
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

// ListPersonalTodos mirrors server/todos.ts listPersonalTodos.
func (s *Service) ListPersonalTodos(actor store.Actor, opts ListPersonalTodosOptions) (map[string]any, error) {
	if opts.TzOffset < -840 || opts.TzOffset > 840 {
		return nil, badReq("tzOffset 参数无效。")
	}
	for name, val := range map[string]string{"date": opts.Date, "from": opts.From, "to": opts.To} {
		if val != "" && !reDateKey.MatchString(val) {
			return nil, badReq(name + " 格式须为 YYYY-MM-DD。")
		}
	}
	if opts.Color != "" && opts.Color != "none" && !core.IsColorName(opts.Color) {
		return nil, badReq("color 参数无效。")
	}
	status := opts.Status
	if status != "active" && status != "completed" && status != "all" && status != "trashed" {
		status = "all"
	}
	limit := opts.Limit
	if limit <= 0 {
		limit = 100
	}
	if limit > 200 {
		limit = 200
	}
	q := search.FoldSearch(strings.TrimSpace(opts.Query))
	personalScope := "user:" + actor.User.ID

	var mentioningIDs, matchedBlockIDs map[string]struct{}
	if opts.PageID != "" || (q != "" && !strings.Contains(q, "\n")) {
		if err := s.deps.Store.Search.Sync([]string{personalScope}); err != nil {
			return nil, err
		}
	}
	if opts.PageID != "" {
		var err error
		if mentioningIDs, err = s.deps.Store.Search.FindPageIDsMentioning(personalScope, opts.PageID); err != nil {
			return nil, err
		}
	}
	if q != "" && !strings.Contains(q, "\n") {
		var err error
		if matchedBlockIDs, err = s.deps.Store.Search.FindBlockMatchedPageIDsInScope(personalScope, q, true); err != nil {
			return nil, err
		}
	}

	var out map[string]any
	err := s.deps.Store.WithLock(func() error {
		db := s.deps.Store.DB
		scope, err := s.requirePersonalScopeQ(db, actor, false, opts.Space, "待办")
		if err != nil {
			return err
		}
		allRows := loadAllPersonalTodoRowsQ(db, scope)
		var activeRows, completedRows, trashedRows []store.Row
		dayCounts := map[string]int{}
		for _, r := range allRows {
			if r["archived"] == true {
				trashedRows = append(trashedRows, r)
			} else if ca := strVal(r["completed_at"]); ca != "" {
				completedRows = append(completedRows, r)
				if key := localDateKey(ca, opts.TzOffset); key != "" {
					dayCounts[key]++
				}
			} else {
				activeRows = append(activeRows, r)
			}
		}
		dayKeys := make([]string, 0, len(dayCounts))
		for k := range dayCounts {
			dayKeys = append(dayKeys, k)
		}
		sort.Sort(sort.Reverse(sort.StringSlice(dayKeys)))
		days := make([]map[string]any, len(dayKeys))
		for i, k := range dayKeys {
			days[i] = map[string]any{"date": k, "count": dayCounts[k]}
		}

		pool := buildTodoPool(status, opts, activeRows, completedRows, trashedRows, mentioningIDs)
		resolveLinked := s.createLinkedPageResolverQ(db, actor)
		titleOf := s.pageTitleResolverQ(db, actor)
		var preloaded map[string]core.BlockTree
		if q != "" {
			pool, preloaded = filterTodosByQueryQ(db, scope, pool, q, matchedBlockIDs, resolveLinked, titleOf)
		}
		sliced := pool[:min(limit, len(pool))]
		ids := make([]string, len(sliced))
		for i, r := range sliced {
			ids[i] = strVal(r["id"])
		}
		trees := preloaded
		if trees == nil {
			trees = loadBlockTreesByPageIDsQ(db, scope, ids, false)
		}
		todos := make([]map[string]any, len(sliced))
		for i, r := range sliced {
			todos[i] = serializeTodoDTO(r, trees[strVal(r["id"])], resolveLinked, titleOf)
		}
		out = map[string]any{
			"todos":       todos,
			"counts":      map[string]int{"active": len(activeRows), "completed": len(completedRows), "trashed": len(trashedRows)},
			"days":        days,
			"colorLabels": readTodoColorLabelsQ(s.deps.Store, db, scope),
		}
		return nil
	})
	return out, err
}

func (s *Service) handleListTodos(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.actor(r)
	if err != nil {
		return err
	}
	qv := r.URL.Query()
	space := qv.Get("space")
	if space == "" {
		space = qv.Get("scope")
	}
	tz := 0
	if rawTZ := qv.Get("tzOffset"); rawTZ != "" {
		n, err := strconv.Atoi(rawTZ)
		if err != nil {
			return badReq("tzOffset 参数无效。")
		}
		tz = n
	}
	limit, _ := strconv.Atoi(qv.Get("limit"))
	out, err := s.ListPersonalTodos(actor, ListPersonalTodosOptions{
		Space: space, Status: qv.Get("status"), Date: strings.TrimSpace(qv.Get("date")),
		From: strings.TrimSpace(qv.Get("from")), To: strings.TrimSpace(qv.Get("to")),
		PageID: strings.TrimSpace(qv.Get("pageId")), Color: strings.TrimSpace(qv.Get("color")),
		Query: qv.Get("q"), TzOffset: tz, Limit: limit,
	})
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, 200, out)
	return nil
}
