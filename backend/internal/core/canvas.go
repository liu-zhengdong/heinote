package core

import (
	"fmt"
	"math"
	"sort"
	"strings"
)

/* ── Canvas normalization & linearization (src/core/canvas.ts) ─────────────── */

func isCanvasBlockKind(kind string) bool {
	switch kind {
	case "canvas_card", "canvas_group", "canvas_shape", "canvas_edge", "canvas_ink":
		return true
	}
	return false
}

func isMediaCanvasNode(block *Block) bool {
	if block.ParentID != nil || block.Frame == nil {
		return false
	}
	if block.Kind == "file" || block.Kind == "embed" {
		return true
	}
	if block.Kind == "text" {
		for _, r := range block.Content {
			if r.Mention != nil && (r.Mention.Kind == "image" || r.Mention.Kind == "file") {
				return true
			}
		}
	}
	return false
}

func clampRound(value float64, decimals int) float64 {
	factor := math.Pow(10, float64(decimals))
	return jsRound(value*factor) / factor
}

// NormalizeCanvasFrame matches src/core/canvas.ts normalizeCanvasFrame.
func NormalizeCanvasFrame(raw any) *CanvasFrame {
	if raw == nil {
		return nil
	}
	if f, ok := raw.(*CanvasFrame); ok {
		if f == nil {
			return nil
		}
		m := map[string]any{"x": f.X, "y": f.Y, "w": f.W, "h": f.H}
		if f.Z != nil {
			m["z"] = *f.Z
		}
		raw = m
	} else if f, ok := raw.(CanvasFrame); ok {
		return NormalizeCanvasFrame(&f)
	}
	m, ok := raw.(map[string]any)
	if !ok {
		return nil
	}
	x, xok := asFiniteFloat(m["x"])
	y, yok := asFiniteFloat(m["y"])
	w, wok := asFiniteFloat(m["w"])
	h, hok := asFiniteFloat(m["h"])
	if !xok || !yok || !wok || !hok {
		return nil
	}
	out := &CanvasFrame{
		X: clampRound(x, 2),
		Y: clampRound(y, 2),
		W: math.Min(100000, math.Max(1, clampRound(w, 2))),
		H: math.Min(100000, math.Max(1, clampRound(h, 2))),
	}
	if z, zok := asFiniteFloat(m["z"]); zok {
		zv := clampRound(z, 3)
		out.Z = &zv
	}
	return out
}

// NormalizeCanvasShape matches src/core/canvas.ts normalizeCanvasShape.
func NormalizeCanvasShape(raw any) *CanvasShape {
	if raw == nil {
		return nil
	}
	if s, ok := raw.(*CanvasShape); ok {
		if s == nil {
			return nil
		}
		raw = map[string]any{"kind": s.Kind}
	} else if s, ok := raw.(CanvasShape); ok {
		return NormalizeCanvasShape(&s)
	}
	m, ok := raw.(map[string]any)
	if !ok {
		return nil
	}
	kind, _ := m["kind"].(string)
	switch kind {
	case "rect", "ellipse", "diamond", "sticky":
		return &CanvasShape{Kind: kind}
	}
	return nil
}

func normalizeEdgePoint(raw any) []float64 {
	var x, y float64
	var xok, yok bool
	switch arr := raw.(type) {
	case []float64:
		if len(arr) >= 2 {
			x, xok = asFiniteFloat(arr[0])
			y, yok = asFiniteFloat(arr[1])
		}
	case []any:
		if len(arr) >= 2 {
			x, xok = asFiniteFloat(arr[0])
			y, yok = asFiniteFloat(arr[1])
		}
	}
	if !xok || !yok {
		return nil
	}
	return []float64{
		clampRound(math.Min(1, math.Max(0, x)), 4),
		clampRound(math.Min(1, math.Max(0, y)), 4),
	}
}

