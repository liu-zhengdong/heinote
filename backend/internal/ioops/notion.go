package ioops

import (
	"path"
	"regexp"
	"slices"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/core"
)

var (
	notionSuffix = regexp.MustCompile(`\s*\[([0-9a-f]{8,32})\]\s*$`)
	notionID     = regexp.MustCompile(`(?i)/(?:p/)?([0-9a-f]{32})`)
	notionBareID = regexp.MustCompile(`(?i)([0-9a-f]{8,32})/?$`)
	notionMDPath = regexp.MustCompile(`\]\([^()]*\.md[^()]*\)`)
	notionInline = regexp.MustCompile(`(?s)<mention url="([^"]+)">([^<]*)</mention>|<date start="([^"]+)"[^/>]*/>|<b>(.*?)</b>|<i>(.*?)</i>|<code>(.*?)</code>|!\[([^\]\n]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)|\[([^\]\n]+)\]\(([^)\s]+\.md)(?:#[^)\s]*)?\)`)
)

type notionVault struct {
	*noteVault
	byID, byName map[string]string
}

type notionDir struct {
	children, notes []string
	byTitle         map[string]string
}

func notionTitle(p string) string { return notionSuffix.ReplaceAllString(noteName(p), "") }

func (b *builder) notion(entries []entry) error {
	vault, err := newVault(b, entries, "Notion 导入")
	if err != nil {
		return err
	}
	if b.job.ParentID != "" && b.job.Title != "" {
		b.setReport("title", b.job.Title)
	}
	v := notionVault{vault, map[string]string{}, map[string]string{}}
	// Build the tree once. A sibling file "X [id].md" can itself hold the
	// pages in "X/"; do not emit a second, empty folder for it.
	dirs := map[string]*notionDir{"": {byTitle: map[string]string{}}}
	for _, e := range entries {
		name := path.Base(e.Path)
		v.byName[strings.ToLower(e.Path)] = e.Path
		v.byName[strings.ToLower(name)] = e.Path
		dir := noteDir(e.Path)
		for p := dir; dirs[p] == nil; p = noteDir(p) {
			dirs[p] = &notionDir{byTitle: map[string]string{}}
		}
		if id := v.ids[e.Path]; id != "" {
			if m := notionSuffix.FindStringSubmatch(strings.ToLower(noteName(name))); m != nil {
				v.byID[m[1]] = id
			}
			d := dirs[dir]
			d.notes = append(d.notes, e.Path)
			if title := notionTitle(name); d.byTitle[title] == "" {
				d.byTitle[title] = e.Path
			}
		}
	}
	for p := range dirs {
		if p != "" {
			parent := dirs[noteDir(p)]
			parent.children = append(parent.children, p)
		}
	}
	root := ""
	if d := dirs[""]; len(d.children) == 1 && len(d.notes) == 0 {
		root = d.children[0]
	}
	done := 0
	emit := func(p, parent string) (string, error) {
		done++
		text, err := v.readNote(p, done)
		if err != nil {
			return "", err
		}
		page := v.addPage(v.ids[p], notionTitle(p), parent)
		page.Blocks = v.blocks(text)
		return page.ID, v.err
	}
	var visit func(string, string) error
	visit = func(dir, parent string) error {
		d := dirs[dir]
		slices.Sort(d.children)
		used := map[string]bool{}
		for _, child := range d.children {
			name := path.Base(child)
			own := d.byTitle[name]
			if own == "" && v.ids[child+".md"] != "" {
				own = child + ".md"
			}
			var id string
			if own != "" && !used[own] {
				id, err = emit(own, parent)
				if err != nil {
					return err
				}
				used[own] = true
			} else {
				id = v.addPage("", name, parent).ID
			}
			if err := visit(child, id); err != nil {
				return err
			}
		}
		for _, p := range d.notes {
			if !used[p] {
				if _, err := emit(p, parent); err != nil {
					return err
				}
			}
		}
		return nil
	}
	if err := visit(root, v.root); err != nil {
		return err
	}
	return v.finish()
}

func (v *notionVault) pageID(link string) string {
	if m := notionID.FindStringSubmatch(link); m != nil {
		return v.byID[strings.ToLower(m[1][20:])]
	}
	if m := notionBareID.FindStringSubmatch(strings.TrimSpace(link)); m != nil {
		return v.byID[strings.ToLower(m[1])]
	}
	return ""
}

func (v *notionVault) inline(text string) core.InlineContent {
	if strings.Contains(text, ".md") {
		text = notionMDPath.ReplaceAllStringFunc(text, func(target string) string { return strings.ReplaceAll(target, " ", "%20") })
	}
	return noteInline(text, notionInline, func(m []string) core.InlineContent {
		switch {
		case m[1] != "":
			if id := v.pageID(m[1]); id != "" {
				return core.InlineContent{noteLink(id)}
			}
			name := m[2]
			if name == "" {
				name = m[1]
			}
			v.missing(name)
			return core.InlineContent{{Text: name}}
		case m[3] != "":
			return core.InlineContent{noteMention(core.Mention{Kind: "date", Date: m[3]})}
		case strings.HasPrefix(m[0], "<b>") || strings.HasPrefix(m[0], "<i>"):
			bold := m[0][1] == 'b'
			runs := v.inline(m[4] + m[5])
			for i := range runs {
				if runs[i].Marks == nil {
					runs[i].Marks = &core.InlineMarks{}
				}
				if bold {
					runs[i].Marks.Bold = true
				} else {
					runs[i].Marks.Italic = true
				}
			}
			return runs
		case strings.HasPrefix(m[0], "<code>"):
			return core.InlineContent{{Text: m[6], Marks: &core.InlineMarks{Code: true}}}
		case m[8] != "":
			name := strings.ToLower(path.Base(noteDecode(m[8])))
			if f := v.file(v.byName[name]); f != nil {
				return core.InlineContent{noteMention(core.Mention{Kind: "image", File: f})}
			}
			return core.MarkdownInlineToContent("!["+m[7]+"]("+m[8]+")", nil)
		default:
			target := strings.ToLower(noteDecode(m[10]))
			p := v.byName[target]
			if p == "" {
				p = v.byName[path.Base(target)]
			}
			if id := v.ids[p]; id != "" {
				return core.InlineContent{noteLink(id)}
			}
			return core.MarkdownInlineToContent("["+m[9]+"]("+m[10]+")", nil)
		}
	})
}
