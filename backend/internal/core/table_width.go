package core

import (
	"math"
	"strconv"
	"strings"
)

/* ── Content-aware column width sizing (src/core/simple-table.ts) ─────────── */

type TableColumnMetrics struct {
	MinWidth     int
	NaturalWidth int
	HasContent   bool
}

const (
	nonEmptyMinWidth    = 76
	overflowColMaxWidth = 260
)

func lineMeasure(line string) int {
	units := 0
	for _, r := range line {
		if r >= 0x300 {
			units += 2
		} else {
			units++
		}
	}
	return units
}

func cellMeasure(content InlineContent) int {
	widest := 0
	for _, line := range strings.Split(InlinePlainText(content), "\n") {
		if m := lineMeasure(line); m > widest {
			widest = m
		}
	}
	return widest
}

func cellTokenMeasure(content InlineContent, isHeader bool) int {
	plain := strings.TrimSpace(InlinePlainText(content))
	if plain == "" {
		return 0
	}
	widest := 0
	for _, line := range strings.Split(plain, "\n") {
		lineUnits := lineMeasure(line)
		floorCap := 8
		if isHeader {
			floorCap = 10
		}
		shortFloor := lineUnits
		if floorCap < shortFloor {
			shortFloor = floorCap
		}
		if shortFloor > widest {
			widest = shortFloor
		}
		for _, tok := range reASCIIToken.FindAllString(line, -1) {
			tl := len(tok)
			if tl > 20 {
				tl = 20
			}
			if tl > widest {
				widest = tl
			}
		}
	}
	return widest
}

// MeasureTableColumns matches src/core/simple-table.ts measureTableColumns.
func MeasureTableColumns(cells [][]InlineContent, width int, headerRow bool) []TableColumnMetrics {
	out := make([]TableColumnMetrics, width)
	for col := 0; col < width; col++ {
		maxLineUnits := 0
		maxTokenUnits := 0
		maxNaturalUnits := 0
		hasContent := false
		for rowIdx := 0; rowIdx < len(cells); rowIdx++ {
			var content InlineContent
			if col < len(cells[rowIdx]) {
				content = cells[rowIdx][col]
			}
			lineUnits := cellMeasure(content)
			if lineUnits > 0 {
				hasContent = true
			}
			isHeader := rowIdx == 0 && (headerRow || len(cells) >= 2)
			tokenUnits := cellTokenMeasure(content, isHeader)
			if lineUnits > maxLineUnits {
				maxLineUnits = lineUnits
			}
			if tokenUnits > maxTokenUnits {
				maxTokenUnits = tokenUnits
			}
			capLimit := 56
			if isHeader {
				capLimit = 18
			}
			cappedLine := lineUnits
			if cappedLine > capLimit {
				cappedLine = capLimit
			}
			if cappedLine > maxNaturalUnits {
				maxNaturalUnits = cappedLine
			}
			if tokenUnits > maxNaturalUnits {
				maxNaturalUnits = tokenUnits
			}
		}
		if !hasContent {
			out[col] = TableColumnMetrics{
				MinWidth:     TableColMinWidth,
				NaturalWidth: TableColFallback,
				HasContent:   false,
			}
			continue
		}
		minW := jsRoundInt(math.Min(TableColMaxWidth, math.Max(nonEmptyMinWidth, 28+8.5*float64(maxTokenUnits))))
		natUnits := maxNaturalUnits
		if maxLineUnits > 0 && natUnits < 4 {
			natUnits = 4
		}
		natW := jsRoundInt(math.Min(TableColMaxWidth, math.Max(float64(minW), 28+7.5*float64(natUnits))))
		out[col] = TableColumnMetrics{
			MinWidth:     minW,
			NaturalWidth: natW,
			HasContent:   true,
		}
	}
	return out
}

