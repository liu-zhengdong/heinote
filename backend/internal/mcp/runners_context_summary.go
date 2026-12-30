package mcp

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"net/url"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/chatnet"
	"github.com/liu-zhengdong/heinote/backend/internal/core"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

const (
	maxRunPinnedMsgChars     = 1_200
	maxRunReplyTargetChars   = 2_500
	maxRunMentionedPages     = 5
	maxRunMentionedPageChars = 4_000
)

type runnerPageSummary struct {
	Title      string
	Kind       string
	Excerpt    string
	TotalChars int
	Truncated  bool
	UpdatedAt  string
}

func (h *AgentRunnerHub) renderPageSummary(actor store.Actor, pageID string, maxChars int) *runnerPageSummary {
	var page *core.NotePage
	_ = h.svc.deps.Store.WithLock(func() error {
		if lp, err := h.svc.v1Svc.LoadPageQ(h.svc.deps.Store.DB, actor, pageID, false); err == nil && lp != nil {
			page = lp.Page
		}
		return nil
	})
	if page == nil {
		return nil
	}
	title := nonEmptyOr(page.Title, "Untitled")
	full := "# " + title
	switch page.Kind {
	case "document", "canvas", "typst", "slides":
		if md, err := h.svc.callInternal(actor, "GET", "/api/v1/pages/"+url.PathEscape(pageID)+"/markdown", nil); err == nil {
			full = "# " + nonEmptyOr(strVal(md["title"]), title) + "\n\n" + strVal(md["markdown"])
		}
	case "database":
		full = h.renderDatabaseSummaryText(actor, page, title)
	case "app":
		lines := []string{"# " + title + "（小应用页面）"}
		if page.App != nil {
			if len(page.App.Databases) > 0 {
				var bParts []string
				for _, b := range page.App.Databases {
					perm := ""
					if b.Read {
						perm += "读"
					}
					if b.Write {
						perm += "写"
					}
					bParts = append(bParts, fmt.Sprintf("%s(%s)", b.ID, perm))
				}
				lines = append(lines, "数据源绑定："+strings.Join(bParts, "、"))
			}
			appHTML := ""
			if page.App.Enabled != nil && *page.App.Enabled != "" {
				appHTML = *page.App.Enabled
			} else if page.App.Draft != nil && *page.App.Draft != "" {
				appHTML = *page.App.Draft
			}
			if appHTML != "" {
				lines = append(lines, "\n```html\n"+appHTML+"\n```")
			}
		}
		full = strings.Join(lines, "\n")
	}
	totalChars := len([]rune(full))
	truncated := totalChars > maxChars
	excerpt := full
	if truncated {
		excerpt = sliceRunes(full, maxChars)
	}
	return &runnerPageSummary{
		Title: title, Kind: page.Kind, Excerpt: excerpt,
		TotalChars: totalChars, Truncated: truncated, UpdatedAt: page.UpdatedAt,
	}
}

func (h *AgentRunnerHub) renderDatabaseSummaryText(actor store.Actor, page *core.NotePage, title string) string {
	lines := []string{"# " + title + "（数据库）"}
	propNames := map[string]string{}
	if page.Database != nil && len(page.Database.Properties) > 0 {
		var pDefs []string
		for _, p := range page.Database.Properties {
			propNames[p.ID] = p.Name
			pDefs = append(pDefs, fmt.Sprintf("%s(%s)", p.Name, p.Type))
		}
		lines = append(lines, "属性列："+strings.Join(pDefs, "、"))
	}
	queried, err := h.svc.v1Svc.QueryDatabaseRows(actor, page.ID, map[string]any{"limit": float64(25)})
	if err != nil {
		lines = append(lines, "（请使用 query_database 查询数据库记录）")
		return strings.Join(lines, "\n")
	}
	total, _ := queried["total"].(int)
	rowsAny, _ := queried["rows"].([]map[string]any)
	lines = append(lines, fmt.Sprintf("总记录数：%d 条（以下展示前 %d 条）", total, len(rowsAny)))
	for _, row := range rowsAny {
		rid := strVal(row["id"])
		rtitle := nonEmptyOr(strVal(row["title"]), "未命名")
		var pairs []string
		switch vals := row["values"].(type) {
		case map[string]string:
			for k, v := range vals {
				if v == "" {
					continue
				}
				label := nonEmptyOr(propNames[k], k)
				pairs = append(pairs, fmt.Sprintf("%s=%s", label, v))
				if len(pairs) >= 8 {
					break
				}
			}
		case map[string]any:
			for k, v := range vals {
				if v == nil || v == "" {
					continue
				}
				label := nonEmptyOr(propNames[k], k)
				pairs = append(pairs, fmt.Sprintf("%s=%v", label, v))
				if len(pairs) >= 8 {
					break
				}
			}
		}
		if len(pairs) > 0 {
			lines = append(lines, fmt.Sprintf("- [%s] %s | %s", rid, rtitle, strings.Join(pairs, " · ")))
		} else {
			lines = append(lines, fmt.Sprintf("- [%s] %s", rid, rtitle))
		}
	}
	if hasMore, _ := queried["hasMore"].(bool); hasMore {
		lines = append(lines, fmt.Sprintf("（还有 %d 条记录，请用 query_database 或 heinote db-query %s 检索）", total-len(rowsAny), page.ID))
	}
	return strings.Join(lines, "\n")
}

