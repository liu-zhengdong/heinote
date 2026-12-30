package ot

import "maps"

func applyPatch(dst, patch Record) {
	for k, v := range patch {
		if v == nil {
			delete(dst, k)
		} else {
			dst[k] = clone(v)
		}
	}
}

func (s *PageState) patchBlock(op PageOp) PageOp {
	block := s.Blocks[str(op["blockId"])]
	if block == nil {
		return nil
	}
	for k, v := range obj(op["patch"]) {
		switch {
		case k == "id" || k == "page":
			continue
		case v == nil:
			delete(block, k)
		case k == "frame" && obj(block[k]) != nil && obj(v) != nil && !fullFrame(obj(v)):
			applyPatch(obj(block[k]), obj(v))
		case k == "table" && obj(block[k]) != nil && obj(v) != nil:
			mergeTable(obj(block[k]), obj(v))
		default:
			block[k] = clone(v)
		}
	}
	if table := obj(block["table"]); table != nil {
		pruneTable(table, ids(op["removedTableRows"]), ids(op["removedTableColumns"]))
	}
	return cloneRecord(op)
}

func fullFrame(frame Record) bool {
	for _, k := range []string{"x", "y", "w", "h"} {
		if _, ok := num(frame[k]); !ok {
			return false
		}
	}
	return true
}

// A rows patch replaces the row set. Retained rows inherit unspecified
// metadata and cells, preserving concurrent text edits in other columns.
func mergeTable(table, patch Record) {
	for k, v := range patch {
		if v == nil {
			delete(table, k)
			continue
		}
		old := obj(table[k])
		if k != "rows" || old == nil || obj(v) == nil {
			table[k] = clone(v)
			continue
		}
		rows := Record{}
		for id, value := range obj(v) {
			if value == nil {
				continue
			}
			row, delta := obj(old[id]), obj(value)
			if row == nil || delta == nil {
				rows[id] = clone(value)
				continue
			}
			cells := obj(row["cells"])
			maps.Copy(row, cloneRecord(delta))
			if changes := obj(delta["cells"]); cells != nil && changes != nil {
				applyPatch(cells, changes)
				for key, val := range cells {
					if val == nil {
						delete(cells, key)
					}
				}
				row["cells"] = cells
			}
			rows[id] = row
		}
		table[k] = rows
	}
}

func pruneTable(table Record, removeRows, removeCols []string) {
	rows := obj(table["rows"])
	for _, id := range removeRows {
		delete(rows, id)
	}
	if len(removeCols) == 0 {
		return
	}
	gone := idSet(removeCols)
	if cols, ok := array[Record](table["columns"]); ok {
		kept := make([]Record, 0, len(cols))
		for _, col := range cols {
			if !gone[str(col["id"])] {
				kept = append(kept, col)
			}
		}
		table["columns"] = kept
	}
	for _, row := range rows {
		cells := obj(obj(row)["cells"])
		for id := range gone {
			delete(cells, id)
		}
	}
}
