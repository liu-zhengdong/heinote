package v1

import (
	"fmt"
	"math"
	"strconv"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/core"
)

func computeRelayoutPatches(tree *core.BlockTree, slideID, layout string) (map[string]core.CanvasFrame, map[string]core.CanvasEdge) {
	visuals := slideVisualElements(tree, slideID)
	edges := slideEdges(tree, slideID)
	frames := make(map[string]core.CanvasFrame)
	edgePatches := make(map[string]core.CanvasEdge)
	if len(visuals) == 0 || layout == "blank" {
		return frames, edgePatches
	}
	header := visuals[0]
	for _, b := range visuals {
		if b.Kind == "canvas_card" && b.Frame != nil && b.Frame.Y < 160 && b.Frame.H <= 180 {
			header = b
			break
		}
	}
	var media *core.Block
	var rest []*core.Block
	for _, b := range visuals {
		if b == header {
			continue
		}
		if media == nil && (b.Kind == "file" || b.Kind == "table") {
			media = b
			continue
		}
		rest = append(rest, b)
	}
	z := func(v float64) *float64 { return &v }
	switch layout {
	case "cover":
		for i, b := range visuals {
			h := 180.0
			if i == 0 {
				h = 220
			}
			frames[b.ID] = core.CanvasFrame{X: 112, Y: 200 + float64(i)*240, W: 1376, H: h, Z: z(float64(2 + i))}
		}
	case "split-left", "split-right":
		mediaLeft := layout == "split-left"
		frames[header.ID] = core.CanvasFrame{X: 80, Y: 54, W: 1440, H: 112, Z: z(2)}
		var primary *core.Block
		sideItems := rest
		if media != nil {
			primary = media
		} else if len(rest) > 0 {
			primary = rest[0]
			sideItems = rest[1:]
		}
		if primary != nil {
			px := 680.0
			if mediaLeft {
				px = 80
			}
			frames[primary.ID] = core.CanvasFrame{X: px, Y: 196, W: 840, H: 580, Z: z(2)}
		}
		cnt := max(1, len(sideItems))
		itemH := math.Max(140, math.Floor((580-28*float64(cnt-1))/float64(cnt)))
		sx := 80.0
		if mediaLeft {
			sx = 968
		}
		for i, item := range sideItems {
			frames[item.ID] = core.CanvasFrame{X: sx, Y: 196 + float64(i)*(itemH+28), W: 552, H: itemH, Z: z(float64(3 + i))}
		}
	case "two-col":
		frames[header.ID] = core.CanvasFrame{X: 80, Y: 54, W: 1440, H: 112, Z: z(2)}
		var body []*core.Block
		for _, b := range visuals {
			if b != header {
				body = append(body, b)
			}
		}
		rows := max(1, (len(body)+1)/2)
		h := 580.0
		if rows > 1 {
			h = math.Floor((580 - 28*float64(rows-1)) / float64(rows))
		}
		for i, item := range body {
			col := i % 2
			row := i / 2
			frames[item.ID] = core.CanvasFrame{X: 80 + float64(col)*744, Y: 196 + float64(row)*(h+28), W: 696, H: h, Z: z(float64(2 + i))}
		}
	default:
		frames[header.ID] = core.CanvasFrame{X: 80, Y: 54, W: 1440, H: 112, Z: z(2)}
		var body []*core.Block
		for _, b := range visuals {
			if b != header {
				body = append(body, b)
			}
		}
		cnt := max(1, len(body))
		itemH := math.Max(140, math.Floor((580-28*float64(cnt-1))/float64(cnt)))
		for i, item := range body {
			frames[item.ID] = core.CanvasFrame{X: 80, Y: 196 + float64(i)*(itemH+28), W: 1440, H: itemH, Z: z(float64(2 + i))}
		}
	}
	for _, eb := range edges {
		ed := eb.Edge
		fromF, okF := frames[ed.From]
		if !okF && tree.ByID[ed.From] != nil && tree.ByID[ed.From].Frame != nil {
			fromF = *tree.ByID[ed.From].Frame
			okF = true
		}
		toF, okT := frames[ed.To]
		if !okT && tree.ByID[ed.To] != nil && tree.ByID[ed.To].Frame != nil {
			toF = *tree.ByID[ed.To].Frame
			okT = true
		}
		if !okF || !okT || len(ed.FromPoint) > 0 {
			continue
		}
		side := "right"
		if fromF.X+fromF.W/2 > toF.X+toF.W/2 {
			side = "left"
		}
		if ed.FromSide != side {
			cp := *ed
			cp.FromSide = side
			edgePatches[eb.ID] = cp
		}
	}
	return frames, edgePatches
}

func elementTextLines(tree *core.BlockTree, blk *core.Block) []string {
	var lines []string
	if head := strings.TrimSpace(core.InlinePlainText(blk.Content)); head != "" {
		lines = append(lines, head)
	}
	if blk.Kind == "canvas_card" {
		for _, ch := range slideChildBlocks(tree, blk.ID) {
			if txt := strings.TrimSpace(core.InlinePlainText(ch.Content)); txt != "" {
				lines = append(lines, txt)
			}
		}
	}
	return lines
}

