package v1

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/collab"
	"github.com/liu-zhengdong/heinote/backend/internal/core"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

const svgEmbedMaxBytes = 1_500_000

func resolveSlideRef(byID map[string]*core.Block, raw any) (*core.Block, error) {
	list := orderedSlides(&core.BlockTree{ByID: byID})
	if f, ok := asFiniteFloat(raw); ok {
		idx := int(f)
		if idx >= 1 && idx <= len(list) {
			return list[idx-1], nil
		}
		return nil, httpx.Fail(404, fmt.Sprintf("第 %d 页幻灯片不存在。", idx), "not_found")
	}
	ref := strVal(raw)
	if blk := byID[ref]; blk != nil && blk.Kind == "slide" {
		return blk, nil
	}
	if idx, err := strconv.Atoi(ref); err == nil && idx >= 1 && idx <= len(list) {
		return list[idx-1], nil
	}
	return nil, httpx.Fail(404, fmt.Sprintf("幻灯片 %s 不存在。", ref), "not_found")
}

func removeSlideSubtree(byID map[string]*core.Block, rootID string) {
	doomed := map[string]bool{rootID: true}
	for changed := true; changed; {
		changed = false
		for _, blk := range byID {
			if !doomed[blk.ID] && blk.ParentID != nil && doomed[*blk.ParentID] {
				doomed[blk.ID] = true
				changed = true
			}
		}
	}
	for _, blk := range byID {
		if !doomed[blk.ID] && blk.Kind == "canvas_edge" && blk.Edge != nil {
			if doomed[blk.Edge.From] || doomed[blk.Edge.To] {
				doomed[blk.ID] = true
			}
		}
	}
	for id := range doomed {
		delete(byID, id)
	}
}

func applyUpsertSlideCard(byID map[string]*core.Block, elID, slideID string, nextOrder float64, frame core.CanvasFrame, color string, existing *core.Block, spec slideElementSpec) {
	var head core.InlineContent
	if spec.Title != nil {
		head = core.InlineFromText(*spec.Title, nil)
	} else if existing != nil {
		head = existing.Content
	}
	pid, f := slideID, frame
	byID[elID] = &core.Block{ID: elID, Kind: "canvas_card", ParentID: &pid, Order: nextOrder, Content: head, Frame: &f, Color: color}
	if spec.Blocks != nil {
		for _, b := range byID {
			if b.ParentID != nil && *b.ParentID == elID {
				removeSlideSubtree(byID, b.ID)
			}
		}
		for _, nb := range buildSlideTextBlocks(elID, spec.Blocks) {
			byID[nb.ID] = nb
		}
	} else if spec.Markdown != nil || spec.Text != nil {
		for _, b := range byID {
			if b.ParentID != nil && *b.ParentID == elID {
				removeSlideSubtree(byID, b.ID)
			}
		}
		md := ""
		if spec.Markdown != nil {
			md = strings.TrimSpace(*spec.Markdown)
		} else if spec.Text != nil {
			md = strings.TrimSpace(*spec.Text)
		}
		if md != "" {
			parsed := core.MarkdownToBlockTree(md, func() string { return makeSlideID("blk") }, nil, nil)
			idx := 0
			for _, ch := range core.BlocksInOrder(parsed, nil) {
				cp := *ch
				if cp.ParentID == nil || *cp.ParentID == "" {
					cid := elID
					cp.ParentID = &cid
					idx++
					cp.Order = float64(idx) * slideOrderStep
				}
				byID[cp.ID] = &cp
			}
		}
	}
}

