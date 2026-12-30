package site

import (
	"encoding/json"
	"fmt"
	"net/url"
	"regexp"
	"sort"
	"strconv"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/core"
)

// PublicShareMetaPayload mirrors server/public-meta.ts PublicShareMetaPayload.
type PublicShareMetaPayload struct {
	Title        string
	Description  string
	SiteName     string
	CanonicalURL string
	ImageURL     string
	TwitterCard  string // "summary" | "summary_large_image"
}

// PublicShareRenderData mirrors server/public-meta.ts PublicShareRenderData.
type PublicShareRenderData struct {
	Meta                 PublicShareMetaPayload
	ActivePageID         string
	RootPageID           string
	PreloadImageURL      string
	AlternateMarkdownURL string
	JSONLD               string
	SSRHTML              string
	Markdown             string
}

var (
	reWhitespace  = regexp.MustCompile(`\s+`)
	reTitleTag    = regexp.MustCompile(`(?is)<title>.*?</title>`)
	reDescMetaTag = regexp.MustCompile(`(?i)<meta\s+name="description"\s+content="[^"]*"\s*/?>`)
	reHeadClose   = regexp.MustCompile(`(?i)</head>`)
	reRootDiv     = regexp.MustCompile(`(?i)<div\s+id="root"\s*></div>`)
	reNoscriptTag = regexp.MustCompile(`(?is)\s*<noscript>.*?</noscript>`)
	reBodyClose   = regexp.MustCompile(`(?i)</body>`)
)

func escapeHTMLAttr(v string) string {
	r := strings.NewReplacer("&", "&amp;", `"`, "&quot;", "<", "&lt;", ">", "&gt;")
	return r.Replace(v)
}

func escapeHTMLText(v string) string {
	r := strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;")
	return r.Replace(v)
}

// EscapeJSONForHTMLScript safely escapes JSON for embedding inside a <script> tag.
func EscapeJSONForHTMLScript(v any) string {
	b, _ := json.Marshal(v)
	s := string(b)
	s = strings.ReplaceAll(s, "<", `\u003c`)
	s = strings.ReplaceAll(s, ">", `\u003e`)
	s = strings.ReplaceAll(s, "&", `\u0026`)
	s = strings.ReplaceAll(s, "\u2028", `\u2028`)
	s = strings.ReplaceAll(s, "\u2029", `\u2029`)
	return s
}

// PrefersMarkdownExplicitly returns true only when Accept explicitly prefers text/markdown >= text/html.
func PrefersMarkdownExplicitly(accept string) bool {
	htmlQ, mdQ := -1.0, -1.0
	for _, part := range strings.Split(accept, ",") {
		segs := strings.Split(part, ";")
		mediaType := strings.ToLower(strings.TrimSpace(segs[0]))
		if mediaType != "text/html" && mediaType != "application/xhtml+xml" && mediaType != "text/markdown" {
			continue
		}
		q, valid := 1.0, true
		for _, param := range segs[1:] {
			kv := strings.SplitN(param, "=", 2)
			if len(kv) != 2 || !strings.EqualFold(strings.TrimSpace(kv[0]), "q") {
				continue
			}
			rawQ := strings.TrimSpace(kv[1])
			if !reQValue.MatchString(rawQ) {
				valid = false
				break
			}
			v, err := strconv.ParseFloat(rawQ, 64)
			if err != nil {
				valid = false
				break
			}
			q = v
		}
		if !valid {
			continue
		}
		if mediaType == "text/markdown" {
			if q > mdQ {
				mdQ = q
			}
		} else if q > htmlQ {
			htmlQ = q
		}
	}
	return mdQ > 0 && mdQ >= htmlQ
}

func storedFileImagePath(f *core.StoredFile) string {
	if f == nil {
		return ""
	}
	cand := f.Preview
	if cand == "" {
		cand = f.Path
	}
	if cand == "" {
		return ""
	}
	if f.Type != "" && !strings.HasPrefix(f.Type, "image/") && f.Preview == "" {
		return ""
	}
	return cand
}

