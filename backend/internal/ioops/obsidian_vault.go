package ioops

import (
	"errors"
	"fmt"
	"net/url"
	"path"
	"regexp"
	"slices"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/core"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

// Reserve every note ID before parsing content. Both formats allow forward
// references, cycles and references to pages that also hold child pages.
type noteVault struct {
	*builder
	root    string
	ids     map[string]string
	files   map[string]entry
	stored  map[string]*core.StoredFile
	maxFile int64
	err     error // inline callbacks cannot return errors
}

func noteDir(p string) string {
	if i := strings.LastIndexByte(p, '/'); i >= 0 {
		return p[:i]
	}
	return ""
}

func noteName(p string) string {
	name := path.Base(p)
	return strings.TrimSuffix(name, path.Ext(name))
}

func noteDecode(p string) string {
	if decoded, err := url.PathUnescape(p); err == nil {
		return decoded
	}
	return p
}

func newVault(b *builder, entries []entry, title string) (*noteVault, error) {
	v := &noteVault{builder: b, root: b.job.ParentID, ids: map[string]string{}, files: map[string]entry{}, stored: map[string]*core.StoredFile{}, maxFile: store.CurrentFileUploadLimits().MaxFileBytes}
	for _, e := range entries {
		v.files[e.Path] = e
		if strings.EqualFold(path.Ext(e.Path), ".md") {
			v.ids[e.Path] = newID("page")
		}
	}
	if len(v.ids) == 0 {
		return nil, errors.New("没有找到 Markdown 笔记。")
	}
	if v.root == "" {
		v.root = v.addPage("", title, "").ID
	}
	b.report["rootPageId"] = v.root
	b.report["title"] = title
	b.report["links"] = 0
	return v, nil
}

func (v *noteVault) addPage(id, title, parent string) *pageBuild {
	if id == "" {
		id = newID("page")
	}
	page := &pageBuild{ID: id, Title: title, ParentID: parent, Fields: row{}}
	if v.sharedTop && (parent == "" || parent == v.root) {
		page.Fields["share_space_id"] = v.job.TargetScope
	}
	v.pages = append(v.pages, page)
	return page
}

func (v *noteVault) finish() error {
	top := []string{}
	for _, p := range v.pages {
		if p.ParentID == v.job.ParentID {
			top = append(top, p.ID)
		}
	}
	v.report["topLevelPageIds"] = top
	return v.err
}

func (v *noteVault) file(p string) *core.StoredFile {
	if f, ok := v.stored[p]; ok {
		return f
	}
	e, ok := v.files[p]
	if !ok || v.err != nil {
		return nil
	}
	if e.Size > v.maxFile {
		v.warn(fmt.Sprintf("附件 %s 超过 %s 上限，已跳过。", p, core.FormatFileSize(int(v.maxFile))))
		v.stored[p] = nil
		return nil
	}
	body, err := e.open()
	if err != nil {
		v.err = err
		return nil
	}
	defer body.Close()
	f, err := v.attachmentFrom(e.Path, path.Base(e.Path), "", body)
	if err != nil {
		v.err = err
		return nil
	}
	v.stored[p] = core.NormalizeStoredFile(f)
	if v.stored[p] == nil {
		v.err = fmt.Errorf("附件 %s 的引用无效。", p)
	}
	return v.stored[p]
}

func (v *noteVault) warn(message string) {
	warnings, _ := v.report["warnings"].([]string)
	v.report["warnings"] = append(warnings, message)
}

func (v *noteVault) missing(target string) {
	unresolved, _ := v.report["unresolved"].([]string)
	if len(unresolved) < 50 {
		v.report["unresolved"] = append(unresolved, target)
	}
}

func (v *noteVault) readNote(p string, done int) (string, error) {
	if err := v.progress(done, len(v.ids), "导入 "+p+"…"); err != nil {
		return "", err
	}
	e := v.files[p]
	buf, err := e.read()
	if err != nil {
		return "", err
	}
	return strings.ReplaceAll(strings.ReplaceAll(string(buf), "\r\n", "\n"), "\r", "\n"), nil
}

func noteMention(m core.Mention) core.InlineRun {
	return core.InlineRun{Text: core.MentionChar, Mention: &m}
}

func noteLink(id string) core.InlineRun {
	return noteMention(core.Mention{Kind: "page", PageID: id})
}

// Parse only the foreign markup. Delegate ordinary text, emphasis, links,
// list nesting, tables and code to the shared Markdown engine.
func noteInline(text string, re *regexp.Regexp, expand func([]string) core.InlineContent) core.InlineContent {
	var runs core.InlineContent
	for {
		match := re.FindStringSubmatchIndex(text)
		if match == nil {
			break
		}
		if match[0] > 0 {
			runs = append(runs, core.MarkdownInlineToContent(text[:match[0]], nil)...)
		}
		groups := make([]string, len(match)/2)
		for i := range groups {
			if start := match[2*i]; start >= 0 {
				groups[i] = text[start:match[2*i+1]]
			}
		}
		runs = append(runs, expand(groups)...)
		text = text[match[1]:]
	}
	if len(runs) == 0 {
		return core.MarkdownInlineToContent(text, nil)
	}
	if text != "" {
		runs = append(runs, core.MarkdownInlineToContent(text, nil)...)
	}
	return core.NormalizeInlineContent(runs)
}

func noteBlocks(body string, inline func(string) core.InlineContent) []*core.Block {
	var ids []string
	t := core.MarkdownToBlockTree(body, func() string {
		id := newID("block")
		ids = append(ids, id)
		return id
	}, inline, nil)
	blocks := make([]*core.Block, 0, len(t.ByID))
	for _, id := range ids {
		if block := t.ByID[id]; block != nil {
			blocks = append(blocks, block)
		}
	}
	slices.SortStableFunc(blocks, func(a, b *core.Block) int { return int(a.Order - b.Order) })
	return blocks
}