func applyUpsertSlideElement(byID map[string]*core.Block, slideID string, spec slideElementSpec) error {
	elID := strings.TrimSpace(spec.ID)
	if elID == "" {
		elID = makeSlideID("blk")
	}
	existing := byID[elID]
	var maxOrder float64
	sibCount := 0
	for _, b := range byID {
		if b.ParentID != nil && *b.ParentID == slideID {
			sibCount++
			if b.Order > maxOrder {
				maxOrder = b.Order
			}
		}
	}
	nextOrder := maxOrder + slideOrderStep
	if existing != nil {
		nextOrder = existing.Order
	}
	z := float64(sibCount + 2)
	frame := core.CanvasFrame{X: 120, Y: 210, W: 640, H: 320, Z: &z}
	if existing != nil && existing.Frame != nil {
		frame = *existing.Frame
	}
	if spec.Frame != nil {
		if spec.Frame.X != nil {
			frame.X = *spec.Frame.X
		}
		if spec.Frame.Y != nil {
			frame.Y = *spec.Frame.Y
		}
		if spec.Frame.W != nil {
			frame.W = *spec.Frame.W
		}
		if spec.Frame.H != nil {
			frame.H = *spec.Frame.H
		}
		if spec.Frame.Z != nil {
			zf := *spec.Frame.Z
			frame.Z = &zf
		}
	}
	pid, color := slideID, spec.Color
	if color == "" && existing != nil {
		color = existing.Color
	}
	switch spec.Kind {
	case "edge":
		if spec.Edge == nil {
			return badReq("edge 元素必须提供 edge 锚点信息。")
		}
		ed, txt := *spec.Edge, ""
		if spec.Text != nil {
			txt = *spec.Text
		}
		byID[elID] = &core.Block{ID: elID, Kind: "canvas_edge", ParentID: &pid, Order: nextOrder, Content: core.InlineFromText(txt, nil), Edge: &ed, Color: spec.Color}
	case "shape":
		sh := spec.Shape
		if sh == "" && existing != nil && existing.Shape != nil {
			sh = existing.Shape.Kind
		}
		if sh == "" {
			sh = "rect"
		}
		txt := ""
		if spec.Text != nil {
			txt = *spec.Text
		} else if spec.Title != nil {
			txt = *spec.Title
		}
		f := frame
		byID[elID] = &core.Block{ID: elID, Kind: "canvas_shape", ParentID: &pid, Order: nextOrder, Content: core.InlineFromText(txt, nil), Frame: &f, Shape: &core.CanvasShape{Kind: sh}, Color: color}
	case "image":
		sf := spec.File
		if sf == nil && existing != nil {
			sf = existing.File
		}
		if sf == nil {
			return badReq("image 元素必须提供已上传的 file 附件信息。")
		}
		var content core.InlineContent
		if spec.Caption != nil {
			content = core.InlineFromText(*spec.Caption, nil)
		} else if spec.Text != nil {
			content = core.InlineFromText(*spec.Text, nil)
		} else if existing != nil {
			content = existing.Content
		}
		f, sfCopy := frame, *sf
		byID[elID] = &core.Block{ID: elID, Kind: "file", ParentID: &pid, Order: nextOrder, Content: content, Frame: &f, File: &sfCopy, Color: color}
	case "table":
		var tbl *core.SimpleTable
		if len(spec.Columns) > 0 || len(spec.Rows) > 0 {
			tbl = buildSlideTable(spec.Columns, spec.Rows)
		} else if existing != nil && existing.Table != nil {
			tbl = existing.Table
		} else {
			tbl = buildSlideTable([]string{"列 1", "列 2"}, [][]string{{"", ""}})
		}
		f := frame
		byID[elID] = &core.Block{ID: elID, Kind: "table", ParentID: &pid, Order: nextOrder, Content: core.InlineContent{}, Frame: &f, Table: tbl}
	case "card":
		applyUpsertSlideCard(byID, elID, slideID, nextOrder, frame, color, existing, spec)
	default:
		return badReq("不支持的幻灯片元素类型：" + spec.Kind)
	}
	return nil
}

