package ot

import (
	"cmp"
	"fmt"
	"math"
	"slices"
)

const (
	OrderStep   = 1024
	OrderMinGap = 1e-6
)

func PageStateFromRecords(pageID string, page Record, blocks []RecordRow) *PageState {
	s := &PageState{PageID: pageID, Page: cloneRecord(page), Blocks: make(map[string]Record, len(blocks))}
	for _, row := range blocks {
		id := str(row.Value["id"])
		if id == "" {
			_, id, _ = ParseBlockRecordID(row.ID)
		}
		if id != "" {
			s.Blocks[id] = cloneRecord(row.Value)
		}
	}
	return s
}

func ClonePageState(s *PageState) *PageState {
	out := &PageState{PageID: s.PageID, Page: cloneRecord(s.Page), Blocks: make(map[string]Record, len(s.Blocks))}
	for id, block := range s.Blocks {
		out.Blocks[id] = cloneRecord(block)
	}
	return out
}

func RecordsFromPageState(s *PageState) Records {
	rows := make([]RecordRow, 0, len(s.Blocks))
	for id, block := range s.Blocks {
		rows = append(rows, RecordRow{BlockRecordID(s.PageID, id), cloneRecord(block)})
	}
	slices.SortFunc(rows, func(a, b RecordRow) int { return CompareIDs(a.ID, b.ID) })
	return Records{cloneRecord(s.Page), rows}
}

// The root parent is "" in memory, null on the wire, absent in block records.
func ParentOf(block Record) string { return str(block["parent_id"]) }
func parentValue(id string) any {
	if id == "" {
		return nil
	}
	return id
}

func setParent(block Record, parent string) {
	if parent == "" {
		delete(block, "parent_id")
	} else {
		block["parent_id"] = parent
	}
}

func (s *PageState) liveParent(id string) string {
	if s.Blocks[id] == nil {
		return ""
	}
	return id
}

func OrderOf(block Record) float64 {
	if n, ok := num(block["order"]); ok {
		return n
	}
	return OrderStep
}

func (s *PageState) sortBlocks(list []string) {
	slices.SortFunc(list, func(a, b string) int {
		if d := cmp.Compare(OrderOf(s.Blocks[a]), OrderOf(s.Blocks[b])); d != 0 {
			return d
		}
		return CompareIDs(a, b)
	})
}

func SortedSiblings(s *PageState, parent string, exclude map[string]bool) []string {
	var out []string
	for id, block := range s.Blocks {
		if !exclude[id] && ParentOf(block) == parent {
			out = append(out, id)
		}
	}
	s.sortBlocks(out)
	return out
}

func WouldCreateCycle(s *PageState, id, parent string) bool {
	seen := map[string]bool{id: true}
	for p := parent; p != ""; p = ParentOf(s.Blocks[p]) {
		if seen[p] {
			return true
		}
		seen[p] = true
	}
	return false
}

func AssertValidBlockTree(s *PageState) error {
	for id, block := range s.Blocks {
		p := ParentOf(block)
		if p != "" && s.Blocks[p] == nil {
			return fmt.Errorf("dangling parent_id %s on block %s", p, id)
		}
		if WouldCreateCycle(s, id, p) {
			return fmt.Errorf("block tree cycle at %s", id)
		}
	}
	return nil
}

func insertionIndex(siblings []string, after, before string) int {
	if after != "" {
		if i := slices.Index(siblings, after); i >= 0 {
			return i + 1
		}
	}
	if before != "" {
		if i := slices.Index(siblings, before); i >= 0 {
			return i
		}
	}
	return len(siblings)
}

// Assign a gap between two anchors. If the gap is exhausted, commit the
// resulting full order map so every replica can replay the exact same layout.
func (s *PageState) allocate(parent string, moving []string, after, before string) (Record, Record) {
	siblings := SortedSiblings(s, parent, idSet(moving))
	at := insertionIndex(siblings, after, before)
	count := len(moving)
	left, right := 0.0, 0.0
	if at > 0 {
		left = OrderOf(s.Blocks[siblings[at-1]])
	}
	if at < len(siblings) {
		right = OrderOf(s.Blocks[siblings[at]])
	}
	assigned := Record{}
	prev := left
	for i, id := range moving {
		var order float64
		switch {
		case at == len(siblings):
			order = left + float64(i+1)*OrderStep
		case at == 0:
			order = right - float64(count-i)*OrderStep
		default:
			gap := (right - left) / float64(count+1)
			order = left + gap*float64(i+1)
			if math.IsInf(gap, 0) || gap < OrderMinGap || order <= prev || order >= right {
				all := Record{}
				for j, key := range slices.Insert(siblings, at, moving...) {
					all[key] = float64(j+1) * OrderStep
				}
				for _, key := range moving {
					assigned[key] = all[key]
				}
				return assigned, all
			}
		}
		prev, assigned[id] = order, order
	}
	return assigned, nil
}

// Shared placement for split, create and move. Only replay trusts recorded orders.
func (s *PageState) place(op, applied PageOp, mode ApplyMode, parent string, moving []string) {
	key, after, before := "assignedOrders", str(op["afterId"]), str(op["beforeId"])
	switch op["type"] {
	case "split_block":
		key, after, before = "order", str(op["blockId"]), ""
	case "create_block":
		key = "assignedOrder"
	}
	var assigned, rebalance Record
	if mode == Replay {
		if key == "assignedOrders" {
			assigned = obj(op[key])
			for _, id := range moving {
				if _, ok := num(assigned[id]); !ok {
					assigned = nil
					break
				}
			}
		} else if n, ok := num(op[key]); ok {
			assigned = Record{moving[0]: n}
		}
		rebalance = obj(op["rebalancedOrders"])
	}
	if assigned == nil {
		assigned, rebalance = s.allocate(parent, moving, after, before)
	}
	if rebalance != nil {
		for id, n := range rebalance {
			if block := s.Blocks[id]; block != nil {
				block["order"] = n
			}
		}
		applied["rebalancedOrders"] = cloneRecord(rebalance)
	}
	for _, id := range moving {
		block := s.Blocks[id]
		block["order"] = assigned[id]
		setParent(block, parent)
	}
	applied["parentId"] = parentValue(parent)
	if key == "assignedOrders" {
		applied[key] = cloneRecord(assigned)
	} else {
		applied[key] = assigned[moving[0]]
	}
}