func pageLinkPath(basePath, pageID, rootID string) string {
	if pageID == "" || pageID == rootID {
		return basePath
	}
	return basePath + "?page=" + url.QueryEscape(pageID)
}

func filePublicURL(effectiveKey, path string) string {
	return "/api/public/" + url.PathEscape(effectiveKey) + "/files?path=" + url.QueryEscape(path)
}

func clipText(raw string, maxChars int) string {
	s := strings.TrimSpace(reWhitespace.ReplaceAllString(raw, " "))
	r := []rune(s)
	if len(r) <= maxChars {
		return s
	}
	return strings.TrimRight(string(r[:maxChars-1]), " ") + "…"
}

func orderedPageBlocks(p *core.NotePage) []*core.Block {
	if p == nil || p.BlockTree == nil {
		return nil
	}
	return core.BlocksInOrder(*p.BlockTree, nil)
}

func inlinePlainForMeta(content core.InlineContent, pagesByID map[string]*core.NotePage) string {
	var b strings.Builder
	for _, run := range content {
		if run.Mention != nil {
			switch run.Mention.Kind {
			case "page":
				if p := pagesByID[run.Mention.PageID]; p != nil && strings.TrimSpace(p.Title) != "" {
					b.WriteString(strings.TrimSpace(p.Title))
				}
			case "date":
				b.WriteString(run.Mention.Date)
			case "equation":
				b.WriteString(run.Mention.Expression)
			}
			continue
		}
		b.WriteString(strings.ReplaceAll(run.Text, core.MentionChar, ""))
	}
	return b.String()
}

func extractPageDescription(p *core.NotePage, pagesByID map[string]*core.NotePage, totalPages int) string {
	var parts []string
	chars := 0
	for _, blk := range orderedPageBlocks(p) {
		if blk.Kind == "divider" || blk.Kind == "file" || blk.Kind == "table" {
			continue
		}
		txt := strings.TrimSpace(reWhitespace.ReplaceAllString(inlinePlainForMeta(blk.Content, pagesByID), " "))
		if txt == "" {
			continue
		}
		parts = append(parts, txt)
		chars += len([]rune(txt)) + 1
		if chars >= 184 {
			break
		}
	}
	if len(parts) > 0 {
		return clipText(strings.Join(parts, " "), 160)
	}
	label := nonEmptyOr(strings.TrimSpace(p.Title), "未命名页面")
	switch p.Kind {
	case "database":
		return clipText(label+" · 多视图公开数据库", 160)
	case "app":
		return clipText(label+" · 交互式应用页面", 160)
	case "canvas":
		return clipText(label+" · 可视化画布", 160)
	case "typst":
		return clipText(label+" · Typst 排版文档", 160)
	case "slides":
		return clipText(label+" · 交互式演示文稿", 160)
	}
	if totalPages > 1 {
		return clipText(fmt.Sprintf("%s · 包含 %d 个公开页面", label, totalPages), 160)
	}
	return clipText(label+" · 公开页面", 160)
}

func firstImageInPage(p *core.NotePage) string {
	if p == nil {
		return ""
	}
	if cp := storedFileImagePath(p.CoverImage); cp != "" {
		return cp
	}
	for _, blk := range orderedPageBlocks(p) {
		if blk.Kind == "file" {
			if fp := storedFileImagePath(blk.File); fp != "" {
				return fp
			}
		}
		for _, run := range blk.Content {
			if run.Mention != nil && run.Mention.Kind == "image" {
				if ip := storedFileImagePath(run.Mention.File); ip != "" {
					return ip
				}
			}
		}
	}
	return ""
}

func safeHref(raw string) string {
	t := strings.TrimSpace(raw)
	if t == "" {
		return ""
	}
	if strings.HasPrefix(t, "/") || strings.HasPrefix(t, "#") {
		return t
	}
	u, err := url.Parse(t)
	if err == nil && (u.Scheme == "http" || u.Scheme == "https" || u.Scheme == "mailto") {
		return u.String()
	}
	return ""
}

