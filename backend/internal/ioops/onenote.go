package ioops

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/core"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

type oneNotebook struct {
	*builder
	host                                   *oneHost
	dir, root, title, mode                 string
	total, seq, skipped, canvas, documents int
	single                                 bool
	warnings                               []string
	links                                  oneLinks
	pending                                []onePending
}

type onePending struct {
	page   *pageBuild
	blocks []*core.Block
}

func (n *oneNotebook) add(title, parent string) *pageBuild {
	p := &pageBuild{ID: newID("page"), Title: title, ParentID: parent, Kind: "document", Fields: row{}}
	if n.sharedTop && (parent == "" || parent == n.root) {
		p.Fields["share_space_id"] = n.job.TargetScope
	}
	n.pages = append(n.pages, p)
	return p
}

func (n *oneNotebook) mount(title string) {
	n.root, n.title = n.job.ParentID, title
	if n.root == "" {
		n.root = n.add(title, "").ID
	} else {
		n.job.Title = title
	}
}

func (n *oneNotebook) convert(section *oneSection, parent string, files map[uint32]*core.StoredFile) error {
	type level struct {
		id    string
		depth int
	}
	var stack []level
	n.warnings = append(n.warnings, section.Warnings...)
	for _, p := range section.Pages {
		if err := n.ctx.Err(); err != nil {
			return err
		}
		for len(stack) > 0 && stack[len(stack)-1].depth >= p.Level {
			stack = stack[:len(stack)-1]
		}
		id := parent
		if len(stack) > 0 {
			id = stack[len(stack)-1].id
		}
		title := p.Title
		if title == "" {
			title = "无标题页面"
		}
		page := n.add(title, id)
		stack = append(stack, level{page.ID, p.Level})
		n.links.register(section.Name, p, page.ID)
		acc := oneBlocks{files: files}
		if acc.convert(&p, n.mode, &n.warnings) {
			n.canvas++
			page.Kind = "canvas"
			page.Fields["canvas"] = row{"background": "dot"}
		} else {
			n.documents++
		}
		n.pending = append(n.pending, onePending{page, acc.blocks})
	}
	return nil
}

func (n *oneNotebook) section(f oneFile, parent string) error {
	n.seq++
	phase := fmt.Sprintf("解析分区 %s（%d/%d）…", f.name, n.seq, n.total)
	if err := n.progress(n.seq-1, n.total, phase); err != nil {
		return err
	}
	out := &oneOutput{dir: n.dir, limit: store.CurrentFileUploadLimits().MaxFileBytes}
	defer func() {
		for _, blob := range out.files {
			os.Remove(blob.path)
		}
	}()
	r, err := n.host.run(n.ctx, f.path, "parse_section", f.name, out)
	if err != nil {
		return err
	}
	if err = n.progress(n.seq, n.total, phase); err != nil {
		return err
	}
	n.warnings = append(n.warnings, r.Warnings...)
	label := strings.TrimSuffix(f.name, filepath.Ext(f.name))
	if !r.OK || r.Section == nil {
		if n.single {
			if r.Encrypted {
				return fmt.Errorf("分区「%s」已加密，暂不支持导入受密码保护的 OneNote 分区。", f.name)
			}
			return fmt.Errorf("解析 OneNote 分区失败：%s", r.Error)
		}
		n.skipped++
		msg := fmt.Sprintf("分区「%s」解析失败（%s），已跳过。", label, r.Error)
		if r.Encrypted {
			msg = fmt.Sprintf("分区「%s」已加密，暂不支持导入密码保护分区，已跳过。", label)
		}
		n.warnings = append(n.warnings, msg)
		return nil
	}
	files := map[uint32]*core.StoredFile{}
	for _, blob := range out.files {
		stored, err := blob.store(n.builder, n.seq, out.limit)
		if err != nil {
			return err
		}
		files[blob.id] = stored
	}
	title := r.Section.Name
	if n.single {
		if title == "" {
			title = defaultTitle["onenote"]
		}
		if n.job.Title != "" && n.job.Title != defaultTitle["onenote"] {
			title = n.job.Title
		} else if n.job.ParentID == "" {
			title = "OneNote 导入 — " + title
		}
		n.mount(title)
		parent = n.root
	} else {
		if title == "" {
			title = label
		}
		parent = n.add(title, parent).ID
	}
	return n.convert(r.Section, parent, files)
}

func (n *oneNotebook) archive(src, kind string) error {
	var files []oneFile
	if kind == "onepkg" {
		cab := &oneOutput{dir: n.dir, limit: 512 << 20}
		r, err := n.host.run(n.ctx, src, "extract_onepkg", "", cab)
		if err != nil {
			return err
		}
		if !r.OK {
			return fmt.Errorf("解压 .onepkg 失败：%s", r.Error)
		}
		files = cab.files
	} else {
		var err error
		files, err = oneUnpackZip(n.ctx, src, n.dir)
		if err != nil {
			return err
		}
	}
	root, total, err := oneDirectory(files)
	if err != nil {
		return err
	}
	n.total = total
	title := n.job.Title
	if title == defaultTitle["onenote"] {
		title = ""
	}
	switch ext := filepath.Ext(title); strings.ToLower(ext) {
	case ".onepkg", ".one", ".zip":
		title = strings.TrimSpace(strings.TrimSuffix(title, ext))
	}
	if title == "" {
		title = root.name
	}
	if title == "" {
		title = "OneNote 笔记本"
	}
	if n.job.ParentID == "" {
		title = "OneNote 导入 — " + title
	}
	n.mount(title)
	if err = n.walk(root, n.root); err != nil {
		return err
	}
	if n.skipped == n.total {
		return errors.New(n.warnings[0])
	}
	return nil
}

func (b *builder) oneNote(src string) error {
	kind, err := oneContainer(src)
	if err != nil {
		return err
	}
	dir, err := os.MkdirTemp(filepath.Dir(b.job.Path), "onenote-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(dir)
	host, err := newOneHost(b.ctx)
	if err != nil {
		return err
	}
	defer host.runtime.Close(b.ctx)
	mode, _ := b.job.Options["mode"].(string)
	n := &oneNotebook{builder: b, host: host, dir: dir, mode: mode, single: kind == "one", warnings: []string{}, links: oneLinks{unresolved: []string{}}}
	if n.single {
		n.total = 1
		hint := b.job.Title
		if hint == "" {
			hint = "Section.one"
		}
		err = n.section(oneFile{path: src, name: filepath.Base(hint)}, "")
	} else {
		err = n.archive(src, kind)
	}
	if err != nil {
		return err
	}
	// Defer links until all sections are indexed, including forward references.
	for i, p := range n.pending {
		if err := b.ctx.Err(); err != nil {
			return err
		}
		for _, blk := range p.blocks {
			p.page.Blocks = append(p.page.Blocks, n.links.resolve(blk))
		}
		n.pending[i].blocks = nil
	}
	top := []string{}
	for _, p := range b.pages {
		if p.ParentID == b.job.ParentID {
			top = append(top, p.ID)
		}
	}
	b.setReportFields(row{
		"rootPageId":      n.root,
		"title":           n.title,
		"topLevelPageIds": top,
		"links":           n.links.resolved,
		"unresolved":      n.links.unresolved,
		"warnings":        n.warnings,
		"canvasPages":     n.canvas,
		"documentPages":   n.documents,
	})
	if n.skipped > 0 {
		b.setReport("skippedSections", n.skipped)
	}
	return nil
}
