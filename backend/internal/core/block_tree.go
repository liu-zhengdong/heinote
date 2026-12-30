package core

import (
	"math"
	"regexp"
	"sort"
	"strings"
	"unicode"
)

/* ── Block Tree (src/core/block-tree.ts + typst/slides helpers) ───────────── */

// CreateBlockOptions mirrors the options bag of src/core/block-tree.ts createBlock.
type CreateBlockOptions struct {
	ParentID *string
	Order    *float64
	Content  InlineContent
	Checked  *bool
	Language *string
	Color    string
	Icon     string
	File     any
	Width    any
	Align    string
	Name     string
	Table    any
	Embed    any
	Frame    any
	Shape    any
	Edge     any
	Ink      any
	Excerpt  any
	Slide    any
}

var reCollapseWS = regexp.MustCompile(`\s+`)

// NormalizeBlockName matches src/core/block-tree.ts normalizeBlockName.
func NormalizeBlockName(value string) string {
	cleaned := strings.TrimSpace(reCollapseWS.ReplaceAllString(value, " "))
	if utf16Len(cleaned) > 120 {
		cleaned = utf16Slice(cleaned, 0, 120)
	}
	return cleaned
}

// CreateBlock matches src/core/block-tree.ts createBlock.
func CreateBlock(id, kind string, opts CreateBlockOptions) *Block {
	if kind == "" {
		kind = "text"
	}
	order := float64(BlockOrderStep)
	if opts.Order != nil && !math.IsNaN(*opts.Order) && !math.IsInf(*opts.Order, 0) {
		order = *opts.Order
	}
	blk := &Block{
		ID:       id,
		Kind:     kind,
		ParentID: opts.ParentID,
		Order:    order,
		Content:  NormalizeInlineContent(opts.Content),
		Checked:  opts.Checked,
		Language: opts.Language,
	}
	if IsContentColor(opts.Color) {
		blk.Color = opts.Color
	}
	if opts.Icon != "" && utf16Len(opts.Icon) <= 16 {
		blk.Icon = opts.Icon
	}
	if f := NormalizeStoredFile(opts.File); f != nil {
		blk.File = f
	}
	if w := NormalizeImageWidth(opts.Width); w != nil {
		blk.Width = w
	}
	if opts.Align == "center" || opts.Align == "right" {
		blk.Align = opts.Align
	}
	if kind == "page" || kind == "code" || kind == "file" {
		if n := NormalizeBlockName(opts.Name); n != "" {
			blk.Name = n
		}
	}
	if kind == "table" {
		t := NormalizeSimpleTable(opts.Table)
		blk.Table = &t
	}
	if kind == "embed" {
		blk.Embed = NormalizeEmbed(opts.Embed)
	}
	blk.Frame = NormalizeCanvasFrame(opts.Frame)
	if kind == "canvas_shape" {
		blk.Shape = NormalizeCanvasShape(opts.Shape)
	}
	if kind == "canvas_edge" {
		blk.Edge = NormalizeCanvasEdge(opts.Edge)
	}
	if kind == "canvas_ink" {
		blk.Ink = NormalizeCanvasInk(opts.Ink)
	}
	if kind == "canvas_card" {
		blk.Excerpt = NormalizeCanvasExcerpt(opts.Excerpt)
	}
	if kind == "slide" {
		blk.Slide = NormalizeSlideMeta(opts.Slide)
	}
	return blk
}

// CreateTypstSourceBlock matches src/core/typst.ts createTypstSourceBlock.
func CreateTypstSourceBlock(id, source, name string, order float64) *Block {
	if name == "" {
		name = "main.typ"
	}
	if order == 0 {
		order = BlockOrderStep
	}
	content := InlineContent{}
	if source != "" {
		content = InlineContent{{Text: source}}
	}
	return &Block{
		ID:       id,
		Kind:     "code",
		ParentID: nil,
		Order:    order,
		Language: strPtr("typst"),
		Name:     normalizeTypstSourceName(name),
		Content:  content,
	}
}