func renderInlineHTML(content core.InlineContent, pagesByID map[string]*core.NotePage, basePath, rootID, effectiveKey string) string {
	var b strings.Builder
	for _, run := range content {
		if run.Mention != nil {
			switch run.Mention.Kind {
			case "page":
				if linked := pagesByID[run.Mention.PageID]; linked != nil {
					label := escapeHTMLText(nonEmptyOr(strings.TrimSpace(linked.Title), "未命名页面"))
					href := escapeHTMLAttr(pageLinkPath(basePath, linked.ID, rootID))
					b.WriteString(`<a href="` + href + `">` + label + `</a>`)
				} else {
					b.WriteString(`<span>未公开页面</span>`)
				}
			case "date":
				b.WriteString(`<time>` + escapeHTMLText(run.Mention.Date) + `</time>`)
			case "equation":
				b.WriteString(`<code>` + escapeHTMLText(run.Mention.Expression) + `</code>`)
			case "image":
				if ip := storedFileImagePath(run.Mention.File); ip != "" {
					alt := ""
					if run.Mention.File != nil {
						alt = run.Mention.File.Name
					}
					b.WriteString(`<img src="` + escapeHTMLAttr(filePublicURL(effectiveKey, ip)) + `" alt="` + escapeHTMLAttr(alt) + `" loading="lazy" decoding="async" />`)
				}
			}
			continue
		}
		raw := strings.ReplaceAll(run.Text, core.MentionChar, "")
		if raw == "" {
			continue
		}
		piece := escapeHTMLText(raw)
		if run.Marks != nil {
			if run.Marks.Code {
				piece = `<code>` + piece + `</code>`
			}
			if run.Marks.Bold {
				piece = `<strong>` + piece + `</strong>`
			}
			if run.Marks.Italic {
				piece = `<em>` + piece + `</em>`
			}
			if run.Marks.Strike {
				piece = `<del>` + piece + `</del>`
			}
			if href := safeHref(run.Marks.Link); href != "" {
				piece = `<a href="` + escapeHTMLAttr(href) + `" rel="noopener noreferrer">` + piece + `</a>`
			}
		}
		b.WriteString(piece)
	}
	return b.String()
}

func renderInlineMD(content core.InlineContent, pagesByID map[string]*core.NotePage, origin, basePath, rootID, effectiveKey string) string {
	var b strings.Builder
	for _, run := range content {
		if run.Mention != nil {
			switch run.Mention.Kind {
			case "page":
				if linked := pagesByID[run.Mention.PageID]; linked != nil {
					label := nonEmptyOr(strings.TrimSpace(linked.Title), "未命名页面")
					b.WriteString("[" + label + "](" + origin + pageLinkPath(basePath, linked.ID, rootID) + ")")
				}
			case "date":
				b.WriteString(run.Mention.Date)
			case "equation":
				b.WriteString("$" + run.Mention.Expression + "$")
			case "image":
				if ip := storedFileImagePath(run.Mention.File); ip != "" {
					alt := ""
					if run.Mention.File != nil {
						alt = run.Mention.File.Name
					}
					b.WriteString("![" + alt + "](" + origin + filePublicURL(effectiveKey, ip) + ")")
				}
			}
			continue
		}
		piece := strings.ReplaceAll(run.Text, core.MentionChar, "")
		if piece == "" {
			continue
		}
		if run.Marks != nil {
			if run.Marks.Code {
				piece = "`" + piece + "`"
			}
			if run.Marks.Bold {
				piece = "**" + piece + "**"
			}
			if run.Marks.Italic {
				piece = "*" + piece + "*"
			}
			if run.Marks.Strike {
				piece = "~~" + piece + "~~"
			}
			if href := safeHref(run.Marks.Link); href != "" {
				piece = "[" + piece + "](" + href + ")"
			}
		}
		b.WriteString(piece)
	}
	return b.String()
}

