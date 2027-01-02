package ioops

import (
	"bytes"
	"errors"
	"fmt"
	"path"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/liu-zhengdong/heinote/backend/internal/core"
	"github.com/liu-zhengdong/heinote/backend/internal/ot"
	"golang.org/x/text/encoding/simplifiedchinese"
	"golang.org/x/text/encoding/unicode"
)

func ignoredPath(name string) bool {
	for seg := range strings.SplitSeq(strings.ToLower(name), "/") {
		if strings.HasPrefix(seg, ".") {
			return true
		}
		switch seg {
		case "__macosx", "node_modules", "__pycache__", "thumbs.db", "desktop.ini", "$recycle.bin", "system volume information", "onenote_recyclebin":
			return true
		}
	}
	base := strings.ToLower(path.Base(name))
	return strings.HasPrefix(base, "~$") || strings.HasSuffix(base, "~") || strings.HasSuffix(base, ".tmp") || strings.HasSuffix(base, ".swp") || strings.HasSuffix(base, ".swo")
}

// Matches the language selection in src/core/folder-import.ts.
func fileLanguages(name string) string {
	switch name {
	case "sql":
		return "sql"
	case "php", "phtml":
		return "php"
	case "json", "jsonc", "json5", "jsonl":
		return "json"
	case "xml", "plist", "xaml", "xsl", "xsd", "rss", "atom", "vue", "svelte", "astro":
		return "xml"
	case "yaml", "yml":
		return "yaml"
	case "js", "mjs", "cjs", "jsx":
		return "javascript"
	case "ts", "mts", "cts", "tsx":
		return "typescript"
	case "py", "pyw", "pyi":
		return "python"
	case "go":
		return "go"
	case "rs":
		return "rust"
	case "java":
		return "java"
	case "kt", "kts":
		return "kotlin"
	case "c", "h":
		return "c"
	case "cpp", "cc", "cxx", "hpp", "hh", "hxx":
		return "cpp"
	case "cs":
		return "csharp"
	case "rb", "rake", "gemspec":
		return "ruby"
	case "swift":
		return "swift"
	case "sh", "bash", "zsh", "fish", "ksh", "bat", "cmd", "ps1":
		return "bash"
	case "css", "scss", "sass", "less":
		return "css"
	case "diff", "patch":
		return "diff"
	case "mmd", "mermaid":
		return "mermaid"
	case "puml", "plantuml":
		return "plantuml"
	case "csv", "tsv", "ini", "conf", "cfg", "cnf", "toml", "properties", "props", "env", "log", "lua", "pl", "pm", "r", "scala", "dart", "ex", "exs", "erl", "hs", "clj", "groovy", "gradle", "cmake", "mk", "tf", "hcl", "proto", "graphql", "gql", "nginx", "vim", "asm", "s":
		return "plain text"
	}
	return ""
}
func specialNames(name string) string {
	switch name {
	case "makefile", "dockerfile", "justfile":
		return "bash"
	case "procfile", "cmakelists":
		return "plain text"
	case "vagrantfile", "gemfile", "rakefile":
		return "ruby"
	}
	return ""
}

func folderKind(e entry) (string, string) {
	base := strings.ToLower(path.Base(e.Path))
	ext := path.Ext(base)
	switch ext {
	case ".md", ".markdown", ".mdown", ".mkd":
		return "markdown", ""
	case ".txt", ".text", ".rst", ".org", ".adoc", ".asciidoc":
		return "text", ""
	case ".html", ".htm", ".xhtml":
		return "html", ""
	case "":
		if lang := specialNames(base); lang != "" {
			return "code", lang
		}
		if e.Size <= 2<<20 {
			return "extensionless", ""
		}
	default:
		if lang := fileLanguages(ext[1:]); lang != "" {
			return "code", lang
		}
	}
	return "", ""
}
func folderText(data []byte) (string, bool) {
	var text string
	if bytes.HasPrefix(data, []byte{0xfe, 0xff}) || bytes.HasPrefix(data, []byte{0xff, 0xfe}) {
		decoded, err := unicode.UTF16(unicode.LittleEndian, unicode.ExpectBOM).NewDecoder().Bytes(data)
		if err != nil {
			return "", false
		}
		text = string(decoded)
	} else {
		sample := data[:min(65536, len(data))]
		noise := 0
		for _, ch := range sample {
			if ch == 0 {
				return "", false
			}
			if ch < 9 || ch > 13 && ch < 32 && ch != 27 || ch == 127 {
				noise++
			}
		}
		if noise*10 > len(sample) {
			return "", false
		}
		if bytes.HasPrefix(data, []byte{0xef, 0xbb, 0xbf}) || utf8.Valid(data) {
			text = strings.ToValidUTF8(string(data), "�")
		} else {
			text, _ = simplifiedchinese.GB18030.NewDecoder().String(string(data))
		}
	}
	return strings.ReplaceAll(strings.ReplaceAll(strings.TrimPrefix(text, "\ufeff"), "\r\n", "\n"), "\r", "\n"), true
}

