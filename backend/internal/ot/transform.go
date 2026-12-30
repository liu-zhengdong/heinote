package ot

import (
	"maps"
	"slices"
)

func textOp(field string, steps []TextStep) PageOp {
	return PageOp{"type": "text", "field": field, "ops": steps}
}

func splitText(field *ParsedField, steps []TextStep, split PageOp) []PageOp {
	l, r, _ := SplitTextOpsAt(steps, integer(split["offset"]))
	out := []PageOp{}
	if len(l) > 0 {
		out = append(out, textOp(BlockFieldKey(field.PageID, field.BlockID), l))
	}
	if len(r) > 0 {
		out = append(out, textOp(BlockFieldKey(field.PageID, str(split["newBlockId"])), r))
	}
	return out
}

func transformText(op, c PageOp) []PageOp {
	field := str(op["field"])
	f := ParseFieldKey(field)
	if f == nil {
		return []PageOp{}
	}
	switch {
	case c["type"] == "text" && c["field"] == field:
		_, right := TransformTextPair(Steps(c["ops"]), Steps(op["ops"]))
		if len(right) == 0 {
			return []PageOp{}
		}
		return []PageOp{textOp(field, right)}
	case c["type"] == "split_block" && f.Kind == "block" && c["blockId"] == f.BlockID:
		return splitText(f, Steps(op["ops"]), c)
	case c["type"] == "merge_block" && f.Kind == "block" && c["fromBlockId"] == f.BlockID:
		shifted := ShiftTextOps(Steps(op["ops"]), integer(c["joinOffset"]))
		if len(shifted) == 0 {
			return []PageOp{}
		}
		return []PageOp{textOp(BlockFieldKey(f.PageID, str(c["intoBlockId"])), shifted)}
	}
	// Never drop text against deletion. Apply reports inserted runs as a draft.
	return []PageOp{op}
}

func transformSplit(op, c PageOp) PageOp {
	id, offset := op["blockId"], integer(op["offset"])
	switch c["type"] {
	case "text":
		f := ParseFieldKey(str(c["field"]))
		if f == nil || f.Kind != "block" || f.BlockID != id {
			return op
		}
		op["offset"] = TransformTextOffset(offset, Steps(c["ops"]), "right")
	case "split_block":
		if c["blockId"] != id {
			return op
		}
		if c["newBlockId"] == op["newBlockId"] {
			return nil
		}
		if at := integer(c["offset"]); offset > at {
			op["blockId"], op["offset"] = c["newBlockId"], offset-at
		}
	case "merge_block":
		if c["fromBlockId"] != id {
			return op
		}
		op["blockId"], op["offset"] = c["intoBlockId"], integer(c["joinOffset"])+offset
		if p, ok := c["intoParentId"]; ok {
			op["parentId"] = p
		} else {
			delete(op, "parentId")
		}
	case "delete_blocks":
		if slices.Contains(ids(c["blockIds"]), str(id)) {
			return nil
		}
		return op
	}
	return without(op, "order", "rebalancedOrders")
}

func transformMerge(op, c PageOp) PageOp {
	to, from := op["intoBlockId"], op["fromBlockId"]
	switch c["type"] {
	case "split_block":
		if c["blockId"] != to {
			return op
		}
		op["intoBlockId"] = c["newBlockId"]
	case "merge_block":
		if c["fromBlockId"] == from {
			return nil
		}
		if c["fromBlockId"] != to {
			return op
		}
		if c["intoBlockId"] == from {
			return nil
		}
		op["intoBlockId"] = c["intoBlockId"]
	case "delete_blocks":
		gone := ids(c["blockIds"])
		if slices.Contains(gone, str(to)) || slices.Contains(gone, str(from)) {
			return nil
		}
		return op
	default:
		return without(op, "joinOffset", "movedChildOrders")
	}
	return without(op, "joinOffset", "intoParentId", "movedChildOrders")
}

