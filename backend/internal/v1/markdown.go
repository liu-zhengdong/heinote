package v1

import (
	"fmt"
	"net/url"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/core"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

const fileAPIPrefix = "/api/v1/files/"

var (
	reStandaloneImageLine = regexp.MustCompile(`^!\[([^\]\n]*)\]\(([^\s)]+)(?:\s+"[^"]*")?\)\s*$`)
	reStandaloneFileLine  = regexp.MustCompile(`^\[([^\]\n]+)\]\(([^\s)]+)\)(?:\s+(.*))?$`)
	reInvisibleWS         = regexp.MustCompile(`[\s\x{200B}-\x{200D}\x{2060}\x{FEFF}]+`)
	reUnsafeFileName      = regexp.MustCompile(`[<>:"/\\|?*\x00-\x1F]+`)
)

// ResolveAgentFileHrefQ resolves `/api/v1/files/<scope>?path=...` or `files/...` references
// against `files` in scope. Returns (nil, nil) for external URLs.
func (s *Service) ResolveAgentFileHrefQ(q store.Querier, actor store.Actor, scope, rawHref, altName string) (*core.StoredFile, error) {
	var filePath string
	switch {
	case strings.HasPrefix(rawHref, fileAPIPrefix):
		parsed, err := url.Parse(rawHref)
		if err != nil {
			return nil, badReq("附件路径无效。")
		}
		rawScope := strings.TrimPrefix(parsed.Path, fileAPIPrefix)
		if rawScope == "" || strings.Contains(rawScope, "/") {
			return nil, badReq("附件路径无效。")
		}
		urlScope, err := url.PathUnescape(rawScope)
		if err != nil {
			return nil, badReq("附件路径无效。")
		}
		resolvedScope, err := s.deps.Store.ScopeQ(q, actor, urlScope, false)
		if err != nil {
			return nil, err
		}
		if resolvedScope != scope {
			return nil, badReq("附件必须属于目标空间。")
		}
		filePath = parsed.Query().Get("path")
	case strings.HasPrefix(rawHref, "files/"):
		if unesc, err := url.PathUnescape(rawHref); err == nil {
			filePath = unesc
		} else {
			filePath = rawHref
		}
	default:
		return nil, nil
	}

	if filePath == "" || !core.ValidStoredFilePath(filePath) {
		return nil, badReq("附件路径无效。")
	}
	var dbType string
	var dbSize int64
	if err := q.QueryRow("SELECT type, size FROM files WHERE scope=? AND path=?", scope, filePath).Scan(&dbType, &dbSize); err != nil {
		return nil, badReq("附件不存在，或附件元数据不匹配。")
	}
	name := strings.TrimSpace(altName)
	if name == "" {
		parts := strings.Split(filePath, "/")
		name = parts[len(parts)-1]
	}
	if name == "" {
		name = "file"
	}
	if runes := []rune(name); len(runes) > 255 {
		name = string(runes[:255])
	}
	sf := &core.StoredFile{
		Path:  filePath,
		Owner: actor.User.ID,
		Name:  name,
		Size:  int(dbSize),
		Type:  dbType,
	}
	if !strings.HasPrefix(scope, "user:") {
		sf.Space = scope
	}
	return sf, nil
}

// AgentMarkdownToBlockTreeQ parses Agent Markdown into a BlockTree while resolving
// uploaded attachment references into inline image/file mentions or file blocks.
func (s *Service) AgentMarkdownToBlockTreeQ(q store.Querier, actor store.Actor, scope, markdown string) (core.BlockTree, error) {
	var firstErr error
	setErr := func(err error) {
		if firstErr == nil && err != nil {
			firstErr = err
		}
	}

	inlineParser := func(text string) core.InlineContent {
		return core.MarkdownInlineToContent(text, &core.MarkdownInlineOptions{
			ResolveImage: func(alt, href, _ string) core.InlineContent {
				sf, err := s.ResolveAgentFileHrefQ(q, actor, scope, href, alt)
				if err != nil {
					setErr(err)
					return nil
				}
				if sf == nil {
					return nil
				}
				if !core.IsImageType(sf.Type) {
					setErr(badReq("行内图片语法仅支持图片附件；非图片附件请独占一行或使用 [名称](链接)。"))
					return nil
				}
				return core.InlineContent{{Text: core.MentionChar, Mention: &core.Mention{Kind: "image", File: sf}}}
			},
			ResolveLink: func(label, href, _ string) core.InlineContent {
				sf, err := s.ResolveAgentFileHrefQ(q, actor, scope, href, label)
				if err != nil {
					setErr(err)
					return nil
				}
				if sf == nil {
					return nil
				}
				return core.InlineContent{{Text: core.MentionChar, Mention: &core.Mention{Kind: "file", File: sf}}}
			},
		})
	}

	resolveFileLine := func(line string) (*core.StoredFile, string, bool) {
		if m := reStandaloneImageLine.FindStringSubmatch(line); m != nil {
			sf, err := s.ResolveAgentFileHrefQ(q, actor, scope, m[2], m[1])
			if err != nil {
				setErr(err)
				return nil, "", false
			}
			if sf != nil && !core.IsImageType(sf.Type) {
				return sf, "", true
			}
			return nil, "", false
		}
		if m := reStandaloneFileLine.FindStringSubmatch(line); m != nil {
			sf, err := s.ResolveAgentFileHrefQ(q, actor, scope, m[2], m[1])
			if err != nil {
				setErr(err)
				return nil, "", false
			}
			if sf != nil {
				return sf, strings.TrimSpace(m[3]), true
			}
		}
		return nil, "", false
	}

	tree := core.MarkdownToBlockTree(markdown, httpx.NewUUID, inlineParser, resolveFileLine)
	if firstErr != nil {
		return core.BlockTree{}, firstErr
	}
	return tree, nil
}

// ExportPageMarkdown mirrors server/agent-pages.ts exportPageMarkdown.
func (s *Service) ExportPageMarkdown(actor store.Actor, pageID string) (map[string]any, error) {
	var out map[string]any
	err := s.deps.Store.WithLock(func() error {
		q := s.deps.Store.DB
		found, err := s.LoadPageQ(q, actor, pageID, false)
		if err != nil {
			return err
		}
		page := found.Page
		if page.Kind != "document" && page.Kind != "canvas" && page.Kind != "typst" && page.Kind != "slides" {
			return badReq("只有文档、画布、Typst 或演示文稿页面支持导出文本。")
		}
		rev, err := s.PageRevisionQ(q, found.Scope, pageID)
		if err != nil {
			return err
		}
		if page.Kind == "typst" {
			out = map[string]any{
				"id":       page.ID,
				"title":    page.Title,
				"revision": rev,
				"scope":    found.Scope,
				"markdown": typstPageToMarkdown(page),
			}
			return nil
		}
		titles := map[string]string{page.ID: page.Title}
		resolveTitle := func(ref string) {
			if ref == "" {
				return
			}
			if _, ok := titles[ref]; ok {
				return
			}
			rec, _ := s.PageRecordQ(q, actor, ref)
			if rec != nil {
				titles[ref] = core.InlinePlainText(core.ContentOfRuns(rec["title_content"]))
			} else {
				titles[ref] = ""
			}
		}
		if page.BlockTree != nil {
			for _, blk := range page.BlockTree.ByID {
				for _, run := range blk.Content {
					if run.Mention != nil && run.Mention.Kind == "page" {
						resolveTitle(run.Mention.PageID)
					}
				}
				if blk.Excerpt != nil && blk.Excerpt.PageID != "" {
					resolveTitle(blk.Excerpt.PageID)
				}
				if blk.Edge != nil {
					if strings.HasPrefix(blk.Edge.From, "proj:") {
						resolveTitle(strings.TrimPrefix(blk.Edge.From, "proj:"))
					}
					if strings.HasPrefix(blk.Edge.To, "proj:") {
						resolveTitle(strings.TrimPrefix(blk.Edge.To, "proj:"))
					}
				}
			}
		}
		titleOf := func(id string) string { return titles[id] }
		fileScope := externalScope(found.Scope)
		href := func(f *core.StoredFile) string {
			return "/api/v1/files/" + fileScope + "?path=" + url.QueryEscape(f.Path)
		}
		var md string
		tree := core.BlockTree{ByID: map[string]*core.Block{}}
		if page.BlockTree != nil {
			tree = *page.BlockTree
		}
		switch page.Kind {
		case "canvas":
			md = core.CanvasTreeToMarkdown(tree, titleOf, href, core.ReadableDescriber(titleOf))
		case "slides":
			md = slidesPageToMarkdown(page, href)
		default:
			md = core.BlockTreeToMarkdown(tree, titleOf, href, core.ReadableDescriber(titleOf))
		}
		out = map[string]any{
			"id":       page.ID,
			"title":    page.Title,
			"revision": rev,
			"scope":    found.Scope,
			"markdown": md,
		}
		return nil
	})
	return out, err
}

const defaultTypstMainFile = "main.typ"
const defaultTypstStarter = `#set page(paper: "a4", margin: 2cm, numbering: "1 / 1")
#set heading(numbering: "1.1")

#align(left)[
  #text(size: 20pt, weight: "bold")[未命名 Typst 文档]
  #v(2pt)
  #text(size: 9.5pt, fill: luma(110))[实时增量编译 · 支持数学公式、表格、附件与官方包]
]

#line(length: 100%, stroke: 0.6pt + luma(220))
#v(6pt)

= 概述

直接在这里编写 Typst 正文，右侧会在毫秒内实时更新矢量排版；点击底部 *导出 PDF* 即可下载清晰可缩放的真矢量 PDF。
`

func typstSourceBlocks(tree *core.BlockTree) []*core.Block {
	if tree == nil {
		return nil
	}
	raw := make([]*core.Block, 0)
	for _, b := range core.OrderedBlocks(*tree, nil) {
		if b.Kind == "code" {
			raw = append(raw, b)
		}
	}
	for i, b := range raw {
		if strings.EqualFold(strings.TrimSpace(b.Name), defaultTypstMainFile) && i > 0 {
			main := b
			copy(raw[1:i+1], raw[0:i])
			raw[0] = main
			break
		}
	}
	return raw
}

func typstSourceName(b *core.Block, idx int) string {
	name := strings.TrimSpace(b.Name)
	if name != "" {
		if !strings.HasSuffix(strings.ToLower(name), ".typ") {
			return name + ".typ"
		}
		return name
	}
	if idx == 0 {
		return defaultTypstMainFile
	}
	return fmt.Sprintf("module-%d.typ", idx)
}

func typstPageToMarkdown(page *core.NotePage) string {
	sources := typstSourceBlocks(page.BlockTree)
	if len(sources) == 0 {
		return ""
	}
	var parts []string
	for i, blk := range sources {
		code := core.InlinePlainText(blk.Content)
		if len(sources) > 1 {
			parts = append(parts, fmt.Sprintf("### %s\n\n```typst\n%s\n```", typstSourceName(blk, i), code))
		} else {
			parts = append(parts, fmt.Sprintf("```typst\n%s\n```", code))
		}
	}
	return strings.Join(parts, "\n\n")
}

var sourceFileMimes = map[string]string{
	".json": "application/json;charset=utf-8", ".jsonc": "application/json;charset=utf-8",
	".xml": "application/xml;charset=utf-8", ".svg": "image/svg+xml;charset=utf-8",
	".csv": "text/csv;charset=utf-8", ".tsv": "text/tab-separated-values;charset=utf-8",
	".yaml": "application/yaml;charset=utf-8", ".yml": "application/yaml;charset=utf-8",
	".css": "text/css;charset=utf-8", ".js": "text/javascript;charset=utf-8",
	".mjs": "text/javascript;charset=utf-8", ".cjs": "text/javascript;charset=utf-8",
	".sql": "application/sql;charset=utf-8",
}

var legacyCodeExts = map[string]bool{
	".ts": true, ".tsx": true, ".js": true, ".jsx": true, ".mjs": true, ".cjs": true,
	".go": true, ".rs": true, ".py": true, ".java": true, ".c": true, ".h": true, ".cpp": true,
	".sh": true, ".bash": true, ".zsh": true, ".sql": true, ".json": true, ".yaml": true, ".yml": true,
	".toml": true, ".ini": true, ".xml": true, ".html": true, ".css": true, ".scss": true, ".svg": true,
	".csv": true, ".tsv": true, ".rb": true, ".php": true, ".swift": true, ".kt": true, ".dart": true,
	".lua": true, ".r": true, ".dockerfile": true, ".env": true, ".graphql": true, ".proto": true,
}

var legacyTextExts = map[string]bool{
	".txt": true, ".text": true, ".rst": true, ".adoc": true, ".asciidoc": true,
}

func safeExportName(raw string) string {
	s := strings.TrimSpace(reUnsafeFileName.ReplaceAllString(raw, "_"))
	s = strings.Trim(s, ". ")
	if s == "" {
		return "untitled"
	}
	if r := []rune(s); len(r) > 120 {
		return string(r[:120])
	}
	return s
}

type sourceFileSpec struct {
	fileName string
	ext      string
	mimeType string
	mode     string
}

// SourceForExport returns the exported filename and raw source text for source/typst pages.
func SourceForExport(page *core.NotePage, titles map[string]string) (string, string) {
	spec := resolveSourceFileExport(page)
	if spec == nil {
		return "", ""
	}
	return spec.fileName, extractSourceFileContent(page, spec.mode, titles)
}

func resolveSourceFileExport(page *core.NotePage) *sourceFileSpec {
	title := strings.TrimSpace(core.PageName(page, nil))
	if page.Kind == "typst" {
		base := title
		if base == "" || base == "Untitled" || base == "未命名笔记" {
			base = defaultTypstMainFile
		}
		if !strings.HasSuffix(strings.ToLower(base), ".typ") {
			base += ".typ"
		}
		return &sourceFileSpec{
			fileName: safeExportName(base),
			ext:      ".typ",
			mimeType: "text/plain;charset=utf-8",
			mode:     "typst",
		}
	}
	if page.Kind != "document" {
		return nil
	}
	if page.SourceFile != nil && page.SourceFile.Name != "" {
		safeMeta := safeExportName(page.SourceFile.Name)
		origExt := strings.ToLower(filepath.Ext(safeMeta))
		fn := safeMeta
		if title != "" && title != "Untitled" && title != "未命名笔记" {
			st := safeExportName(title)
			if origExt == "" || strings.HasSuffix(strings.ToLower(st), origExt) {
				fn = st
			} else if page.SourceFile.Kind == "code" && legacyCodeExts[strings.ToLower(filepath.Ext(st))] {
				fn = st
			} else {
				fn = st + origExt
			}
		}
		ext := strings.ToLower(filepath.Ext(fn))
		mime := sourceFileMimes[ext]
		if mime == "" {
			mime = "text/plain;charset=utf-8"
		}
		return &sourceFileSpec{fileName: fn, ext: ext, mimeType: mime, mode: page.SourceFile.Kind}
	}
	if page.BlockTree == nil || title == "" || title == "Untitled" || title == "未命名笔记" {
		return nil
	}
	ext := strings.ToLower(filepath.Ext(title))
	hasCode := false
	for _, b := range page.BlockTree.ByID {
		if b.Kind == "code" {
			hasCode = true
			break
		}
	}
	mode := ""
	if hasCode && (legacyCodeExts[ext] || strings.EqualFold(title, "Makefile") || strings.EqualFold(title, "Dockerfile")) {
		mode = "code"
	} else if legacyTextExts[ext] {
		mode = "text"
	}
	if mode == "" {
		return nil
	}
	mime := sourceFileMimes[ext]
	if mime == "" {
		mime = "text/plain;charset=utf-8"
	}
	return &sourceFileSpec{fileName: safeExportName(title), ext: ext, mimeType: mime, mode: mode}
}

// ExportPageRaw mirrors server/agent-pages.ts exportPageRaw.
func (s *Service) ExportPageRaw(actor store.Actor, pageID string) (map[string]any, error) {
	var out map[string]any
	err := s.deps.Store.WithLock(func() error {
		q := s.deps.Store.DB
		found, err := s.LoadPageQ(q, actor, pageID, false)
		if err != nil {
			return err
		}
		page := found.Page
		spec := resolveSourceFileExport(page)
		if spec == nil {
			return httpx.Fail(400, "该页面不支持原文件导出（仅适用于导入的源码/配置/纯文本文件及 Typst 页面）。", "not_source_file")
		}
		rev, err := s.PageRevisionQ(q, found.Scope, pageID)
		if err != nil {
			return err
		}
		titles := map[string]string{page.ID: page.Title}
		if page.BlockTree != nil {
			for _, b := range page.BlockTree.ByID {
				for _, run := range b.Content {
					if run.Mention != nil && run.Mention.Kind == "page" {
						if _, ok := titles[run.Mention.PageID]; !ok {
							rec, _ := s.PageRecordQ(q, actor, run.Mention.PageID)
							if rec != nil {
								titles[run.Mention.PageID] = core.InlinePlainText(core.ContentOfRuns(rec["title_content"]))
							}
						}
					}
				}
			}
		}
		content := extractSourceFileContent(page, spec.mode, titles)
		out = map[string]any{
			"id":       page.ID,
			"title":    page.Title,
			"revision": rev,
			"scope":    found.Scope,
			"fileName": spec.fileName,
			"ext":      spec.ext,
			"mimeType": spec.mimeType,
			"mode":     spec.mode,
			"content":  content,
		}
		return nil
	})
	return out, err
}

func extractSourceFileContent(page *core.NotePage, mode string, titles map[string]string) string {
	if page.BlockTree == nil {
		return ""
	}
	if page.Kind == "typst" {
		sources := typstSourceBlocks(page.BlockTree)
		if len(sources) == 1 {
			return core.InlinePlainText(sources[0].Content)
		}
		if len(sources) > 1 {
			var parts []string
			for i, b := range sources {
				parts = append(parts, fmt.Sprintf("// %s\n%s", typstSourceName(b, i), core.InlinePlainText(b.Content)))
			}
			return strings.Join(parts, "\n\n")
		}
	}
	runsText := func(runs core.InlineContent) string {
		var sb strings.Builder
		for _, r := range runs {
			if r.Mention != nil {
				switch r.Mention.Kind {
				case "page":
					sb.WriteString(titles[r.Mention.PageID])
				case "date":
					sb.WriteString(r.Mention.Date)
				case "equation":
					sb.WriteString(r.Mention.Expression)
				default:
					if r.Mention.File != nil {
						sb.WriteString(r.Mention.File.Name)
					}
				}
				continue
			}
			sb.WriteString(r.Text)
		}
		return sb.String()
	}
	blockText := func(b *core.Block) string {
		switch b.Kind {
		case "code":
			return core.InlinePlainText(b.Content)
		case "table":
			if b.Table == nil {
				return ""
			}
			grid := core.TableGridOf(b.Table)
			lines := make([]string, len(grid.Rows))
			for i, row := range grid.Rows {
				cols := make([]string, len(grid.Columns))
				for j, col := range grid.Columns {
					cols[j] = runsText(row.Cells[col.ID])
				}
				lines[i] = strings.Join(cols, "\t")
			}
			return strings.Join(lines, "\n")
		case "file":
			if cap := strings.TrimSpace(runsText(b.Content)); cap != "" {
				return cap
			}
			if b.File != nil {
				return b.File.Name
			}
			return ""
		case "divider":
			return "---"
		default:
			return runsText(b.Content)
		}
	}
	isEmptyPlaceholder := func(b *core.Block) bool {
		if b.Kind != "text" || b.File != nil || b.Table != nil || b.Embed != nil {
			return false
		}
		for _, r := range b.Content {
			if r.Mention != nil || reInvisibleWS.ReplaceAllString(r.Text, "") != "" {
				return false
			}
		}
		return true
	}
	blocks := core.BlocksInOrder(*page.BlockTree, nil)
	var out []string
	for _, b := range blocks {
		if mode == "code" && b.Kind != "code" && isEmptyPlaceholder(b) {
			continue
		}
		out = append(out, blockText(b))
	}
	return strings.Join(out, "\n")
}
