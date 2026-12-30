package core

import (
	"fmt"
	"strings"
)

/* ── Block layout & Markdown export (block-layout.ts + export-markdown.ts) ── */

// Rendered mirrors src/core/block-layout.ts Rendered.
type Rendered struct {
	Block *Block
	Depth int
	Index int
}

// LayoutItem mirrors src/core/block-layout.ts Item.
type LayoutItem struct {
	Kind  string // "row" | "page"
	Row   *Rendered
	Page  *Block
	Depth int
	Items []LayoutItem
}

// Layout matches src/core/block-layout.ts layout.
func Layout(tree BlockTree) ([]Rendered, []LayoutItem) {
	var rows []Rendered
	var visit func(parentID *string, depth int, run *int) []LayoutItem
	visit = func(parentID *string, depth int, run *int) []LayoutItem {
		var items []LayoutItem
		for _, blk := range OrderedBlocks(tree, parentID) {
			if blk.Kind == "page" {
				pid := blk.ID
				items = append(items, LayoutItem{
					Kind:  "page",
					Page:  blk,
					Depth: depth,
					Items: visit(&pid, depth, run),
				})
				continue
			}
			if blk.Kind == "numbered" {
				*run++
			} else {
				*run = 0
			}
			drawn := Rendered{Block: blk, Depth: depth, Index: *run}
			rows = append(rows, drawn)
			items = append(items, LayoutItem{Kind: "row", Row: &drawn})
			subRun := 0
			bid := blk.ID
			items = append(items, visit(&bid, depth+1, &subRun)...)
		}
		return items
	}
	topRun := 0
	items := visit(nil, 0, &topRun)
	return rows, items
}

// FileHref formats a StoredFile into a Markdown link destination.
type FileHref func(file *StoredFile) string

