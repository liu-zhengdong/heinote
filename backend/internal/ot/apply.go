package ot

// ApplyPageOp mutates only state. ValidatePageOp checks wire shape before
// rebasing. Servers must also check field ownership and ValidateTextOps on the
// raw rebased steps before applying, as in server/collaboration.ts.
func ApplyPageOp(state *PageState, op PageOp, mode ApplyMode) ApplyResult {
	result := ApplyResult{Orphaned: []OrphanedText{}}
	switch op["type"] {
	case "text":
		field := str(op["field"])
		steps := CompactTextOps(Steps(op["ops"]))
		if len(steps) == 0 {
			return result
		}
		current := ReadField(state, field)
		if current != nil {
			if next, err := ApplyTextOps(current, steps); err == nil {
				WriteField(state, field, next)
				result.Applied = PageOp{"type": "text", "field": field, "ops": steps}
				return result
			}
		}
		if inserted := ExtractInsertedRuns(steps); len(inserted) > 0 {
			result.Orphaned = append(result.Orphaned, OrphanedText{field, inserted})
		}
	case "split_block":
		result.Applied = state.split(op, mode)
	case "merge_block":
		result.Applied = state.merge(op, mode)
	case "create_block":
		result.Applied = state.create(op, mode)
	case "delete_blocks":
		result.Applied = state.remove(op, mode)
	case "move_blocks":
		result.Applied = state.move(op, mode)
	case "set_block_fields":
		result.Applied = state.patchBlock(op)
	case "set_page_fields":
		patch := without(cloneRecord(obj(op["patch"])), "id", "title_content")
		applyPatch(state.Page, patch)
		result.Applied = PageOp{"type": "set_page_fields", "patch": patch}
	}
	return result
}

func mergeable(block Record) bool {
	switch block["kind"] {
	case "divider", "equation", "table", "embed", "file", "page", "canvas_card", "canvas_group", "canvas_shape", "canvas_edge", "canvas_ink", "slide":
		return false
	}
	return block != nil
}

func (s *PageState) split(op PageOp, mode ApplyMode) PageOp {
	id, newID := str(op["blockId"]), str(op["newBlockId"])
	block := s.Blocks[id]
	if !mergeable(block) || s.Blocks[newID] != nil {
		return nil
	}
	parent := ParentOf(block)
	if p, ok := op["parentId"]; ok && mode == Replay {
		parent = s.liveParent(str(p))
	}
	content := Runs(block["content"])
	offset := ClampTextBoundary(content, integer(op["offset"]))
	left, right := SplitRichText(content, offset)
	kind := str(op["newKind"])
	if kind == "" {
		kind = "text"
	}
	applied := PageOp{"type": "split_block", "blockId": id, "newBlockId": newID, "newKind": kind, "offset": offset}
	next := Record{}
	if props := obj(op["newProps"]); props != nil {
		next = cloneRecord(props)
		applied["newProps"] = cloneRecord(props)
	}
	next["id"], next["page"], next["kind"], next["content"] = newID, s.PageID, kind, right
	block["content"], s.Blocks[newID] = left, next
	s.place(op, applied, mode, parent, []string{newID})
	return applied
}

func (s *PageState) merge(op PageOp, mode ApplyMode) PageOp {
	to, from := str(op["intoBlockId"]), str(op["fromBlockId"])
	target, source := s.Blocks[to], s.Blocks[from]
	if !mergeable(target) || !mergeable(source) || WouldCreateCycle(s, from, to) {
		return nil
	}
	a, b := Runs(target["content"]), Runs(source["content"])
	applied := PageOp{"type": "merge_block", "intoBlockId": to, "fromBlockId": from, "joinOffset": RichTextLength(a), "intoParentId": parentValue(ParentOf(target))}
	target["content"] = ConcatRichText(a, b)
	tail := 0.0
	if children := SortedSiblings(s, to, nil); len(children) > 0 {
		tail = OrderOf(s.Blocks[children[len(children)-1]])
	}
	moved := Record{}
	for _, id := range SortedSiblings(s, from, nil) {
		next, ok := num(obj(op["movedChildOrders"])[id])
		if mode != Replay || !ok {
			tail += OrderStep
			next = tail
		}
		child := s.Blocks[id]
		child["parent_id"], child["order"], moved[id] = to, next, next
	}
	if len(moved) > 0 {
		applied["movedChildOrders"] = moved
	}
	delete(s.Blocks, from)
	return applied
}

