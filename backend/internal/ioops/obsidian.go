package ioops

import (
	"path"
	"regexp"
	"slices"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/core"
	"github.com/liu-zhengdong/heinote/backend/internal/ot"
)

var (
	obsHidden      = regexp.MustCompile(`(?:^|/)\.[^/]+`)
	obsFrontmatter = regexp.MustCompile("(?s)^---\n(.*?)\n---\n?")
	obsFileLine    = regexp.MustCompile(`^!\[\[([^\]]+)\]\]$`)
	obsInline      = regexp.MustCompile(`!?\[\[([^\]\n]+)\]\]|!\[([^\]\n]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)|\[([^\]\n]+)\]\(([^)\s]+\.md)(?:#[^)\s]*)?(?:\s+"[^"]*")?\)`)
)

type obsVault struct {
	*noteVault
	exact      map[string]string
	candidates map[string][]string
	folders    map[string]string
}

func (b *builder) obsidian(entries []entry) error {
	var visible []entry
	configured := false
	common := ""
	for _, e := range entries {
		if obsHidden.MatchString(e.Path) {
			if strings.Contains("/"+e.Path+"/", "/.obsidian/") {
				configured = true
			}
			continue
		}
		dir, _, nested := strings.Cut(e.Path, "/")
		if len(visible) == 0 && nested {
			common = dir
		}
		if !nested || common != dir {
			common = ""
		}
		visible = append(visible, e)
	}
	if common != "" {
		for i := range visible {
			visible[i].Path = strings.TrimPrefix(visible[i].Path, common+"/")
		}
	}
	slices.SortStableFunc(visible, func(a, b entry) int { return strings.Compare(strings.ToLower(a.Path), strings.ToLower(b.Path)) })
	name := common
	if name == "" {
		name = "Obsidian 库"
	}
	title := "Obsidian 导入 — " + name
	if b.job.ParentID != "" {
		title = b.job.Title
		if title == "" || title == "Obsidian 导入" {
			title = name
		}
		b.job.Title = title
	}
	vault, err := newVault(b, visible, title)
	if err != nil {
		return err
	}
	v := obsVault{vault, map[string]string{}, map[string][]string{}, map[string]string{"": vault.root}}
	if !configured {
		v.warn("未发现 .obsidian 目录，按普通 Markdown 文件夹导入。")
	}
	var bases []entry
	for _, e := range visible {
		p := strings.ToLower(e.Path)
		v.exact[p] = e.Path
		if strings.HasSuffix(p, ".base") {
			bases = append(bases, e)
		}
		if strings.HasSuffix(p, ".md") {
			p = strings.TrimSuffix(p, ".md")
			v.exact[p] = e.Path
		}
		k := path.Base(p)
		v.candidates[k] = append(v.candidates[k], e.Path)
	}
	for _, list := range v.candidates {
		slices.SortStableFunc(list, func(a, b string) int { return ot.UTF16Len(a) - ot.UTF16Len(b) })
	}
	// Scan a note once, collecting metadata only when a .base exists. Defer
	// placing the pages until first-claim database membership is known.
	notes := make([]obsNote, 0, len(v.ids))
	links := 0
	for _, e := range visible {
		if v.ids[e.Path] == "" {
			continue
		}
		text, err := v.readNote(e.Path, len(notes)+1)
		if err != nil {
			return err
		}
		matter := obsFrontmatter.FindStringSubmatch(text)
		if matter != nil {
			text = text[len(matter[0]):]
		}
		note := obsNote{path: e.Path}
		if len(bases) > 0 {
			note.facts = obsFacts(e, matter, text)
		}
		note.blocks = v.blocks(text, matter, e.Path, &links)
		if v.err != nil {
			return v.err
		}
		notes = append(notes, note)
	}
	for _, e := range bases {
		if err := v.database(e, notes); err != nil {
			return err
		}
	}
	for _, n := range notes {
		parent := n.dbID
		if parent == "" {
			parent = v.folder(noteDir(n.path))
		}
		page := v.addPage(v.ids[n.path], noteName(n.path), parent)
		page.Blocks = n.blocks
		if n.dbID != "" {
			page.Fields["properties"] = n.properties
			page.Fields["row_order"] = n.order
		}
	}
	v.setReport("links", links)
	return v.finish()
}

type obsNote struct {
	path, dbID string
	blocks     []row
	facts      row
	properties map[string]string
	order      int
}