func (h *AgentRunnerHub) resolvePageBreadcrumbQ(db *sql.DB, actor store.Actor, canonicalScope, pageID, spaceName string) []string {
	var crumbs []string
	seen := map[string]bool{}
	curID := pageID
	for depth := 0; depth < 8 && curID != "" && !seen[curID]; depth++ {
		seen[curID] = true
		rec, _ := h.svc.v1Svc.PageRecordQ(db, actor, curID)
		if rec == nil {
			break
		}
		p := core.PageFieldsOfRecord(curID, rec)
		t := "Untitled"
		if p != nil {
			if plain := strings.TrimSpace(core.InlinePlainText(p.TitleContent)); plain != "" {
				t = plain
			} else if strings.TrimSpace(p.Title) != "" {
				t = strings.TrimSpace(p.Title)
			}
		}
		crumbs = append([]string{t}, crumbs...)
		if p != nil && p.ParentID != nil {
			curID = *p.ParentID
		} else {
			curID = ""
		}
	}
	if strings.HasPrefix(canonicalScope, "user:") {
		crumbs = append([]string{"个人空间"}, crumbs...)
	} else if spaceName != "" {
		crumbs = append([]string{spaceName}, crumbs...)
	}
	return crumbs
}

func (h *AgentRunnerHub) formatStoredChatBodyQ(db *sql.DB, actor store.Actor, rawBody string) string {
	return chatnet.FormatChatPlainText(
		rawBody,
		func(pid string) string {
			rec, _ := h.svc.v1Svc.PageRecordQ(db, actor, pid)
			if rec == nil {
				return ""
			}
			p := core.PageFieldsOfRecord(pid, rec)
			if p == nil {
				return "未命名"
			}
			if plain := strings.TrimSpace(core.InlinePlainText(p.TitleContent)); plain != "" {
				return plain
			}
			return nonEmptyOr(strings.TrimSpace(p.Title), "未命名")
		},
		func(uid, fb string) string {
			if u, _ := h.svc.deps.Store.UserByIDQ(db, uid); u != nil && u.DisplayName != "" {
				return u.DisplayName
			}
			return nonEmptyOr(fb, "用户")
		},
		func(tid, fb string) string {
			if strings.HasPrefix(tid, "ra_") {
				if meta := h.ResolveAgentMeta(tid); meta != nil && meta.Name != "" {
					return meta.Name
				}
			}
			var dn, nm sql.NullString
			if db.QueryRow("SELECT display_name, name FROM tokens WHERE id=?", tid).Scan(&dn, &nm) == nil {
				if dn.Valid && dn.String != "" {
					return dn.String
				}
				if nm.Valid && nm.String != "" {
					return nm.String
				}
			}
			return nonEmptyOr(fb, "Agent")
		},
	)
}

