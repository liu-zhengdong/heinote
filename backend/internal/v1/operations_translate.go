package v1

import (
	"encoding/json"
	"sort"

	"github.com/liu-zhengdong/heinote/backend/internal/core"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/ot"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

func isNonContainerBlockKind(kind string) bool {
	switch kind {
	case "canvas_group", "canvas_shape", "canvas_edge", "canvas_ink", "divider", "table", "file", "embed":
		return true
	}
	return false
}

func (s *Service) translateOperationsQ(q store.Querier, actor store.Actor, actualScope, pageID string, operations []map[string]any) ([]ot.PageOp, error) {
	st := s.deps.Store
	pageRow, err := st.RecordQ(q, actualScope, "pages", pageID)
	if err != nil {
		return nil, err
	}
	if pageRow == nil {
		return nil, httpx.Fail(404, "页面不存在。", "not_found")
	}
	blocks, err := st.BlocksOfQ(q, actualScope, pageID)
	if err != nil {
		return nil, err
	}
	working := ot.ClonePageState(ot.PageStateFromRecords(pageID, pageRow, blocks))
	var planned []ot.PageOp
	emit := func(op ot.PageOp) {
		ot.ApplyPageOp(working, op, ot.Materialize)
		planned = append(planned, op)
	}
	requireBlock := func(bid string) (ot.Record, error) {
		blk := working.Blocks[bid]
		if blk == nil {
			return nil, httpx.Fail(404, "段落不存在或不属于当前页面。", "not_found")
		}
		return blk, nil
	}
	requireContainer := func(pid string) error {
		p, err := requireBlock(pid)
		if err != nil {
			return err
		}
		if k := strVal(p["kind"]); isNonContainerBlockKind(k) {
			return badReq(k + " 不能包含子段落。")
		}
		return nil
	}
	readBlockText := func(bid string) (ot.RichText, error) {
		if _, err := requireBlock(bid); err != nil {
			return nil, err
		}
		if r := ot.ReadField(working, ot.BlockFieldKey(pageID, bid)); r != nil {
			return r, nil
		}
		return ot.RichText{}, nil
	}
	for _, op := range operations {
		opType := strVal(op["type"])
		switch opType {
		case "insert_block":
			err = s.translateInsertBlock(q, actor, actualScope, pageID, op, working, requireBlock, requireContainer, emit)
		case "update_block":
			err = s.translateUpdateBlock(op, requireBlock, emit)
		case "insert_blocks":
			err = s.translateInsertBlocks(q, actor, actualScope, pageID, strVal(pageRow["kind"]), op, requireBlock, requireContainer, emit)
		case "insert_page_link":
			err = s.translateInsertPageLink(q, actor, pageID, op, requireBlock, readBlockText, emit)
		case "insert_image":
			err = s.translateInsertImage(q, actor, actualScope, pageID, op, requireBlock, readBlockText, emit)
		case "delete_block":
			err = translateDeleteBlock(op, working, requireBlock, emit)
		case "move_block":
			err = translateMoveBlock(op, working, requireBlock, requireContainer, emit)
		case "insert_text", "delete_text", "format_text":
			err = translateTextOp(pageID, opType, op, readBlockText, emit)
		default:
			err = badReq("不支持的操作类型：" + opType)
		}
		if err != nil {
			return nil, err
		}
	}
	return planned, nil
}

func (s *Service) translateInsertPageLink(q store.Querier, actor store.Actor, pageID string, op map[string]any, requireBlock func(string) (ot.Record, error), readBlockText func(string) (ot.RichText, error), emit func(ot.PageOp)) error {
	bid, targetID := strVal(op["blockId"]), strVal(op["pageId"])
	if bid == "" || targetID == "" {
		return badReq("insert_page_link 缺少 blockId 或 pageId。")
	}
	if _, err := requireBlock(bid); err != nil {
		return err
	}
	if targetID == pageID {
		return badReq("页面不能嵌入自身。")
	}
	target, err := s.LoadPageQ(q, actor, targetID, false)
	if err != nil {
		return err
	}
	if arch, purging := s.deps.Store.PageTrashStateQ(q, target.Scope, target.Page.ID); arch || purging {
		return httpx.Fail(404, "目标页面不存在。", "not_found")
	}
	cur, err := readBlockText(bid)
	if err != nil {
		return err
	}
	idx, err := resolveTextIndex(cur, op["index"])
	if err != nil {
		return err
	}
	if err := assertTextBoundary(cur, idx); err != nil {
		return err
	}
	mention := ot.Record{"kind": "page", "page_id": targetID}
	if b, ok := op["expanded"].(bool); ok && b {
		mention["expanded"] = true
	}
	if b, ok := op["locked"].(bool); ok && b {
		mention["locked"] = true
	}
	var steps []ot.TextStep
	if idx > 0 {
		steps = append(steps, ot.TextStep{"retain": idx})
	}
	steps = append(steps, ot.TextStep{"insert": ot.Record{"embed": ot.Record{"mention": mention}}})
	emit(ot.PageOp{"type": "text", "field": ot.BlockFieldKey(pageID, bid), "ops": steps})
	return nil
}

func (s *Service) translateInsertImage(q store.Querier, actor store.Actor, actualScope, pageID string, op map[string]any, requireBlock func(string) (ot.Record, error), readBlockText func(string) (ot.RichText, error), emit func(ot.PageOp)) error {
	bid := strVal(op["blockId"])
	row, err := requireBlock(bid)
	if err != nil {
		return err
	}
	if k := strVal(row["kind"]); isNonContainerBlockKind(k) || k == "canvas_card" {
		return badReq("图片只能放进文字段落。")
	}
	sf, err := s.CheckedStoredFileQ(q, actor, actualScope, op["file"], true)
	if err != nil {
		return err
	}
	cur, err := readBlockText(bid)
	if err != nil {
		return err
	}
	idx, err := resolveTextIndex(cur, op["index"])
	if err != nil {
		return err
	}
	if err := assertTextBoundary(cur, idx); err != nil {
		return err
	}
	sfRaw, _ := core.MarshalJSONNoEscape(sf)
	var sfMap map[string]any
	_ = json.Unmarshal(sfRaw, &sfMap)
	mention := ot.Record{"kind": "image", "file": sfMap}
	if w, ok := asNonNegInt(op["width"]); ok && w >= 16 && w <= 10000 {
		mention["width"] = w
	}
	var steps []ot.TextStep
	if idx > 0 {
		steps = append(steps, ot.TextStep{"retain": idx})
	}
	steps = append(steps, ot.TextStep{"insert": ot.Record{"embed": ot.Record{"mention": mention}}})
	emit(ot.PageOp{"type": "text", "field": ot.BlockFieldKey(pageID, bid), "ops": steps})
	return nil
}

func translateDeleteBlock(op map[string]any, working *ot.PageState, requireBlock func(string) (ot.Record, error), emit func(ot.PageOp)) error {
	bid := strVal(op["blockId"])
	if _, err := requireBlock(bid); err != nil {
		return err
	}
	remove := map[string]bool{bid: true}
	for changed := true; changed; {
		changed = false
		for id, row := range working.Blocks {
			if remove[id] {
				continue
			}
			if p := ot.ParentOf(row); p != "" && remove[p] {
				remove[id] = true
				changed = true
				continue
			}
			if strVal(row["kind"]) == "canvas_edge" {
				if em, ok := row["edge"].(map[string]any); ok && (remove[strVal(em["from"])] || remove[strVal(em["to"])]) {
					remove[id] = true
					changed = true
				}
			}
		}
	}
	ids := make([]string, 0, len(remove))
	for id := range remove {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	emit(ot.PageOp{"type": "delete_blocks", "blockIds": ids})
	return nil
}

func translateMoveBlock(op map[string]any, working *ot.PageState, requireBlock func(string) (ot.Record, error), requireContainer func(string) error, emit func(ot.PageOp)) error {
	bid := strVal(op["blockId"])
	row, err := requireBlock(bid)
	if err != nil {
		return err
	}
	orderVal, ok := asFiniteFloat(op["order"])
	if !ok {
		return badReq("move_block 缺少有效 order。")
	}
	parent := ot.ParentOf(row)
	if pv, has := op["parentId"]; has {
		if pv == nil {
			parent = ""
		} else if ps, ok := pv.(string); ok {
			parent = ps
		} else {
			return badReq("parentId 无效。")
		}
	}
	if parent != "" {
		if err := requireContainer(parent); err != nil {
			return err
		}
	}
	if parent == bid {
		return badReq("段落不能成为自身的父段落。")
	}
	if ot.WouldCreateCycle(working, bid, parent) {
		return badReq("段落不能形成循环。")
	}
	var siblings []ot.Record
	for id, b := range working.Blocks {
		if id != bid && ot.ParentOf(b) == parent {
			siblings = append(siblings, b)
		}
	}
	sort.Slice(siblings, func(i, j int) bool {
		oi, oj := ot.OrderOf(siblings[i]), ot.OrderOf(siblings[j])
		if oi != oj {
			return oi < oj
		}
		return ot.CompareIDs(strVal(siblings[i]["id"]), strVal(siblings[j]["id"])) < 0
	})
	afterID, beforeID := "", ""
	for i := len(siblings) - 1; i >= 0; i-- {
		if ot.OrderOf(siblings[i]) < orderVal {
			afterID = strVal(siblings[i]["id"])
			break
		}
	}
	for _, sb := range siblings {
		if ot.OrderOf(sb) >= orderVal {
			beforeID = strVal(sb["id"])
			break
		}
	}
	var parentAny any
	if parent != "" {
		parentAny = parent
	}
	moveOp := ot.PageOp{"type": "move_blocks", "blockIds": []string{bid}, "parentId": parentAny, "assignedOrders": map[string]any{bid: orderVal}}
	if afterID != "" {
		moveOp["afterId"] = afterID
	}
	if beforeID != "" {
		moveOp["beforeId"] = beforeID
	}
	emit(moveOp)
	if placed := working.Blocks[bid]; placed != nil {
		placed["order"] = orderVal
	}
	return nil
}

func translateTextOp(pageID, opType string, op map[string]any, readBlockText func(string) (ot.RichText, error), emit func(ot.PageOp)) error {
	bid := strVal(op["blockId"])
	cur, err := readBlockText(bid)
	if err != nil {
		return err
	}
	idx, err := resolveTextIndex(cur, op["index"])
	if err != nil {
		return err
	}
	if err := assertTextBoundary(cur, idx); err != nil {
		return err
	}
	switch opType {
	case "insert_text":
		txt, ok := op["text"].(string)
		if !ok || len([]rune(txt)) > 100000 {
			return badReq("insert_text 缺少有效 text。")
		}
		var ins []ot.TextStep
		if strVal(op["format"]) == "markdown" {
			ins = runsToInsertSteps(storedRunsToOTRichText(core.StoredRuns(core.MarkdownInlineToContent(txt, nil))))
		} else if txt != "" {
			ins = []ot.TextStep{{"insert": txt}}
		}
		if len(ins) > 0 {
			var steps []ot.TextStep
			if idx > 0 {
				steps = append(steps, ot.TextStep{"retain": idx})
			}
			steps = append(steps, ins...)
			emit(ot.PageOp{"type": "text", "field": ot.BlockFieldKey(pageID, bid), "ops": steps})
		}
	case "delete_text":
		ln, ok := asNonNegInt(op["length"])
		if !ok {
			return badReq("delete_text 缺少有效 length。")
		}
		if err := assertTextBoundary(cur, idx+ln); err != nil {
			return err
		}
		if ln > 0 {
			var steps []ot.TextStep
			if idx > 0 {
				steps = append(steps, ot.TextStep{"retain": idx})
			}
			steps = append(steps, ot.TextStep{"delete": ln})
			emit(ot.PageOp{"type": "text", "field": ot.BlockFieldKey(pageID, bid), "ops": steps})
		}
	case "format_text":
		ln, ok := asNonNegInt(op["length"])
		if !ok {
			return badReq("format_text 缺少有效 length。")
		}
		if err := assertTextBoundary(cur, idx+ln); err != nil {
			return err
		}
		cleanMarks, err := validateMarksPatch(op["marks"])
		if err != nil {
			return err
		}
		if ln > 0 && len(cleanMarks) > 0 {
			var steps []ot.TextStep
			if idx > 0 {
				steps = append(steps, ot.TextStep{"retain": idx})
			}
			steps = append(steps, ot.TextStep{"retain": ln, "marks": cleanMarks})
			emit(ot.PageOp{"type": "text", "field": ot.BlockFieldKey(pageID, bid), "ops": steps})
		}
	}
	return nil
}

func (s *Service) translateInsertBlock(
	q store.Querier,
	actor store.Actor,
	actualScope, pageID string,
	op map[string]any,
	working *ot.PageState,
	requireBlock func(string) (ot.Record, error),
	requireContainer func(string) error,
	emit func(ot.PageOp),
) error {
	var after ot.Record
	if aid := strVal(op["afterId"]); aid != "" {
		var err error
		after, err = requireBlock(aid)
		if err != nil {
			return err
		}
	}
	parentID := ""
	if pv, has := op["parentId"]; has {
		if pv != nil {
			ps, ok := pv.(string)
			if !ok {
				return badReq("parentId 无效。")
			}
			parentID = ps
		}
	} else if after != nil {
		parentID = ot.ParentOf(after)
	}
	if parentID != "" {
		if err := requireContainer(parentID); err != nil {
			return err
		}
	}
	kind := strVal(op["kind"])
	if op["file"] != nil {
		kind = "file"
	} else if kind == "" {
		kind = "text"
	}
	if !blockKindSet[kind] {
		return badReq("无效的段落类型。")
	}
	if kind == "canvas_edge" && op["edge"] == nil {
		return badReq("canvas_edge 必须提供 edge 字段。")
	}
	if (kind == "canvas_card" || kind == "canvas_group" || kind == "canvas_shape" || kind == "canvas_ink") && op["frame"] == nil {
		return badReq(kind + " 必须提供 frame 坐标框。")
	}
	if kind == "canvas_ink" && op["ink"] == nil {
		return badReq("canvas_ink 必须提供 ink 笔画数据。")
	}
	bid := strVal(op["id"])
	if bid != "" {
		if working.Blocks[bid] != nil {
			return httpx.Fail(409, "指定段落 ID 已存在。", "conflict")
		}
	} else {
		bid = httpx.NewUUID()
	}

	blk := ot.Record{
		"id":   bid,
		"page": pageID,
		"kind": kind,
	}
	if op["file"] != nil {
		sf, err := s.CheckedStoredFileQ(q, actor, actualScope, op["file"], false)
		if err != nil {
			return err
		}
		raw, _ := core.MarshalJSONNoEscape(sf)
		var fm map[string]any
		_ = json.Unmarshal(raw, &fm)
		blk["file"] = fm
	}
	if op["embed"] != nil {
		emb := core.NormalizeEmbed(op["embed"])
		if emb == nil {
			return badReq("embed 仅支持受支持的 YouTube 或 X 链接格式。")
		}
		raw, _ := core.MarshalJSONNoEscape(emb)
		var em map[string]any
		_ = json.Unmarshal(raw, &em)
		blk["embed"] = em
	}
	if col := strVal(op["color"]); col != "" {
		if !core.IsContentColor(col) {
			return badReq("无效的颜色。")
		}
		blk["color"] = col
	}
	if op["frame"] != nil {
		fm, err := validateCanvasFrame(op["frame"], false)
		if err != nil {
			return err
		}
		blk["frame"] = fm
	}
	if op["shape"] != nil {
		blk["shape"] = op["shape"]
	}
	if op["edge"] != nil {
		blk["edge"] = op["edge"]
	}
	if op["ink"] != nil {
		im, err := validateCanvasInk(op["ink"])
		if err != nil {
			return err
		}
		blk["ink"] = im
	}
	if op["excerpt"] != nil {
		blk["excerpt"] = op["excerpt"]
	}
	if parentID != "" {
		blk["parent_id"] = parentID
	}
	txt := strVal(op["text"])
	if strVal(op["format"]) == "markdown" {
		blk["content"] = storedRunsToOTRichText(core.StoredRuns(core.MarkdownInlineToContent(txt, nil)))
	} else if txt != "" {
		blk["content"] = ot.RichText{{"text": txt}}
	} else {
		blk["content"] = ot.RichText{}
	}

	var parentAny any
	if parentID != "" {
		parentAny = parentID
	}
	createOp := ot.PageOp{"type": "create_block", "block": blk, "parentId": parentAny}
	if after != nil && ot.ParentOf(after) == parentID {
		createOp["afterId"] = strVal(after["id"])
	}
	emit(createOp)
	return nil
}

func (s *Service) translateUpdateBlock(op map[string]any, requireBlock func(string) (ot.Record, error), emit func(ot.PageOp)) error {
	bid := strVal(op["blockId"])
	existing, err := requireBlock(bid)
	if err != nil {
		return err
	}
	patch := ot.Record{}
	if v, ok := op["kind"]; ok {
		ks := strVal(v)
		if !blockKindSet[ks] {
			return badReq("无效的段落类型。")
		}
		patch["kind"] = ks
	}
	if v, ok := op["color"]; ok {
		if v != nil && !core.IsContentColor(strVal(v)) {
			return badReq("无效的颜色。")
		}
		patch["color"] = v
	}
	if v, ok := op["embed"]; ok {
		if v == nil {
			patch["embed"] = nil
		} else {
			emb := core.NormalizeEmbed(v)
			if emb == nil {
				return badReq("embed 仅支持受支持的 YouTube 或 X 链接格式。")
			}
			raw, _ := core.MarshalJSONNoEscape(emb)
			var em map[string]any
			_ = json.Unmarshal(raw, &em)
			patch["embed"] = em
		}
	}
	if v, ok := op["frame"]; ok {
		if v == nil {
			patch["frame"] = nil
		} else {
			partial := existing["frame"] != nil
			fm, err := validateCanvasFrame(v, partial)
			if err != nil {
				if !partial {
					return badReq("首次设置 frame 必须提供完整的 x、y、w、h。")
				}
				return err
			}
			patch["frame"] = fm
		}
	}
	if v, ok := op["shape"]; ok {
		patch["shape"] = v
	}
	if v, ok := op["edge"]; ok {
		patch["edge"] = v
	}
	if v, ok := op["ink"]; ok {
		if v == nil {
			patch["ink"] = nil
		} else {
			im, err := validateCanvasInk(v)
			if err != nil {
				return err
			}
			patch["ink"] = im
		}
	}
	if v, ok := op["excerpt"]; ok {
		patch["excerpt"] = v
	}
	if len(patch) > 0 {
		emit(ot.PageOp{"type": "set_block_fields", "blockId": bid, "patch": patch})
	}
	return nil
}

func (s *Service) translateInsertBlocks(
	q store.Querier,
	actor store.Actor,
	actualScope, pageID, pageKind string,
	op map[string]any,
	requireBlock func(string) (ot.Record, error),
	requireContainer func(string) error,
	emit func(ot.PageOp),
) error {
	var after ot.Record
	if aid := strVal(op["afterId"]); aid != "" {
		var err error
		after, err = requireBlock(aid)
		if err != nil {
			return err
		}
	}
	rootParent := ""
	if pid := strVal(op["parentId"]); pid != "" {
		if err := requireContainer(pid); err != nil {
			return err
		}
		rootParent = pid
	} else if after != nil {
		rootParent = ot.ParentOf(after)
	}
	if pageKind == "canvas" && rootParent == "" {
		return badReq("画布顶层不能直接批量插入 Markdown 段落，请指定目标 canvas_card 的 parentId。")
	}
	if rootParent != "" {
		if err := requireContainer(rootParent); err != nil {
			return err
		}
	}
	md, ok := op["markdown"].(string)
	if !ok {
		return badReq("insert_blocks 缺少 markdown。")
	}
	tree, err := s.AgentMarkdownToBlockTreeQ(q, actor, actualScope, md)
	if err != nil {
		return err
	}
	list := make([]*core.Block, 0, len(tree.ByID))
	for _, b := range tree.ByID {
		list = append(list, b)
	}
	var depthOf func(b *core.Block) int
	depthOf = func(b *core.Block) int {
		if b.ParentID == nil || *b.ParentID == "" {
			return 0
		}
		if p := tree.ByID[*b.ParentID]; p != nil {
			return depthOf(p) + 1
		}
		return 0
	}
	sort.Slice(list, func(i, j int) bool {
		di, dj := depthOf(list[i]), depthOf(list[j])
		if di != dj {
			return di < dj
		}
		return list[i].Order < list[j].Order
	})

	cursorAfter := ""
	if after != nil {
		cursorAfter = strVal(after["id"])
	}
	for _, blk := range list {
		isRoot := blk.ParentID == nil || *blk.ParentID == ""
		targetParent := rootParent
		if !isRoot {
			targetParent = *blk.ParentID
		}
		rec := blockRecordOf(pageID, *blk)
		if targetParent != "" {
			rec["parent_id"] = targetParent
		} else {
			delete(rec, "parent_id")
		}
		var parentAny any
		if targetParent != "" {
			parentAny = targetParent
		}
		createOp := ot.PageOp{"type": "create_block", "block": rec, "parentId": parentAny}
		if isRoot && cursorAfter != "" {
			createOp["afterId"] = cursorAfter
		}
		emit(createOp)
		if isRoot {
			cursorAfter = blk.ID
		}
	}
	return nil
}

// SubmitPageOperations mirrors server/agent-operations.ts submitPageOperations.
