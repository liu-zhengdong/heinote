package ot

import (
	"cmp"
	"slices"
)

type SelectionPoint struct {
	BlockID string `json:"blockId"`
	Offset  int    `json:"offset"`
}

type SelectionRange struct {
	Anchor SelectionPoint `json:"anchor"`
	Focus  SelectionPoint `json:"focus"`
}

func TransformSelectionPoint(p SelectionPoint, op PageOp) SelectionPoint {
	switch op["type"] {
	case "text":
		f := ParseFieldKey(str(op["field"]))
		if f != nil && ((f.Kind == "block" && f.BlockID == p.BlockID) || (f.Kind == "title" && f.PageID == p.BlockID)) {
			p.Offset = TransformTextOffset(p.Offset, Steps(op["ops"]), "right")
		}
	case "split_block":
		if at := integer(op["offset"]); p.BlockID == op["blockId"] && p.Offset > at {
			p.BlockID = str(op["newBlockId"])
			p.Offset -= at
		}
	case "merge_block":
		if p.BlockID == op["fromBlockId"] {
			p.BlockID = str(op["intoBlockId"])
			p.Offset += integer(op["joinOffset"])
		}
	}
	return p
}

func TransformSelection(selection SelectionRange, ops []PageOp) SelectionRange {
	for _, op := range ops {
		selection.Anchor = TransformSelectionPoint(selection.Anchor, op)
		selection.Focus = TransformSelectionPoint(selection.Focus, op)
	}
	return selection
}

func moveBack(s *PageState, id string) PageOp {
	p := ParentOf(s.Blocks[id])
	op := PageOp{"type": "move_blocks", "blockIds": []string{id}, "parentId": parentValue(p)}
	siblings := SortedSiblings(s, p, nil)
	i := slices.Index(siblings, id)
	if i > 0 {
		op["afterId"] = siblings[i-1]
	} else if i == 0 && len(siblings) > 1 {
		op["beforeId"] = siblings[1]
	}
	return op
}

func undoMerge(s *PageState, op PageOp) []PageOp {
	id, to := str(op["fromBlockId"]), str(op["intoBlockId"])
	from := s.Blocks[id]
	if from == nil {
		return []PageOp{}
	}
	at, ok := num(op["joinOffset"])
	if !ok {
		at = float64(RichTextLength(Runs(s.Blocks[to]["content"])))
	}
	kind := str(from["kind"])
	if from["kind"] == nil {
		kind = "text"
	}
	split := PageOp{"type": "split_block", "blockId": to, "offset": at, "newBlockId": id, "newKind": kind}
	props := without(cloneRecord(from), "id", "page", "kind", "order", "parent_id", "content", "edited_at", "edited_by")
	if len(props) > 0 {
		split["newProps"] = props
	}
	out := []PageOp{split}
	if p, ok := op["intoParentId"]; !ok || p != parentValue(ParentOf(from)) {
		out = append(out, moveBack(s, id))
	}
	if len(obj(op["movedChildOrders"])) > 0 {
		if children := SortedSiblings(s, id, nil); len(children) > 0 {
			out = append(out, PageOp{"type": "move_blocks", "blockIds": children, "parentId": id})
		}
	}
	return out
}

func undoDelete(s *PageState, op PageOp) []PageOp {
	removed := slices.Clone(ids(op["blockIds"]))
	gone := idSet(removed)
	depth := func(id string) int {
		n := 0
		for p := ParentOf(s.Blocks[id]); p != "" && gone[p] && n < len(gone); p = ParentOf(s.Blocks[p]) {
			n++
		}
		return n
	}
	slices.SortStableFunc(removed, func(a, b string) int {
		if d := depth(a) - depth(b); d != 0 {
			return d
		}
		return cmp.Compare(OrderOf(s.Blocks[a]), OrderOf(s.Blocks[b]))
	})
	out := []PageOp{}
	for _, id := range removed {
		block := s.Blocks[id]
		if block == nil {
			continue
		}
		p := ParentOf(block)
		create := PageOp{"type": "create_block", "block": cloneRecord(block), "parentId": parentValue(p)}
		siblings := SortedSiblings(s, p, nil)
		if i := slices.Index(siblings, id); i > 0 && !gone[siblings[i-1]] {
			create["afterId"] = siblings[i-1]
		}
		out = append(out, create)
	}
	if id, ok := obj(op["fallbackBlock"])["id"].(string); ok {
		out = append(out, PageOp{"type": "delete_blocks", "blockIds": []string{id}})
	}
	return out
}

// InvertPageOp uses the state immediately preceding a materialized operation.
func InvertPageOp(before *PageState, op PageOp) []PageOp {
	out := []PageOp{}
	switch op["type"] {
	case "text":
		key := str(op["field"])
		if prev := ReadField(before, key); prev != nil {
			if inv := InvertTextOps(prev, Steps(op["ops"])); len(inv) > 0 {
				out = append(out, textOp(key, inv))
			}
		}
	case "split_block":
		out = append(out, PageOp{"type": "merge_block", "intoBlockId": op["blockId"], "fromBlockId": op["newBlockId"]})
	case "merge_block":
		return undoMerge(before, op)
	case "create_block":
		if id := str(obj(op["block"])["id"]); id != "" {
			out = append(out, PageOp{"type": "delete_blocks", "blockIds": []string{id}})
		}
	case "delete_blocks":
		return undoDelete(before, op)
	case "move_blocks":
		for _, id := range ids(op["blockIds"]) {
			if before.Blocks[id] != nil {
				out = append(out, moveBack(before, id))
			}
		}
	case "set_block_fields", "set_page_fields":
		prev := before.Page
		patch := Record{}
		inv := PageOp{"type": op["type"], "patch": patch}
		if op["type"] == "set_block_fields" {
			prev = before.Blocks[str(op["blockId"])]
			inv["blockId"] = op["blockId"]
		}
		if prev == nil {
			return out
		}
		for k := range obj(op["patch"]) {
			patch[k] = clone(prev[k])
		}
		if len(patch) > 0 {
			out = append(out, inv)
		}
	}
	return out
}

type RebasedState struct {
	ConfirmedAfter                                 *PageState
	InflightAfter, BufferAfter, RemoteForSelection []PageOp
	OptimisticState                                *PageState
}

func RebaseClientState(before *PageState, committed, inflight, buffer []PageOp) RebasedState {
	confirmed := ClonePageState(before)
	for _, op := range committed {
		ApplyPageOp(confirmed, op, Replay)
	}
	optimistic := ClonePageState(confirmed)
	remote := cloneRecords(committed)
	rebase := func(local []PageOp) []PageOp {
		after := TransformPageOps(local, remote)
		for _, op := range local {
			next := []PageOp{}
			for _, c := range remote {
				next = append(next, AdvanceCommittedAcrossIncoming(c, op)...)
			}
			remote = next
		}
		for _, op := range after {
			ApplyPageOp(optimistic, op, Materialize)
		}
		return after
	}
	pending := rebase(inflight)
	buffered := rebase(buffer)
	return RebasedState{confirmed, pending, buffered, remote, optimistic}
}