// NormalizeCanvasEdge matches src/core/canvas.ts normalizeCanvasEdge.
func NormalizeCanvasEdge(raw any) *CanvasEdge {
	if raw == nil {
		return nil
	}
	if e, ok := raw.(*CanvasEdge); ok {
		if e == nil {
			return nil
		}
		b, err := MarshalJSONNoEscape(e)
		if err != nil {
			return nil
		}
		var m map[string]any
		if err := unmarshalMap(b, &m); err != nil {
			return nil
		}
		raw = m
	} else if e, ok := raw.(CanvasEdge); ok {
		return NormalizeCanvasEdge(&e)
	}
	m, ok := raw.(map[string]any)
	if !ok {
		return nil
	}
	from, _ := m["from"].(string)
	to, _ := m["to"].(string)
	if from == "" || to == "" {
		return nil
	}
	out := &CanvasEdge{From: from, To: to}
	if s, ok := m["from_side"].(string); ok && isEdgeSide(s) {
		out.FromSide = s
	}
	if s, ok := m["to_side"].(string); ok && isEdgeSide(s) {
		out.ToSide = s
	}
	out.FromPoint = normalizeEdgePoint(m["from_point"])
	out.ToPoint = normalizeEdgePoint(m["to_point"])
	if a, ok := m["arrow"].(string); ok && (a == "end" || a == "both" || a == "none") {
		out.Arrow = a
	}
	if st, ok := m["style"].(string); ok && (st == "solid" || st == "dashed") {
		out.Style = st
	}
	return out
}

func isEdgeSide(s string) bool {
	switch s {
	case "auto", "top", "right", "bottom", "left":
		return true
	}
	return false
}

// NormalizeCanvasInk matches src/core/canvas.ts normalizeCanvasInk.
func NormalizeCanvasInk(raw any) *CanvasInk {
	if raw == nil {
		return nil
	}
	if ink, ok := raw.(*CanvasInk); ok {
		if ink == nil {
			return nil
		}
		b, err := MarshalJSONNoEscape(ink)
		if err != nil {
			return nil
		}
		var m map[string]any
		if err := unmarshalMap(b, &m); err != nil {
			return nil
		}
		raw = m
	}
	m, ok := raw.(map[string]any)
	if !ok {
		return nil
	}
	rawStrokes, ok := m["strokes"].([]any)
	if !ok {
		return nil
	}
	limit := len(rawStrokes)
	if limit > 64 {
		limit = 64
	}
	strokes := make([]CanvasInkStroke, 0, limit)
	for idx := 0; idx < limit; idx++ {
		st, ok := rawStrokes[idx].(map[string]any)
		if !ok {
			continue
		}
		rawPts, ok := st["points"].([]any)
		if !ok {
			continue
		}
		pts := make([][]float64, 0, len(rawPts))
		for _, rp := range rawPts {
			if len(pts) >= 500 {
				break
			}
			if pt := normalizeEdgePoint(rp); pt != nil {
				pts = append(pts, pt)
			}
		}
		if len(pts) == 0 {
			continue
		}
		width := 2.5
		if w, ok := asFiniteFloat(st["width"]); ok {
			width = math.Min(64, math.Max(0.5, clampRound(w, 2)))
		}
		color := "#111110"
		if c, ok := st["color"].(string); ok && strings.TrimSpace(c) != "" && utf16Len(c) <= 64 {
			color = strings.TrimSpace(c)
		}
		var opacity *float64
		if op, ok := asFiniteFloat(st["opacity"]); ok {
			v := math.Min(1, math.Max(0.05, clampRound(op, 3)))
			opacity = &v
		}
		id := fmt.Sprintf("stroke_%d", idx)
		if rawID, ok := st["id"].(string); ok && strings.TrimSpace(rawID) != "" {
			id = utf16Slice(strings.TrimSpace(rawID), 0, 128)
		}
		strokes = append(strokes, CanvasInkStroke{
			ID:      id,
			Points:  pts,
			Width:   width,
			Color:   color,
			Opacity: opacity,
		})
	}
	return &CanvasInk{Strokes: strokes}
}

// NormalizeCanvasExcerpt matches src/core/canvas.ts normalizeCanvasExcerpt.
func NormalizeCanvasExcerpt(raw any) *CanvasExcerpt {
	if raw == nil {
		return nil
	}
	if e, ok := raw.(*CanvasExcerpt); ok {
		if e == nil {
			return nil
		}
		raw = map[string]any{
			"page_id":      e.PageID,
			"block_id":     e.BlockID,
			"source_title": e.SourceTitle,
			"quote":        e.Quote,
		}
	}
	m, ok := raw.(map[string]any)
	if !ok {
		return nil
	}
	pid, _ := m["page_id"].(string)
	pid = strings.TrimSpace(pid)
	if pid == "" {
		return nil
	}
	out := &CanvasExcerpt{PageID: pid}
	if bid, ok := m["block_id"].(string); ok && strings.TrimSpace(bid) != "" {
		out.BlockID = strings.TrimSpace(bid)
	}
	if st, ok := m["source_title"].(string); ok && strings.TrimSpace(st) != "" {
		out.SourceTitle = utf16Slice(strings.TrimSpace(st), 0, 500)
	}
	if q, ok := m["quote"].(string); ok && strings.TrimSpace(q) != "" {
		out.Quote = utf16Slice(strings.TrimSpace(q), 0, 4000)
	}
	return out
}

