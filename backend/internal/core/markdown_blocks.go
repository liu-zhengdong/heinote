package core

import (
	"fmt"
	"regexp"
	"strings"
	"unicode"
)

/* ── Markdown block parser & importer (markdown-blocks.ts + markdown-import.ts) */

// MarkdownDraft is one intermediate parsed block from Markdown lines.
type MarkdownDraft struct {
	Kind     string
	Content  InlineContent
	Checked  *bool
	Language *string
	Table    *SimpleTable
	File     *StoredFile
	Depth    int
}

// ResolveFileLine resolves a standalone file line during Markdown import.
type ResolveFileLine func(line string) (file *StoredFile, caption string, ok bool)

var (
	reFenceOpen    = regexp.MustCompile(`^\s*` + "```" + `\s*([^\s` + "`" + `]*)\s*$`)
	reFenceClose   = regexp.MustCompile(`^\s*` + "```" + `\s*$`)
	reHeadingLine  = regexp.MustCompile(`^\s*(#{1,5})\s+(.+)$`)
	reTodoLine     = regexp.MustCompile(`^\s*[-*+]\s+\[([ xX])\]\s+(.+)$`)
	reBulletLine   = regexp.MustCompile(`^\s*[-*+]\s+(.+)$`)
	reNumberedLine = regexp.MustCompile(`^\s*\d+[.)]\s+(.+)$`)
	reQuoteLine    = regexp.MustCompile(`^\s*>\s?(.*)$`)
	reDividerLine  = regexp.MustCompile(`^\s*(?:---+|___+|\*\*\*+)\s*$`)
	reMarkdownExt  = regexp.MustCompile(`(?i)\.(?:md|markdown)$`)
	reFrontmatter  = regexp.MustCompile(`^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)`)
	reLeadingH1    = regexp.MustCompile(`^\s*#\s+(.+?)\s*#*\s*$`)
)

func indentationDepth(value string) int {
	i := 0
	for i < len(value) && (value[i] == ' ' || value[i] == '\t') {
		i++
	}
	ws := strings.ReplaceAll(value[:i], "\t", "  ")
	return len(ws) / 2
}

func readBlockEquation(lines []string, startIndex int, openTok, closeTok string) (int, string, bool) {
	first := strings.TrimSpace(lines[startIndex])
	if !strings.HasPrefix(first, openTok) {
		return 0, "", false
	}
	afterOpen := first[len(openTok):]
	if strings.HasSuffix(afterOpen, closeTok) && len(afterOpen) >= len(closeTok) {
		return startIndex, strings.TrimSpace(afterOpen[:len(afterOpen)-len(closeTok)]), true
	}
	if strings.Contains(afterOpen, closeTok) {
		return 0, "", false
	}
	var body []string
	if strings.TrimSpace(afterOpen) != "" {
		body = append(body, strings.TrimLeftFunc(afterOpen, unicode.IsSpace))
	}
	for cursor := startIndex + 1; cursor < len(lines); cursor++ {
		trimmedEnd := strings.TrimRightFunc(lines[cursor], unicode.IsSpace)
		if strings.TrimLeftFunc(trimmedEnd, unicode.IsSpace) == closeTok || strings.HasSuffix(trimmedEnd, closeTok) {
			beforeClose := strings.TrimRightFunc(trimmedEnd[:len(trimmedEnd)-len(closeTok)], unicode.IsSpace)
			if strings.TrimSpace(beforeClose) != "" {
				body = append(body, beforeClose)
			}
			return cursor, strings.TrimSpace(strings.Join(body, "\n")), true
		}
		body = append(body, lines[cursor])
	}
	return 0, "", false
}

func readFencedDraft(lines []string, startIndex int, lang string) (MarkdownDraft, int) {
	var code []string
	index := startIndex + 1
	for index < len(lines) && !reFenceClose.MatchString(lines[index]) {
		code = append(code, lines[index])
		index++
	}
	if strings.EqualFold(lang, "math") {
		return MarkdownDraft{
			Kind:    "equation",
			Content: InlineContent{{Text: strings.TrimSpace(strings.Join(code, "\n"))}},
		}, index
	}
	var langPtr *string
	if lang != "" {
		langPtr = strPtr(lang)
	}
	return MarkdownDraft{
		Kind:     "code",
		Content:  InlineContent{{Text: strings.Join(code, "\n")}},
		Language: langPtr,
	}, index
}

