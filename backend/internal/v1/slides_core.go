package v1

import (
	"encoding/json"
	"fmt"
	"sort"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/core"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
)

const (
	slideWidth      = 1600.0
	slideHeight     = 900.0
	slideSafeMargin = 36.0
	slideOrderStep  = 1024.0
	pptxMIME        = "application/vnd.openxmlformats-officedocument.presentationml.presentation"
)

var (
	slideLayoutSet = map[string]bool{
		"cover": true, "title-body": true, "split-left": true, "split-right": true,
		"big-media": true, "two-col": true, "table": true,
		"kpi-strip": true, "brief-case": true, "pillars": true, "blank": true,
	}
	slideThemeSet      = map[string]bool{"paper": true, "sand": true, "ink": true, "brief": true}
	slideBgSet         = map[string]bool{"inherit": true, "paper": true, "sand": true, "ink": true, "brief": true}
	slideTransitionSet = map[string]bool{"none": true, "fade": true, "slide": true, "zoom": true}
	slidePageTransSet  = map[string]bool{"inherit": true, "none": true, "fade": true, "slide": true, "zoom": true}
)

type slideTextRunSpec struct {
	Text  string            `json:"text"`
	Marks *core.InlineMarks `json:"marks,omitempty"`
}

type slideTextBlockSpec struct {
	Kind  string             `json:"kind,omitempty"`
	Text  string             `json:"text,omitempty"`
	Runs  []slideTextRunSpec `json:"runs,omitempty"`
	Align string             `json:"align,omitempty"`
	Color string             `json:"color,omitempty"`
}

type slideFramePatch struct {
	X *float64 `json:"x,omitempty"`
	Y *float64 `json:"y,omitempty"`
	W *float64 `json:"w,omitempty"`
	H *float64 `json:"h,omitempty"`
	Z *float64 `json:"z,omitempty"`
}

type slideElementSpec struct {
	ID       string               `json:"id,omitempty"`
	Kind     string               `json:"kind"`
	Frame    *slideFramePatch     `json:"frame,omitempty"`
	Title    *string              `json:"title,omitempty"`
	Markdown *string              `json:"markdown,omitempty"`
	Text     *string              `json:"text,omitempty"`
	Blocks   []slideTextBlockSpec `json:"blocks,omitempty"`
	Color    string               `json:"color,omitempty"`
	Shape    string               `json:"shape,omitempty"`
	File     *core.StoredFile     `json:"file,omitempty"`
	Caption  *string              `json:"caption,omitempty"`
	Columns  []string             `json:"columns,omitempty"`
	Rows     [][]string           `json:"rows,omitempty"`
	Edge     *core.CanvasEdge     `json:"edge,omitempty"`
}

type slideSpec struct {
	ID         string             `json:"id,omitempty"`
	Title      string             `json:"title,omitempty"`
	Layout     string             `json:"layout,omitempty"`
	Background string             `json:"background,omitempty"`
	Transition string             `json:"transition,omitempty"`
	Notes      *string            `json:"notes,omitempty"`
	Subtitle   string             `json:"subtitle,omitempty"`
	Body       string             `json:"body,omitempty"`
	Columns    []string           `json:"columns,omitempty"`
	Rows       [][]string         `json:"rows,omitempty"`
	File       *core.StoredFile   `json:"file,omitempty"`
	Caption    string             `json:"caption,omitempty"`
	Elements   []slideElementSpec `json:"elements,omitempty"`
}

func parseSlideSpecs(raw any) ([]slideSpec, error) {
	b, err := core.MarshalJSONNoEscape(raw)
	if err != nil {
		return nil, badReq("deck 格式无效。")
	}
	var specs []slideSpec
	if err := json.Unmarshal(b, &specs); err != nil {
		return nil, badReq("deck 格式无效。")
	}
	if len(specs) == 0 || len(specs) > 100 {
		return nil, badReq("deck 必须包含 1-100 页幻灯片。")
	}
	for _, sp := range specs {
		if sp.Layout != "" && !slideLayoutSet[sp.Layout] {
			return nil, badReq("无效的幻灯片版式：" + sp.Layout)
		}
	}
	return specs, nil
}

func effectiveSlideTheme(cfg *core.SlidesConfig, meta *core.SlideMeta) string {
	if meta != nil && meta.Background != "" && meta.Background != "inherit" {
		return meta.Background
	}
	if cfg != nil && cfg.Theme != "" {
		return cfg.Theme
	}
	return "paper"
}