// FitColumnWidths matches src/core/simple-table.ts fitColumnWidths.
func FitColumnWidths(cells [][]InlineContent, width int, headerRow bool) []int {
	metrics := MeasureTableColumns(cells, width, headerRow)
	minSum := 0
	for _, m := range metrics {
		minSum += m.MinWidth
	}
	out := make([]int, width)
	if minSum > TablePageWidth {
		for i, m := range metrics {
			if !m.HasContent {
				out[i] = m.MinWidth
				continue
			}
			w := m.NaturalWidth
			if m.MinWidth > w {
				w = m.MinWidth
			}
			if w > overflowColMaxWidth {
				w = overflowColMaxWidth
			}
			out[i] = w
		}
		return out
	}
	spare := float64(TablePageWidth - minSum)
	desires := make([]int, width)
	totalDesire := 0
	for i, m := range metrics {
		d := m.NaturalWidth - m.MinWidth
		if d < 1 {
			d = 1
		}
		desires[i] = d
		totalDesire += d
	}
	used := 0
	granted := 0
	for i, m := range metrics {
		used += desires[i]
		share := jsRoundInt((float64(used)*spare)/float64(totalDesire)) - granted
		granted += share
		w := m.MinWidth + share
		if w < m.MinWidth {
			w = m.MinWidth
		}
		if w > TableColMaxWidth {
			w = TableColMaxWidth
		}
		out[i] = w
	}
	return out
}

// TableFromCellsOptions configures TableFromCells.
type TableFromCellsOptions struct {
	HeaderRow    bool
	HeaderColumn bool
	Widths       []*int
	Spans        []CellRect
	Aligns       map[string]CellAlign
	Colors       map[string]string
}

// TableFromCells matches src/core/simple-table.ts tableFromCells.
func TableFromCells(cells [][]InlineContent, idFactory func(kind string) string, opts *TableFromCellsOptions) SimpleTable {
	if opts == nil {
		opts = &TableFromCellsOptions{}
	}
	maxLen := 1
	for _, row := range cells {
		if len(row) > maxLen {
			maxLen = len(row)
		}
	}
	width := maxLen
	if width > MaxTableColumns {
		width = MaxTableColumns
	}
	fitted := FitColumnWidths(cells, width, opts.HeaderRow)
	columns := make([]TableColumn, width)
	for i := 0; i < width; i++ {
		var w *int
		if i < len(opts.Widths) && opts.Widths[i] != nil {
			w = normalizeTableColWidth(float64(*opts.Widths[i]))
		}
		if w == nil {
			w = intPtr(fitted[i])
		}
		columns[i] = TableColumn{ID: idFactory("column"), Width: w}
	}
	rowCount := len(cells)
	if rowCount > MaxTableRows {
		rowCount = MaxTableRows
	}
	rowIDs := make([]string, rowCount)
	for i := 0; i < rowCount; i++ {
		rowIDs[i] = idFactory("row")
	}
	rows := make([]GridRow, rowCount)
	for i := 0; i < rowCount; i++ {
		cellMap := make(map[string]InlineContent)
		for cIdx, col := range columns {
			if cIdx < len(cells[i]) {
				norm := NormalizeCell(cells[i][cIdx])
				if len(norm) > 0 {
					cellMap[col.ID] = norm
				}
			}
		}
		rows[i] = GridRow{
			ID:    rowIDs[i],
			Order: float64((i + 1) * RowOrderStep),
			Cells: cellMap,
		}
	}
	var spans []TableSpan
	for _, sp := range opts.Spans {
		if sp.Rows*sp.Columns > 1 && sp.Row >= 0 && sp.Column >= 0 && sp.Row+sp.Rows <= len(rows) && sp.Column+sp.Columns <= width {
			spans = append(spans, TableSpan{
				Row:     rowIDs[sp.Row],
				Column:  columns[sp.Column].ID,
				Rows:    sp.Rows,
				Columns: sp.Columns,
			})
		}
	}
	aligns := make(map[string]CellAlign)
	for key, a := range opts.Aligns {
		parts := strings.SplitN(key, ":", 2)
		if len(parts) != 2 {
			continue
		}
		r, err1 := strconv.Atoi(parts[0])
		c, err2 := strconv.Atoi(parts[1])
		if err1 != nil || err2 != nil || r < 0 || r >= len(rowIDs) || c < 0 || c >= len(columns) {
			continue
		}
		aligns[rowIDs[r]+":"+columns[c].ID] = a
	}
	colors := make(map[string]string)
	for key, color := range opts.Colors {
		if !IsColorName(color) {
			continue
		}
		parts := strings.SplitN(key, ":", 2)
		if len(parts) != 2 {
			continue
		}
		r, err1 := strconv.Atoi(parts[0])
		c, err2 := strconv.Atoi(parts[1])
		if err1 != nil || err2 != nil || r < 0 || r >= len(rowIDs) || c < 0 || c >= len(columns) {
			continue
		}
		colors[rowIDs[r]+":"+columns[c].ID] = color
	}
	if len(rows) == 0 {
		rows = []GridRow{{ID: idFactory("row"), Order: RowOrderStep, Cells: map[string]InlineContent{}}}
	}
	return StoredTableOf(TableGrid{
		Columns:      columns,
		Rows:         rows,
		HeaderRow:    opts.HeaderRow,
		HeaderColumn: opts.HeaderColumn,
		Spans:        spans,
		Aligns:       aligns,
		Colors:       colors,
	})
}