// A removed block can still be an anchor after a merge. A deleted anchor
// disappears. Creating under a deleted parent falls back to root, moving does not.
func transformStructure(op, c PageOp) PageOp {
	kind := str(op["type"])
	switch kind {
	case "create_block":
		without(op, "assignedOrder", "rebalancedOrders")
	case "move_blocks":
		without(op, "assignedOrders", "rebalancedOrders", "skippedIds")
	case "delete_blocks":
		delete(op, "reparentTo")
	}
	var gone map[string]bool
	switch c["type"] {
	case "merge_block":
		gone = map[string]bool{str(c["fromBlockId"]): true}
	case "delete_blocks":
		gone = idSet(ids(c["blockIds"]))
	default:
		return op
	}
	if kind == "set_block_fields" && gone[str(op["blockId"])] {
		return nil
	}
	if kind == "move_blocks" || kind == "delete_blocks" {
		var keep []string
		for _, id := range ids(op["blockIds"]) {
			if !gone[id] {
				keep = append(keep, id)
			}
		}
		if len(keep) == 0 {
			return nil
		}
		op["blockIds"] = keep
	}
	if kind == "move_blocks" || kind == "create_block" {
		for _, k := range []string{"parentId", "afterId", "beforeId"} {
			if !gone[str(op[k])] {
				continue
			}
			switch {
			case c["type"] == "merge_block":
				op[k] = c["intoBlockId"]
			case k != "parentId":
				delete(op, k)
			case kind == "move_blocks":
				return nil
			default:
				op[k] = nil
			}
		}
	}
	return op
}

func TransformPageOpAgainstCommitted(incoming, committed PageOp) []PageOp {
	if incoming["type"] == "text" {
		return transformText(incoming, committed)
	}
	op := maps.Clone(incoming)
	switch op["type"] {
	case "split_block":
		op = transformSplit(op, committed)
	case "merge_block":
		op = transformMerge(op, committed)
	default:
		op = transformStructure(op, committed)
	}
	if op == nil {
		return []PageOp{}
	}
	return []PageOp{op}
}

// AdvanceCommittedAcrossIncoming keeps the committed operation in the
// coordinate system of the next local operation in a multi-op submission.
func AdvanceCommittedAcrossIncoming(left, right PageOp) []PageOp {
	l, r := left["type"], right["type"]
	switch {
	case l == "text" && r == "text" && left["field"] == right["field"]:
		prime, _ := TransformTextPair(Steps(left["ops"]), Steps(right["ops"]))
		if len(prime) == 0 {
			return []PageOp{}
		}
		return []PageOp{textOp(str(left["field"]), prime)}
	case l == "text" && (r == "split_block" || r == "merge_block"):
		f := ParseFieldKey(str(left["field"]))
		if f == nil || f.Kind != "block" {
			break
		}
		if r == "split_block" && f.BlockID == right["blockId"] {
			return splitText(f, Steps(left["ops"]), right)
		}
		if n, ok := num(right["joinOffset"]); ok && r == "merge_block" && f.BlockID == right["fromBlockId"] {
			return []PageOp{textOp(BlockFieldKey(f.PageID, str(right["intoBlockId"])), ShiftTextOps(Steps(left["ops"]), int(n)))}
		}
	case r == "text" && (l == "split_block" || l == "merge_block"):
		f := ParseFieldKey(str(right["field"]))
		if f == nil || f.Kind != "block" {
			break
		}
		if l == "split_block" && left["blockId"] == f.BlockID {
			left = maps.Clone(left)
			_, _, left["offset"] = SplitTextOpsAt(Steps(right["ops"]), integer(left["offset"]))
		}
		if n, ok := num(left["joinOffset"]); ok && l == "merge_block" && left["intoBlockId"] == f.BlockID {
			left = maps.Clone(left)
			left["joinOffset"] = TransformTextOffset(int(n), Steps(right["ops"]), "right")
		}
	case l == "split_block" && r == "split_block" && left["blockId"] == right["blockId"]:
		if left["newBlockId"] == right["newBlockId"] {
			return []PageOp{}
		}
		if diff := integer(left["offset"]) - integer(right["offset"]); diff >= 0 {
			left = maps.Clone(left)
			left["blockId"], left["offset"] = right["newBlockId"], diff
		}
	case l == "merge_block" && r == "split_block" && left["intoBlockId"] == right["blockId"]:
		left = maps.Clone(left)
		left["intoBlockId"] = right["newBlockId"]
		left["joinOffset"] = max(0, integer(left["joinOffset"])-integer(right["offset"]))
	}
	return []PageOp{left}
}

func TransformPageOps(incoming, history []PageOp) []PageOp {
	current := cloneRecords(incoming)
	for _, committed := range history {
		cursor := []PageOp{committed}
		next := make([]PageOp, 0, len(current))
		for i, op := range current {
			transformed := []PageOp{op}
			var advanced []PageOp
			for _, c := range cursor {
				var stepped []PageOp
				for _, item := range transformed {
					stepped = append(stepped, TransformPageOpAgainstCommitted(item, c)...)
				}
				transformed = stepped
				if i+1 < len(current) {
					advanced = append(advanced, AdvanceCommittedAcrossIncoming(c, op)...)
				}
			}
			cursor = advanced
			next = append(next, transformed...)
		}
		current = next
	}
	return current
}