func (s *PageState) newBlock(block Record) Record {
	next := cloneRecord(block)
	next["page"] = s.PageID
	next["content"] = Runs(block["content"])
	s.Blocks[str(block["id"])] = next
	return next
}

func (s *PageState) create(op PageOp, mode ApplyMode) PageOp {
	block := obj(op["block"])
	id := str(block["id"])
	if id == "" || s.Blocks[id] != nil {
		return nil
	}
	parent := ParentOf(block)
	if p, ok := op["parentId"]; ok {
		parent = str(p)
	}
	parent = s.liveParent(parent)
	next := s.newBlock(block)
	applied := PageOp{"type": "create_block"}
	copyKeys(applied, op, "afterId", "beforeId")
	s.place(op, applied, mode, parent, []string{id})
	applied["block"] = cloneRecord(next)
	return applied
}

func (s *PageState) move(op PageOp, mode ApplyMode) PageOp {
	parent := str(op["parentId"])
	if parent != "" && s.Blocks[parent] == nil {
		return nil
	}
	seen := map[string]bool{}
	var moving, skipped []string
	for _, id := range ids(op["blockIds"]) {
		if seen[id] {
			continue
		}
		seen[id] = true
		if s.Blocks[id] == nil || WouldCreateCycle(s, id, parent) {
			skipped = append(skipped, id)
		} else {
			moving = append(moving, id)
		}
	}
	if len(moving) == 0 {
		return nil
	}
	applied := PageOp{"type": "move_blocks", "blockIds": moving}
	copyKeys(applied, op, "afterId", "beforeId")
	if len(skipped) > 0 {
		applied["skippedIds"] = skipped
	}
	s.place(op, applied, mode, parent, moving)
	return applied
}

func (s *PageState) remove(op PageOp, mode ApplyMode) PageOp {
	var removed []string
	parents := map[string]string{}
	for _, id := range ids(op["blockIds"]) {
		if block := s.Blocks[id]; block != nil {
			removed = append(removed, id)
			parents[id] = ParentOf(block)
			delete(s.Blocks, id)
		}
	}
	if len(removed) == 0 {
		return nil
	}
	applied := PageOp{"type": "delete_blocks", "blockIds": removed}
	var orphans []string
	for id, block := range s.Blocks {
		if _, gone := parents[ParentOf(block)]; gone {
			orphans = append(orphans, id)
		}
	}
	if len(orphans) > 0 {
		s.sortBlocks(orphans)
		applied["reparentTo"] = s.promote(orphans, parents, obj(op["reparentTo"]), mode)
	}
	fallback := obj(op["fallbackBlock"])
	if id, ok := fallback["id"].(string); ok && s.Blocks[id] == nil {
		for _, block := range s.Blocks {
			if ParentOf(block) == "" {
				return applied
			}
		}
		next := s.newBlock(fallback)
		next["order"] = OrderOf(fallback)
		delete(next, "parent_id")
		applied["fallbackBlock"] = cloneRecord(next)
	}
	return applied
}

// Surviving children go to the nearest live ancestor, in their original order.
// Track each tail once instead of sorting all siblings for every promoted child.
func (s *PageState) promote(orphans []string, parents map[string]string, specs Record, mode ApplyMode) Record {
	tails := map[string]float64{}
	for _, block := range s.Blocks {
		p := ParentOf(block)
		if old, ok := tails[p]; !ok || OrderOf(block) > old {
			tails[p] = OrderOf(block)
		}
	}
	out := Record{}
	for _, id := range orphans {
		child := s.Blocks[id]
		var parent string
		var order float64
		if spec := obj(specs[id]); spec != nil && mode == Replay {
			parent = s.liveParent(str(spec["parentId"]))
			order, _ = num(spec["order"])
		} else {
			parent = ParentOf(child)
			for range len(parents) {
				next, gone := parents[parent]
				if !gone {
					break
				}
				parent = next
			}
			parent = s.liveParent(parent)
			order = tails[parent] + OrderStep
		}
		if tail, ok := tails[parent]; !ok || order > tail {
			tails[parent] = order
		}
		setParent(child, parent)
		child["order"] = order
		out[id] = Record{"parentId": parentValue(parent), "order": order}
	}
	return out
}
