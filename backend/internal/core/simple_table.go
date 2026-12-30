package core

import (
	"fmt"
	"math"
	"regexp"
	"sort"
	"strings"
)

var (
	rePlainTableKey = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)
	reASCIIToken    = regexp.MustCompile(`[\x21-\x7e]+`)
	reMarkdownRule  = regexp.MustCompile(`^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|?\s*$`)
	reMarkdownRowLn = regexp.MustCompile(`^\s*\|.*\|\s*$`)
)

func isPlainTableKey(s string) bool {
	if !rePlainTableKey.MatchString(s) {
		return false
	}
	return s != "__proto__" && s != "prototype" && s != "constructor"
}

// NormalizeCell strips mentions from a cell's inline content.
func NormalizeCell(value any) InlineContent {
	norm := NormalizeInlineContentAny(value)
	out := make(InlineContent, 0, len(norm))
	for _, r := range norm {
		if r.Mention == nil {
			out = append(out, r)
		}
	}
	return out
}

func normalizeTableColWidth(value any) *int {
	f, ok := asFiniteFloat(value)
	if !ok {
		return nil
	}
	clamped := math.Min(TableColMaxWidth, math.Max(TableColMinWidth, f))
	w := jsRoundInt(clamped)
	return &w
}

func normalizeTableColumns(value any) []TableColumn {
	var rawCols []any
	switch c := value.(type) {
	case []TableColumn:
		out := make([]TableColumn, 0, len(c))
		seen := make(map[string]struct{}, len(c))
		for _, col := range c {
			if !isPlainTableKey(col.ID) {
				continue
			}
			if _, dup := seen[col.ID]; dup {
				continue
			}
			seen[col.ID] = struct{}{}
			var w *int
			if col.Width != nil {
				w = normalizeTableColWidth(float64(*col.Width))
			}
			out = append(out, TableColumn{ID: col.ID, Width: w})
			if len(out) == MaxTableColumns {
				break
			}
		}
		return out
	case []any:
		rawCols = c
	default:
		return nil
	}
	out := make([]TableColumn, 0, len(rawCols))
	seen := make(map[string]struct{}, len(rawCols))
	for _, item := range rawCols {
		m, ok := item.(map[string]any)
		if !ok {
			continue
		}
		id, _ := m["id"].(string)
		if !isPlainTableKey(id) {
			continue
		}
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}
		out = append(out, TableColumn{
			ID:    id,
			Width: normalizeTableColWidth(m["width"]),
		})
		if len(out) == MaxTableColumns {
			break
		}
	}
	return out
}

func normalizeTableRowAny(value any) (TableRow, bool) {
	if tr, ok := value.(TableRow); ok {
		kept := make(map[string]InlineContent)
		for colID, cell := range tr.Cells {
			if !isPlainTableKey(colID) {
				continue
			}
			c := NormalizeCell(cell)
			if len(c) > 0 {
				kept[colID] = c
			}
		}
		ord := tr.Order
		if math.IsNaN(ord) || math.IsInf(ord, 0) {
			ord = math.Inf(1)
		}
		return TableRow{Order: ord, Cells: kept}, true
	}
	m, ok := value.(map[string]any)
	if !ok {
		return TableRow{}, false
	}
	kept := make(map[string]InlineContent)
	if cellsMap, ok := m["cells"].(map[string]any); ok {
		for colID, cell := range cellsMap {
			if !isPlainTableKey(colID) {
				continue
			}
			c := NormalizeCell(cell)
			if len(c) > 0 {
				kept[colID] = c
			}
		}
	}
	ord := math.Inf(1)
	if f, ok := asFiniteFloat(m["order"]); ok {
		ord = f
	}
	return TableRow{Order: ord, Cells: kept}, true
}