func readTableDraft(lines []string, startIndex int, idFactory func() string, inline func(string) InlineContent) (MarkdownDraft, int) {
	rows, end := MarkdownTableLines(lines, startIndex)
	cells := make([][]InlineContent, len(rows))
	for r, row := range rows {
		cells[r] = make([]InlineContent, len(row))
		for c, cell := range row {
			cells[r][c] = inline(cell)
		}
	}
	tbl := TableFromCells(cells, func(_ string) string { return idFactory() }, &TableFromCellsOptions{HeaderRow: true})
	return MarkdownDraft{Kind: "table", Content: InlineContent{}, Table: &tbl}, end - 1
}

func parseSingleLineDraft(line string, inline func(string) InlineContent, resolveFileLine ResolveFileLine) MarkdownDraft {
	depth := indentationDepth(line)
	if m := reHeadingLine.FindStringSubmatch(line); m != nil {
		return MarkdownDraft{Kind: fmt.Sprintf("heading%d", len(m[1])), Content: inline(m[2])}
	}
	if m := reTodoLine.FindStringSubmatch(line); m != nil {
		checked := strings.ToLower(m[1]) == "x"
		return MarkdownDraft{Kind: "todo", Content: inline(m[2]), Checked: &checked, Depth: depth}
	}
	if m := reBulletLine.FindStringSubmatch(line); m != nil {
		return MarkdownDraft{Kind: "bullet", Content: inline(m[1]), Depth: depth}
	}
	if m := reNumberedLine.FindStringSubmatch(line); m != nil {
		return MarkdownDraft{Kind: "numbered", Content: inline(m[1]), Depth: depth}
	}
	if reDividerLine.MatchString(line) {
		return MarkdownDraft{Kind: "divider", Content: InlineContent{}}
	}
	if resolveFileLine != nil {
		if file, caption, ok := resolveFileLine(strings.TrimSpace(line)); ok {
			capContent := InlineContent{}
			if caption != "" {
				capContent = inline(caption)
			}
			return MarkdownDraft{Kind: "file", File: file, Content: capContent}
		}
	}
	return MarkdownDraft{Kind: "text", Content: inline(strings.TrimLeftFunc(line, unicode.IsSpace))}
}

// ParseMarkdown matches src/core/markdown-blocks.ts parseMarkdown.
func ParseMarkdown(
	value string,
	idFactory func() string,
	inline func(string) InlineContent,
	resolveFileLine ResolveFileLine,
) []MarkdownDraft {
	if inline == nil {
		inline = func(text string) InlineContent { return MarkdownInlineToContent(text, nil) }
	}
	lines := strings.Split(normalizeLineEndings(value), "\n")
	drafts := make([]MarkdownDraft, 0)
	quotedBefore := false
	for index := 0; index < len(lines); index++ {
		line := lines[index]
		continuing := quotedBefore
		quotedBefore = false

		if m := reFenceOpen.FindStringSubmatch(line); m != nil {
			var draft MarkdownDraft
			draft, index = readFencedDraft(lines, index, m[1])
			drafts = append(drafts, draft)
			continue
		}
		if nextIdx, expr, ok := readBlockEquation(lines, index, "$$", "$$"); ok {
			drafts = append(drafts, MarkdownDraft{Kind: "equation", Content: InlineContent{{Text: expr}}})
			index = nextIdx
			continue
		}
		if nextIdx, expr, ok := readBlockEquation(lines, index, `\[`, `\]`); ok {
			drafts = append(drafts, MarkdownDraft{Kind: "equation", Content: InlineContent{{Text: expr}}})
			index = nextIdx
			continue
		}
		if strings.TrimSpace(line) == "" {
			continue
		}
		if index+1 < len(lines) && IsMarkdownTableStart(line, lines[index+1], true) {
			var draft MarkdownDraft
			draft, index = readTableDraft(lines, index, idFactory, inline)
			drafts = append(drafts, draft)
			continue
		}
		if m := reQuoteLine.FindStringSubmatch(line); m != nil {
			lineContent := inline(m[1])
			if len(drafts) > 0 && drafts[len(drafts)-1].Kind == "quote" && continuing {
				prev := &drafts[len(drafts)-1]
				prev.Content = append(prev.Content, InlineRun{Text: "\n"})
				prev.Content = append(prev.Content, lineContent...)
			} else {
				drafts = append(drafts, MarkdownDraft{Kind: "quote", Content: lineContent})
			}
			quotedBefore = true
			continue
		}
		drafts = append(drafts, parseSingleLineDraft(line, inline, resolveFileLine))
	}
	return drafts
}