// Preserve line endings inside blocks. Source export joins adjacent blocks
// with one newline, including empty lines and lines with Markdown syntax.
func literalBlocks(text, language string) []row {
	body := strings.TrimSuffix(text, "\n")
	span := max(1, (strings.Count(body, "\n")+2000)/2000)
	var blocks []row
	push := func(chunk string) {
		r := row{"id": blockID(), "order": (len(blocks) + 1) * core.BlockOrderStep, "kind": "text", "content": core.StoredRuns(core.InlineFromText(chunk, nil))}
		if language != "" {
			r["kind"] = "code"
			r["language"] = language
		}
		blocks = append(blocks, r)
	}
	lines, size, start, end := 0, 0, 0, 0
	for line := range strings.SplitSeq(body, "\n") {
		units := 0
		if language != "" {
			units = ot.UTF16Len(line) + 1
		}
		if lines > 0 && (language == "" && lines >= span || language != "" && size+units > 200000) {
			push(body[start : end-1])
			start = end
			size = 0
			lines = 0
		}
		lines++
		size += units
		end += len(line) + 1
	}
	push(body[start:])
	return blocks
}

func folderPage(e entry, text string) *pageBuild {
	kind, lang := folderKind(e)
	base := strings.TrimSpace(path.Base(e.Path))
	page := &pageBuild{ID: newID("page"), Title: strings.TrimSuffix(base, path.Ext(base)), Fields: row{}}
	switch kind {
	case "markdown":
		title, tree := core.PrepareMarkdownPage(base, text, blockID, nil, nil)
		page.Title, page.Blocks = title, treeRows(tree)
	case "html":
		page.Blocks = htmlBlocks(text)
	default:
		if kind == "code" {
			page.Title = base
		}
		if kind != "extensionless" {
			page.Fields["source_file"] = row{"kind": kind, "name": string([]rune(base)[:min(500, utf8.RuneCountInString(base))])}
		}
		page.Blocks = literalBlocks(text, lang)
	}
	return page
}

func (b *builder) folder(entries []entry) error {
	root := ""
	seen := false
	binary, large := 0, 0
	var candidates []entry
	for _, e := range entries {
		if ignoredPath(e.Path) {
			continue
		}
		first, _, hasDir := strings.Cut(e.Path, "/")
		if !seen {
			root = first
			seen = true
		}
		if !hasDir || first != root {
			root = ""
		}
		if kind, _ := folderKind(e); kind == "" {
			binary++
			continue
		}
		if e.Size > 10<<20 {
			large++
			continue
		}
		candidates = append(candidates, e)
	}
	if len(candidates) > 10000 {
		return errors.New("可导入文件数超过单次导入上限 10000，请拆分目录后分批导入。")
	}
	slices.SortStableFunc(candidates, func(a, c entry) int { return core.CompareNaturalText(a.Path, c.Path) })
	title, parent := b.job.Title, b.job.ParentID
	keep := parent != "" && b.job.Options["keepRootFolder"] == true && root != ""
	if root != "" && (parent == "" || keep || title == defaultTitle["folder"]) {
		title = root
	}
	add := func(p *pageBuild) {
		if b.sharedTop && (p.ParentID == "" || p.ParentID == parent) {
			p.Fields["share_space_id"] = b.job.TargetScope
		}
		b.pages = append(b.pages, p)
	}
	if parent == "" || keep {
		container := &pageBuild{ID: newID("page"), Title: title, ParentID: parent, Fields: row{}}
		add(container)
		parent = container.ID
	}
	dirs := map[string]string{}
	count := 0
	for i, e := range candidates {
		name := e.Path
		if root != "" {
			name = strings.TrimPrefix(name, root+"/")
		}
		if err := b.progress(i+1, len(candidates), "导入 "+name+"…"); err != nil {
			return err
		}
		buf, err := e.read()
		if err != nil {
			return err
		}
		text, ok := folderText(buf)
		if !ok {
			binary++
			continue
		}
		id := parent
		for at, ch := range name {
			if ch != '/' {
				continue
			}
			dir := name[:at]
			if dirs[dir] == "" {
				dirs[dir] = newID("page")
				add(&pageBuild{ID: dirs[dir], Title: path.Base(dir), ParentID: id, Fields: row{}})
			}
			id = dirs[dir]
		}
		page := folderPage(e, text)
		page.ParentID = id
		add(page)
		count++
	}
	if count == 0 {
		return fmt.Errorf("未找到可导入的文本或笔记文件（已跳过 %d 个非文本或超大文件）。", large+binary)
	}
	warnings, top := []string{}, []string{}
	if large > 0 {
		warnings = append(warnings, fmt.Sprintf("已跳过 %d 个超过 10 MB 的超大文本文件。", large))
	}
	if binary > 0 {
		warnings = append(warnings, fmt.Sprintf("已跳过 %d 个非文本或二进制文件，未导入为空页面。", binary))
	}
	if large+binary > 0 {
		b.setReport("skippedFiles", large+binary)
	}
	for _, page := range b.pages {
		if page.ParentID == b.job.ParentID {
			top = append(top, page.ID)
		}
	}
	b.job.Title = title
	b.setReportFields(row{
		"rootPageId":      parent,
		"title":           title,
		"topLevelPageIds": top,
		"warnings":        warnings,
	})
	return nil
}