// encodeURI replicates ECMA-262 encodeURI (preserving uriReserved + uriUnescaped + '#').
func encodeURI(s string) string {
	var b strings.Builder
	b.Grow(len(s))
	for i := 0; i < len(s); i++ {
		c := s[i]
		if (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') ||
			strings.IndexByte(";/?:@&=+$,-_.!~*'()#", c) >= 0 {
			b.WriteByte(c)
		} else {
			fmt.Fprintf(&b, "%%%02X", c)
		}
	}
	return b.String()
}

func defaultFileHref(file *StoredFile) string {
	name := "file"
	if file != nil && file.Name != "" {
		name = file.Name
	}
	return encodeURI(name)
}

func wrapMarkdown(value string, marks *InlineMarks) string {
	if marks == nil {
		return value
	}
	res := value
	if marks.Code {
		res = "`" + res + "`"
	}
	if marks.Bold {
		res = "**" + res + "**"
	}
	if marks.Italic {
		res = "*" + res + "*"
	}
	if marks.Strike {
		res = "~~" + res + "~~"
	}
	if marks.Link != "" {
		res = "[" + res + "](" + marks.Link + ")"
	}
	return res
}

// InlineContentToMarkdown matches src/core/export-markdown.ts inlineContentToMarkdown.
func InlineContentToMarkdown(content InlineContent, describe DescribeMention, href FileHref) string {
	if href == nil {
		href = defaultFileHref
	}
	var parts []string
	var words InlineContent
	flush := func() {
		if len(words) == 0 {
			return
		}
		var b strings.Builder
		for _, r := range InlineReadable(words, describe) {
			b.WriteString(wrapMarkdown(r.Text, r.Marks))
		}
		parts = append(parts, b.String())
		words = nil
	}
	for _, run := range content {
		if run.Mention != nil {
			switch run.Mention.Kind {
			case "equation":
				flush()
				parts = append(parts, "$"+run.Mention.Expression+"$")
				continue
			case "file":
				flush()
				name := ""
				if run.Mention.File != nil {
					name = run.Mention.File.Name
				}
				parts = append(parts, fmt.Sprintf("[%s](%s)", name, href(run.Mention.File)))
				continue
			case "image":
				flush()
				name := ""
				if run.Mention.File != nil {
					name = run.Mention.File.Name
				}
				parts = append(parts, fmt.Sprintf("![%s](%s)", name, href(run.Mention.File)))
				continue
			}
		}
		words = append(words, run)
	}
	flush()
	return strings.Join(parts, "")
}

// ReadableDescriber matches src/core/export-markdown.ts readableDescriber.
func ReadableDescriber(titleOf func(pageID string) string) DescribeMention {
	return func(mention *Mention) MentionView {
		switch mention.Kind {
		case "page":
			label := ""
			if titleOf != nil {
				label = titleOf(mention.PageID)
			}
			if label == "" {
				label = "Untitled"
			}
			return MentionView{Label: label}
		case "image", "file":
			name := ""
			if mention.File != nil {
				name = mention.File.Name
			}
			return MentionView{Label: name}
		case "equation":
			return MentionView{Label: "$" + mention.Expression + "$"}
		case "date":
			return MentionView{Label: DateLabel(mention.Date, nil)}
		default:
			return MentionView{}
		}
	}
}

// WikilinkDescriber matches src/core/export-markdown.ts wikilinkDescriber.
func WikilinkDescriber(titleOf func(pageID string) string) DescribeMention {
	plain := ReadableDescriber(titleOf)
	return func(mention *Mention) MentionView {
		view := plain(mention)
		if mention.Kind == "page" && !strings.Contains(view.Label, "]]") {
			view.Label = "[[" + view.Label + "]]"
		}
		return view
	}
}

// ReadableTree matches src/core/export-markdown.ts readableTree.
func ReadableTree(tree BlockTree, titleOf func(pageID string) string) BlockTree {
	desc := ReadableDescriber(titleOf)
	byID := make(map[string]*Block, len(tree.ByID))
	for id, blk := range tree.ByID {
		cp := *blk
		cp.Content = InlineReadable(blk.Content, desc)
		byID[id] = &cp
	}
	return BlockTree{ByID: byID}
}

func markdownLine(block *Block, number int, describe DescribeMention, href FileHref) string {
	text := InlineContentToMarkdown(block.Content, describe, href)
	switch block.Kind {
	case "heading1":
		return "# " + text
	case "heading2":
		return "## " + text
	case "heading3":
		return "### " + text
	case "heading4":
		return "#### " + text
	case "heading5":
		return "##### " + text
	case "todo":
		mark := " "
		if boolVal(block.Checked) {
			mark = "x"
		}
		return fmt.Sprintf("- [%s] %s", mark, text)
	case "bullet":
		return "- " + text
	case "numbered":
		return fmt.Sprintf("%d. %s", number, text)
	case "quote":
		lines := strings.Split(text, "\n")
		for i, l := range lines {
			lines[i] = "> " + l
		}
		return strings.Join(lines, "\n")
	case "divider":
		return "---"
	case "table":
		return TableToMarkdown(TableGridOf(block.Table), func(c InlineContent) string {
			return InlineContentToMarkdown(c, describe, href)
		})
	case "code":
		lang := ""
		if block.Language != nil {
			lang = *block.Language
		}
		return fmt.Sprintf("```%s\n%s\n```", lang, InlinePlainText(block.Content))
	case "equation":
		return fmt.Sprintf("$$\n%s\n$$", InlinePlainText(block.Content))
	case "file":
		f := block.File
		if f == nil {
			f = &StoredFile{Name: "file"}
		}
		name := f.Name
		if name == "" {
			name = "file"
		}
		out := fmt.Sprintf("[%s](%s)", name, href(f))
		if text != "" {
			out += " " + text
		}
		return out
	case "embed":
		if emb := NormalizeEmbed(block.Embed); emb != nil {
			return emb.URL
		}
		return ""
	default:
		return text
	}
}

// BlockTreeToMarkdown matches src/core/export-markdown.ts blockTreeToMarkdown.
func BlockTreeToMarkdown(source BlockTree, titleOf func(pageID string) string, href FileHref, describe DescribeMention) string {
	if href == nil {
		href = defaultFileHref
	}
	if describe == nil {
		describe = ReadableDescriber(titleOf)
	}
	readable := ReadableTree(source, titleOf)
	rows, _ := Layout(source)
	lines := make([]string, len(rows))
	for i, row := range rows {
		blk := row.Block
		if blk.Kind == "code" {
			if rb, ok := readable.ByID[blk.ID]; ok {
				blk = rb
			}
		}
		lines[i] = strings.Repeat("  ", row.Depth) + markdownLine(blk, row.Index, describe, href)
	}
	return strings.Join(lines, "\n")
}

func subtreeForCard(tree BlockTree, cardID string) BlockTree {
	byID := make(map[string]*Block)
	keep := make(map[string]struct{})
	queue := []string{cardID}
	for len(queue) > 0 {
		pid := queue[0]
		queue = queue[1:]
		for _, blk := range tree.ByID {
			if blk.ParentID == nil || *blk.ParentID != pid {
				continue
			}
			if _, ok := keep[blk.ID]; ok {
				continue
			}
			keep[blk.ID] = struct{}{}
			cp := *blk
			if pid == cardID {
				cp.ParentID = nil
			}
			byID[blk.ID] = &cp
			queue = append(queue, blk.ID)
		}
	}
	return BlockTree{ByID: byID}
}

// CanvasTreeToMarkdown matches src/core/export-markdown.ts canvasTreeToMarkdown.
func CanvasTreeToMarkdown(source BlockTree, titleOf func(pageID string) string, href FileHref, describe DescribeMention) string {
	if href == nil {
		href = defaultFileHref
	}
	if describe == nil {
		describe = ReadableDescriber(titleOf)
	}
	lin := LinearizeCanvasBlocks(source)
	var parts []string
	for _, section := range lin.Sections {
		var sectionBlocks []string
		if section.Group != nil {
			heading := strings.TrimSpace(InlineContentToMarkdown(section.Group.Content, describe, href))
			if heading == "" {
				heading = "分组"
			}
			sectionBlocks = append(sectionBlocks, "## "+heading)
		}
		for _, node := range section.Nodes {
			switch node.Kind {
			case "canvas_card":
				cardTitle := strings.TrimSpace(InlineContentToMarkdown(node.Content, describe, href))
				bodyMd := strings.TrimSpace(BlockTreeToMarkdown(subtreeForCard(source, node.ID), titleOf, href, describe))
				var lines []string
				if cardTitle != "" {
					lines = append(lines, "### "+cardTitle)
				}
				if node.Excerpt != nil && node.Excerpt.Quote != "" {
					srcName := ""
					if titleOf != nil {
						srcName = titleOf(node.Excerpt.PageID)
					}
					if srcName == "" {
						srcName = node.Excerpt.SourceTitle
					}
					if srcName == "" {
						srcName = "原文档"
					}
					qLines := strings.Split(node.Excerpt.Quote, "\n")
					for i, l := range qLines {
						qLines[i] = "> " + l
					}
					lines = append(lines, strings.Join(qLines, "\n")+"\n>\n> —— 摘录自："+srcName)
				}
				if bodyMd != "" {
					lines = append(lines, bodyMd)
				}
				if len(lines) > 0 {
					sectionBlocks = append(sectionBlocks, strings.Join(lines, "\n\n"))
				}
			case "canvas_shape":
				text := strings.TrimSpace(InlineContentToMarkdown(node.Content, describe, href))
				if text != "" {
					if node.Shape != nil && node.Shape.Kind == "sticky" {
						ql := strings.Split(text, "\n")
						for i, l := range ql {
							ql[i] = "> " + l
						}
						sectionBlocks = append(sectionBlocks, strings.Join(ql, "\n"))
					} else {
						sectionBlocks = append(sectionBlocks, text)
					}
				}
			default:
				if line := strings.TrimSpace(markdownLine(node, 1, describe, href)); line != "" {
					sectionBlocks = append(sectionBlocks, line)
				}
			}
		}
		strokeCount := 0
		for _, inkBlk := range section.Inks {
			if inkBlk.Ink != nil {
				strokeCount += len(inkBlk.Ink.Strokes)
			}
		}
		if strokeCount > 0 {
			sectionBlocks = append(sectionBlocks, fmt.Sprintf("_[手写墨迹：%d 笔]_", strokeCount))
		}
		if len(sectionBlocks) > 0 {
			parts = append(parts, strings.Join(sectionBlocks, "\n\n"))
		}
	}

	if len(lin.Edges) > 0 {
		resolveEndpoint := func(id string) string {
			if blk, ok := source.ByID[id]; ok {
				return CanvasNodeLabel(blk, &source)
			}
			if strings.HasPrefix(id, "proj:") {
				if titleOf != nil {
					if t := titleOf(id[5:]); t != "" {
						return t
					}
				}
				return "投影节点"
			}
			return ""
		}
		var edgeLines []string
		for _, blk := range lin.Edges {
			if blk.Edge == nil {
				continue
			}
			fromLabel := resolveEndpoint(blk.Edge.From)
			toLabel := resolveEndpoint(blk.Edge.To)
			if fromLabel == "" || toLabel == "" {
				continue
			}
			label := strings.TrimSpace(InlineContentToMarkdown(blk.Content, describe, href))
			arrow := "→"
			if blk.Edge.Arrow == "both" {
				arrow = "↔"
			} else if blk.Edge.Arrow == "none" {
				arrow = "—"
			}
			line := fmt.Sprintf("- %s %s %s", fromLabel, arrow, toLabel)
			if label != "" {
				line += "（" + label + "）"
			}
			edgeLines = append(edgeLines, line)
		}
		if len(edgeLines) > 0 {
			parts = append(parts, "## 连线关系\n\n"+strings.Join(edgeLines, "\n"))
		}
	}
	return strings.Join(parts, "\n\n")
}