func duplicateSlideInMap(byID map[string]*core.Block, slide *core.Block) {
	slides := orderedSlides(&core.BlockTree{ByID: byID})
	order := slide.Order + slideOrderStep
	for i, s := range slides {
		if s.ID == slide.ID && i+1 < len(slides) {
			order = (slide.Order + slides[i+1].Order) / 2
			break
		}
	}
	subtree := []*core.Block{slide}
	for queue := []string{slide.ID}; len(queue) > 0; {
		pid := queue[0]
		queue = queue[1:]
		for _, b := range byID {
			if b.ParentID != nil && *b.ParentID == pid {
				subtree = append(subtree, b)
				queue = append(queue, b.ID)
			}
		}
	}
	idMap := make(map[string]string, len(subtree))
	for _, b := range subtree {
		prefix := "blk"
		if b.Kind == "slide" {
			prefix = "sld"
		}
		idMap[b.ID] = makeSlideID(prefix)
	}
	for _, b := range subtree {
		raw, _ := core.MarshalJSONNoEscape(b)
		var cp core.Block
		_ = json.Unmarshal(raw, &cp)
		cp.ID = idMap[b.ID]
		if b.ParentID != nil {
			if np, ok := idMap[*b.ParentID]; ok {
				cp.ParentID = &np
			} else {
				cp.ParentID = nil
			}
		}
		if b.ID == slide.ID {
			cp.Order = order
		}
		if cp.Edge != nil {
			if mf, ok := idMap[cp.Edge.From]; ok {
				cp.Edge.From = mf
			}
			if mt, ok := idMap[cp.Edge.To]; ok {
				cp.Edge.To = mt
			}
		}
		byID[cp.ID] = &cp
	}
}

func applyRelayoutSlideOp(byID map[string]*core.Block, slide *core.Block, layout string) error {
	if !slideLayoutSet[layout] {
		return badReq("无效的幻灯片版式。")
	}
	fPatches, ePatches := computeRelayoutPatches(&core.BlockTree{ByID: byID}, slide.ID, layout)
	cp := *slide
	meta := core.SlideMeta{}
	if slide.Slide != nil {
		meta = *slide.Slide
	}
	meta.Layout = layout
	cp.Slide = &meta
	byID[slide.ID] = &cp
	for bid, f := range fPatches {
		if blk := byID[bid]; blk != nil {
			bc, fc := *blk, f
			bc.Frame = &fc
			byID[bid] = &bc
		}
	}
	for bid, ed := range ePatches {
		if blk := byID[bid]; blk != nil {
			bc, ec := *blk, ed
			bc.Edge = &ec
			byID[bid] = &bc
		}
	}
	return nil
}