// MarkdownToBlockTree matches src/core/markdown-blocks.ts markdownToBlockTree.
func MarkdownToBlockTree(
	value string,
	idFactory func() string,
	inline func(string) InlineContent,
	resolveFileLine ResolveFileLine,
) BlockTree {
	byID := make(map[string]*Block)
	lastListAtDepth := make(map[int]string)
	siblingCounts := make(map[string]int)
	for _, draft := range ParseMarkdown(value, idFactory, inline, resolveFileLine) {
		listKind := draft.Kind == "bullet" || draft.Kind == "numbered" || draft.Kind == "todo"
		var parentID *string
		if listKind && draft.Depth > 0 {
			if pid, ok := lastListAtDepth[draft.Depth-1]; ok {
				parentID = strPtr(pid)
			}
		}
		parentKey := "root"
		if parentID != nil {
			parentKey = *parentID
		}
		order := float64((siblingCounts[parentKey] + 1) * BlockOrderStep)
		siblingCounts[parentKey] = int(order) / BlockOrderStep
		opts := CreateBlockOptions{
			ParentID: parentID,
			Order:    floatPtr(order),
			Content:  draft.Content,
			Checked:  draft.Checked,
			Language: draft.Language,
			Table:    draft.Table,
			File:     draft.File,
		}
		block := CreateBlock(idFactory(), draft.Kind, opts)
		byID[block.ID] = block
		if listKind {
			lastListAtDepth[draft.Depth] = block.ID
			for d := range lastListAtDepth {
				if d > draft.Depth {
					delete(lastListAtDepth, d)
				}
			}
		} else {
			clear(lastListAtDepth)
		}
	}
	return BlockTree{ByID: byID}
}

// IsMarkdownFileName matches src/core/markdown-import.ts isMarkdownFileName.
func IsMarkdownFileName(name string) bool {
	return reMarkdownExt.MatchString(strings.TrimSpace(name))
}

// MarkdownTitleFromFileName matches src/core/markdown-import.ts markdownTitleFromFileName.
func MarkdownTitleFromFileName(fileName string) string {
	idx := strings.LastIndexAny(fileName, `/\`)
	base := fileName
	if idx >= 0 {
		base = fileName[idx+1:]
	}
	base = strings.TrimSpace(base)
	stripped := strings.TrimSpace(reMarkdownExt.ReplaceAllString(base, ""))
	if stripped == "" {
		return "未命名笔记"
	}
	return stripped
}

// StripYamlFrontmatter matches src/core/markdown-import.ts stripYamlFrontmatter.
func StripYamlFrontmatter(source string) string {
	clean := strings.TrimPrefix(source, "\uFEFF")
	loc := reFrontmatter.FindStringIndex(clean)
	if loc != nil && loc[0] == 0 {
		return clean[loc[1]:]
	}
	return clean
}

// StripDuplicateLeadingHeading matches src/core/markdown-import.ts stripDuplicateLeadingHeading.
func StripDuplicateLeadingHeading(body, title string) string {
	normalized := normalizeLineEndings(body)
	lines := strings.Split(normalized, "\n")
	firstNonEmpty := 0
	for firstNonEmpty < len(lines) && strings.TrimSpace(lines[firstNonEmpty]) == "" {
		firstNonEmpty++
	}
	if firstNonEmpty >= len(lines) {
		return normalized
	}
	m := reLeadingH1.FindStringSubmatch(lines[firstNonEmpty])
	if m == nil {
		return normalized
	}
	if !strings.EqualFold(strings.TrimSpace(m[1]), strings.TrimSpace(title)) {
		return normalized
	}
	return strings.Join(lines[firstNonEmpty+1:], "\n")
}

// PrepareMarkdownPage matches src/core/markdown-import.ts prepareMarkdownPage.
func PrepareMarkdownPage(
	fileName, rawText string,
	idFactory func() string,
	inline func(string) InlineContent,
	resolveFileLine ResolveFileLine,
) (string, BlockTree) {
	title := MarkdownTitleFromFileName(fileName)
	withoutFM := StripYamlFrontmatter(rawText)
	body := StripDuplicateLeadingHeading(withoutFM, title)
	tree := MarkdownToBlockTree(body, idFactory, inline, resolveFileLine)
	if len(tree.ByID) == 0 {
		blk := CreateBlock(idFactory(), "text", CreateBlockOptions{Order: floatPtr(BlockOrderStep)})
		tree.ByID[blk.ID] = blk
	}
	return title, tree
}
