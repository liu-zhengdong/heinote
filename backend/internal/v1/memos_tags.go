package v1

import (
	"net/http"
	"regexp"
	"sort"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/collab"
	"github.com/liu-zhengdong/heinote/backend/internal/core"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

const (
	maxMemoTags      = 50
	maxMemoTagLength = 40
)

var (
	reMemoTagBadChars = regexp.MustCompile(`[\s#.,，。!?！？:：;；)）\]】` + "`" + `'"\\]`)
	reMemoTagSegment  = regexp.MustCompile(`(^|[\s(（\[【])#([^\s#.,，。!?！？:：;；)）\]】` + "`" + `'"\\]{1,40})`)
	reMemoMultiSlash  = regexp.MustCompile(`/{2,}`)
	reMemoFencedCode  = regexp.MustCompile("(?s)```.*?```")
	reMemoInlineCode  = regexp.MustCompile("`[^`\n]*`")
	reMemoPageToken   = regexp.MustCompile(`\[\[page:([a-zA-Z0-9_-]+)\]\]`)
	reMemoMultiSpace  = regexp.MustCompile(`[ \t]{2,}`)
	reMemoTrailingSp  = regexp.MustCompile(`[ \t]+\n`)
)

// MemoTagNode mirrors src/core/memos.ts MemoTagNode.
type MemoTagNode struct {
	Path     string         `json:"path"`
	Name     string         `json:"name"`
	Count    int            `json:"count"`
	Children []*MemoTagNode `json:"children"`
}

func normalizeMemoTag(raw string) string {
	trimmed := strings.TrimLeft(strings.TrimSpace(raw), "#")
	if trimmed == "" {
		return ""
	}
	cleaned := strings.Trim(trimmed, "/")
	cleaned = reMemoMultiSlash.ReplaceAllString(cleaned, "/")
	if cleaned == "" || len([]rune(cleaned)) > maxMemoTagLength || reMemoTagBadChars.MatchString(cleaned) {
		return ""
	}
	return cleaned
}

func memoMatchesTag(memoTags []string, filterTag string) bool {
	target := normalizeMemoTag(filterTag)
	if target == "" {
		return false
	}
	prefix := target + "/"
	for _, t := range memoTags {
		if t == target || strings.HasPrefix(t, prefix) {
			return true
		}
	}
	return false
}

func extractMemoTagsFromText(text string) []string {
	masked := reMemoFencedCode.ReplaceAllStringFunc(text, func(s string) string {
		var b strings.Builder
		for _, r := range s {
			if r == '\n' {
				b.WriteRune('\n')
			} else {
				b.WriteByte(' ')
			}
		}
		return b.String()
	})
	masked = reMemoInlineCode.ReplaceAllStringFunc(masked, func(s string) string {
		return strings.Repeat(" ", len(s))
	})
	seen := map[string]bool{}
	var out []string
	for _, m := range reMemoTagSegment.FindAllStringSubmatch(masked, -1) {
		tag := normalizeMemoTag(m[2])
		if tag == "" || seen[tag] {
			continue
		}
		seen[tag] = true
		out = append(out, tag)
		if len(out) >= maxMemoTags {
			break
		}
	}
	return out
}

func extractTagsFromBlockTree(tree core.BlockTree) []string {
	seen := map[string]bool{}
	var out []string
	for _, blk := range core.BlocksInOrder(tree, nil) {
		if blk.Kind == "code" || blk.Kind == "equation" {
			continue
		}
		var sb strings.Builder
		for _, run := range blk.Content {
			if run.Mention != nil || (run.Marks != nil && run.Marks.Code) {
				continue
			}
			sb.WriteString(run.Text)
		}
		for _, tag := range extractMemoTagsFromText(sb.String()) {
			if !seen[tag] {
				seen[tag] = true
				out = append(out, tag)
				if len(out) >= maxMemoTags {
					return out
				}
			}
		}
	}
	return out
}

func rewriteTagInText(text, oldTag string, nextTag *string) string {
	target := normalizeMemoTag(oldTag)
	if target == "" {
		return text
	}
	var repl string
	if nextTag != nil {
		repl = normalizeMemoTag(*nextTag)
		if repl == "" {
			return text
		}
	}
	out := reMemoTagSegment.ReplaceAllStringFunc(text, func(full string) string {
		sub := reMemoTagSegment.FindStringSubmatch(full)
		if len(sub) < 3 {
			return full
		}
		prefix, rawTag := sub[1], sub[2]
		clean := normalizeMemoTag(rawTag)
		if clean == "" || (clean != target && !strings.HasPrefix(clean, target+"/")) {
			return full
		}
		if nextTag == nil {
			return prefix
		}
		rewritten := repl
		if strings.HasPrefix(clean, target+"/") {
			rewritten = repl + clean[len(target):]
		}
		return prefix + "#" + rewritten
	})
	if nextTag == nil {
		out = reMemoMultiSpace.ReplaceAllString(out, " ")
		out = reMemoTrailingSp.ReplaceAllString(out, "\n")
	}
	return out
}

func rewriteTagInBlockTree(tree core.BlockTree, oldTag string, nextTag *string) (core.BlockTree, bool) {
	changed := false
	nextByID := make(map[string]*core.Block, len(tree.ByID))
	for bid, blk := range tree.ByID {
		if blk.Kind == "code" || blk.Kind == "equation" {
			nextByID[bid] = blk
			continue
		}
		blkChanged := false
		nextContent := make(core.InlineContent, len(blk.Content))
		for i, run := range blk.Content {
			if run.Mention != nil || (run.Marks != nil && run.Marks.Code) || !strings.Contains(run.Text, "#") {
				nextContent[i] = run
				continue
			}
			rw := rewriteTagInText(run.Text, oldTag, nextTag)
			if rw != run.Text {
				blkChanged = true
				cp := run.Clone()
				cp.Text = rw
				nextContent[i] = cp
			} else {
				nextContent[i] = run
			}
		}
		if blkChanged {
			changed = true
			cp := *blk
			cp.Content = nextContent
			nextByID[bid] = &cp
		} else {
			nextByID[bid] = blk
		}
	}
	if !changed {
		return tree, false
	}
	return core.BlockTree{ByID: nextByID}, true
}

func buildMemoTagTree(tagLists [][]string) []*MemoTagNode {
	allPaths := map[string]bool{}
	for _, tags := range tagLists {
		for _, raw := range tags {
			tag := normalizeMemoTag(raw)
			if tag == "" {
				continue
			}
			parts := strings.Split(tag, "/")
			var acc strings.Builder
			for i, p := range parts {
				if i > 0 {
					acc.WriteByte('/')
				}
				acc.WriteString(p)
				allPaths[acc.String()] = true
			}
		}
	}
	sorted := make([]string, 0, len(allPaths))
	for p := range allPaths {
		sorted = append(sorted, p)
	}
	sort.Strings(sorted)
	nodes := make(map[string]*MemoTagNode, len(sorted))
	for _, p := range sorted {
		parts := strings.Split(p, "/")
		cnt := 0
		for _, tags := range tagLists {
			if memoMatchesTag(tags, p) {
				cnt++
			}
		}
		nodes[p] = &MemoTagNode{Path: p, Name: parts[len(parts)-1], Count: cnt, Children: []*MemoTagNode{}}
	}
	roots := make([]*MemoTagNode, 0)
	for _, p := range sorted {
		nd := nodes[p]
		slash := strings.LastIndex(p, "/")
		if slash < 0 {
			roots = append(roots, nd)
		} else if par := nodes[p[:slash]]; par != nil {
			par.Children = append(par.Children, nd)
		} else {
			roots = append(roots, nd)
		}
	}
	return roots
}

func readPinnedMemoTagsQ(st *store.Store, q store.Querier, scope string) []string {
	rec, _ := st.RecordQ(q, scope, "workspace_settings", "preferences")
	out := []string{}
	if rec == nil {
		return out
	}
	seen := map[string]bool{}
	for _, raw := range rowStringSlice(rec["pinned_memo_tags"]) {
		if t := normalizeMemoTag(raw); t != "" && !seen[t] {
			seen[t] = true
			out = append(out, t)
		}
	}
	return out
}

func writePinnedMemoTagsQ(st *store.Store, q store.Querier, scope string, tags []string) ([]string, error) {
	cur, _ := st.RecordQ(q, scope, "workspace_settings", "preferences")
	next := make(store.Row, len(cur)+1)
	for k, v := range cur {
		next[k] = v
	}
	norm := []string{}
	seen := map[string]bool{}
	for _, raw := range tags {
		if t := normalizeMemoTag(raw); t != "" && !seen[t] {
			seen[t] = true
			norm = append(norm, t)
		}
	}
	next["pinned_memo_tags"] = norm
	return norm, st.PutQ(q, scope, "workspace_settings", "preferences", next)
}

func tagTreeFromMemoRows(topRows []store.Row) []*MemoTagNode {
	var lists [][]string
	for _, r := range topRows {
		if arch, _ := r["archived"].(bool); arch {
			continue
		}
		lists = append(lists, rowStringSlice(r["tags"]))
	}
	return buildMemoTagTree(lists)
}

func memoCursorKey(row store.Row) string {
	pin := "0"
	if b, _ := row["pinned"].(bool); b {
		pin = "1"
	}
	return pin + "|" + strVal(row["created_at"]) + "|" + strVal(row["id"])
}

func (s *Service) handleGetMemoTags(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.actor(r)
	if err != nil {
		return err
	}
	space := r.URL.Query().Get("space")
	if space == "" {
		space = r.URL.Query().Get("scope")
	}
	var out map[string]any
	err = s.deps.Store.WithLock(func() error {
		scope, err := s.requirePersonalScopeQ(s.deps.Store.DB, actor, false, space, "闪念")
		if err != nil {
			return err
		}
		topRows, _, _ := loadAllPersonalMemoRowsQ(s.deps.Store.DB, scope)
		out = map[string]any{
			"tags":       tagTreeFromMemoRows(topRows),
			"pinnedTags": readPinnedMemoTagsQ(s.deps.Store, s.deps.Store.DB, scope),
		}
		return nil
	})
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, 200, out)
	return nil
}