func (h *AgentRunnerHub) buildFullRunContext(actor store.Actor, input RunnerChatDispatchInput, extScope, siteURL string) map[string]any {
	spaceName := "个人空间"
	var breadcrumb []string
	var totalMsgs int
	recent := make([]map[string]any, 0)
	pinned := make([]map[string]any, 0)
	var replyTo any

	_ = h.svc.deps.Store.WithLock(func() error {
		db := h.svc.deps.Store.DB
		if !strings.HasPrefix(input.CanonicalScope, "user:") {
			var n string
			if db.QueryRow("SELECT name FROM spaces WHERE id=?", input.CanonicalScope).Scan(&n) == nil && n != "" {
				spaceName = n
			} else {
				spaceName = "共享空间"
			}
		}
		breadcrumb = h.resolvePageBreadcrumbQ(db, actor, input.CanonicalScope, input.PageID, spaceName)
		_ = db.QueryRow("SELECT COUNT(*) FROM page_messages WHERE scope=? AND page_id=?", input.CanonicalScope, input.PageID).Scan(&totalMsgs)
		recent, pinned, replyTo = h.loadChatHistoryForRunQ(db, actor, input)
		return nil
	})

	pageSum := h.renderPageSummary(actor, input.PageID, maxRunPageExcerptChars)
	excerpt, totalChars, truncated, updatedAt := "", 0, false, ""
	if pageSum != nil {
		excerpt, totalChars, truncated, updatedAt = pageSum.Excerpt, pageSum.TotalChars, pageSum.Truncated, pageSum.UpdatedAt
	}

	olderCount := totalMsgs - 1 - len(recent)
	if olderCount < 0 {
		olderCount = 0
	}

	var quote any
	if (input.Message.QuoteBlockID != nil && *input.Message.QuoteBlockID != "") ||
		(input.Message.QuotePreview != nil && *input.Message.QuotePreview != "") ||
		input.Message.QuoteSnapshot != nil {
		q := map[string]any{
			"blockId": input.Message.QuoteBlockID, "preview": input.Message.QuotePreview,
			"sectionTitle": nil, "selected": nil, "blockText": nil, "before": nil, "after": nil,
		}
		if snap := input.Message.QuoteSnapshot; snap != nil {
			if snap.SectionTitle != "" {
				q["sectionTitle"] = snap.SectionTitle
			}
			if snap.Selected != "" {
				q["selected"] = snap.Selected
			}
			if snap.BlockText != "" {
				q["blockText"] = snap.BlockText
			}
			if snap.Before != "" {
				q["before"] = snap.Before
			}
			if snap.After != "" {
				q["after"] = snap.After
			}
		}
		quote = q
	}

	mentionedPages := make([]map[string]any, 0)
	for _, pid := range chatnet.ExtractMentionedPageIDs(input.Message.Body) {
		if pid == input.PageID {
			continue
		}
		if len(mentionedPages) >= maxRunMentionedPages {
			break
		}
		if sum := h.renderPageSummary(actor, pid, maxRunMentionedPageChars); sum != nil {
			mentionedPages = append(mentionedPages, map[string]any{
				"id": pid, "title": sum.Title, "kind": sum.Kind,
				"excerpt": sum.Excerpt, "totalChars": sum.TotalChars, "truncated": sum.Truncated,
			})
		}
	}

	atts := make([]map[string]any, 0, len(input.Message.Attachments))
	for _, att := range input.Message.Attachments {
		dlPath := "/api/v1/files/" + url.PathEscape(extScope) + "?path=" + url.QueryEscape(att.Path)
		dlURL := dlPath
		if siteURL != "" {
			dlURL = siteURL + dlPath
		}
		atts = append(atts, map[string]any{
			"name": att.Name, "type": att.Type, "size": att.Size, "path": att.Path, "downloadUrl": dlURL,
		})
	}

	return map[string]any{
		"spaceName": spaceName, "pageBreadcrumb": breadcrumb, "pageUpdatedAt": updatedAt,
		"pageExcerpt": excerpt, "pageTotalChars": totalChars, "pageTruncated": truncated,
		"recentMessages": recent, "pinnedMessages": pinned, "totalMessages": totalMsgs,
		"olderMessageCount": olderCount, "quote": quote, "replyTo": replyTo,
		"mentionedPages": mentionedPages, "attachments": atts,
	}
}

