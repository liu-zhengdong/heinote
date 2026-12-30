package ioops

import (
	"archive/zip"
	"cmp"
	"fmt"
	"net/url"
	"slices"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/core"
	"github.com/liu-zhengdong/heinote/backend/internal/v1"
	"golang.org/x/text/collate"
	"golang.org/x/text/language"
)

func portable(s string) string {
	return strings.Map(func(r rune) rune {
		if r < 32 || strings.ContainsRune("\\/:*?\"<>|", r) {
			return '-'
		}
		return r
	}, s)
}

func safeName(s string) string {
	r := []rune(strings.Join(strings.Fields(portable(s)), " "))
	s = string(r[:min(120, len(r))])
	if strings.Trim(s, ".") == "" {
		return "未命名"
	}
	return s
}
func cleanAttachment(raw string) string {
	parts := strings.Split(raw, "/")
	for i, part := range parts {
		if part == "" || part == "." || part == ".." {
			return ""
		}
		parts[i] = portable(part)
	}
	return strings.Join(parts, "/")
}

type namer map[string]int

func splitName(s string) (string, string) {
	if i := strings.LastIndexByte(s, '.'); i > 0 && i < len(s)-1 {
		return s[:i], s[i:]
	}
	return s, ""
}
func (n namer) claim(raw string, file bool) string {
	candidate := safeName(raw)
	key := strings.ToLower(candidate)
	stem, ext := candidate, ""
	if file {
		stem, ext = splitName(stem)
	}
	r := []rune(stem)
	stem = string(r[:min(len(r), max(1, 112-len([]rune(ext))))])
	for n[strings.ToLower(candidate)] > 0 {
		n[key]++
		candidate = fmt.Sprintf("%s (%d)%s", stem, n[key], ext)
	}
	n[strings.ToLower(candidate)] = 1
	return candidate
}

type exportName struct {
	parent, name, folder, source string
	trashed, original            bool
}

func (part *exportPart) writePages(z *zip.Writer, titles map[string]string) error {
	names := map[string]*exportName{}
	pages := map[string]*core.NotePage{}
	dirs := map[string]namer{}
	for _, p := range part.pages {
		pages[p.ID] = p
	}
	zh := collate.New(language.SimplifiedChinese)
	slices.SortFunc(part.pages, func(a, b *core.NotePage) int {
		if n := zh.CompareString(titles[a.ID], titles[b.ID]); n != 0 {
			return n
		}
		return cmp.Compare(a.ID, b.ID)
	})
	// Resolve parents before their children; live and archived files share
	// the same logical namespace so restoring a page never overwrites another.
	var plan func(*core.NotePage) *exportName
	plan = func(p *core.NotePage) *exportName {
		if x := names[p.ID]; x != nil {
			return x
		}
		x := &exportName{trashed: p.Archived != nil && *p.Archived}
		names[p.ID] = x
		if p.ParentID != nil {
			if parent := pages[*p.ParentID]; parent != nil {
				above := plan(parent)
				if above.name != "" {
					if above.folder == "" {
						stem, _ := splitName(above.name)
						above.folder = dirs[above.parent].claim(stem, false) + "/"
					}
					x.parent = above.parent + above.folder
					x.trashed = x.trashed || above.trashed
				}
			}
		}
		if dirs[x.parent] == nil {
			dirs[x.parent] = namer{}
		}
		name, source := v1.SourceForExport(p, titles)
		if name == "" {
			name = safeName(titles[p.ID]) + ".md"
		} else {
			x.original = true
			x.source = source
		}
		x.name = dirs[x.parent].claim(name, true)
		return x
	}
	for _, p := range part.pages {
		x := plan(p)
		root := part.dir + "/"
		if x.trashed {
			root += "trash/"
		}
		name := root + "pages/" + x.parent + x.name
		text := x.source
		if !x.original {
			text = exportMarkdown(p, titles, strings.Count(name, "/")-1)
		}
		if err := zipAdd(z, name, strings.NewReader(text)); err != nil {
			return err
		}
		x.source = ""
	}
	return nil
}

func exportMarkdown(page *core.NotePage, titles map[string]string, depth int) string {
	title := func(id string) string { return titles[id] }
	href := func(f *core.StoredFile) string {
		rel := cleanAttachment(f.Path)
		return strings.Repeat("../", depth) + "attachments/" + (&url.URL{Path: rel}).EscapedPath()
	}
	tree := core.BlockTree{}
	if page.BlockTree != nil {
		tree = *page.BlockTree
	}
	var body string
	switch page.Kind {
	case "canvas":
		body = core.CanvasTreeToMarkdown(tree, title, href, core.WikilinkDescriber(title))
	case "slides":
		body = v1.SlidesMarkdown(page, href)
	default:
		body = core.BlockTreeToMarkdown(tree, title, href, core.WikilinkDescriber(title))
	}
	heading := "# " + title(page.ID) + "\n"
	if page.Kind == "database" && page.Database != nil {
		var props, views []string
		for _, p := range page.Database.Properties {
			typ := p.Type
			if len(p.Options) > 0 {
				typ += "：" + strings.Join(p.Options, "、")
			}
			props = append(props, "- "+p.Name+"（"+typ+"）")
		}
		for _, v := range page.Database.Views {
			views = append(views, "- "+v.Name+"（"+v.Kind+"）")
		}
		body = "## 属性\n\n" + cmp.Or(strings.Join(props, "\n"), "- （无）") + "\n\n## 视图\n\n" + cmp.Or(strings.Join(views, "\n"), "- （无）") + "\n\n" + body
	}
	if body != "" {
		heading += "\n" + body + "\n"
	}
	return heading
}
