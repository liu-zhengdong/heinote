package ioops

import (
	"encoding/xml"
	"io"
	"regexp"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/core"
)

var htmlSpace = regexp.MustCompile("[ \t\r\n]+")
var langClass = regexp.MustCompile("(?i)language-([a-z0-9_+-]+)")

// Consume markup as text and marks only. Nothing from an imported document
// is rendered as HTML or fetched from the network.
func htmlBlocks(raw string) []row {
	d := xml.NewDecoder(strings.NewReader(raw))
	d.Strict = false
	d.AutoClose = xml.HTMLAutoClose
	d.Entity = xml.HTMLEntity
	var out htmlOutput
	var cells [][]core.InlineContent
	var header bool
	var pre strings.Builder
	var marks core.InlineMarks
	var stack []core.InlineMarks
	var lists []string
	kind, language, skip := "text", "", ""
	for {
		tok, err := d.Token()
		if err != nil {
			if err != io.EOF {
				return literalBlocks(raw, "html")
			}
			break
		}
		switch t := tok.(type) {
		case xml.StartElement:
			tag := strings.ToLower(t.Name.Local)
			if skip != "" {
				continue
			}
			switch tag {
			case "head", "script", "style", "noscript", "template":
				skip = tag
				continue
			}
			if kind == "code" {
				language = htmlCodeLanguage(t, language)
				if tag == "br" {
					pre.WriteByte('\n')
				}
				continue
			}
			stack = append(stack, marks)
			applyHTMLMarks(&marks, tag, t)
			switch tag {
			case "pre":
				out.flush(kind)
				kind = "code"
				language = "plain text"
			case "hr":
				out.flush(kind)
				out.push(core.Block{Kind: "divider"})
			case "table":
				out.flush(kind)
				cells = [][]core.InlineContent{}
				header = false
			case "tr":
				cells = append(cells, []core.InlineContent{})
			case "td", "th":
				out.content = nil
				header = header || tag == "th" && len(cells) == 1
			case "br":
				if cells != nil {
					out.content = append(out.content, core.InlineRun{Text: "\n"})
				} else {
					out.flush(kind)
				}
			case "ul", "ol":
				out.flush(kind)
				lists = append(lists, tag)
			case "li":
				out.flush(kind)
				kind = "bullet"
				if len(lists) > 0 && lists[len(lists)-1] == "ol" {
					kind = "numbered"
				}
			case "blockquote":
				out.flush(kind)
				kind = "quote"
			case "h1", "h2", "h3", "h4", "h5", "h6":
				out.flush(kind)
				kind = "heading" + min(tag[1:], "5")
			case "p", "div", "section", "article", "header", "footer", "aside", "dd", "dt":
				if cells == nil {
					out.flush(kind)
				}
			}
		case xml.EndElement:
			tag := strings.ToLower(t.Name.Local)
			if skip != "" {
				if tag == skip {
					skip = ""
				}
				continue
			}
			if kind == "code" && tag != "pre" {
				continue
			}
			if len(stack) > 0 {
				marks = stack[len(stack)-1]
				stack = stack[:len(stack)-1]
			}
			switch tag {
			case "pre":
				if body := strings.Trim(pre.String(), "\n"); body != "" {
					out.push(core.Block{Kind: "code", Content: core.InlineFromText(body, nil), Language: &language})
				}
				pre.Reset()
				kind = "text"
			case "td", "th":
				if last := len(cells) - 1; last >= 0 {
					cells[last] = append(cells[last], out.take())
				}
			case "table":
				if len(cells) > 0 {
					table := core.TableFromCells(cells, newID, &core.TableFromCellsOptions{HeaderRow: header})
					out.push(core.Block{Kind: "table", Table: &table})
				}
				out.content = nil
				cells = nil
			case "ul", "ol":
				if len(lists) > 0 {
					lists = lists[:len(lists)-1]
				}
			case "li", "blockquote", "h1", "h2", "h3", "h4", "h5", "h6":
				out.flush(kind)
				kind = "text"
			case "p", "div", "section", "article", "header", "footer", "aside", "dd", "dt":
				if cells == nil {
					out.flush(kind)
				}
			}
		case xml.CharData:
			if skip != "" {
				continue
			}
			if kind == "code" {
				pre.Write(t)
				continue
			}
			m := marks
			out.content = append(out.content, core.InlineRun{Text: htmlSpace.ReplaceAllString(string(t), " "), Marks: &m})
		}
	}
	out.flush(kind)
	if len(out.blocks) == 0 {
		return literalBlocks(raw, "html")
	}
	return out.blocks
}

type htmlOutput struct {
	blocks  []row
	content core.InlineContent
}

func (out *htmlOutput) take() core.InlineContent {
	runs := core.NormalizeInlineContent(out.content)
	out.content = nil
	if len(runs) > 0 {
		runs[0].Text = strings.TrimLeft(runs[0].Text, " \t")
		last := len(runs) - 1
		runs[last].Text = strings.TrimRight(runs[last].Text, " \t")
	}
	return core.NormalizeInlineContent(runs)
}
func (out *htmlOutput) push(block core.Block) {
	block.ID, block.Order = blockID(), float64((len(out.blocks)+1)*core.BlockOrderStep)
	out.blocks = append(out.blocks, blockRow(block))
}
func (out *htmlOutput) flush(kind string) {
	if runs := out.take(); len(runs) > 0 {
		out.push(core.Block{Kind: kind, Content: runs})
	}
}

func applyHTMLMarks(marks *core.InlineMarks, tag string, t xml.StartElement) {
	switch tag {
	case "b", "strong":
		marks.Bold = true
	case "em", "i":
		marks.Italic = true
	case "s", "strike", "del":
		marks.Strike = true
	case "code", "kbd", "samp":
		marks.Code = true
	case "a":
		for _, a := range t.Attr {
			link := strings.TrimSpace(a.Value)
			lower := strings.ToLower(link)
			if a.Name.Local == "href" && (strings.HasPrefix(lower, "https://") || strings.HasPrefix(lower, "http://") || strings.HasPrefix(lower, "mailto:")) {
				marks.Link = link
			}
		}
	}
}

func htmlCodeLanguage(t xml.StartElement, fallback string) string {
	for _, a := range t.Attr {
		if a.Name.Local == "class" {
			if m := langClass.FindStringSubmatch(a.Value); m != nil {
				return strings.ToLower(m[1])
			}
		}
	}
	return fallback
}