func applyOneSlideOp(page *core.NotePage, byID map[string]*core.Block, op map[string]any) error {
	opType := strVal(op["type"])
	switch opType {
	case "set_deck_config":
		merged := map[string]any{}
		if page.Slides != nil {
			raw, _ := core.MarshalJSONNoEscape(page.Slides)
			_ = json.Unmarshal(raw, &merged)
		}
		if cfg, ok := op["config"].(map[string]any); ok {
			for k, v := range cfg {
				merged[k] = v
			}
		}
		page.Slides = core.NormalizeSlidesConfig(merged)
	case "add_slide":
		slides := orderedSlides(&core.BlockTree{ByID: byID})
		insertOrder := slideOrderStep
		if len(slides) > 0 {
			insertOrder = slides[len(slides)-1].Order + slideOrderStep
		}
		if afterRaw, ok := op["after"]; ok && afterRaw != nil {
			anchor, err := resolveSlideRef(byID, afterRaw)
			if err != nil {
				return err
			}
			for i, s := range slides {
				if s.ID == anchor.ID {
					if i+1 < len(slides) {
						insertOrder = (anchor.Order + slides[i+1].Order) / 2
					} else {
						insertOrder = anchor.Order + slideOrderStep
					}
					break
				}
			}
		}
		spBytes, _ := core.MarshalJSONNoEscape(op["slide"])
		var sp slideSpec
		if err := json.Unmarshal(spBytes, &sp); err != nil {
			return badReq("slide 定义无效。")
		}
		_, blocks := buildSlideBlocksFromSpec(sp, insertOrder)
		for _, blk := range blocks {
			byID[blk.ID] = blk
		}
	case "update_slide":
		slide, err := resolveSlideRef(byID, op["slide"])
		if err != nil {
			return err
		}
		cp := *slide
		if t, ok := op["title"].(string); ok {
			cp.Content = core.InlineFromText(t, nil)
		}
		metaMap := map[string]any{}
		if slide.Slide != nil {
			raw, _ := core.MarshalJSONNoEscape(slide.Slide)
			_ = json.Unmarshal(raw, &metaMap)
		}
		for _, k := range []string{"layout", "background", "transition", "notes"} {
			if v, exists := op[k]; exists {
				metaMap[k] = v
			}
		}
		cp.Slide = core.NormalizeSlideMeta(metaMap)
		byID[slide.ID] = &cp
	case "relayout_slide":
		slide, err := resolveSlideRef(byID, op["slide"])
		if err != nil {
			return err
		}
		return applyRelayoutSlideOp(byID, slide, strVal(op["layout"]))
	case "move_slide":
		slide, err := resolveSlideRef(byID, op["slide"])
		if err != nil {
			return err
		}
		toIdx, ok := asNonNegInt(op["toIndex"])
		if !ok || toIdx < 1 {
			return badReq("toIndex 无效。")
		}
		slides := orderedSlides(&core.BlockTree{ByID: byID})
		var others []*core.Block
		for _, s := range slides {
			if s.ID != slide.ID {
				others = append(others, s)
			}
		}
		pos := min(max(0, toIdx-1), len(others))
		reordered := append(append(append([]*core.Block(nil), others[:pos]...), slide), others[pos:]...)
		for i, s := range reordered {
			cp := *s
			cp.Order = float64(i+1) * slideOrderStep
			byID[s.ID] = &cp
		}
	case "duplicate_slide":
		slide, err := resolveSlideRef(byID, op["slide"])
		if err != nil {
			return err
		}
		duplicateSlideInMap(byID, slide)
	case "delete_slide":
		slide, err := resolveSlideRef(byID, op["slide"])
		if err != nil {
			return err
		}
		removeSlideSubtree(byID, slide.ID)
	case "upsert_element":
		slide, err := resolveSlideRef(byID, op["slide"])
		if err != nil {
			return err
		}
		elBytes, _ := core.MarshalJSONNoEscape(op["element"])
		var sp slideElementSpec
		if err := json.Unmarshal(elBytes, &sp); err != nil {
			return badReq("element 格式无效。")
		}
		return applyUpsertSlideElement(byID, slide.ID, sp)
	case "delete_element":
		slide, err := resolveSlideRef(byID, op["slide"])
		if err != nil {
			return err
		}
		elID := strVal(op["elementId"])
		target := byID[elID]
		if target == nil || target.ParentID == nil || *target.ParentID != slide.ID {
			return httpx.Fail(404, fmt.Sprintf("元素 %s 不在指定幻灯片中。", elID), "not_found")
		}
		removeSlideSubtree(byID, target.ID)
	default:
		return badReq("不支持的幻灯片操作：" + opType)
	}
	return nil
}

func (s *Service) handleGetSlides(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.actor(r)
	if err != nil {
		return err
	}
	pageID := r.PathValue("id")
	slideRef := strings.TrimSpace(r.URL.Query().Get("slide"))
	var out map[string]any
	err = s.deps.Store.WithLock(func() error {
		found, err := s.LoadPageQ(s.deps.Store.DB, actor, pageID, false)
		if err != nil {
			return err
		}
		if found.Page.Kind != "slides" {
			return badReq("目标页面不是演示文稿（slides）。")
		}
		rev, err := s.PageRevisionQ(s.deps.Store.DB, found.Scope, pageID)
		if err != nil {
			return err
		}
		out = serializeSlidesForAgent(found.Page, slideRef)
		out["scope"] = found.Scope
		out["revision"] = rev
		return nil
	})
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, 200, out)
	return nil
}