func (v *obsVault) folder(dir string) string {
	if id := v.folders[dir]; id != "" {
		return id
	}
	var missing []string
	for v.folders[dir] == "" {
		missing = append(missing, dir)
		dir = noteDir(dir)
	}
	parent := v.folders[dir]
	for i := len(missing) - 1; i >= 0; i-- {
		parent = v.addPage("", path.Base(missing[i]), parent).ID
		v.folders[missing[i]] = parent
	}
	return parent
}

// Resolve relative paths against the referring note, then fall back to
// vault paths and finally the shortest path with a matching basename.
func (v *obsVault) resolve(target, from string, embed bool) string {
	name, _, _ := strings.Cut(target, "#")
	key := strings.ToLower(strings.ReplaceAll(noteDecode(strings.TrimSpace(name)), "\\", "/"))
	if strings.HasPrefix(key, "./") || strings.HasPrefix(key, "../") {
		p := path.Join(strings.ToLower(noteDir(from)), key)
		if exact := v.exact[p]; exact != "" {
			return exact
		}
		for strings.HasPrefix(key, "./") || strings.HasPrefix(key, "../") {
			_, key, _ = strings.Cut(key, "/")
		}
	}
	key = strings.TrimLeft(key, "/")
	if key == "" {
		return ""
	}
	if p := v.exact[key]; p != "" {
		return p
	}
	for _, p := range v.candidates[path.Base(key)] {
		if (v.ids[p] != "") == embed {
			continue
		}
		name := strings.ToLower(p)
		if !embed {
			name = strings.TrimSuffix(name, ".md")
		}
		if strings.HasSuffix(name, key) {
			return p
		}
	}
	return ""
}

func (v *obsVault) inline(from string) func(string) core.InlineContent {
	return func(text string) core.InlineContent {
		return noteInline(text, obsInline, func(m []string) core.InlineContent {
			switch {
			case m[1] != "":
				target, alias, _ := strings.Cut(m[1], "|")
				target, alias = strings.TrimSpace(target), strings.TrimSpace(alias)
				embed := m[0][0] == '!'
				p := v.resolve(target, from, embed)
				if !embed && v.ids[p] != "" {
					return core.InlineContent{noteLink(v.ids[p])}
				}
				if embed {
					if file := v.file(p); file != nil {
						if core.IsImageType(file.Type) {
							return core.InlineContent{noteMention(core.Mention{Kind: "image", File: file})}
						}
						return core.InlineContent{{Text: file.Name}}
					}
				}
				v.missing(target)
				if alias == "" {
					alias = target
				}
				return core.InlineContent{{Text: alias}}
			case m[3] != "":
				if file := v.file(v.resolve(m[3], from, true)); file != nil && core.IsImageType(file.Type) {
					return core.InlineContent{noteMention(core.Mention{Kind: "image", File: file})}
				}
				return core.MarkdownInlineToContent("!["+m[2]+"]("+m[3]+")", nil)
			default:
				if id := v.ids[v.resolve(noteDecode(m[5]), from, false)]; id != "" {
					return core.InlineContent{noteLink(id)}
				}
				return core.MarkdownInlineToContent("["+m[4]+"]("+m[5]+")", nil)
			}
		})
	}
}

func (v *obsVault) blocks(text string, matter []string, from string, links *int) []row {
	lines := strings.Split(text, "\n")
	var files []*core.StoredFile
	for i, line := range lines {
		if m := obsFileLine.FindStringSubmatch(strings.TrimSpace(line)); m != nil {
			target, _, _ := strings.Cut(m[1], "|")
			file := v.file(v.resolve(target, from, true))
			if file != nil && !core.IsImageType(file.Type) {
				files = append(files, file)
				lines[i] = ""
			}
		}
	}
	blocks := noteBlocks(strings.Join(lines, "\n"), v.inline(from))
	out := make([]row, 0, len(blocks)+len(files)+1)
	if matter != nil {
		yaml := "yaml"
		out = append(out, blockRow(core.Block{ID: newID("block"), Kind: "code", Order: core.BlockOrderStep / 2, Language: &yaml, Content: core.InlineContent{{Text: matter[1]}}}))
	}
	var order float64
	for _, block := range blocks {
		for _, run := range block.Content {
			if run.Mention != nil && run.Mention.Kind == "page" {
				(*links)++
				break
			}
		}
		order = block.Order
		out = append(out, blockRow(*block))
	}
	for _, file := range files {
		order += core.BlockOrderStep
		out = append(out, blockRow(core.Block{ID: newID("block"), Kind: "file", Order: order, Name: file.Name, File: file}))
	}
	return out
}