func normalizeTableSpans(value any, grid *TableGrid) []TableSpan {
	rowIndex := make(map[string]int, len(grid.Rows))
	for i, r := range grid.Rows {
		rowIndex[r.ID] = i
	}
	colIndex := make(map[string]int, len(grid.Columns))
	for i, c := range grid.Columns {
		colIndex[c.ID] = i
	}
	var rawList []TableSpan
	switch s := value.(type) {
	case []TableSpan:
		rawList = s
	case []any:
		for _, item := range s {
			m, ok := item.(map[string]any)
			if !ok {
				continue
			}
			rID, _ := m["row"].(string)
			cID, _ := m["column"].(string)
			rh, rok := asFiniteFloat(m["rows"])
			ch, cok := asFiniteFloat(m["columns"])
			if !rok || !cok || math.Trunc(rh) != rh || math.Trunc(ch) != ch {
				continue
			}
			rawList = append(rawList, TableSpan{Row: rID, Column: cID, Rows: int(rh), Columns: int(ch)})
		}
	default:
		return []TableSpan{}
	}
	covered := make(map[string]struct{})
	spans := make([]TableSpan, 0)
	for _, cand := range rawList {
		if !isPlainTableKey(cand.Row) || !isPlainTableKey(cand.Column) {
			continue
		}
		r, rok := rowIndex[cand.Row]
		c, cok := colIndex[cand.Column]
		if !rok || !cok {
			continue
		}
		if cand.Rows < 1 || cand.Columns < 1 || cand.Rows*cand.Columns < 2 {
			continue
		}
		if r+cand.Rows > len(grid.Rows) || c+cand.Columns > len(grid.Columns) {
			continue
		}
		overlaps := false
		mine := make([]string, 0, cand.Rows*cand.Columns)
		for i := r; i < r+cand.Rows && !overlaps; i++ {
			for j := c; j < c+cand.Columns && !overlaps; j++ {
				key := fmt.Sprintf("%d:%d", i, j)
				if _, exists := covered[key]; exists {
					overlaps = true
				} else {
					mine = append(mine, key)
				}
			}
		}
		if overlaps {
			continue
		}
		for _, key := range mine {
			covered[key] = struct{}{}
		}
		spans = append(spans, cand)
	}
	return spans
}

func normalizeTableAligns(value any, grid *TableGrid) map[string]CellAlign {
	out := make(map[string]CellAlign)
	rowIDs := make(map[string]struct{}, len(grid.Rows))
	for _, r := range grid.Rows {
		rowIDs[r.ID] = struct{}{}
	}
	colIDs := make(map[string]struct{}, len(grid.Columns))
	for _, c := range grid.Columns {
		colIDs[c.ID] = struct{}{}
	}
	add := func(key, h, v string) {
		parts := strings.SplitN(key, ":", 2)
		if len(parts) != 2 {
			return
		}
		if _, ok := rowIDs[parts[0]]; !ok {
			return
		}
		if _, ok := colIDs[parts[1]]; !ok {
			return
		}
		a := CellAlign{}
		if h == "left" || h == "center" || h == "right" {
			a.H = h
		}
		if v == "top" || v == "middle" || v == "bottom" {
			a.V = v
		}
		if a.H != "" || a.V != "" {
			out[key] = a
		}
	}
	switch m := value.(type) {
	case map[string]CellAlign:
		for k, v := range m {
			add(k, v.H, v.V)
		}
	case map[string]any:
		for k, raw := range m {
			obj, ok := raw.(map[string]any)
			if !ok {
				continue
			}
			h, _ := obj["h"].(string)
			v, _ := obj["v"].(string)
			add(k, h, v)
		}
	}
	return out
}

func normalizeTableColors(value any, grid *TableGrid) map[string]string {
	out := make(map[string]string)
	rowIDs := make(map[string]struct{}, len(grid.Rows))
	for _, r := range grid.Rows {
		rowIDs[r.ID] = struct{}{}
	}
	colIDs := make(map[string]struct{}, len(grid.Columns))
	for _, c := range grid.Columns {
		colIDs[c.ID] = struct{}{}
	}
	add := func(key, color string) {
		parts := strings.SplitN(key, ":", 2)
		if len(parts) != 2 {
			return
		}
		if _, ok := rowIDs[parts[0]]; !ok {
			return
		}
		if _, ok := colIDs[parts[1]]; !ok {
			return
		}
		if IsColorName(color) {
			out[key] = color
		}
	}
	switch m := value.(type) {
	case map[string]string:
		for k, v := range m {
			add(k, v)
		}
	case map[string]any:
		for k, raw := range m {
			if s, ok := raw.(string); ok {
				add(k, s)
			}
		}
	}
	return out
}

