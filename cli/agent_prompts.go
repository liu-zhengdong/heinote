package main

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
)

type runnerChatMessageItem struct {
	ID              string   `json:"id"`
	Author          string   `json:"author"`
	IsAgent         bool     `json:"isAgent"`
	Text            string   `json:"text"`
	CreatedAt       string   `json:"createdAt"`
	ReplyToID       string   `json:"replyToId,omitempty"`
	QuotePreview    string   `json:"quotePreview,omitempty"`
	AttachmentNames []string `json:"attachmentNames,omitempty"`
}

type runnerQuoteContext struct {
	BlockID      string `json:"blockId,omitempty"`
	Preview      string `json:"preview,omitempty"`
	SectionTitle string `json:"sectionTitle,omitempty"`
	Selected     string `json:"selected,omitempty"`
	BlockText    string `json:"blockText,omitempty"`
	Before       string `json:"before,omitempty"`
	After        string `json:"after,omitempty"`
}

type runnerMentionedPageContext struct {
	ID         string `json:"id"`
	Title      string `json:"title"`
	Kind       string `json:"kind"`
	Excerpt    string `json:"excerpt"`
	TotalChars int    `json:"totalChars"`
	Truncated  bool   `json:"truncated"`
}

type runnerAttachmentContext struct {
	Name        string `json:"name"`
	Type        string `json:"type"`
	Size        int64  `json:"size"`
	Path        string `json:"path"`
	DownloadURL string `json:"downloadUrl"`
}

type runnerRunStartMsg struct {
	Type              string                       `json:"type"`
	RunID             string                       `json:"runId"`
	AgentID           string                       `json:"agentId"`
	AgentKey          string                       `json:"agentKey"`
	AgentName         string                       `json:"agentName"`
	Scope             string                       `json:"scope"`
	SpaceName         string                       `json:"spaceName"`
	PageID            string                       `json:"pageId"`
	PageTitle         string                       `json:"pageTitle"`
	PageKind          string                       `json:"pageKind"`
	PageBreadcrumb    []string                     `json:"pageBreadcrumb"`
	PageUpdatedAt     string                       `json:"pageUpdatedAt"`
	PageURL           string                       `json:"pageUrl"`
	MessageID         string                       `json:"messageId"`
	ReplyToID         string                       `json:"replyToId"`
	SenderName        string                       `json:"senderName"`
	TriggerText       string                       `json:"triggerText"`
	PageExcerpt       string                       `json:"pageExcerpt"`
	PageTotalChars    int                          `json:"pageTotalChars"`
	PageTruncated     bool                         `json:"pageTruncated"`
	SiteURL           string                       `json:"siteUrl"`
	MCPURL            string                       `json:"mcpUrl"`
	DelegatedToken    string                       `json:"delegatedToken"`
	TokenAccess       string                       `json:"tokenAccess"`
	RecentMessages    []runnerChatMessageItem      `json:"recentMessages"`
	PinnedMessages    []runnerChatMessageItem      `json:"pinnedMessages"`
	TotalMessages     int                          `json:"totalMessages"`
	OlderMessageCount int                          `json:"olderMessageCount"`
	Quote             *runnerQuoteContext          `json:"quote,omitempty"`
	ReplyTo           *runnerChatMessageItem       `json:"replyTo,omitempty"`
	MentionedPages    []runnerMentionedPageContext `json:"mentionedPages,omitempty"`
	Attachments       []runnerAttachmentContext    `json:"attachments,omitempty"`
}

type pageAgentSessionState struct {
	SessionID         string
	LastSeenMessageID string
	LastPageUpdatedAt string
}

type runnerRunSteerMsg struct {
	Type       string `json:"type"`
	RunID      string `json:"runId"`
	MessageID  string `json:"messageId"`
	SenderName string `json:"senderName"`
	Text       string `json:"text"`
}

type runnerRunCancelMsg struct {
	Type   string `json:"type"`
	RunID  string `json:"runId"`
	Reason string `json:"reason"`
}

