package ioops

import (
	"fmt"
	"math"
	"path"
	"regexp"
	"strconv"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/core"
)

var oneNumbered = regexp.MustCompile(`[\x00-\x1f\x{f000}-\x{f0ff}\x{fffd}]|[a-zA-Z0-9][.)]`)

func oneClean(s string, formula bool) string {
	prevSpace := false
	return strings.Map(func(r rune) rune {
		switch {
		case r == '\v':
			r = '\n'
		case formula && r == '\ufdee':
			r = ' '
		case r < 9 || r >= 12 && r <= 31 || r == 127 || r >= 0xfdd0 && r <= 0xfdef || r == 0xfffc || r == 0xfffd:
			return -1
		}
		if formula && r == ' ' && prevSpace {
			return -1
		}
		prevSpace = r == ' '
		return r
	}, s)
}

func oneColor(hex string, bg bool) string {
	hex = strings.TrimSpace(hex)
	if len(hex) != 7 || hex[0] != '#' {
		return ""
	}
	c, err := strconv.ParseUint(hex[1:], 16, 24)
	if err != nil {
		return ""
	}
	r, g, b := int(c>>16), int(c>>8&255), int(c&255)
	sat := max(r, g, b) - min(r, g, b)
	lum := 0.2126*float64(r) + 0.7152*float64(g) + 0.0722*float64(b)
	if (!bg && sat < 24 && (lum < 65 || lum > 225)) || (bg && lum > 248 && sat < 12) {
		return ""
	}
	palette := [9][3]int{{120, 119, 116}, {159, 107, 83}, {217, 115, 13}, {203, 145, 47}, {68, 131, 97}, {51, 126, 169}, {144, 101, 176}, {193, 76, 138}, {212, 76, 71}}
	if bg {
		palette = [9][3]int{{241, 241, 239}, {244, 238, 238}, {251, 236, 221}, {251, 243, 219}, {237, 243, 236}, {231, 243, 248}, {244, 240, 247}, {249, 238, 243}, {253, 235, 236}}
	}
	best, name := math.MaxInt, ""
	for i, p := range palette {
		dr, dg, db := r-p[0], g-p[1], b-p[2]
		if d := dr*dr + dg*dg + db*db; d < best {
			best, name = d, core.ColorNames[i]
		}
	}
	return name
}

const oneLinkPrefix = "#__onenote__:"

func (c *oneContent) inline() core.InlineContent {
	var runs core.InlineContent
	for _, r := range c.Runs {
		text := oneClean(r.Text, r.Math)
		if text == "" {
			continue
		}
		marks := core.InlineMarks{Bold: r.Bold, Italic: r.Italic, Underline: r.Underline, Strike: r.Strikethrough, Code: r.Code}
		if bg := oneColor(r.Highlight, true); bg != "" {
			marks.Color = bg + "_background"
		} else {
			marks.Color = oneColor(r.Color, false)
		}
		href := strings.TrimSpace(r.Link)
		switch lower := strings.ToLower(href); {
		case strings.HasPrefix(lower, "onenote:"):
			marks.Link = oneLinkPrefix + href
		case strings.HasPrefix(lower, "www."):
			marks.Link = "https://" + href
		case core.IsKeptLink(href):
			marks.Link = href
		}
		runs = append(runs, core.InlineRun{Text: text, Marks: &marks})
	}
	return core.NormalizeInlineContent(runs)
}

func (c *oneContent) kind(item oneItem) (string, *bool) {
	for _, t := range c.Tags {
		if t.Task || strings.Contains(strings.ToLower(t.Shape), "checkbox") {
			return "todo", &t.Completed
		}
	}
	if len(item.Lists) > 0 {
		l := item.Lists[0]
		if l.Restart != nil || oneNumbered.MatchString(l.Format) {
			return "numbered", nil
		}
		return "bullet", nil
	}
	switch strings.ToLower(strings.TrimSpace(c.Style)) {
	case "h1", "heading1", "pagetitle":
		return "heading1", nil
	case "h2", "heading2":
		return "heading2", nil
	case "h3", "heading3":
		return "heading3", nil
	case "h4", "heading4":
		return "heading4", nil
	case "h5", "heading5", "h6":
		return "heading5", nil
	case "cite", "blockquote", "quote":
		return "quote", nil
	case "code":
		return "code", nil
	}
	allCode, smallest := len(c.Runs) > 0, math.MaxInt
	for _, r := range c.Runs {
		allCode = allCode && r.Code
		if strings.TrimSpace(oneClean(r.Text, r.Math)) == "" {
			continue
		}
		size := r.FontSize
		if size == 0 {
			size = c.FontSize
		}
		if size == 0 {
			size = 22
		}
		smallest = min(smallest, size)
	}
	switch {
	case allCode:
		return "code", nil
	case smallest == math.MaxInt:
		return "text", nil
	case smallest >= 40:
		return "heading1", nil
	case smallest >= 32:
		return "heading2", nil
	case smallest >= 28:
		return "heading3", nil
	default:
		return "text", nil
	}
}