// NormalizeCanvasConfig matches src/core/canvas.ts normalizeCanvasConfig.
func NormalizeCanvasConfig(raw any) *CanvasConfig {
	if raw == nil {
		return nil
	}
	if c, ok := raw.(*CanvasConfig); ok {
		if c == nil {
			return nil
		}
		b, err := MarshalJSONNoEscape(c)
		if err != nil {
			return nil
		}
		var m map[string]any
		if err := unmarshalMap(b, &m); err != nil {
			return nil
		}
		raw = m
	}
	m, ok := raw.(map[string]any)
	if !ok {
		return nil
	}
	out := &CanvasConfig{}
	if bg, ok := m["background"].(string); ok && (bg == "dot" || bg == "grid" || bg == "blank") {
		out.Background = bg
	}
	if locked, ok := m["locked"].(bool); ok {
		out.Locked = &locked
	}
	if proj, ok := m["projection"].(map[string]any); ok {
		if rootID, ok := proj["root_page_id"].(string); ok && strings.TrimSpace(rootID) != "" {
			cp := &CanvasProjection{RootPageID: strings.TrimSpace(rootID)}
			if ox, ok := asFiniteFloat(proj["origin_x"]); ok {
				v := clampRound(ox, 2)
				cp.OriginX = &v
			}
			if oy, ok := asFiniteFloat(proj["origin_y"]); ok {
				v := clampRound(oy, 2)
				cp.OriginY = &v
			}
			cp.CollapsedIDs = normalizeUniqueIDList(proj["collapsed_ids"], 500)
			cp.TimelineIDs = normalizeUniqueIDList(proj["timeline_ids"], 200)
			if ann, ok := proj["annotations"].(map[string]any); ok {
				annOut := make(map[string]string)
				for k, v := range ann {
					if len(annOut) >= 200 {
						break
					}
					vs, ok := v.(string)
					if !ok || strings.TrimSpace(k) == "" {
						continue
					}
					text := utf16Slice(strings.TrimSpace(vs), 0, 300)
					if text != "" {
						annOut[strings.TrimSpace(k)] = text
					}
				}
				if len(annOut) > 0 {
					cp.Annotations = annOut
				}
			}
			out.Projection = cp
		}
	}
	return out
}