func buildNavChildren(pages []*core.NotePage) map[string][]*core.NotePage {
	ids := make(map[string]bool, len(pages))
	for _, p := range pages {
		ids[p.ID] = true
	}
	byParent := map[string][]*core.NotePage{}
	for _, p := range pages {
		if p.ParentID == nil || !ids[*p.ParentID] {
			continue
		}
		byParent[*p.ParentID] = append(byParent[*p.ParentID], p)
	}
	for _, list := range byParent {
		sort.SliceStable(list, func(i, j int) bool {
			oi, oj := 0.0, 0.0
			if list[i].SidebarOrder != nil {
				oi = *list[i].SidebarOrder
			}
			if list[j].SidebarOrder != nil {
				oj = *list[j].SidebarOrder
			}
			if oi != oj {
				return oi < oj
			}
			return list[i].Title < list[j].Title
		})
	}
	return byParent
}

func renderSSRHTML(root, active *core.NotePage, pages []*core.NotePage, pagesByID map[string]*core.NotePage, basePath, effectiveKey string) string {
	children := buildNavChildren(pages)
	var parts []string
	if cp := storedFileImagePath(active.CoverImage); cp != "" {
		parts = append(parts, `<figure class="public-reader-ssr__cover"><img src="`+escapeHTMLAttr(filePublicURL(effectiveKey, cp))+`" alt="`+escapeHTMLAttr(strings.TrimSpace(active.Title))+`" fetchpriority="high" decoding="async" /></figure>`)
	}
	parts = append(parts, `<h1>`+escapeHTMLText(nonEmptyOr(strings.TrimSpace(active.Title), "未命名页面"))+`</h1>`)

	openList := ""
	closeList := func() {
		if openList != "" {
			parts = append(parts, "</"+openList+">")
			openList = ""
		}
	}
	for _, blk := range orderedPageBlocks(active) {
		switch blk.Kind {
		case "bullet", "todo":
			if openList != "ul" {
				closeList()
				parts = append(parts, "<ul>")
				openList = "ul"
			}
			prefix := ""
			if blk.Kind == "todo" {
				if blk.Checked != nil && *blk.Checked {
					prefix = "[x] "
				} else {
					prefix = "[ ] "
				}
			}
			body := renderInlineHTML(blk.Content, pagesByID, basePath, root.ID, effectiveKey)
			if body != "" || prefix != "" {
				parts = append(parts, "<li>"+prefix+body+"</li>")
			}
		case "numbered":
			if openList != "ol" {
				closeList()
				parts = append(parts, "<ol>")
				openList = "ol"
			}
			if body := renderInlineHTML(blk.Content, pagesByID, basePath, root.ID, effectiveKey); body != "" {
				parts = append(parts, "<li>"+body+"</li>")
			}
		case "divider":
			closeList()
			parts = append(parts, "<hr />")
		case "code":
			closeList()
			parts = append(parts, "<pre><code>"+escapeHTMLText(inlinePlainForMeta(blk.Content, pagesByID))+"</code></pre>")
		case "file":
			closeList()
			if blk.File != nil {
				if ip := storedFileImagePath(blk.File); ip != "" {
					parts = append(parts, `<figure><img src="`+escapeHTMLAttr(filePublicURL(effectiveKey, ip))+`" alt="`+escapeHTMLAttr(blk.File.Name)+`" loading="lazy" decoding="async" /></figure>`)
				} else if blk.File.Path != "" {
					parts = append(parts, `<p><a href="`+escapeHTMLAttr(filePublicURL(effectiveKey, blk.File.Path))+`">`+escapeHTMLText(nonEmptyOr(blk.File.Name, blk.File.Path))+`</a></p>`)
				}
			}
		default:
			closeList()
			body := renderInlineHTML(blk.Content, pagesByID, basePath, root.ID, effectiveKey)
			if body == "" {
				continue
			}
			switch blk.Kind {
			case "heading1":
				parts = append(parts, "<h2>"+body+"</h2>")
			case "heading2":
				parts = append(parts, "<h3>"+body+"</h3>")
			case "heading3":
				parts = append(parts, "<h4>"+body+"</h4>")
			case "quote", "callout":
				parts = append(parts, "<blockquote>"+body+"</blockquote>")
			default:
				parts = append(parts, "<p>"+body+"</p>")
			}
		}
	}
	closeList()

	if active.Kind == "database" {
		if rows := children[active.ID]; len(rows) > 0 {
			var sb strings.Builder
			sb.WriteString(`<section aria-label="数据库条目"><ul>`)
			for _, row := range rows {
				sb.WriteString(`<li><a href="` + escapeHTMLAttr(pageLinkPath(basePath, row.ID, root.ID)) + `">` + escapeHTMLText(nonEmptyOr(strings.TrimSpace(row.Title), "未命名条目")) + `</a></li>`)
			}
			sb.WriteString(`</ul></section>`)
			parts = append(parts, sb.String())
		}
	}

	navHTML := ""
	if len(pages) > 1 {
		var renderNode func(*core.NotePage, int) string
		renderNode = func(node *core.NotePage, depth int) string {
			cur := ""
			if node.ID == active.ID {
				cur = ` aria-current="page"`
			}
			sub := ""
			if depth < 6 {
				if kids := children[node.ID]; len(kids) > 0 {
					var ks strings.Builder
					ks.WriteString("<ul>")
					for _, k := range kids {
						ks.WriteString(renderNode(k, depth+1))
					}
					ks.WriteString("</ul>")
					sub = ks.String()
				}
			}
			return `<li><a href="` + escapeHTMLAttr(pageLinkPath(basePath, node.ID, root.ID)) + `"` + cur + `>` + escapeHTMLText(nonEmptyOr(strings.TrimSpace(node.Title), "未命名页面")) + `</a>` + sub + `</li>`
		}
		navHTML = `<nav class="public-reader-ssr__nav" aria-label="页面目录"><ul>` + renderNode(root, 0) + `</ul></nav>`
	}
	return `<main class="public-reader-ssr">` + navHTML + `<article class="public-reader-ssr__article">` + strings.Join(parts, "") + `</article></main>`
}