func effectiveSlideTransition(cfg *core.SlidesConfig, meta *core.SlideMeta) string {
	if meta != nil && meta.Transition != "" && meta.Transition != "inherit" {
		return meta.Transition
	}
	if cfg != nil && cfg.Transition != "" {
		return cfg.Transition
	}
	return "fade"
}

func orderedSlides(tree *core.BlockTree) []*core.Block {
	if tree == nil {
		return nil
	}
	var out []*core.Block
	for _, b := range tree.ByID {
		if (b.ParentID == nil || *b.ParentID == "") && b.Kind == "slide" {
			out = append(out, b)
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Order != out[j].Order {
			return out[i].Order < out[j].Order
		}
		return out[i].ID < out[j].ID
	})
	return out
}

func slideChildBlocks(tree *core.BlockTree, parentID string) []*core.Block {
	if tree == nil {
		return nil
	}
	var out []*core.Block
	for _, b := range tree.ByID {
		if b.ParentID != nil && *b.ParentID == parentID {
			out = append(out, b)
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Order != out[j].Order {
			return out[i].Order < out[j].Order
		}
		return out[i].ID < out[j].ID
	})
	return out
}

func frameZ(f *core.CanvasFrame) float64 {
	if f != nil && f.Z != nil {
		return *f.Z
	}
	return 2
}

func slideVisualElements(tree *core.BlockTree, slideID string) []*core.Block {
	var out []*core.Block
	for _, b := range slideChildBlocks(tree, slideID) {
		if b.Kind != "canvas_edge" && b.Frame != nil {
			out = append(out, b)
		}
	}
	sort.Slice(out, func(i, j int) bool {
		zi, zj := frameZ(out[i].Frame), frameZ(out[j].Frame)
		if zi != zj {
			return zi < zj
		}
		return out[i].Order < out[j].Order
	})
	return out
}

func slideEdges(tree *core.BlockTree, slideID string) []*core.Block {
	var out []*core.Block
	for _, b := range slideChildBlocks(tree, slideID) {
		if b.Kind == "canvas_edge" && b.Edge != nil {
			out = append(out, b)
		}
	}
	return out
}

func slideTitleText(slide *core.Block, idx int) string {
	t := strings.TrimSpace(core.InlinePlainText(slide.Content))
	if t != "" {
		return t
	}
	return fmt.Sprintf("第 %d 页", idx+1)
}

func buildSlideTable(columns []string, rows [][]string) *core.SimpleTable {
	cols := columns
	if len(cols) == 0 {
		cols = []string{"列 1", "列 2"}
	}
	cells := make([][]core.InlineContent, 0, len(rows)+1)
	header := make([]core.InlineContent, len(cols))
	for i, c := range cols {
		header[i] = core.InlineFromText(c, nil)
	}
	cells = append(cells, header)
	for _, r := range rows {
		rowCells := make([]core.InlineContent, len(cols))
		for i := range cols {
			if i < len(r) {
				rowCells[i] = core.InlineFromText(r[i], nil)
			} else {
				rowCells[i] = core.InlineContent{}
			}
		}
		cells = append(cells, rowCells)
	}
	if len(cells) == 1 {
		empty := make([]core.InlineContent, len(cols))
		for i := range cols {
			empty[i] = core.InlineContent{}
		}
		cells = append(cells, empty)
	}
	tbl := core.TableFromCells(cells, func(kind string) string {
		if kind == "column" {
			return "col_" + strings.ReplaceAll(httpx.NewUUID(), "-", "")[:8]
		}
		return "row_" + strings.ReplaceAll(httpx.NewUUID(), "-", "")[:8]
	}, &core.TableFromCellsOptions{HeaderRow: true})
	return &tbl
}

