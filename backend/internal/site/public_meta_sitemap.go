package site

import (
	"database/sql"
	"net/url"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/core"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

type shareMetaRow struct {
	id, token, scope, pageID, presentation string
	slug                                   sql.NullString
}

func shareByKey(st *store.Store, rawKey string) *shareMetaRow {
	trimmed := strings.TrimSpace(rawKey)
	if trimmed == "" || st == nil {
		return nil
	}
	lowered := strings.ToLower(trimmed)
	var out *shareMetaRow
	_ = st.WithLock(func() error {
		var sh shareMetaRow
		err := st.DB.QueryRow(
			"SELECT id, token, slug, scope, page_id, COALESCE(presentation,'share') FROM shares WHERE token=? OR slug=? LIMIT 1",
			trimmed, lowered,
		).Scan(&sh.id, &sh.token, &sh.slug, &sh.scope, &sh.pageID, &sh.presentation)
		if err == nil {
			out = &sh
		}
		return nil
	})
	return out
}

func siteHomeShare(st *store.Store) *shareMetaRow {
	if st == nil {
		return nil
	}
	var out *shareMetaRow
	_ = st.WithLock(func() error {
		var homeID string
		if err := st.DB.QueryRow("SELECT value FROM site_settings WHERE key='publicHomeShareId'").Scan(&homeID); err != nil {
			return nil
		}
		homeID = strings.TrimSpace(homeID)
		if homeID == "" {
			return nil
		}
		var sh shareMetaRow
		err := st.DB.QueryRow(
			"SELECT id, token, slug, scope, page_id, COALESCE(presentation,'share') FROM shares WHERE id=? LIMIT 1",
			homeID,
		).Scan(&sh.id, &sh.token, &sh.slug, &sh.scope, &sh.pageID, &sh.presentation)
		if err == nil {
			out = &sh
		}
		return nil
	})
	return out
}

func loadPublishedPagesForShareQ(st *store.Store, q store.Querier, scope, rootID string) []*core.NotePage {
	pageRows, err := st.RecordsQ(q, scope, "pages")
	if err != nil {
		return nil
	}
	byID := map[string]*core.NotePage{}
	children := map[string][]*core.NotePage{}
	for _, r := range pageRows {
		p := core.PageFieldsOfRecord(r.ID, r.Value)
		if p == nil || (p.Archived != nil && *p.Archived) || (p.Purging != nil && *p.Purging) {
			continue
		}
		byID[p.ID] = p
		if p.ParentID != nil && *p.ParentID != "" {
			children[*p.ParentID] = append(children[*p.ParentID], p)
		}
	}
	root := byID[rootID]
	if root == nil {
		return nil
	}
	var out []*core.NotePage
	seen := map[string]bool{}
	queue := []*core.NotePage{root}
	for len(queue) > 0 {
		cur := queue[0]
		queue = queue[1:]
		if seen[cur.ID] {
			continue
		}
		seen[cur.ID] = true
		blocks, _ := st.BlocksOfQ(q, scope, cur.ID)
		bt := core.BlockTree{ByID: map[string]*core.Block{}}
		for _, br := range blocks {
			if _, bid, ok := core.ParseBlockRecordID(br.ID); ok {
				if blk := core.BlockOfRecord(bid, br.Value); blk != nil {
					bt.ByID[blk.ID] = blk
				}
			}
		}
		cur.BlockTree = &bt
		out = append(out, cur)
		queue = append(queue, children[cur.ID]...)
	}
	return out
}

// BuildPublicShareRenderData builds SSR HTML, Markdown, OG meta, and JSON-LD for a public share.
func BuildPublicShareRenderData(st *store.Store, shareKey, pageID, origin, canonicalPath string, siteRoot bool) *PublicShareRenderData {
	trimmed := strings.TrimSpace(shareKey)
	if trimmed == "" || st == nil {
		return nil
	}
	lowered := strings.ToLower(trimmed)
	var data *PublicShareRenderData
	_ = st.WithLock(func() error {
		var sh shareMetaRow
		err := st.DB.QueryRow(
			"SELECT id, token, slug, scope, page_id, COALESCE(presentation,'share') FROM shares WHERE token=? OR slug=? LIMIT 1",
			trimmed, lowered,
		).Scan(&sh.id, &sh.token, &sh.slug, &sh.scope, &sh.pageID, &sh.presentation)
		if err != nil {
			return nil
		}
		pages := loadPublishedPagesForShareQ(st, st.DB, sh.scope, sh.pageID)
		if len(pages) == 0 {
			return nil
		}
		data = buildRenderDataFromPages(sh, pages, pageID, origin, canonicalPath, siteRoot)
		return nil
	})
	return data
}

func buildRenderDataFromPages(sh shareMetaRow, pages []*core.NotePage, pageID, origin, canonicalPath string, siteRoot bool) *PublicShareRenderData {
	pagesByID := make(map[string]*core.NotePage, len(pages))
	for _, p := range pages {
		pagesByID[p.ID] = p
	}
	root := pagesByID[sh.pageID]
	if root == nil {
		root = pages[0]
	}
	active := root
	if pageID != "" && pagesByID[pageID] != nil {
		active = pagesByID[pageID]
	}
	pres := "share"
	if sh.presentation == "site" {
		pres = "site"
	}
	rootTitle := nonEmptyOr(strings.TrimSpace(root.Title), "未命名页面")
	activeTitle := nonEmptyOr(strings.TrimSpace(active.Title), rootTitle)
	isRoot := active.ID == root.ID
	title := activeTitle + " · 小黑笔记"
	siteName := "小黑笔记"
	if pres == "site" {
		siteName = rootTitle
		if isRoot {
			title = rootTitle
		} else {
			title = activeTitle + " · " + rootTitle
		}
	}
	normOrigin := strings.TrimRight(origin, "/")
	effKey := nonEmptyOr(sh.slug.String, sh.token)
	basePath := "/s/" + url.PathEscape(effKey)
	if siteRoot {
		basePath = "/"
	}
	imgPath := firstImageInPage(active)
	if imgPath == "" && !isRoot {
		imgPath = firstImageInPage(root)
	}
	imgURL := normOrigin + "/brand/apple-touch-icon.png"
	card := "summary"
	if imgPath != "" {
		imgURL = normOrigin + filePublicURL(effKey, imgPath)
		card = "summary_large_image"
	}
	canonURL := normOrigin + canonicalPath
	sep := "?"
	if strings.Contains(canonURL, "?") {
		sep = "&"
	}
	meta := PublicShareMetaPayload{
		Title: title, Description: extractPageDescription(active, pagesByID, len(pages)),
		SiteName: siteName, CanonicalURL: canonURL, ImageURL: imgURL, TwitterCard: card,
	}
	preload := ""
	if cp := storedFileImagePath(active.CoverImage); cp != "" {
		preload = filePublicURL(effKey, cp)
	}
	graph := []map[string]any{}
	if pres == "site" && isRoot {
		graph = append(graph, map[string]any{
			"@type": "WebSite", "name": meta.SiteName, "url": meta.CanonicalURL,
			"description": meta.Description, "inLanguage": "zh-CN",
		})
	}
	article := map[string]any{
		"@type": "Article", "headline": nonEmptyOr(strings.TrimSpace(active.Title), meta.Title),
		"description": meta.Description, "url": meta.CanonicalURL, "image": meta.ImageURL, "inLanguage": "zh-CN",
	}
	if active.CreatedAt != "" {
		article["datePublished"] = active.CreatedAt
	}
	if active.UpdatedAt != "" {
		article["dateModified"] = active.UpdatedAt
	}
	graph = append(graph, article)
	// Build BreadcrumbList along ancestor chain within the shared tree.
	var trail []*core.NotePage
	seenTrail := map[string]bool{}
	for cur := active; cur != nil && !seenTrail[cur.ID]; {
		seenTrail[cur.ID] = true
		trail = append([]*core.NotePage{cur}, trail...)
		if cur.ID == root.ID || cur.ParentID == nil || *cur.ParentID == "" {
			break
		}
		cur = pagesByID[*cur.ParentID]
	}
	if len(trail) > 1 {
		items := make([]map[string]any, len(trail))
		for i, p := range trail {
			items[i] = map[string]any{
				"@type":    "ListItem",
				"position": i + 1,
				"name":     nonEmptyOr(strings.TrimSpace(p.Title), "未命名页面"),
				"item":     normOrigin + pageLinkPath(basePath, p.ID, root.ID),
			}
		}
		graph = append(graph, map[string]any{
			"@type":           "BreadcrumbList",
			"itemListElement": items,
		})
	}
	return &PublicShareRenderData{
		Meta: meta, ActivePageID: active.ID, RootPageID: root.ID,
		PreloadImageURL:      preload,
		AlternateMarkdownURL: canonURL + sep + "format=md",
		JSONLD:               EscapeJSONForHTMLScript(map[string]any{"@context": "https://schema.org", "@graph": graph}),
		SSRHTML:              renderSSRHTML(root, active, pages, pagesByID, basePath, effKey),
		Markdown:             renderShareMarkdown(root, active, pages, pagesByID, normOrigin, basePath, effKey),
	}
}

// InjectPublicShareHead injects SEO/OG/JSON-LD/SSR HTML/bootstrap JSON into an HTML shell template.
func InjectPublicShareHead(tpl string, meta PublicShareMetaPayload, bootShareKey, preloadImg, altMD, jsonLD, ssrHTML, bootstrapJSON string) string {
	escTitleText := escapeHTMLText(meta.Title)
	escTitleAttr := escapeHTMLAttr(meta.Title)
	escDesc := escapeHTMLAttr(meta.Description)
	tags := []string{
		`<link rel="canonical" href="` + escapeHTMLAttr(meta.CanonicalURL) + `" />`,
	}
	if altMD != "" {
		tags = append(tags, `<link rel="alternate" type="text/markdown" href="`+escapeHTMLAttr(altMD)+`" />`)
	}
	if preloadImg != "" {
		tags = append(tags, `<link rel="preload" as="image" href="`+escapeHTMLAttr(preloadImg)+`" fetchpriority="high" />`)
	}
	tags = append(tags,
		`<meta property="og:type" content="website" />`,
		`<meta property="og:site_name" content="`+escapeHTMLAttr(meta.SiteName)+`" />`,
		`<meta property="og:title" content="`+escTitleAttr+`" />`,
		`<meta property="og:description" content="`+escDesc+`" />`,
		`<meta property="og:url" content="`+escapeHTMLAttr(meta.CanonicalURL)+`" />`,
		`<meta property="og:image" content="`+escapeHTMLAttr(meta.ImageURL)+`" />`,
		`<meta name="twitter:card" content="`+escapeHTMLAttr(meta.TwitterCard)+`" />`,
		`<meta name="twitter:title" content="`+escTitleAttr+`" />`,
		`<meta name="twitter:description" content="`+escDesc+`" />`,
		`<meta name="twitter:image" content="`+escapeHTMLAttr(meta.ImageURL)+`" />`,
	)
	if bootShareKey != "" {
		tags = append(tags, `<meta name="heinote-public-share" content="`+escapeHTMLAttr(bootShareKey)+`" />`)
	}
	if jsonLD != "" {
		tags = append(tags, `<script type="application/ld+json">`+jsonLD+`</script>`)
	}
	out := tpl
	out = reTitleTag.ReplaceAllStringFunc(out, func(string) string { return "<title>" + escTitleText + "</title>" })
	out = reDescMetaTag.ReplaceAllStringFunc(out, func(string) string { return `<meta name="description" content="` + escDesc + `" />` })
	extraBlock := "    " + strings.Join(tags, "\n    ") + "\n  </head>"
	out = reHeadClose.ReplaceAllStringFunc(out, func(string) string { return extraBlock })
	if ssrHTML != "" {
		out = reRootDiv.ReplaceAllStringFunc(out, func(string) string { return `<div id="root">` + ssrHTML + `</div>` })
		out = reNoscriptTag.ReplaceAllString(out, "")
	}
	if bootstrapJSON != "" {
		boot := `    <script id="heinote-public-bootstrap" type="application/json">` + bootstrapJSON + "</script>\n  </body>"
		out = reBodyClose.ReplaceAllStringFunc(out, func(string) string { return boot })
	}
	return out
}

// BuildRobotsTxt renders /robots.txt referencing origin's sitemap.xml.
func BuildRobotsTxt(origin string) string {
	o := strings.TrimRight(origin, "/")
	return strings.Join([]string{
		"User-agent: *",
		"Allow: /",
		"Disallow: /api/",
		"Disallow: /login",
		"Disallow: /admin",
		"Disallow: /m/",
		"Disallow: /oauth/",
		"Sitemap: " + o + "/sitemap.xml",
		"",
	}, "\n")
}

// BuildSitemapXml renders /sitemap.xml across all public site shares.
func BuildSitemapXml(st *store.Store, origin string) string {
	normOrigin := strings.TrimRight(origin, "/")
	var entries []string
	seen := map[string]bool{}
	if st != nil {
		_ = st.WithLock(func() error {
			var homeShareID string
			_ = st.DB.QueryRow("SELECT value FROM site_settings WHERE key='publicHomeShareId'").Scan(&homeShareID)
			homeShareID = strings.TrimSpace(homeShareID)
			var rows *sql.Rows
			var err error
			if homeShareID != "" {
				rows, err = st.DB.Query("SELECT id, token, slug, scope, page_id FROM shares WHERE presentation='site' OR id=? ORDER BY created_at ASC", homeShareID)
			} else {
				rows, err = st.DB.Query("SELECT id, token, slug, scope, page_id FROM shares WHERE presentation='site' ORDER BY created_at ASC")
			}
			if err != nil {
				return nil
			}
			var shares []shareMetaRow
			for rows.Next() {
				var sh shareMetaRow
				if rows.Scan(&sh.id, &sh.token, &sh.slug, &sh.scope, &sh.pageID) == nil {
					shares = append(shares, sh)
				}
			}
			rows.Close()
			for _, sh := range shares {
				pages := loadPublishedPagesForShareQ(st, st.DB, sh.scope, sh.pageID)
				if len(pages) == 0 {
					continue
				}
				effKey := nonEmptyOr(sh.slug.String, sh.token)
				basePath := "/s/" + url.PathEscape(effKey)
				if homeShareID != "" && homeShareID == sh.id {
					basePath = "/"
				}
				for _, p := range pages {
					loc := normOrigin + pageLinkPath(basePath, p.ID, sh.pageID)
					if seen[loc] {
						continue
					}
					seen[loc] = true
					lm := ""
					if p.UpdatedAt != "" {
						lm = "<lastmod>" + escapeHTMLText(p.UpdatedAt) + "</lastmod>"
					}
					entries = append(entries, "  <url><loc>"+escapeHTMLText(loc)+"</loc>"+lm+"</url>")
				}
			}
			return nil
		})
	}
	body := strings.Join(entries, "\n")
	if body != "" {
		body += "\n"
	}
	return "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<urlset xmlns=\"http://www.sitemaps.org/schemas/sitemap/0.9\">\n" + body + "</urlset>\n"
}