func extractSlideTableMatrix(blk *core.Block) (cols []string, rows [][]string, ok bool) {
	if blk.Kind != "table" || blk.Table == nil {
		return nil, nil, false
	}
	grid := core.TableGridOf(blk.Table)
	matrix := make([][]string, len(grid.Rows))
	for i, r := range grid.Rows {
		row := make([]string, len(grid.Columns))
		for j, c := range grid.Columns {
			row[j] = strings.TrimSpace(core.InlinePlainText(r.Cells[c.ID]))
		}
		matrix[i] = row
	}
	if grid.HeaderRow && len(matrix) > 0 {
		return matrix[0], matrix[1:], true
	}
	cols = make([]string, len(grid.Columns))
	for i := range grid.Columns {
		cols[i] = fmt.Sprintf("列 %d", i+1)
	}
	return cols, matrix, true
}

func lintSlideGeometry(tree *core.BlockTree, slideID string) []map[string]any {
	elements := slideVisualElements(tree, slideID)
	warnings := make([]map[string]any, 0)
	for _, el := range elements {
		f := el.Frame
		if f == nil {
			continue
		}
		if f.X < slideSafeMargin || f.Y < slideSafeMargin || f.X+f.W > slideWidth-slideSafeMargin || f.Y+f.H > slideHeight-slideSafeMargin {
			warnings = append(warnings, map[string]any{
				"code":      "out_of_bounds",
				"elementId": el.ID,
				"message":   fmt.Sprintf("元素 %s 超出 1600×900 安全边距 (%d, %d, %d×%d)", el.ID, int(math.Round(f.X)), int(math.Round(f.Y)), int(math.Round(f.W)), int(math.Round(f.H))),
			})
		}
	}
	for i := 0; i < len(elements); i++ {
		a := elements[i].Frame
		if a == nil || elements[i].Kind == "canvas_ink" {
			continue
		}
		for j := i + 1; j < len(elements); j++ {
			b := elements[j].Frame
			if b == nil || elements[j].Kind == "canvas_ink" {
				continue
			}
			za, zb := frameZ(a), frameZ(b)
			if (za <= 1 && zb >= 2) || (zb <= 1 && za >= 2) {
				continue
			}
			ix := math.Max(0, math.Min(a.X+a.W, b.X+b.W)-math.Max(a.X, b.X))
			iy := math.Max(0, math.Min(a.Y+a.H, b.Y+b.H)-math.Max(a.Y, b.Y))
			inter := ix * iy
			if inter > 400 {
				minArea := math.Max(1, math.Min(a.W*a.H, b.W*b.H))
				ratio := int(math.Round((inter / minArea) * 100))
				if ratio >= 5 {
					warnings = append(warnings, map[string]any{
						"code":           "overlap",
						"elementId":      elements[j].ID,
						"otherElementId": elements[i].ID,
						"overlapRatio":   ratio,
						"message":        fmt.Sprintf("%s 与 %s 存在 %d%% 重叠", elements[i].ID, elements[j].ID, ratio),
					})
				}
			}
		}
	}
	return warnings
}