type oneBlocks struct {
	files  map[uint32]*core.StoredFile
	orders map[string]float64
	blocks []*core.Block
	inks   []oneInk
}

func (a *oneBlocks) add(parent, kind string, runs core.InlineContent) *core.Block {
	if a.orders == nil {
		a.orders = make(map[string]float64)
	}
	a.orders[parent] += core.BlockOrderStep
	b := &core.Block{ID: newID("block"), Order: a.orders[parent], Kind: kind, Content: runs}
	if parent != "" {
		b.ParentID = &parent
	}
	a.blocks = append(a.blocks, b)
	return b
}

func (a *oneBlocks) blob(c *oneContent) (*core.StoredFile, bool) {
	var f *core.StoredFile
	if c.Blob != nil {
		f = a.files[*c.Blob]
	}
	if c.Kind != "image" {
		return f, false
	}
	if f != nil && core.IsImageType(f.Type) {
		switch strings.ToLower(path.Ext(f.Name)) {
		case ".emf", ".wmf", ".ewmf":
		default:
			return f, true
		}
	}
	if c.Preview != nil {
		if p := a.files[*c.Preview]; p != nil && core.IsImageType(p.Type) {
			return p, true
		}
	}
	return f, f != nil && core.IsImageType(f.Type)
}

func (a *oneBlocks) addFile(parent string, f *core.StoredFile) *core.Block {
	b := a.add(parent, "file", core.InlineFromText(f.Name, nil))
	b.File = f
	return b
}

func (a *oneBlocks) media(parent string, c *oneContent, frame *core.CanvasFrame) {
	f, img := a.blob(c)
	if f == nil {
		return
	}
	if !img {
		a.addFile(parent, f).Frame = frame
		return
	}
	m := &core.Mention{Kind: "image", File: f}
	width := c.Width * 48
	if frame != nil {
		width = frame.W
	}
	if width != 0 {
		m.Width = core.NormalizeImageWidth(math.Round(width))
	}
	a.add(parent, "text", core.InlineContent{{Text: core.MentionChar, Mention: m}}).Frame = frame
}

func (a *oneBlocks) outline(parent string, items []oneItem) {
	for _, item := range items {
		if item.Kind == "group" {
			a.outline(parent, item.Items)
			continue
		}
		child := parent
		for i := range item.Contents {
			c := &item.Contents[i]
			switch c.Kind {
			case "rich_text":
				a.inks = append(a.inks, c.Inks...)
				runs := c.inline()
				if len(runs) == 0 {
					continue
				}
				kind, checked := c.kind(item)
				b := a.add(parent, kind, runs)
				if c.Alignment == "center" || c.Alignment == "right" {
					b.Align = c.Alignment
				}
				b.Checked = checked
				switch kind {
				case "code":
					s := "text"
					b.Language = &s
				case "todo", "quote", "bullet", "numbered":
					child = b.ID
				}
			case "table":
				a.table(parent, c)
			case "image", "embedded_file":
				a.media(parent, c, nil)
			case "ink":
				a.inks = append(a.inks, c.oneInk)
			}
		}
		a.outline(child, item.Children)
	}
}

func (a *oneBlocks) table(parent string, c *oneContent) {
	tableBlock := a.add(parent, "table", nil)
	opts := core.TableFromCellsOptions{HeaderRow: len(c.Cells) > 1, Colors: map[string]string{}, Widths: make([]*int, len(c.ColWidths))}
	for i, w := range c.ColWidths {
		if w > 0 {
			v := int(math.Round(w * 48))
			opts.Widths[i] = &v
		}
	}
	cells := make([][]core.InlineContent, len(c.Cells))
	for i, r := range c.Cells {
		for j, cell := range r {
			if col := oneColor(cell.BG, true); col != "" {
				opts.Colors[fmt.Sprintf("%d:%d", i, j)] = col
			}
			var runs core.InlineContent
			walkOneItems(cell.Elements, func(x *oneContent) {
				var next core.InlineContent
				switch x.Kind {
				case "rich_text":
					next = x.inline()
				case "image", "embedded_file":
					f, img := a.blob(x)
					if f == nil {
						return
					}
					if x.Kind == "image" && !img {
						a.addFile(parent, f)
						return
					}
					m := &core.Mention{Kind: "file", Display: "inline", File: f}
					if img {
						m.Kind, m.Display = "image", ""
					}
					next = core.InlineContent{{Text: core.MentionChar, Mention: m}}
				}
				if len(next) == 0 {
					return
				}
				if len(runs) > 0 {
					runs = append(runs, core.InlineRun{Text: "\n"})
				}
				runs = append(runs, next...)
			})
			cells[i] = append(cells[i], core.NormalizeInlineContent(runs))
		}
	}
	if len(cells) == 0 {
		cells = [][]core.InlineContent{{{}}}
	}
	tbl := core.TableFromCells(cells, newID, &opts)
	tableBlock.Table = &tbl
}

func walkOneItems(items []oneItem, visit func(*oneContent)) {
	for _, item := range items {
		for i := range item.Contents {
			visit(&item.Contents[i])
		}
		walkOneItems(item.Items, visit)
		walkOneItems(item.Children, visit)
	}
}