func (s *Service) handleGetSlideSVG(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.actor(r)
	if err != nil {
		return err
	}
	pageID := r.PathValue("id")
	slideRef := r.PathValue("slideRef")
	var svg string
	err = s.deps.Store.WithLock(func() error {
		found, err := s.LoadPageQ(s.deps.Store.DB, actor, pageID, false)
		if err != nil {
			return err
		}
		if found.Page.Kind != "slides" {
			return badReq("目标页面不是演示文稿（slides）。")
		}
		svg = renderSlideSVG(found.Page, slideRef, func(f *core.StoredFile) string {
			fs := f.Space
			if fs == "" {
				fs = found.Scope
			}
			meta, _ := s.deps.Store.Files.Stat(fs, f.Path)
			if meta == nil && fs != found.Scope {
				meta, _ = s.deps.Store.Files.Stat(found.Scope, f.Path)
			}
			if meta == nil || meta.Size > svgEmbedMaxBytes || !core.IsImageType(meta.Type) {
				return ""
			}
			raw, err := os.ReadFile(meta.Location)
			if err != nil {
				return ""
			}
			return "data:" + meta.Type + ";base64," + base64.StdEncoding.EncodeToString(raw)
		})
		if svg == "" {
			return httpx.Fail(404, fmt.Sprintf("幻灯片 %s 不存在。", slideRef), "not_found")
		}
		return nil
	})
	if err != nil {
		return err
	}
	w.Header().Set("Content-Type", "image/svg+xml; charset=utf-8")
	w.WriteHeader(200)
	_, _ = w.Write([]byte(svg))
	return nil
}