// TableGridOf normalizes an untrusted table (SimpleTable, *SimpleTable, or map[string]any).
func TableGridOf(value any) TableGrid {
	var cols []TableColumn
	var rows []GridRow
	var headerRow, headerCol bool
	var rawSpans, rawAligns, rawColors any

	switch t := value.(type) {
	case *SimpleTable:
		if t != nil {
			cols = normalizeTableColumns(t.Columns)
			for id, r := range t.Rows {
				if !isPlainTableKey(id) {
					continue
				}
				nr, ok := normalizeTableRowAny(r)
				if ok {
					rows = append(rows, GridRow{ID: id, Order: nr.Order, Cells: nr.Cells})
				}
			}
			headerRow = t.HeaderRow
			headerCol = t.HeaderColumn
			rawSpans = t.Spans
			rawAligns = t.Aligns
			rawColors = t.Colors
		}
	case SimpleTable:
		return TableGridOf(&t)
	case map[string]any:
		cols = normalizeTableColumns(t["columns"])
		if rm, ok := t["rows"].(map[string]any); ok {
			for id, raw := range rm {
				if !isPlainTableKey(id) {
					continue
				}
				nr, ok := normalizeTableRowAny(raw)
				if ok {
					rows = append(rows, GridRow{ID: id, Order: nr.Order, Cells: nr.Cells})
				}
			}
		}
		headerRow, _ = t["header_row"].(bool)
		headerCol, _ = t["header_column"].(bool)
		rawSpans = t["spans"]
		rawAligns = t["aligns"]
		rawColors = t["colors"]
	}

	sort.Slice(rows, func(i, j int) bool {
		if rows[i].Order != rows[j].Order {
			return rows[i].Order < rows[j].Order
		}
		return rows[i].ID < rows[j].ID
	})
	last := 0.0
	for i := range rows {
		if math.IsInf(rows[i].Order, 1) {
			rows[i].Order = last + RowOrderStep
		}
		last = rows[i].Order
	}
	if len(cols) == 0 {
		cols = []TableColumn{{ID: "column"}}
	}
	if len(rows) > MaxTableRows {
		rows = rows[:MaxTableRows]
	}
	if len(rows) == 0 {
		rows = []GridRow{{ID: "row", Order: RowOrderStep, Cells: map[string]InlineContent{}}}
	}
	grid := TableGrid{
		Columns:      cols,
		Rows:         rows,
		HeaderRow:    headerRow,
		HeaderColumn: headerCol,
	}
	grid.Spans = normalizeTableSpans(rawSpans, &grid)
	grid.Aligns = normalizeTableAligns(rawAligns, &grid)
	grid.Colors = normalizeTableColors(rawColors, &grid)
	return grid
}

// StoredTableOf converts a TableGrid back to its canonical SimpleTable representation.
func StoredTableOf(grid TableGrid) SimpleTable {
	cols := make([]TableColumn, len(grid.Columns))
	for i, c := range grid.Columns {
		cp := TableColumn{ID: c.ID}
		if c.Width != nil {
			cp.Width = intPtr(*c.Width)
		}
		cols[i] = cp
	}
	rows := make(map[string]TableRow, len(grid.Rows))
	for _, r := range grid.Rows {
		cells := make(map[string]InlineContent, len(r.Cells))
		for cid, ic := range r.Cells {
			cp := make(InlineContent, len(ic))
			for j, run := range ic {
				cp[j] = run.Clone()
			}
			cells[cid] = cp
		}
		rows[r.ID] = TableRow{Order: r.Order, Cells: cells}
	}
	st := SimpleTable{
		Columns:      cols,
		Rows:         rows,
		HeaderRow:    grid.HeaderRow,
		HeaderColumn: grid.HeaderColumn,
	}
	if len(grid.Spans) > 0 {
		st.Spans = append([]TableSpan(nil), grid.Spans...)
	}
	if len(grid.Aligns) > 0 {
		st.Aligns = make(map[string]CellAlign, len(grid.Aligns))
		for k, v := range grid.Aligns {
			st.Aligns[k] = v
		}
	}
	if len(grid.Colors) > 0 {
		st.Colors = make(map[string]string, len(grid.Colors))
		for k, v := range grid.Colors {
			st.Colors[k] = v
		}
	}
	return st
}

// NormalizeSimpleTable matches src/core/simple-table.ts normalizeSimpleTable.
func NormalizeSimpleTable(value any) SimpleTable {
	return StoredTableOf(TableGridOf(value))
}