func normalizeRunEndpoints(clientBaseURL string, msg *runnerRunStartMsg) {
	base := strings.TrimRight(strings.TrimSpace(clientBaseURL), "/")
	site := strings.TrimRight(strings.TrimSpace(msg.SiteURL), "/")
	if site == "" {
		site = base
	} else if base != "" {
		site = strings.TrimRight(normalizeVerifyURL(base, site), "/")
	}
	msg.SiteURL = site

	mcp := strings.TrimSpace(msg.MCPURL)
	switch {
	case mcp == "" && site != "":
		mcp = site + "/mcp"
	case strings.HasPrefix(mcp, "/") && site != "":
		mcp = site + mcp
	case mcp != "" && base != "":
		mcp = normalizeVerifyURL(base, mcp)
	}
	msg.MCPURL = mcp

	for i := range msg.Attachments {
		dl := strings.TrimSpace(msg.Attachments[i].DownloadURL)
		if strings.HasPrefix(dl, "/") && site != "" {
			msg.Attachments[i].DownloadURL = site + dl
		} else if dl != "" && base != "" {
			msg.Attachments[i].DownloadURL = normalizeVerifyURL(base, dl)
		}
	}
}

func downloadRunImageAttachments(ctx context.Context, msg runnerRunStartMsg) ([]agentAttachment, func()) {
	if len(msg.Attachments) == 0 || msg.DelegatedToken == "" {
		return nil, func() {}
	}
	var candidates []runnerAttachmentContext
	for _, att := range msg.Attachments {
		if isSupportedInlineImageMIME(att.Type) && att.Size > 0 && att.Size <= maxInlineImageBytes && att.DownloadURL != "" {
			candidates = append(candidates, att)
		}
	}
	if len(candidates) == 0 {
		return nil, func() {}
	}
	tmpDir, err := os.MkdirTemp("", "heinote-run-att-*")
	if err != nil {
		return nil, func() {}
	}
	cleanup := func() { _ = os.RemoveAll(tmpDir) }

	hc := &http.Client{Timeout: 15 * time.Second}
	var out []agentAttachment
	for i, att := range candidates {
		if i >= 4 {
			break
		}
		dlCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
		req, err := http.NewRequestWithContext(dlCtx, http.MethodGet, att.DownloadURL, nil)
		if err != nil {
			cancel()
			continue
		}
		req.Header.Set("Authorization", "Bearer "+msg.DelegatedToken)
		resp, err := hc.Do(req)
		if err != nil {
			cancel()
			continue
		}
		if resp.StatusCode == http.StatusOK {
			ext := filepath.Ext(att.Name)
			if ext == "" {
				ext = ".img"
			}
			dest := filepath.Join(tmpDir, fmt.Sprintf("img-%d%s", i+1, ext))
			f, ferr := os.OpenFile(dest, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
			if ferr == nil {
				_, werr := io.Copy(f, io.LimitReader(resp.Body, maxInlineImageBytes+1))
				_ = f.Close()
				if werr == nil {
					if st, serr := os.Stat(dest); serr == nil && st.Size() > 0 && st.Size() <= maxInlineImageBytes {
						out = append(out, agentAttachment{
							Name:     att.Name,
							MimeType: att.Type,
							Path:     dest,
							IsImage:  true,
						})
					}
				}
			}
		}
		_ = resp.Body.Close()
		cancel()
	}
	return out, cleanup
}

func filterDeltaMessages(recent []runnerChatMessageItem, lastSeenID string) ([]runnerChatMessageItem, bool) {
	if lastSeenID == "" || len(recent) == 0 {
		return recent, false
	}
	for i, m := range recent {
		if m.ID == lastSeenID {
			return recent[i+1:], true
		}
	}
	return recent, false
}

func writePromptDirectContexts(sb *strings.Builder, msg runnerRunStartMsg, localAttachments []agentAttachment) {
	if msg.Quote != nil {
		sb.WriteString("## 本次 @ 引用的页面段落\n")
		if msg.Quote.SectionTitle != "" {
			sb.WriteString(fmt.Sprintf("- 所在小节：%s\n", msg.Quote.SectionTitle))
		}
		if msg.Quote.Selected != "" {
			sb.WriteString(fmt.Sprintf("- 划选内容：%s\n", msg.Quote.Selected))
		}
		if msg.Quote.BlockText != "" && msg.Quote.BlockText != msg.Quote.Selected {
			sb.WriteString(fmt.Sprintf("- 所在完整段落：%s\n", msg.Quote.BlockText))
		} else if msg.Quote.Preview != "" && msg.Quote.Selected == "" {
			sb.WriteString(fmt.Sprintf("- 引用摘要：%s\n", msg.Quote.Preview))
		}
		if msg.Quote.Before != "" {
			sb.WriteString(fmt.Sprintf("- 上一段：%s\n", msg.Quote.Before))
		}
		if msg.Quote.After != "" {
			sb.WriteString(fmt.Sprintf("- 下一段：%s\n", msg.Quote.After))
		}
		sb.WriteString("\n")
	}

	if msg.ReplyTo != nil {
		sb.WriteString("## 本次 @ 回复的历史消息\n")
		sb.WriteString(fmt.Sprintf("- %s: %s\n\n", msg.ReplyTo.Author, msg.ReplyTo.Text))
	}

	if len(msg.MentionedPages) > 0 {
		sb.WriteString("## 消息中提及的其他页面摘要\n")
		for _, mp := range msg.MentionedPages {
			sb.WriteString(fmt.Sprintf("### %s（pageId: %s，类型: %s）\n%s", mp.Title, mp.ID, mp.Kind, mp.Excerpt))
			if mp.Truncated {
				sb.WriteString(fmt.Sprintf("\n[已截断：共 %d 字符，可用 read_page %s 查看全文]", mp.TotalChars, mp.ID))
			}
			sb.WriteString("\n\n")
		}
	}

	if len(msg.Attachments) > 0 {
		localByName := map[string]string{}
		for _, la := range localAttachments {
			localByName[la.Name] = la.Path
		}
		sb.WriteString("## 本次消息附带的附件\n")
		for _, att := range msg.Attachments {
			line := fmt.Sprintf("- %s（%s，%d 字节，下载接口：%s）", att.Name, att.Type, att.Size, att.DownloadURL)
			if lp := localByName[att.Name]; lp != "" {
				line += fmt.Sprintf(" [图片已缓存到本地并随多模态附带：%s]", lp)
			}
			sb.WriteString(line + "\n")
		}
		sb.WriteString("\n")
	}
}

func buildLocalAgentPrompts(
	msg runnerRunStartMsg,
	prevState pageAgentSessionState,
	localAttachments []agentAttachment,
) (string, string) {
	isResume := prevState.SessionID != ""
	crumb := msg.PageTitle
	if len(msg.PageBreadcrumb) > 0 {
		crumb = strings.Join(msg.PageBreadcrumb, " / ")
	}

	accessInstruction := "你本次运行已自动注入当前空间的读写凭证（HeiNote MCP 工具与短时环境变量 HEINOTE_URL、HEINOTE_TOKEN）。当用户要求修改、追加或写入页面/数据库时，请直接调用已注入的 HeiNote MCP 工具（优先：read_page、edit_page、create_page、query_database、save_database_row）或运行 heinote CLI（如 heinote markdown <pageId>、heinote append <pageId> --markdown ...、heinote update-page <pageId> --markdown ...、heinote ops <pageId> --ops ...）完成实际写入，不要只口头承诺或让用户手动粘贴。"
	if strings.EqualFold(strings.TrimSpace(msg.TokenAccess), "read") {
		accessInstruction = "你本次运行已自动注入当前空间的只读凭证（HeiNote MCP 工具与短时环境变量 HEINOTE_URL、HEINOTE_TOKEN），可读取页面与数据库，但无权写入修改。"
	}

	sys := strings.Join([]string{
		fmt.Sprintf("你是运行在用户本机的 AI 助手「%s」，刚刚在小黑笔记（HeiNote）的页面聊天室里被 @ 唤醒。", msg.AgentName),
		fmt.Sprintf("当前位置：%s（pageId: %s，类型: %s，空间: %s）。", crumb, msg.PageID, msg.PageKind, msg.Scope),
		accessInstruction,
		"直接输出给用户的最终回复正文即可，小黑笔记会自动把你的回答发回该页面聊天室；若你已经通过工具主动发送过聊天室回复，则简洁总结即可。",
	}, "\n")

	var sb strings.Builder

	// 1. Page content: full on fresh session or when page changed; concise note on unchanged resume.
	pageUnchanged := isResume && prevState.LastPageUpdatedAt != "" && prevState.LastPageUpdatedAt == msg.PageUpdatedAt
	if strings.TrimSpace(msg.PageExcerpt) != "" {
		if pageUnchanged {
			sb.WriteString(fmt.Sprintf("## 当前页面\n%s（pageId: %s）自上次对话以来未修改，沿用前文。\n\n", crumb, msg.PageID))
		} else {
			if isResume {
				sb.WriteString("## 当前页面最新内容（较上次对话有更新）\n")
			} else {
				sb.WriteString(fmt.Sprintf("## 当前页面内容（%s）\n", crumb))
			}
			sb.WriteString(msg.PageExcerpt)
			if msg.PageTruncated {
				sb.WriteString(fmt.Sprintf("\n\n[已截断：全文共 %d 字符。如需查看完整内容，请调用 read_page / query_database 或运行 heinote markdown %s]", msg.PageTotalChars, msg.PageID))
			}
			sb.WriteString("\n\n")
		}
	}

	// 2. Pinned consensus messages (fresh session only).
	if !isResume && len(msg.PinnedMessages) > 0 {
		sb.WriteString("## 页面聊天室置顶消息（重要背景/共识）\n")
		for _, m := range msg.PinnedMessages {
			sb.WriteString(fmt.Sprintf("- [置顶] %s: %s\n", m.Author, m.Text))
		}
		sb.WriteString("\n")
	}

	// 3. Recent chat messages (full on fresh session; delta since last seen message on resume).
	chatMsgs := msg.RecentMessages
	usedDelta := false
	if isResume {
		chatMsgs, usedDelta = filterDeltaMessages(msg.RecentMessages, prevState.LastSeenMessageID)
	}
	if len(chatMsgs) > 0 {
		if usedDelta {
			sb.WriteString("## 自上次对话以来的新增讨论\n")
		} else {
			sb.WriteString("## 页面聊天室最近讨论\n")
			if msg.OlderMessageCount > 0 {
				sb.WriteString(fmt.Sprintf("（更早还有 %d 条讨论，如需追溯请调用 list_page_chat 或 heinote chat-list %s）\n", msg.OlderMessageCount, msg.PageID))
			}
		}
		for _, m := range chatMsgs {
			meta := ""
			if m.QuotePreview != "" {
				meta += fmt.Sprintf(" [引用:%s]", m.QuotePreview)
			}
			if len(m.AttachmentNames) > 0 {
				meta += fmt.Sprintf(" [附件:%s]", strings.Join(m.AttachmentNames, ", "))
			}
			sb.WriteString(fmt.Sprintf("- %s%s: %s\n", m.Author, meta, m.Text))
		}
		sb.WriteString("\n")
	}

	// 4. High-priority direct contexts for THIS @mention (always included even on resume).
	writePromptDirectContexts(&sb, msg, localAttachments)

	sb.WriteString(fmt.Sprintf("## 本次 @ 你的消息（来自 %s）\n%s\n", msg.SenderName, msg.TriggerText))
	return sys, sb.String()
}