func buildSlideTextBlocks(parentID string, specs []slideTextBlockSpec) []*core.Block {
	out := make([]*core.Block, 0, len(specs))
	for idx, sp := range specs {
		kind := sp.Kind
		if kind == "" {
			kind = "text"
		}
		var content core.InlineContent
		if kind != "divider" {
			if len(sp.Runs) > 0 {
				runs := make(core.InlineContent, len(sp.Runs))
				for i, r := range sp.Runs {
					runs[i] = core.InlineRun{Text: r.Text, Marks: r.Marks.Clone()}
				}
				content = core.NormalizeInlineContent(runs)
			} else {
				content = core.InlineFromText(sp.Text, nil)
			}
		}
		pid := parentID
		out = append(out, &core.Block{
			ID:       "blk_" + strings.ReplaceAll(httpx.NewUUID(), "-", "")[:10],
			Kind:     kind,
			ParentID: &pid,
			Order:    float64(idx+1) * slideOrderStep,
			Content:  content,
			Align:    sp.Align,
			Color:    sp.Color,
		})
	}
	return out
}

func makeSlideCard(id, slideID string, order float64, frame core.CanvasFrame, title, md, color string, blocks []slideTextBlockSpec) []*core.Block {
	pid := slideID
	f := frame
	card := &core.Block{
		ID:       id,
		Kind:     "canvas_card",
		ParentID: &pid,
		Order:    order,
		Content:  core.InlineFromText(title, nil),
		Frame:    &f,
		Color:    color,
	}
	out := []*core.Block{card}
	if len(blocks) > 0 {
		return append(out, buildSlideTextBlocks(id, blocks)...)
	}
	trimmed := strings.TrimSpace(md)
	if trimmed == "" {
		return out
	}
	tree := core.MarkdownToBlockTree(trimmed, func() string {
		return "blk_" + strings.ReplaceAll(httpx.NewUUID(), "-", "")[:10]
	}, nil, nil)
	idx := 0
	for _, blk := range core.BlocksInOrder(tree, nil) {
		cp := *blk
		if cp.ParentID == nil || *cp.ParentID == "" {
			cid := id
			cp.ParentID = &cid
			idx++
			cp.Order = float64(idx) * slideOrderStep
		}
		out = append(out, &cp)
	}
	return out
}

func makeSlideID(prefix string) string {
	return prefix + "_" + strings.ReplaceAll(httpx.NewUUID(), "-", "")[:10]
}

func buildSlideBlocksFromSpec(spec slideSpec, order float64) (string, []*core.Block) {
	slideID := strings.TrimSpace(spec.ID)
	if slideID == "" {
		slideID = makeSlideID("sld")
	}
	layout := spec.Layout
	if layout == "" {
		layout = "title-body"
	}
	bg := spec.Background
	if bg == "" {
		bg = "inherit"
	}
	trans := spec.Transition
	if trans == "" {
		trans = "inherit"
	}
	title := strings.TrimSpace(spec.Title)
	root := &core.Block{
		ID:       slideID,
		Kind:     "slide",
		ParentID: nil,
		Order:    order,
		Content:  core.InlineFromText(title, nil),
		Slide: &core.SlideMeta{
			Layout:     layout,
			Background: bg,
			Transition: trans,
			Notes:      spec.Notes,
		},
	}
	var body []*core.Block
	if len(spec.Elements) > 0 {
		body = buildExplicitSlideElements(slideID, spec.Elements)
	} else {
		body = buildLayoutSlideElements(slideID, layout, title, spec)
	}
	return slideID, append([]*core.Block{root}, body...)
}