func (s *Service) handlePutPinnedMemoTags(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.actor(r)
	if err != nil {
		return err
	}
	var input struct {
		Tags []string `json:"tags"`
	}
	if err := decodeBody(r, 64<<10, &input, true); err != nil {
		return err
	}
	if len(input.Tags) > 100 {
		return badReq("置顶标签过多。")
	}
	var pinned []string
	err = s.deps.Store.Collab.Transaction("", func(b *collab.Batch) error {
		scope, err := s.requirePersonalScopeQ(b.Tx, actor, true, "", "闪念")
		if err != nil {
			return err
		}
		pinned, err = writePinnedMemoTagsQ(s.deps.Store, b.Tx, scope, input.Tags)
		return err
	})
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, 200, map[string]any{"pinnedTags": pinned})
	return nil
}

func (s *Service) rewriteAllMemoTags(actor store.Actor, fromTag string, toTag *string, label string) (map[string]any, error) {
	var out map[string]any
	err := s.deps.Store.Collab.Transaction("", func(b *collab.Batch) error {
		tx := b.Tx
		st := s.deps.Store
		scope, err := s.requirePersonalScopeQ(tx, actor, true, "", "闪念")
		if err != nil {
			return err
		}
		topRows, commentsByParent, _ := loadAllPersonalMemoRowsQ(tx, scope)
		var candIDs []string
		for _, r := range topRows {
			rid := strVal(r["id"])
			if memoMatchesTag(rowStringSlice(r["tags"]), fromTag) {
				candIDs = append(candIDs, rid)
			}
			for _, c := range commentsByParent[rid] {
				if memoMatchesTag(rowStringSlice(c["tags"]), fromTag) {
					candIDs = append(candIDs, strVal(c["id"]))
				}
			}
		}
		trees := loadBlockTreesByPageIDsQ(tx, scope, candIDs, true)
		updated := 0
		now := httpx.NowISO()
		for _, rid := range candIDs {
			raw, _ := st.RecordQ(tx, scope, "pages", rid)
			if raw == nil {
				continue
			}
			rw, changed := rewriteTagInBlockTree(trees[rid], fromTag, toTag)
			if !changed {
				continue
			}
			page := core.PageFieldsOfRecord(rid, raw)
			if page == nil {
				continue
			}
			page.BlockTree = &rw
			page.Tags = extractTagsFromBlockTree(rw)
			page.UpdatedAt = now
			page.UpdatedBy = actor.AsAuthor()
			if err := s.SavePageTx(b, &actor, scope, page, label); err != nil {
				return err
			}
			updated++
		}
		pins := readPinnedMemoTagsQ(st, tx, scope)
		var nextPins []string
		for _, p := range pins {
			if p == fromTag || strings.HasPrefix(p, fromTag+"/") {
				if toTag != nil {
					if p == fromTag {
						nextPins = append(nextPins, *toTag)
					} else {
						nextPins = append(nextPins, *toTag+p[len(fromTag):])
					}
				}
			} else {
				nextPins = append(nextPins, p)
			}
		}
		savedPins, err := writePinnedMemoTagsQ(st, tx, scope, nextPins)
		if err != nil {
			return err
		}
		refTop, _, _ := loadAllPersonalMemoRowsQ(tx, scope)
		out = map[string]any{"updated": updated, "tags": tagTreeFromMemoRows(refTop), "pinnedTags": savedPins}
		return nil
	})
	return out, err
}

func (s *Service) handleRenameMemoTag(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.actor(r)
	if err != nil {
		return err
	}
	var input struct {
		From string `json:"from"`
		To   string `json:"to"`
	}
	if err := decodeBody(r, 64<<10, &input, true); err != nil {
		return err
	}
	fromTag, toTag := normalizeMemoTag(input.From), normalizeMemoTag(input.To)
	if fromTag == "" || toTag == "" {
		return badReq("标签名称无效。")
	}
	out, err := s.rewriteAllMemoTags(actor, fromTag, &toTag, "重命名了闪念标签")
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, 200, out)
	return nil
}

func (s *Service) handleDeleteMemoTag(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.actor(r)
	if err != nil {
		return err
	}
	var input struct {
		Tag string `json:"tag"`
	}
	if err := decodeBody(r, 64<<10, &input, true); err != nil {
		return err
	}
	target := normalizeMemoTag(input.Tag)
	if target == "" {
		return badReq("标签名称无效。")
	}
	out, err := s.rewriteAllMemoTags(actor, target, nil, "移除了闪念标签")
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, 200, out)
	return nil
}

// ListPersonalMemos mirrors server/memos.ts listPersonalMemos.