func serializeSlidesForAgent(page *core.NotePage, slideRef string) map[string]any {
	slides := orderedSlides(page.BlockTree)
	serialized := make([]map[string]any, 0, len(slides))
	refNum, refErr := strconv.Atoi(slideRef)
	for idx, slide := range slides {
		if slideRef != "" && slide.ID != slideRef && (refErr != nil || idx+1 != refNum) {
			continue
		}
		visuals := slideVisualElements(page.BlockTree, slide.ID)
		els := make([]map[string]any, 0, len(visuals))
		for _, el := range visuals {
			lines := elementTextLines(page.BlockTree, el)
			cols, rows, isTbl := extractSlideTableMatrix(el)
			summary := strings.Join(lines, " / ")
			if r := []rune(summary); len(r) > 220 {
				summary = string(r[:220])
			}
			if isTbl {
				summary = fmt.Sprintf("Table(%d×%d): %s", len(rows), len(cols), strings.Join(cols, " | "))
			} else if el.Kind == "file" {
				if len(lines) > 0 {
					summary = lines[0]
				} else if el.File != nil {
					summary = el.File.Name
				} else {
					summary = "图片附件"
				}
			}
			item := map[string]any{"id": el.ID, "kind": el.Kind, "frame": el.Frame, "summary": summary}
			if el.Color != "" {
				item["color"] = el.Color
			}
			if el.Shape != nil && el.Shape.Kind != "" {
				item["shape"] = el.Shape.Kind
			}
			if el.File != nil {
				item["file"] = map[string]any{"name": el.File.Name, "path": el.File.Path, "type": el.File.Type, "width": el.File.Width, "height": el.File.Height}
			}
			if isTbl {
				item["table"] = map[string]any{"columns": cols, "rows": rows}
			}
			if el.Kind == "canvas_card" {
				item["childrenCount"] = len(slideChildBlocks(page.BlockTree, el.ID))
			}
			els = append(els, item)
		}
		edgeList := make([]map[string]any, 0)
		for _, eb := range slideEdges(page.BlockTree, slide.ID) {
			e := map[string]any{"id": eb.ID, "from": eb.Edge.From, "to": eb.Edge.To}
			if eb.Edge.FromSide != "" {
				e["from_side"] = eb.Edge.FromSide
			}
			if eb.Edge.ToSide != "" {
				e["to_side"] = eb.Edge.ToSide
			}
			if len(eb.Edge.FromPoint) > 0 {
				e["from_point"] = eb.Edge.FromPoint
			}
			if len(eb.Edge.ToPoint) > 0 {
				e["to_point"] = eb.Edge.ToPoint
			}
			if eb.Edge.Arrow != "" {
				e["arrow"] = eb.Edge.Arrow
			}
			if eb.Edge.Style != "" {
				e["style"] = eb.Edge.Style
			}
			if lbl := strings.TrimSpace(core.InlinePlainText(eb.Content)); lbl != "" {
				e["label"] = lbl
			}
			edgeList = append(edgeList, e)
		}
		layout, bg, notes := "blank", "inherit", ""
		if slide.Slide != nil {
			if slide.Slide.Layout != "" {
				layout = slide.Slide.Layout
			}
			if slide.Slide.Background != "" {
				bg = slide.Slide.Background
			}
			if slide.Slide.Notes != nil {
				notes = *slide.Slide.Notes
			}
		}
		serialized = append(serialized, map[string]any{
			"index":      idx + 1,
			"slideId":    slide.ID,
			"title":      slideTitleText(slide, idx),
			"layout":     layout,
			"theme":      effectiveSlideTheme(page.Slides, slide.Slide),
			"background": bg,
			"transition": effectiveSlideTransition(page.Slides, slide.Slide),
			"notes":      notes,
			"warnings":   lintSlideGeometry(page.BlockTree, slide.ID),
			"elements":   els,
			"edges":      edgeList,
		})
	}
	theme, trans, showNotes := "paper", "fade", false
	if page.Slides != nil {
		if page.Slides.Theme != "" {
			theme = page.Slides.Theme
		}
		if page.Slides.Transition != "" {
			trans = page.Slides.Transition
		}
		if page.Slides.ShowPublicNotes != nil {
			showNotes = *page.Slides.ShowPublicNotes
		}
	}
	return map[string]any{
		"pageId":          page.ID,
		"title":           page.Title,
		"theme":           theme,
		"ratio":           "16:9",
		"transition":      trans,
		"showPublicNotes": showNotes,
		"slideCount":      len(slides),
		"slides":          serialized,
	}
}

// SlidesMarkdown renders a slides page to Markdown for export reuse.
func SlidesMarkdown(page *core.NotePage, href core.FileHref) string {
	return slidesPageToMarkdown(page, href)
}

func slidesPageToMarkdown(page *core.NotePage, href core.FileHref) string {
	slides := orderedSlides(page.BlockTree)
	if len(slides) == 0 {
		return ""
	}
	sections := make([]string, 0, len(slides))
	for idx, slide := range slides {
		layout := "blank"
		if slide.Slide != nil && slide.Slide.Layout != "" {
			layout = slide.Slide.Layout
		}
		lines := []string{fmt.Sprintf("## 第 %d 页 · %s (%s)", idx+1, slideTitleText(slide, idx), layout)}
		for _, el := range slideVisualElements(page.BlockTree, slide.ID) {
			if el.Kind == "file" && el.File != nil {
				cap := strings.TrimSpace(core.InlinePlainText(el.Content))
				if cap == "" {
					cap = el.File.Name
				}
				u := el.File.Path
				if href != nil {
					u = href(el.File)
				}
				lines = append(lines, fmt.Sprintf("![%s](%s)", cap, u))
			} else if cols, rows, ok := extractSlideTableMatrix(el); ok && len(cols) > 0 {
				lines = append(lines, "| "+strings.Join(cols, " | ")+" |")
				seps := make([]string, len(cols))
				for i := range cols {
					seps[i] = "---"
				}
				lines = append(lines, "| "+strings.Join(seps, " | ")+" |")
				for _, r := range rows {
					lines = append(lines, "| "+strings.Join(r, " | ")+" |")
				}
			} else {
				lines = append(lines, elementTextLines(page.BlockTree, el)...)
			}
		}
		if slide.Slide != nil && slide.Slide.Notes != nil && strings.TrimSpace(*slide.Slide.Notes) != "" {
			lines = append(lines, "", "> 演讲者备注："+strings.ReplaceAll(strings.TrimSpace(*slide.Slide.Notes), "\n", " / "))
		}
		sections = append(sections, strings.Join(lines, "\n"))
	}
	return strings.Join(sections, "\n\n---\n\n")
}