func buildExplicitSlideElements(slideID string, elements []slideElementSpec) []*core.Block {
	var out []*core.Block
	for idx, el := range elements {
		elID := strings.TrimSpace(el.ID)
		if elID == "" {
			elID = makeSlideID("blk")
		}
		elOrder := float64(idx+1) * slideOrderStep
		defX := 100.0 + float64(idx%2)*720.0
		defY := 200.0 + float64(idx/2)*310.0
		z := float64(2 + idx)
		frame := core.CanvasFrame{X: defX, Y: defY, W: 680, H: 280, Z: &z}
		if el.Frame != nil {
			if el.Frame.X != nil {
				frame.X = *el.Frame.X
			}
			if el.Frame.Y != nil {
				frame.Y = *el.Frame.Y
			}
			if el.Frame.W != nil {
				frame.W = *el.Frame.W
			}
			if el.Frame.H != nil {
				frame.H = *el.Frame.H
			}
			if el.Frame.Z != nil {
				zf := *el.Frame.Z
				frame.Z = &zf
			}
		}
		pid := slideID
		switch el.Kind {
		case "edge":
			if el.Edge != nil {
				ed := *el.Edge
				txt := ""
				if el.Text != nil {
					txt = *el.Text
				}
				out = append(out, &core.Block{ID: elID, Kind: "canvas_edge", ParentID: &pid, Order: elOrder, Content: core.InlineFromText(txt, nil), Edge: &ed, Color: el.Color})
			}
		case "shape":
			sh := el.Shape
			if sh == "" {
				sh = "rect"
			}
			txt := ""
			if el.Text != nil {
				txt = *el.Text
			} else if el.Title != nil {
				txt = *el.Title
			}
			f := frame
			out = append(out, &core.Block{ID: elID, Kind: "canvas_shape", ParentID: &pid, Order: elOrder, Content: core.InlineFromText(txt, nil), Frame: &f, Shape: &core.CanvasShape{Kind: sh}, Color: el.Color})
		case "table":
			f := frame
			out = append(out, &core.Block{ID: elID, Kind: "table", ParentID: &pid, Order: elOrder, Content: core.InlineContent{}, Frame: &f, Table: buildSlideTable(el.Columns, el.Rows)})
		case "image":
			if el.File != nil {
				f := frame
				cap := ""
				if el.Caption != nil {
					cap = *el.Caption
				}
				sf := *el.File
				out = append(out, &core.Block{ID: elID, Kind: "file", ParentID: &pid, Order: elOrder, Content: core.InlineFromText(cap, nil), Frame: &f, File: &sf, Color: el.Color})
			}
		default:
			t, md := "", ""
			if el.Title != nil {
				t = *el.Title
			}
			if el.Markdown != nil {
				md = *el.Markdown
			} else if el.Text != nil {
				md = *el.Text
			}
			out = append(out, makeSlideCard(elID, slideID, elOrder, frame, t, md, el.Color, el.Blocks)...)
		}
	}
	return out
}