func normalizeUniqueIDList(raw any, max int) []string {
	arr, ok := raw.([]any)
	if !ok {
		return nil
	}
	seen := make(map[string]struct{})
	var out []string
	for _, item := range arr {
		s, ok := item.(string)
		if !ok {
			continue
		}
		trimmed := strings.TrimSpace(s)
		if trimmed == "" {
			continue
		}
		if _, dup := seen[trimmed]; dup {
			continue
		}
		seen[trimmed] = struct{}{}
		out = append(out, trimmed)
		if len(out) >= max {
			break
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

// NormalizeSlidesConfig matches src/core/slides.ts normalizeSlidesConfig.
func NormalizeSlidesConfig(raw any) *SlidesConfig {
	if raw == nil {
		return nil
	}
	if s, ok := raw.(*SlidesConfig); ok {
		if s == nil {
			return nil
		}
		b, err := MarshalJSONNoEscape(s)
		if err != nil {
			return nil
		}
		var m map[string]any
		if err := unmarshalMap(b, &m); err != nil {
			return nil
		}
		raw = m
	}
	m, ok := raw.(map[string]any)
	if !ok {
		return nil
	}
	out := &SlidesConfig{}
	if t, ok := m["theme"].(string); ok && (t == "paper" || t == "sand" || t == "ink" || t == "brief") {
		out.Theme = t
	}
	if r, ok := m["ratio"].(string); ok && r == "16:9" {
		out.Ratio = r
	}
	if tr, ok := m["transition"].(string); ok && (tr == "none" || tr == "fade" || tr == "slide" || tr == "zoom") {
		out.Transition = tr
	}
	if spn, ok := m["show_public_notes"].(bool); ok {
		out.ShowPublicNotes = &spn
	}
	return out
}

// NormalizeSlideMeta matches src/core/slides.ts normalizeSlideMeta.
func NormalizeSlideMeta(raw any) *SlideMeta {
	if raw == nil {
		return nil
	}
	if s, ok := raw.(*SlideMeta); ok {
		if s == nil {
			return nil
		}
		b, err := MarshalJSONNoEscape(s)
		if err != nil {
			return nil
		}
		var m map[string]any
		if err := unmarshalMap(b, &m); err != nil {
			return nil
		}
		raw = m
	}
	m, ok := raw.(map[string]any)
	if !ok {
		return nil
	}
	out := &SlideMeta{}
	anySet := false
	if l, ok := m["layout"].(string); ok {
		switch l {
		case "cover", "title-body", "split-left", "split-right", "big-media", "two-col", "table", "kpi-strip", "brief-case", "pillars", "blank":
			out.Layout = l
			anySet = true
		}
	}
	if bg, ok := m["background"].(string); ok {
		switch bg {
		case "inherit", "paper", "sand", "ink", "brief":
			out.Background = bg
			anySet = true
		}
	}
	if tr, ok := m["transition"].(string); ok {
		switch tr {
		case "inherit", "none", "fade", "slide", "zoom":
			out.Transition = tr
			anySet = true
		}
	}
	if notes, ok := m["notes"].(string); ok {
		s := utf16Slice(notes, 0, 16000)
		out.Notes = &s
		anySet = true
	}
	if !anySet {
		return nil
	}
	return out
}

func byCanvasReadingOrder(a, b *Block) bool {
	var fa, fb CanvasFrame
	if a.Frame != nil {
		fa = *a.Frame
	}
	if b.Frame != nil {
		fb = *b.Frame
	}
	bandA := math.Floor(fa.Y / 80)
	bandB := math.Floor(fb.Y / 80)
	if bandA != bandB {
		return bandA < bandB
	}
	if fa.X != fb.X {
		return fa.X < fb.X
	}
	if fa.Y != fb.Y {
		return fa.Y < fb.Y
	}
	if a.Order != b.Order {
		return a.Order < b.Order
	}
	return a.ID < b.ID
}

// LinearizedCanvasSection mirrors src/core/canvas.ts LinearizedCanvasSection.
type LinearizedCanvasSection struct {
	Group *Block
	Nodes []*Block
	Inks  []*Block
}

// LinearizedCanvas mirrors src/core/canvas.ts LinearizedCanvas.
type LinearizedCanvas struct {
	Sections       []LinearizedCanvasSection
	Edges          []*Block
	AllVisualNodes []*Block
}

// LinearizeCanvasBlocks matches src/core/canvas.ts linearizeCanvasBlocks.
func LinearizeCanvasBlocks(tree BlockTree) LinearizedCanvas {
	var groups, edges, inks, visualNodes []*Block
	for _, blk := range tree.ByID {
		if blk.ParentID != nil {
			continue
		}
		switch {
		case blk.Kind == "canvas_group" && blk.Frame != nil:
			groups = append(groups, blk)
		case blk.Kind == "canvas_edge" && blk.Edge != nil:
			edges = append(edges, blk)
		case blk.Kind == "canvas_ink" && blk.Frame != nil:
			inks = append(inks, blk)
		case blk.Kind != "canvas_group" && blk.Kind != "canvas_edge" && blk.Kind != "canvas_ink" && (isCanvasBlockKind(blk.Kind) || isMediaCanvasNode(blk)):
			visualNodes = append(visualNodes, blk)
		}
	}
	sort.Slice(groups, func(i, j int) bool { return byCanvasReadingOrder(groups[i], groups[j]) })
	sort.Slice(edges, func(i, j int) bool {
		if edges[i].Order != edges[j].Order {
			return edges[i].Order < edges[j].Order
		}
		return edges[i].ID < edges[j].ID
	})
	sort.Slice(inks, func(i, j int) bool { return byCanvasReadingOrder(inks[i], inks[j]) })
	sort.Slice(visualNodes, func(i, j int) bool { return byCanvasReadingOrder(visualNodes[i], visualNodes[j]) })

	claimedNodes := make(map[string]struct{})
	claimedInks := make(map[string]struct{})
	var sections []LinearizedCanvasSection

	for _, group := range groups {
		gf := group.Frame
		var inside []*Block
		for _, node := range visualNodes {
			if _, ok := claimedNodes[node.ID]; ok || node.Frame == nil {
				continue
			}
			cx := node.Frame.X + node.Frame.W/2
			cy := node.Frame.Y + node.Frame.H/2
			if cx >= gf.X && cx <= gf.X+gf.W && cy >= gf.Y && cy <= gf.Y+gf.H {
				inside = append(inside, node)
				claimedNodes[node.ID] = struct{}{}
			}
		}
		var insideInks []*Block
		for _, ink := range inks {
			if _, ok := claimedInks[ink.ID]; ok || ink.Frame == nil {
				continue
			}
			cx := ink.Frame.X + ink.Frame.W/2
			cy := ink.Frame.Y + ink.Frame.H/2
			if cx >= gf.X && cx <= gf.X+gf.W && cy >= gf.Y && cy <= gf.Y+gf.H {
				insideInks = append(insideInks, ink)
				claimedInks[ink.ID] = struct{}{}
			}
		}
		sections = append(sections, LinearizedCanvasSection{Group: group, Nodes: inside, Inks: insideInks})
	}
	var looseNodes, looseInks []*Block
	for _, node := range visualNodes {
		if _, ok := claimedNodes[node.ID]; !ok {
			looseNodes = append(looseNodes, node)
		}
	}
	for _, ink := range inks {
		if _, ok := claimedInks[ink.ID]; !ok {
			looseInks = append(looseInks, ink)
		}
	}
	if len(looseNodes) > 0 || len(looseInks) > 0 {
		sections = append(sections, LinearizedCanvasSection{Group: nil, Nodes: looseNodes, Inks: looseInks})
	}
	allVisual := make([]*Block, 0, len(groups)+len(visualNodes)+len(inks))
	allVisual = append(allVisual, groups...)
	allVisual = append(allVisual, visualNodes...)
	allVisual = append(allVisual, inks...)
	return LinearizedCanvas{Sections: sections, Edges: edges, AllVisualNodes: allVisual}
}

// CanvasNodeLabel matches src/core/canvas.ts canvasNodeLabel.
func CanvasNodeLabel(block *Block, tree *BlockTree) string {
	own := strings.TrimSpace(InlinePlainText(block.Content))
	if own != "" {
		return own
	}
	if block.Kind == "file" {
		if block.File != nil && block.File.Name != "" {
			return block.File.Name
		}
		return "附件"
	}
	if block.Kind == "embed" {
		if emb := NormalizeEmbed(block.Embed); emb != nil {
			if emb.Provider == "youtube" {
				if emb.Title != "" {
					return emb.Title
				}
				return emb.URL
			}
			if emb.Provider == "x" {
				if emb.Name != "" {
					return emb.Name
				}
				return emb.URL
			}
		}
	}
	if block.Kind == "canvas_card" && block.Excerpt != nil {
		if q := strings.TrimSpace(block.Excerpt.Quote); q != "" {
			return utf16Slice(q, 0, 40)
		}
		if block.Excerpt.SourceTitle != "" {
			return "摘录：" + block.Excerpt.SourceTitle
		}
	}
	if block.Kind == "canvas_card" && tree != nil {
		var children []*Block
		for _, ch := range tree.ByID {
			if ch.ParentID != nil && *ch.ParentID == block.ID {
				children = append(children, ch)
			}
		}
		sort.Slice(children, func(i, j int) bool {
			if children[i].Order != children[j].Order {
				return children[i].Order < children[j].Order
			}
			return children[i].ID < children[j].ID
		})
		for _, ch := range children {
			if text := strings.TrimSpace(InlinePlainText(ch.Content)); text != "" {
				return utf16Slice(text, 0, 60)
			}
		}
	}
	switch block.Kind {
	case "canvas_ink":
		cnt := 0
		if block.Ink != nil {
			cnt = len(block.Ink.Strokes)
		}
		return fmt.Sprintf("手写墨迹（%d 笔）", cnt)
	case "canvas_group":
		return "分组"
	case "canvas_shape":
		return "图形"
	default:
		return "卡片"
	}
}