func (h *AgentRunnerHub) loadChatHistoryForRunQ(db *sql.DB, actor store.Actor, input RunnerChatDispatchInput) ([]map[string]any, []map[string]any, any) {
	recent := make([]map[string]any, 0)
	recentIDs := map[string]bool{input.Message.ID: true}
	rows, err := db.Query(`
		SELECT id, author_name, author_token_id, body, reply_to_id, quote_preview, attachments_json, created_at
		FROM page_messages WHERE scope=? AND page_id=? AND id!=?
		ORDER BY created_at DESC, id DESC LIMIT ?`,
		input.CanonicalScope, input.PageID, input.Message.ID, maxRunRecentMessages)
	if err == nil {
		type recRow struct {
			id, author, body, createdAt          string
			tok, replyTo, quotePreview, attsJSON sql.NullString
		}
		var scanned []recRow
		for rows.Next() {
			var r recRow
			if rows.Scan(&r.id, &r.author, &r.tok, &r.body, &r.replyTo, &r.quotePreview, &r.attsJSON, &r.createdAt) == nil {
				scanned = append(scanned, r)
			}
		}
		rows.Close()
		used := 0
		for _, r := range scanned {
			txt := sliceRunes(h.formatStoredChatBodyQ(db, actor, r.body), maxRunSingleMsgChars)
			est := len([]rune(txt)) + 48
			if len(recent) > 0 && used+est > maxRunRecentChatChars {
				break
			}
			used += est
			recentIDs[r.id] = true
			entry := map[string]any{
				"id": r.id, "author": nonEmptyOr(r.author, "用户"),
				"isAgent": r.tok.Valid && r.tok.String != "", "text": txt, "createdAt": r.createdAt,
				"replyToId": nil, "quotePreview": nil,
			}
			if r.replyTo.Valid && r.replyTo.String != "" {
				entry["replyToId"] = r.replyTo.String
			}
			if r.quotePreview.Valid && r.quotePreview.String != "" {
				entry["quotePreview"] = r.quotePreview.String
			}
			if r.attsJSON.Valid && r.attsJSON.String != "" {
				var parsed []struct {
					Name string `json:"name"`
				}
				if json.Unmarshal([]byte(r.attsJSON.String), &parsed) == nil && len(parsed) > 0 {
					var names []string
					for _, a := range parsed {
						if a.Name != "" {
							names = append(names, a.Name)
						}
					}
					if len(names) > 0 {
						entry["attachmentNames"] = names
					}
				}
			}
			recent = append(recent, entry)
		}
	}
	for i, j := 0, len(recent)-1; i < j; i, j = i+1, j-1 {
		recent[i], recent[j] = recent[j], recent[i]
	}

	pinned := make([]map[string]any, 0)
	if pRows, err := db.Query(`
		SELECT id, author_name, author_token_id, body, created_at
		FROM page_messages WHERE scope=? AND page_id=? AND pinned=1
		ORDER BY pinned_at DESC, created_at DESC LIMIT ?`,
		input.CanonicalScope, input.PageID, maxRunPinnedMessages+2); err == nil {
		type pinRow struct {
			id, author, body, createdAt string
			tok                         sql.NullString
		}
		var scanned []pinRow
		for pRows.Next() {
			var r pinRow
			if pRows.Scan(&r.id, &r.author, &r.tok, &r.body, &r.createdAt) == nil {
				scanned = append(scanned, r)
			}
		}
		pRows.Close()
		for _, r := range scanned {
			if recentIDs[r.id] {
				continue
			}
			pinned = append(pinned, map[string]any{
				"id": r.id, "author": nonEmptyOr(r.author, "用户"),
				"isAgent": r.tok.Valid && r.tok.String != "",
				"text":    sliceRunes(h.formatStoredChatBodyQ(db, actor, r.body), maxRunPinnedMsgChars), "createdAt": r.createdAt,
			})
			if len(pinned) >= maxRunPinnedMessages {
				break
			}
		}
	}

	var replyTo any
	if input.Message.ReplyToID != nil && *input.Message.ReplyToID != "" {
		var rid, author, body, createdAt string
		var tok sql.NullString
		if db.QueryRow(
			"SELECT id, author_name, author_token_id, body, created_at FROM page_messages WHERE scope=? AND page_id=? AND id=?",
			input.CanonicalScope, input.PageID, *input.Message.ReplyToID,
		).Scan(&rid, &author, &tok, &body, &createdAt) == nil {
			replyTo = map[string]any{
				"id": rid, "author": nonEmptyOr(author, "用户"),
				"isAgent": tok.Valid && tok.String != "",
				"text":    sliceRunes(h.formatStoredChatBodyQ(db, actor, body), maxRunReplyTargetChars), "createdAt": createdAt,
			}
		}
	}
	return recent, pinned, replyTo
}