func (s *Service) handleGetSlidesPPTX(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.actor(r)
	if err != nil {
		return err
	}
	pageID := r.PathValue("id")
	var bytesOut []byte
	var fileName string
	err = s.deps.Store.WithLock(func() error {
		found, err := s.LoadPageQ(s.deps.Store.DB, actor, pageID, false)
		if err != nil {
			return err
		}
		if found.Page.Kind != "slides" {
			return badReq("目标页面不是演示文稿（slides）。")
		}
		var e error
		bytesOut, e = buildSlidesPPTX(found.Page, func(f *core.StoredFile) ([]byte, string) {
			fs := f.Space
			if fs == "" {
				fs = found.Scope
			}
			meta, _ := s.deps.Store.Files.Stat(fs, f.Path)
			if meta == nil && fs != found.Scope {
				meta, _ = s.deps.Store.Files.Stat(found.Scope, f.Path)
			}
			if meta == nil || !core.IsImageType(meta.Type) {
				return nil, ""
			}
			raw, err := os.ReadFile(meta.Location)
			if err != nil {
				return nil, ""
			}
			return raw, meta.Type
		})
		if e != nil {
			return e
		}
		fileName = safeExportName(core.PageName(found.Page, nil)) + ".pptx"
		return nil
	})
	if err != nil {
		return err
	}
	w.Header().Set("Content-Type", pptxMIME)
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="slides.pptx"; filename*=UTF-8''%s`, url.PathEscape(fileName)))
	w.WriteHeader(200)
	_, _ = w.Write(bytesOut)
	return nil
}

func (s *Service) mutateSlidesTx(b *collab.Batch, actor store.Actor, pageID string, raw map[string]any) (map[string]any, string, error) {
	if err := checkAllowedKeys(raw, map[string]bool{"requestId": true, "baseRevision": true, "operations": true}); err != nil {
		return nil, "", err
	}
	rawOps, ok := raw["operations"].([]any)
	if !ok || len(rawOps) == 0 || len(rawOps) > 50 {
		return nil, "", badReq("operations 必须包含 1-50 条操作。")
	}
	tx := b.Tx
	found, err := s.LoadPageQ(tx, actor, pageID, false)
	if err != nil {
		return nil, "", err
	}
	if _, err := s.deps.Store.ScopeQ(tx, actor, externalScope(found.Scope), true); err != nil {
		return nil, "", err
	}
	if found.Page.Kind != "slides" {
		return nil, "", badReq("目标页面不是演示文稿（slides）。")
	}
	if baseRev := strVal(raw["baseRevision"]); baseRev != "" {
		rev, err := s.PageRevisionQ(tx, found.Scope, pageID)
		if err != nil {
			return nil, "", err
		}
		if rev != baseRev {
			return nil, "", httpx.Fail(409, "页面已被修改。请重新读取。", "conflict")
		}
	}
	if _, err := s.CheckpointTx(b, actor, pageID, "Agent 修改幻灯片前", false, false); err != nil {
		return nil, "", err
	}
	nextByID := make(map[string]*core.Block)
	if found.Page.BlockTree != nil {
		rawTree, _ := core.MarshalJSONNoEscape(found.Page.BlockTree.ByID)
		_ = json.Unmarshal(rawTree, &nextByID)
	}
	nextPage := *found.Page
	if found.Page.Slides != nil {
		sc := *found.Page.Slides
		nextPage.Slides = &sc
	} else {
		nextPage.Slides = &core.SlidesConfig{Theme: "paper", Ratio: "16:9", Transition: "fade"}
	}
	nextPage.BlockTree = &core.BlockTree{ByID: nextByID}
	nextPage.UpdatedAt = httpx.NowISO()
	nextPage.UpdatedBy = actor.AsAuthor()

	for _, item := range rawOps {
		op, ok := item.(map[string]any)
		if !ok {
			return nil, "", badReq("操作条目格式无效。")
		}
		if err := applyOneSlideOp(&nextPage, nextByID, op); err != nil {
			return nil, "", err
		}
	}
	if err := s.SavePageTx(b, &actor, found.Scope, &nextPage, "更新了演示文稿"); err != nil {
		return nil, "", err
	}
	recordTokenEventQ(tx, actor.TokenID, "edit", pageID, nextPage.Title, nil)
	latest, err := s.LoadPageQ(tx, actor, pageID, false)
	if err != nil {
		return nil, "", err
	}
	rev, err := s.PageRevisionQ(tx, latest.Scope, pageID)
	if err != nil {
		return nil, "", err
	}
	body := serializeSlidesForAgent(latest.Page, "")
	body["scope"] = latest.Scope
	body["revision"] = rev
	return body, latest.Scope, nil
}

func (s *Service) handleMutateSlides(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.actor(r)
	if err != nil {
		return err
	}
	raw, err := decodeRawMap(r, 2<<20)
	if err != nil {
		return err
	}
	pageID := r.PathValue("id")
	if reqID := strings.TrimSpace(strVal(raw["requestId"])); reqID != "" {
		return s.RunMutation(w, r, actor, reqID, raw,
			func(b *collab.Batch) (any, error) { return s.ActivePageQ(b.Tx, actor, pageID, true) },
			func(b *collab.Batch, _ any) (Reply, error) {
				body, scope, err := s.mutateSlidesTx(b, actor, pageID, raw)
				if err != nil {
					return Reply{}, err
				}
				return Reply{Status: 200, Body: body, Scope: scope, PageIDs: []string{pageID}}, nil
			},
			nil,
		)
	}
	var body map[string]any
	err = s.deps.Store.Collab.Transaction("", func(b *collab.Batch) error {
		var e error
		body, _, e = s.mutateSlidesTx(b, actor, pageID, raw)
		return e
	})
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, 200, body)
	return nil
}