func buildLayoutSlideElements(slideID, layout, title string, spec slideSpec) []*core.Block {
	if layout == "blank" {
		return nil
	}
	z2, z3 := 2.0, 3.0
	if layout == "cover" {
		t := title
		if t == "" {
			t = "演示文稿标题"
		}
		sub := strings.TrimSpace(spec.Subtitle)
		if sub == "" {
			sub = strings.TrimSpace(spec.Body)
		}
		if sub == "" {
			sub = "双击编辑副标题、作者与日期"
		}
		return makeSlideCard(makeSlideID("blk"), slideID, slideOrderStep, core.CanvasFrame{X: 112, Y: 210, W: 1376, H: 420, Z: &z2}, "", "# "+t+"\n\n"+sub, "", nil)
	}
	pageTitle := title
	if pageTitle == "" {
		pageTitle = "页面标题"
	}
	blocks := makeSlideCard(makeSlideID("blk"), slideID, slideOrderStep, core.CanvasFrame{X: 80, Y: 54, W: 1440, H: 116, Z: &z2}, "", "## "+pageTitle, "", nil)
	makeMedia := func(order float64, f core.CanvasFrame, phTitle, phText string) []*core.Block {
		if spec.File != nil {
			pid := slideID
			sf := *spec.File
			fc := f
			return []*core.Block{{ID: makeSlideID("blk"), Kind: "file", ParentID: &pid, Order: order, Content: core.InlineFromText(spec.Caption, nil), Frame: &fc, File: &sf}}
		}
		txt := strings.TrimSpace(spec.Caption)
		if txt == "" {
			txt = phText
		}
		return makeSlideCard(makeSlideID("blk"), slideID, order, f, phTitle, txt, "gray_background", nil)
	}
	switch layout {
	case "table":
		pid := slideID
		f := core.CanvasFrame{X: 80, Y: 204, W: 1440, H: 520, Z: &z2}
		cols := spec.Columns
		if len(cols) == 0 {
			cols = []string{"维度", "基线方案", "新方案", "收益"}
		}
		rows := spec.Rows
		if len(rows) == 0 {
			rows = [][]string{{"核心指标", "—", "—", "—"}, {"说明", "—", "—", "—"}}
		}
		blocks = append(blocks, &core.Block{ID: makeSlideID("blk"), Kind: "table", ParentID: &pid, Order: slideOrderStep * 2, Content: core.InlineContent{}, Frame: &f, Table: buildSlideTable(cols, rows)})
	case "split-left", "split-right":
		mediaLeft := layout == "split-left"
		mf := core.CanvasFrame{X: 80, Y: 196, W: 840, H: 580, Z: &z2}
		tf := core.CanvasFrame{X: 968, Y: 196, W: 552, H: 580, Z: &z3}
		if !mediaLeft {
			mf.X = 680
			tf.X = 80
		}
		body := strings.TrimSpace(spec.Body)
		if body == "" {
			body = "- 第一条关键观察\n- 第二条补充说明"
		}
		blocks = append(blocks, makeMedia(slideOrderStep*2, mf, "配图区", "拖拽或粘贴图片到此处")...)
		blocks = append(blocks, makeSlideCard(makeSlideID("blk"), slideID, slideOrderStep*3, tf, "要点说明", body, "gray_background", nil)...)
	case "big-media":
		body := strings.TrimSpace(spec.Body)
		if body == "" {
			body = "在此补充一句话核心解读或图注。"
		}
		blocks = append(blocks, makeMedia(slideOrderStep*2, core.CanvasFrame{X: 120, Y: 184, W: 1360, H: 496, Z: &z2}, "大图展示区", "拖拽或粘贴高分辨率图片")...)
		blocks = append(blocks, makeSlideCard(makeSlideID("blk"), slideID, slideOrderStep*3, core.CanvasFrame{X: 120, Y: 706, W: 1360, H: 134, Z: &z3}, "", body, "blue_background", nil)...)
	case "two-col":
		parts := strings.Split(spec.Body, "\n---\n")
		left := strings.TrimSpace(parts[0])
		if left == "" {
			left = "- 左栏要点一\n- 左栏要点二"
		}
		right := "- 右栏要点一\n- 右栏要点二"
		if len(parts) > 1 && strings.TrimSpace(parts[1]) != "" {
			right = strings.TrimSpace(parts[1])
		}
		blocks = append(blocks, makeSlideCard(makeSlideID("blk"), slideID, slideOrderStep*2, core.CanvasFrame{X: 80, Y: 196, W: 696, H: 580, Z: &z2}, "左栏", left, "gray_background", nil)...)
		blocks = append(blocks, makeSlideCard(makeSlideID("blk"), slideID, slideOrderStep*3, core.CanvasFrame{X: 824, Y: 196, W: 696, H: 580, Z: &z3}, "右栏", right, "blue_background", nil)...)
	case "kpi-strip", "brief-case", "pillars":
		body := strings.TrimSpace(spec.Body)
		if body == "" {
			body = "- **关键发现**：拆解核心原因\n- **核心抓手**：明确改造方案"
		}
		blocks = append(blocks, makeSlideCard(makeSlideID("blk"), slideID, slideOrderStep*2, core.CanvasFrame{X: 60, Y: 180, W: 1480, H: 600, Z: &z2}, "", body, "gray_background", nil)...)
	default:
		body := strings.TrimSpace(spec.Body)
		if body == "" {
			body = "- 在这里写核心观点\n- 可以直接拖入图片、表格或箭头标注"
		}
		blocks = append(blocks, makeSlideCard(makeSlideID("blk"), slideID, slideOrderStep*2, core.CanvasFrame{X: 80, Y: 196, W: 1440, H: 580, Z: &z2}, "", body, "gray_background", nil)...)
	}
	return blocks
}

func createDefaultDeckBlocks(slideID, title string) map[string]*core.Block {
	t := title
	if t == "" {
		t = "未命名演示文稿"
	}
	notes := "欢迎使用小黑笔记演示文稿。这里的演讲者备注支持轻 Markdown，在放映的演讲者视图中可见。"
	_, blocks := buildSlideBlocksFromSpec(slideSpec{
		ID:       slideID,
		Title:    t,
		Layout:   "cover",
		Subtitle: "按底部工具条添加文字、图片、表格或箭头标注；支持全屏放映与激光笔。",
		Notes:    &notes,
	}, slideOrderStep)
	byID := make(map[string]*core.Block, len(blocks))
	for _, b := range blocks {
		byID[b.ID] = b
	}
	return byID
}

func buildDeckBlocksFromSpecs(specs []slideSpec) map[string]*core.Block {
	byID := make(map[string]*core.Block)
	for idx, sp := range specs {
		_, blocks := buildSlideBlocksFromSpec(sp, float64(idx+1)*slideOrderStep)
		for _, b := range blocks {
			byID[b.ID] = b
		}
	}
	return byID
}
