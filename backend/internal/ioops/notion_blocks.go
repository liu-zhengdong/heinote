package ioops

import (
	"path"
	"regexp"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/core"
)

var (
	notionHead        = regexp.MustCompile(`^<(page|database|table|callout|toggle|image|date)\b[^>]*>`)
	notionAttr        = regexp.MustCompile(`([\w-]+)="([^"]*)"`)
	notionRow         = regexp.MustCompile(`(?s)<tr>(.*?)</tr>`)
	notionCell        = regexp.MustCompile(`(?s)<td>(.*?)</td>`)
	notionBreaks      = regexp.MustCompile(`\n+`)
	notionImage       = regexp.MustCompile(`(?i)attachment:[0-9a-f-]{36}:([^"%]+)`)
	notionPunctuation = regexp.MustCompile(`\\([_*\x60~#|>+()[\]{}.!-])|<p\s*/>|<research-dir>|</p>`)
)

type notionPart struct {
	tag, body string
	attrs     map[string]string
}

// The Notion dialect mixes ordinary Markdown and its own top-level XML-like
// elements. Delimit before parsing Markdown so e.g. table cells stay together.
func notionParts(text string) []notionPart {
	lines := strings.Split(text, "\n")
	var parts []notionPart
	start := 0
	for i := 0; i < len(lines); i++ {
		line := strings.TrimSpace(lines[i])
		m := notionHead.FindStringSubmatch(line)
		if m == nil {
			continue
		}
		if start < i {
			parts = append(parts, notionPart{body: strings.Join(lines[start:i], "\n")})
		}
		part := notionPart{tag: m[1], attrs: map[string]string{}}
		for _, kv := range notionAttr.FindAllStringSubmatch(m[0], -1) {
			part.attrs[kv[1]] = kv[2]
		}
		if part.tag != "image" && part.tag != "date" && !strings.HasSuffix(m[0], "/>") {
			close := "</" + part.tag + ">"
			tail := line[len(m[0]):]
			var body []string
			for {
				before, after, end := strings.Cut(tail, close)
				if before != "" || len(body) > 0 && !end {
					body = append(body, before)
				}
				if end {
					if strings.TrimSpace(after) != "" {
						lines[i] = after
						i--
					}
					break
				}
				if i+1 >= len(lines) {
					break
				}
				i++
				tail = lines[i]
			}
			part.body = strings.Join(body, "\n")
		}
		parts = append(parts, part)
		start = i + 1
	}
	if start < len(lines) {
		parts = append(parts, notionPart{body: strings.Join(lines[start:], "\n")})
	}
	return parts
}

func (v *notionVault) table(body string, header bool) *core.SimpleTable {
	var cells [][]core.InlineContent
	for _, tr := range notionRow.FindAllStringSubmatch(body, core.MaxTableRows) {
		var cols []core.InlineContent
		for _, td := range notionCell.FindAllStringSubmatch(tr[1], core.MaxTableColumns) {
			cols = append(cols, v.inline(notionBreaks.ReplaceAllString(strings.TrimSpace(td[1]), "<br>")))
		}
		cells = append(cells, cols)
	}
	if len(cells) == 0 {
		return nil
	}
	table := core.TableFromCells(cells, newID, &core.TableFromCellsOptions{HeaderRow: header})
	return &table
}

func (v *notionVault) element(p notionPart, nested bool) (*core.Block, string) {
	a := p.attrs
	title, rest, _ := strings.Cut(p.body, "\n")
	makeBlock := func(kind string, opts core.CreateBlockOptions) *core.Block {
		return core.CreateBlock(newID("block"), kind, opts)
	}
	if nested || p.tag == "page" || p.tag == "database" {
		title = strings.TrimSpace(title)
		var marks *core.InlineMarks
		if !nested {
			title = strings.TrimSpace(p.body)
			if title == "" {
				title = "数据库"
			}
			marks = &core.InlineMarks{Link: a["url"]}
		}
		content := core.InlineContent{{Text: title, Marks: marks}}
		if id := v.pageID(a["url"]); id != "" {
			content = core.InlineContent{noteLink(id)}
		}
		return makeBlock("text", core.CreateBlockOptions{Content: content}), ""
	}
	switch p.tag {
	case "table":
		if table := v.table(p.body, a["header-row"] == "true"); table != nil {
			return makeBlock("table", core.CreateBlockOptions{Table: table}), ""
		}
	case "callout":
		color := ""
		if strings.HasSuffix(a["color"], "_bg") {
			color = strings.TrimSuffix(a["color"], "_bg")
		}
		return makeBlock("callout", core.CreateBlockOptions{Content: v.inline(strings.TrimSpace(title)), Icon: a["icon"], Color: color}), ""
	case "toggle":
		return makeBlock("bullet", core.CreateBlockOptions{Content: v.inline(strings.TrimSpace(title))}), rest
	case "date":
		return makeBlock("text", core.CreateBlockOptions{Content: core.InlineContent{noteMention(core.Mention{Kind: "date", Date: a["start"]})}}), ""
	case "image":
		source := noteDecode(a["source"])
		name := path.Base(source)
		if m := notionImage.FindStringSubmatch(source); m != nil {
			name = m[1]
		} else if !strings.Contains(name, ".") || name == "." {
			name = "image"
		}
		if f := v.file(v.byName[strings.ToLower(name)]); f != nil {
			return makeBlock("file", core.CreateBlockOptions{File: f, Name: f.Name}), ""
		}
		return makeBlock("text", core.CreateBlockOptions{Content: core.InlineContent{{Text: "（缺失图片：" + name + "）"}}}), ""
	}
	return nil, ""
}

func (v *notionVault) blocks(text string) []row {
	lines := strings.Split(text, "\n")
	for i, line := range lines {
		if line = strings.TrimSpace(line); line != "" {
			if strings.HasPrefix(line, "# ") || strings.HasPrefix(line, "#\t") {
				lines[i] = ""
			}
			break
		}
	}
	var out []row
	slot := 0
	var emit func(string, *string)
	emit = func(body string, parent *string) {
		for _, p := range notionParts(body) {
			if p.tag == "" {
				clean := notionPunctuation.ReplaceAllString(p.body, "$1")
				for _, b := range noteBlocks(clean, v.inline) {
					if b.ParentID == nil {
						b.ParentID = parent
					}
					if b.ParentID == nil {
						slot++
						b.Order = float64(slot * core.BlockOrderStep)
					} else {
						b.Order = float64((len(out) + 1) * core.BlockOrderStep)
					}
					out = append(out, blockRow(*b))
				}
				continue
			}
			b, rest := v.element(p, parent != nil)
			if b == nil {
				continue
			}
			b.ParentID = parent
			if parent == nil {
				slot++
				b.Order = float64((slot + 1) * core.BlockOrderStep)
			} else {
				b.Order = float64(len(out) * core.BlockOrderStep)
			}
			out = append(out, blockRow(*b))
			if rest != "" {
				emit(rest, &b.ID)
			}
		}
	}
	emit(strings.Join(lines, "\n"), nil)
	return out
}