func normalizeTypstPath(raw, fallback string) string {
	s := strings.ReplaceAll(strings.TrimSpace(raw), `\`, "/")
	s = strings.TrimLeft(s, "/")
	var kept []string
	for _, seg := range strings.Split(s, "/") {
		seg = strings.TrimSpace(seg)
		if seg != "" && seg != "." && seg != ".." {
			kept = append(kept, seg)
		}
	}
	if len(kept) == 0 {
		return fallback
	}
	return strings.Join(kept, "/")
}

func normalizeTypstSourceName(raw string) string {
	base := normalizeTypstPath(raw, "main.typ")
	if strings.HasSuffix(strings.ToLower(base), ".typ") {
		return base
	}
	return base + ".typ"
}

var (
	reTypstLetTitle = regexp.MustCompile(`^#let\s+title\s*=\s*"([^"]+)"`)
	reTypstBoldText = regexp.MustCompile(`^#text\([^)]*weight:\s*"bold"[^)]*\)\[([^\]]+)\]`)
	reTypstHeading  = regexp.MustCompile(`^=+\s+(.+)$`)
)

func clipTypstTitle(text string, maxChars int) string {
	if utf16Len(text) <= maxChars {
		return text
	}
	return strings.TrimRightFunc(utf16Slice(text, 0, maxChars-1), unicode.IsSpace) + "…"
}

// ExtractTypstTitle matches src/core/typst.ts extractTypstTitle.
func ExtractTypstTitle(source string, maxChars int) string {
	if maxChars <= 0 {
		maxChars = 60
	}
	lines := strings.Split(normalizeLineEndings(source), "\n")
	for _, raw := range lines {
		line := strings.TrimSpace(raw)
		if m := reTypstLetTitle.FindStringSubmatch(line); m != nil && strings.TrimSpace(m[1]) != "" {
			return clipTypstTitle(strings.TrimSpace(m[1]), maxChars)
		}
		if m := reTypstBoldText.FindStringSubmatch(line); m != nil && strings.TrimSpace(m[1]) != "" {
			return clipTypstTitle(strings.TrimSpace(m[1]), maxChars)
		}
	}
	for _, raw := range lines {
		line := strings.TrimSpace(raw)
		if m := reTypstHeading.FindStringSubmatch(line); m != nil && strings.TrimSpace(m[1]) != "" {
			return clipTypstTitle(strings.TrimSpace(m[1]), maxChars)
		}
	}
	for _, raw := range lines {
		line := strings.TrimSpace(raw)
		if line == "" || strings.HasPrefix(line, "//") || strings.HasPrefix(line, "#") || line == "]" || line == ")" || line == "}" {
			continue
		}
		return clipTypstTitle(line, maxChars)
	}
	return ""
}

// OrderedBlocks returns children of parentID sorted by (order, id).
func OrderedBlocks(tree BlockTree, parentID *string) []*Block {
	var siblings []*Block
	for _, blk := range tree.ByID {
		if parentID == nil {
			if blk.ParentID == nil {
				siblings = append(siblings, blk)
			}
		} else if blk.ParentID != nil && *blk.ParentID == *parentID {
			siblings = append(siblings, blk)
		}
	}
	sort.Slice(siblings, func(i, j int) bool {
		if siblings[i].Order != siblings[j].Order {
			return siblings[i].Order < siblings[j].Order
		}
		return siblings[i].ID < siblings[j].ID
	})
	return siblings
}

// BlocksInOrder returns all reachable blocks under parentID in pre-order DFS.
func BlocksInOrder(tree BlockTree, parentID *string) []*Block {
	var out []*Block
	seen := make(map[string]struct{})
	var walk func(pid *string)
	walk = func(pid *string) {
		for _, blk := range OrderedBlocks(tree, pid) {
			if _, ok := seen[blk.ID]; ok {
				continue
			}
			seen[blk.ID] = struct{}{}
			out = append(out, blk)
			id := blk.ID
			walk(&id)
		}
	}
	walk(parentID)
	return out
}

// DescendantsOf returns all descendants of blockID in BFS order.
func DescendantsOf(tree BlockTree, blockID string) []*Block {
	var out []*Block
	queue := []string{blockID}
	seen := make(map[string]struct{})
	for len(queue) > 0 {
		pid := queue[0]
		queue = queue[1:]
		if pid == "" {
			continue
		}
		if _, ok := seen[pid]; ok {
			continue
		}
		seen[pid] = struct{}{}
		for _, ch := range OrderedBlocks(tree, &pid) {
			out = append(out, ch)
			queue = append(queue, ch.ID)
		}
	}
	return out
}

// HasBlockTreeContent matches src/core/block-tree.ts hasBlockTreeContent.
func HasBlockTreeContent(tree BlockTree) bool {
	for _, blk := range tree.ByID {
		if blk.Kind == "divider" || blk.Kind == "table" {
			return true
		}
		if blk.Kind == "file" && blk.File != nil {
			return true
		}
		if blk.Kind == "embed" && blk.Embed != nil {
			return true
		}
		for _, run := range blk.Content {
			if run.Mention != nil || strings.TrimSpace(run.Text) != "" {
				return true
			}
		}
	}
	return false
}

// IsBlankBody matches src/core/block-tree.ts isBlankBody.
func IsBlankBody(tree BlockTree) bool {
	if len(tree.ByID) != 1 {
		return false
	}
	for _, blk := range tree.ByID {
		if blk.Kind != "text" {
			return false
		}
		for _, run := range blk.Content {
			if run.Text != "" {
				return false
			}
		}
		return true
	}
	return false
}

// LastRootOrder matches src/core/block-tree.ts lastRootOrder.
func LastRootOrder(tree BlockTree) float64 {
	roots := OrderedBlocks(tree, nil)
	if len(roots) == 0 {
		return BlockOrderStep
	}
	return roots[len(roots)-1].Order + BlockOrderStep
}

// BlockOrderBetween matches src/core/block-tree.ts blockOrderBetween.
func BlockOrderBetween(tree BlockTree, parentID *string, previousID, nextID string) float64 {
	sameParent := func(b *Block) bool {
		if b == nil {
			return false
		}
		if parentID == nil {
			return b.ParentID == nil
		}
		return b.ParentID != nil && *b.ParentID == *parentID
	}
	prev := tree.ByID[previousID]
	next := tree.ByID[nextID]
	if sameParent(prev) && sameParent(next) {
		return prev.Order + (next.Order-prev.Order)/2
	}
	if sameParent(prev) {
		return prev.Order + BlockOrderStep
	}
	if sameParent(next) {
		return next.Order - BlockOrderStep
	}
	return BlockOrderStep
}

func embedLine(block *Block) string {
	emb := NormalizeEmbed(block.Embed)
	if emb == nil {
		return ""
	}
	if emb.Provider == "youtube" {
		if emb.Title != "" {
			return emb.Title
		}
		return emb.URL
	}
	for _, part := range strings.Split(emb.Text, "\n") {
		if part != "" {
			return part
		}
	}
	return emb.URL
}

func blockFirstLine(block *Block, describe DescribeMention) string {
	var text string
	if describe != nil {
		text = InlineReadableText(block.Content, describe)
	} else {
		text = strings.ReplaceAll(InlinePlainText(block.Content), MentionChar, "")
	}
	found := ""
	for _, part := range strings.Split(text, "\n") {
		if t := strings.TrimSpace(part); t != "" {
			found = t
			break
		}
	}
	if found == "" && block.Kind == "file" && block.File != nil {
		found = block.File.Name
	}
	line := found
	if line == "" && block.Kind == "embed" {
		line = embedLine(block)
	}
	if utf16Len(line) > 80 {
		return strings.TrimRightFunc(utf16Slice(line, 0, 79), unicode.IsSpace) + "…"
	}
	return line
}

// PageFirstLine matches src/core/block-tree.ts pageFirstLine.
func PageFirstLine(page *NotePage, describe DescribeMention) string {
	if page == nil || page.BlockTree == nil {
		return ""
	}
	if page.Kind == "typst" {
		roots := OrderedBlocks(*page.BlockTree, nil)
		var sources []*Block
		for _, b := range roots {
			if b.Kind == "code" {
				sources = append(sources, b)
			}
		}
		mainIdx := -1
		for i, b := range sources {
			if strings.EqualFold(b.Name, "main.typ") {
				mainIdx = i
				break
			}
		}
		if mainIdx > 0 {
			main := sources[mainIdx]
			copy(sources[1:mainIdx+1], sources[0:mainIdx])
			sources[0] = main
		}
		src := ""
		if len(sources) > 0 {
			src = InlinePlainText(sources[0].Content)
		} else if len(roots) > 0 {
			src = InlinePlainText(roots[0].Content)
		}
		return ExtractTypstTitle(src, 60)
	}
	if page.Kind == "slides" {
		var slides []*Block
		for _, b := range OrderedBlocks(*page.BlockTree, nil) {
			if b.Kind == "slide" {
				slides = append(slides, b)
			}
		}
		if len(slides) > 0 {
			plain := strings.TrimSpace(InlinePlainText(slides[0].Content))
			if plain != "" {
				return plain
			}
			return "第 1 页"
		}
		return ""
	}
	for _, blk := range BlocksInOrder(*page.BlockTree, nil) {
		if line := blockFirstLine(blk, describe); line != "" {
			return line
		}
	}
	return ""
}

// PageName matches src/core/block-tree.ts pageName.
func PageName(page *NotePage, describe DescribeMention) string {
	if page == nil {
		return "Untitled"
	}
	if page.Title != "" {
		return page.Title
	}
	if first := PageFirstLine(page, describe); first != "" {
		return first
	}
	return "Untitled"
}

// LineLink matches src/core/block-tree.ts lineLink.
func LineLink(block *Block) *Mention {
	if block == nil || block.Kind != "text" {
		return nil
	}
	return SoleLink(block.Content)
}

// NormalizeStoredBlock matches src/core/block-tree.ts normalizeStoredBlock (including legacy image/pageLink migration).
func NormalizeStoredBlock(raw map[string]any) *Block {
	if raw == nil {
		return nil
	}
	candidate := pictureLineMigrate(raw)
	id, ok1 := candidate["id"].(string)
	kind, ok2 := candidate["kind"].(string)
	if !ok1 || !ok2 {
		return nil
	}
	opts := CreateBlockOptions{}
	if pid, ok := candidate["parent_id"].(string); ok && pid != "" {
		opts.ParentID = strPtr(pid)
	}
	if ord, ok := asFiniteFloat(candidate["order"]); ok {
		opts.Order = floatPtr(ord)
	}
	if c, ok := candidate["content"]; ok {
		opts.Content = NormalizeInlineContentAny(c)
	}
	if b, ok := candidate["checked"].(bool); ok {
		opts.Checked = boolPtr(b)
	}
	if s, ok := candidate["language"].(string); ok {
		opts.Language = strPtr(s)
	}
	if s, ok := candidate["color"].(string); ok {
		opts.Color = s
	}
	if s, ok := candidate["icon"].(string); ok {
		opts.Icon = s
	}
	opts.File = candidate["file"]
	opts.Width = candidate["width"]
	if s, ok := candidate["align"].(string); ok {
		opts.Align = s
	}
	if s, ok := candidate["name"].(string); ok {
		opts.Name = s
	}
	opts.Table = candidate["table"]
	opts.Embed = candidate["embed"]
	opts.Frame = candidate["frame"]
	opts.Shape = candidate["shape"]
	opts.Edge = candidate["edge"]
	opts.Ink = candidate["ink"]
	opts.Excerpt = candidate["excerpt"]
	opts.Slide = candidate["slide"]
	return CreateBlock(id, kind, opts)
}

func pictureLineMigrate(candidate map[string]any) map[string]any {
	kind, _ := candidate["kind"].(string)
	if kind == "pageLink" {
		out := make(map[string]any, len(candidate))
		for k, v := range candidate {
			if k == "page_id" || k == "expanded" || k == "locked" {
				continue
			}
			out[k] = v
		}
		link := NormalizeMention(map[string]any{
			"kind":     "page",
			"page_id":  candidate["page_id"],
			"expanded": candidate["expanded"],
			"locked":   candidate["locked"],
		})
		out["kind"] = "text"
		if link != nil {
			out["content"] = InlineContent{{Text: MentionChar, Mention: link}}
		} else {
			out["content"] = InlineContent{}
		}
		return out
	}
	if kind != "image" {
		return candidate
	}
	out := make(map[string]any, len(candidate))
	for k, v := range candidate {
		if k == "file" || k == "width" || k == "content" {
			continue
		}
		out[k] = v
	}
	caption := NormalizeInlineContentAny(candidate["content"])
	pic := NormalizeMention(map[string]any{
		"kind":  "image",
		"file":  candidate["file"],
		"width": candidate["width"],
	})
	out["kind"] = "text"
	if pic != nil {
		runs := InlineContent{{Text: MentionChar, Mention: pic}}
		if len(caption) > 0 {
			runs = append(runs, InlineRun{Text: "\n"})
			runs = append(runs, caption...)
		}
		out["content"] = runs
	} else {
		out["content"] = caption
	}
	return out
}

// NormalizeBlockTree matches src/core/block-tree.ts normalizeBlockTree.
func NormalizeBlockTree(raw any) BlockTree {
	byID := make(map[string]*Block)
	m, ok := raw.(map[string]any)
	if !ok {
		if bt, ok := raw.(BlockTree); ok {
			return bt
		}
		if bt, ok := raw.(*BlockTree); ok && bt != nil {
			return *bt
		}
		return BlockTree{ByID: byID}
	}
	rawByID, ok := m["by_id"].(map[string]any)
	if !ok {
		return BlockTree{ByID: byID}
	}
	for _, val := range rawByID {
		bm, ok := val.(map[string]any)
		if !ok {
			continue
		}
		if blk := NormalizeStoredBlock(bm); blk != nil {
			byID[blk.ID] = blk
		}
	}
	return BlockTree{ByID: byID}
}