func renderShareMarkdown(root, active *core.NotePage, pages []*core.NotePage, pagesByID map[string]*core.NotePage, origin, basePath, effectiveKey string) string {
	lines := []string{"# " + nonEmptyOr(strings.TrimSpace(active.Title), "未命名页面"), ""}
	for _, blk := range orderedPageBlocks(active) {
		switch blk.Kind {
		case "divider":
			lines = append(lines, "---", "")
		case "code":
			lang := ""
			if blk.Language != nil {
				lang = *blk.Language
			}
			lines = append(lines, "```"+lang, inlinePlainForMeta(blk.Content, pagesByID), "```", "")
		case "file":
			if blk.File != nil && blk.File.Path != "" {
				u := origin + filePublicURL(effectiveKey, blk.File.Path)
				if storedFileImagePath(blk.File) != "" {
					lines = append(lines, "!["+blk.File.Name+"]("+u+")", "")
				} else {
					lines = append(lines, "["+nonEmptyOr(blk.File.Name, blk.File.Path)+"]("+u+")", "")
				}
			}
		default:
			txt := strings.TrimSpace(renderInlineMD(blk.Content, pagesByID, origin, basePath, root.ID, effectiveKey))
			if txt == "" {
				continue
			}
			switch blk.Kind {
			case "heading1":
				lines = append(lines, "## "+txt, "")
			case "heading2":
				lines = append(lines, "### "+txt, "")
			case "heading3":
				lines = append(lines, "#### "+txt, "")
			case "quote", "callout":
				lines = append(lines, "> "+txt, "")
			case "bullet":
				lines = append(lines, "- "+txt)
			case "todo":
				mark := " "
				if blk.Checked != nil && *blk.Checked {
					mark = "x"
				}
				lines = append(lines, "- ["+mark+"] "+txt)
			case "numbered":
				lines = append(lines, "1. "+txt)
			default:
				lines = append(lines, txt, "")
			}
		}
	}
	if kids := buildNavChildren(pages)[active.ID]; len(kids) > 0 {
		lines = append(lines, "", "## 子页面", "")
		for _, k := range kids {
			lines = append(lines, "- ["+nonEmptyOr(strings.TrimSpace(k.Title), "未命名页面")+"]("+origin+pageLinkPath(basePath, k.ID, root.ID)+")")
		}
	}
	return strings.TrimSpace(strings.Join(lines, "\n")) + "\n"
}