// TableCells extracts the 2D InlineContent matrix from a TableGrid.
func TableCells(grid TableGrid) [][]InlineContent {
	out := make([][]InlineContent, len(grid.Rows))
	for r, row := range grid.Rows {
		line := make([]InlineContent, len(grid.Columns))
		for c, col := range grid.Columns {
			if cell, ok := row.Cells[col.ID]; ok {
				line[c] = cell
			} else {
				line[c] = InlineContent{}
			}
		}
		out[r] = line
	}
	return out
}

func markdownCellEscape(text string) string {
	s := strings.ReplaceAll(text, "|", `\|`)
	s = normalizeLineEndings(s)
	s = strings.ReplaceAll(s, "\n", "<br>")
	return strings.TrimSpace(s)
}

// TableToMarkdown matches src/core/simple-table.ts tableToMarkdown.
func TableToMarkdown(grid TableGrid, cellText func(InlineContent) string) string {
	matrix := TableCells(grid)
	lines := make([]string, len(matrix))
	for i, row := range matrix {
		cells := make([]string, len(row))
		for j, cell := range row {
			cells[j] = markdownCellEscape(cellText(cell))
		}
		lines[i] = "| " + strings.Join(cells, " | ") + " |"
	}
	ruleParts := make([]string, len(grid.Columns))
	emptyParts := make([]string, len(grid.Columns))
	for i := range grid.Columns {
		ruleParts[i] = "---"
		emptyParts[i] = " "
	}
	rule := "| " + strings.Join(ruleParts, " | ") + " |"
	if grid.HeaderRow {
		out := make([]string, 0, len(lines)+1)
		out = append(out, lines[0], rule)
		out = append(out, lines[1:]...)
		return strings.Join(out, "\n")
	}
	emptyHead := "| " + strings.Join(emptyParts, " | ") + " |"
	out := make([]string, 0, len(lines)+2)
	out = append(out, emptyHead, rule)
	out = append(out, lines...)
	return strings.Join(out, "\n")
}

func markdownRowCells(line string) []string {
	trimmed := strings.TrimSpace(line)
	trimmed = strings.TrimPrefix(trimmed, "|")
	trimmed = strings.TrimSuffix(trimmed, "|")
	var cells []string
	var cur strings.Builder
	for i := 0; i < len(trimmed); i++ {
		if trimmed[i] == '\\' && i+1 < len(trimmed) && trimmed[i+1] == '|' {
			cur.WriteByte('|')
			i++
		} else if trimmed[i] == '|' {
			cells = append(cells, strings.TrimSpace(cur.String()))
			cur.Reset()
		} else {
			cur.WriteByte(trimmed[i])
		}
	}
	cells = append(cells, strings.TrimSpace(cur.String()))
	return cells
}

// IsMarkdownTableStart matches src/core/simple-table.ts isMarkdownTableStart.
func IsMarkdownTableStart(line string, next string, hasNext bool) bool {
	if !hasNext || !strings.ContainsRune(line, '|') || !reMarkdownRule.MatchString(next) {
		return false
	}
	return len(markdownRowCells(line)) == len(markdownRowCells(next))
}

// MarkdownTableLines matches src/core/simple-table.ts markdownTableLines.
func MarkdownTableLines(lines []string, start int) (rows [][]string, end int) {
	rows = [][]string{markdownRowCells(lines[start])}
	idx := start + 2
	for idx < len(lines) && reMarkdownRowLn.MatchString(lines[idx]) {
		rows = append(rows, markdownRowCells(lines[idx]))
		idx++
	}
	return rows, idx
}
