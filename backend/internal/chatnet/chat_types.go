package chatnet

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"net/url"
	"regexp"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/core"
	"github.com/liu-zhengdong/heinote/backend/internal/search"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

const (
	maxWorkspaceChatBody = 8000
	maxPublicChatBody    = 2000
	maxChatAttachments   = 8
	publicPostWindowMs   = 60_000
	publicPostLimit      = 6
	publicReactionLimit  = 30
	defaultChatLimit     = 50
	maxChatLimit         = 100
)

var (
	rePageMention  = regexp.MustCompile(`\[\[page:([A-Za-z0-9_-]+)\]\]`)
	reUserMention  = regexp.MustCompile(`@\[user:([A-Za-z0-9_-]+)(?::([^\]]+))?\]`)
	reAgentMention = regexp.MustCompile(`@\[agent:([A-Za-z0-9_-]+)(?::([^\]]+))?\]`)
)

// ChatQuoteSnapshot mirrors src/core/page-chat.ts ChatQuoteSnapshot.
type ChatQuoteSnapshot struct {
	Selected     string `json:"selected"`
	BlockText    string `json:"blockText"`
	SectionTitle string `json:"sectionTitle,omitempty"`
	Before       string `json:"before,omitempty"`
	After        string `json:"after,omitempty"`
}

// ChatAuthorDTO mirrors src/core/page-chat.ts ChatAuthor.
type ChatAuthorDTO struct {
	UserID    string  `json:"userId"`
	TokenID   *string `json:"tokenId"`
	Name      string  `json:"name"`
	AvatarURL *string `json:"avatarUrl"`
	IsAgent   bool    `json:"isAgent"`
}

// ChatResolvedPage mirrors src/core/page-chat.ts ChatResolvedPage.
type ChatResolvedPage struct {
	ID              string `json:"id"`
	Title           string `json:"title"`
	Icon            string `json:"icon"`
	Accessible      bool   `json:"accessible"`
	PrivateRedacted bool   `json:"privateRedacted,omitempty"`
}

// ChatResolvedUser mirrors src/core/page-chat.ts ChatResolvedUser.
type ChatResolvedUser struct {
	ID          string  `json:"id"`
	Handle      string  `json:"handle"`
	DisplayName string  `json:"displayName"`
	AvatarURL   *string `json:"avatarUrl"`
}

// ChatResolvedAgent mirrors src/core/page-chat.ts ChatResolvedAgent.
type ChatResolvedAgent struct {
	TokenID     string `json:"tokenId"`
	Name        string `json:"name"`
	Avatar      string `json:"avatar"`
	OwnerUserID string `json:"ownerUserId"`
	Active      bool   `json:"active"`
}

// ChatReplyPreview mirrors src/core/page-chat.ts ChatReplyPreview.
type ChatReplyPreview struct {
	ID         string `json:"id"`
	AuthorName string `json:"authorName"`
	Excerpt    string `json:"excerpt"`
	Deleted    bool   `json:"deleted"`
}

// ChatReactionUser mirrors reaction user entries.
type ChatReactionUser struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// ChatReactionSummary mirrors src/core/page-chat.ts ChatReactionSummary.
type ChatReactionSummary struct {
	Emoji   string             `json:"emoji"`
	Count   int                `json:"count"`
	Reacted bool               `json:"reacted"`
	Users   []ChatReactionUser `json:"users"`
}

// ChatMessageDTO mirrors src/core/page-chat.ts ChatMessageDto.
type ChatMessageDTO struct {
	ID             string                       `json:"id"`
	PageID         string                       `json:"pageId"`
	Author         ChatAuthorDTO                `json:"author"`
	Source         string                       `json:"source"`
	Body           string                       `json:"body"`
	PlainText      string                       `json:"plainText"`
	Attachments    []core.StoredFile            `json:"attachments"`
	ReplyToID      *string                      `json:"replyToId"`
	ReplyTo        *ChatReplyPreview            `json:"replyTo"`
	QuoteBlockID   *string                      `json:"quoteBlockId"`
	QuotePreview   *string                      `json:"quotePreview"`
	QuoteSnapshot  *ChatQuoteSnapshot           `json:"quoteSnapshot"`
	Pinned         bool                         `json:"pinned"`
	PinnedAt       *string                      `json:"pinnedAt"`
	EditedAt       *string                      `json:"editedAt"`
	CreatedAt      string                       `json:"createdAt"`
	Reactions      []ChatReactionSummary        `json:"reactions"`
	ResolvedPages  map[string]ChatResolvedPage  `json:"resolvedPages"`
	ResolvedUsers  map[string]ChatResolvedUser  `json:"resolvedUsers"`
	ResolvedAgents map[string]ChatResolvedAgent `json:"resolvedAgents"`
	CanEdit        bool                         `json:"canEdit"`
	CanDelete      bool                         `json:"canDelete"`
	CanPin         bool                         `json:"canPin"`
}

// ChatBlockQuoteItem mirrors src/core/page-chat.ts ChatBlockQuoteItem.
type ChatBlockQuoteItem struct {
	MessageID     string             `json:"messageId"`
	BlockID       string             `json:"blockId"`
	Selected      string             `json:"selected"`
	QuotePreview  string             `json:"quotePreview"`
	QuoteSnapshot *ChatQuoteSnapshot `json:"quoteSnapshot"`
	Author        ChatAuthorDTO      `json:"author"`
	Source        string             `json:"source"`
	Excerpt       string             `json:"excerpt"`
	CreatedAt     string             `json:"createdAt"`
	Unread        bool               `json:"unread"`
}

// ChatAgentCandidate mirrors src/core/page-chat.ts ChatAgentCandidate.
type ChatAgentCandidate struct {
	TokenID       string `json:"tokenId"`
	Name          string `json:"name"`
	Avatar        string `json:"avatar"`
	OwnerUserID   string `json:"ownerUserId"`
	OwnerName     string `json:"ownerName"`
	IsOwn         bool   `json:"isOwn"`
	SharedTrigger bool   `json:"sharedTrigger"`
	Kind          string `json:"kind,omitempty"`
	Online        bool   `json:"online"`
	Channel       string `json:"channel,omitempty"`
	DeviceName    string `json:"deviceName,omitempty"`
	Adapter       string `json:"adapter,omitempty"`
}

// DiscoverableAgentDTO mirrors server/page-chat-types.ts DiscoverableAgentDto.
type DiscoverableAgentDTO struct {
	TokenID        string   `json:"tokenId"`
	Name           string   `json:"name"`
	DisplayName    string   `json:"displayName"`
	Avatar         string   `json:"avatar"`
	OwnerUserID    string   `json:"ownerUserId"`
	OwnerName      string   `json:"ownerName"`
	IsOwn          bool     `json:"isOwn"`
	IsSelf         bool     `json:"isSelf"`
	SharedTrigger  bool     `json:"sharedTrigger"`
	WebhookEnabled bool     `json:"webhookEnabled"`
	CanMention     bool     `json:"canMention"`
	Scopes         []string `json:"scopes"`
	Kind           string   `json:"kind,omitempty"`
	Online         bool     `json:"online"`
	Channel        string   `json:"channel,omitempty"`
	DeviceName     string   `json:"deviceName,omitempty"`
	Adapter        string   `json:"adapter,omitempty"`
}

// ChatUnreadItem mirrors src/core/page-chat.ts ChatUnreadItem.
type ChatUnreadItem struct {
	PageID           string `json:"pageId"`
	Scope            string `json:"scope"`
	SpaceID          string `json:"spaceId"`
	SpaceName        string `json:"spaceName"`
	PageTitle        string `json:"pageTitle"`
	PageIcon         string `json:"pageIcon"`
	UnreadCount      int    `json:"unreadCount"`
	MentionCount     int    `json:"mentionCount"`
	ReplyCount       int    `json:"replyCount"`
	PublicCount      int    `json:"publicCount"`
	LatestMessageID  string `json:"latestMessageId"`
	LatestAuthorName string `json:"latestAuthorName"`
	LatestExcerpt    string `json:"latestExcerpt"`
	LatestSource     string `json:"latestSource"`
	LatestAt         string `json:"latestAt"`
}

// ChatUnreadSummary mirrors src/core/page-chat.ts ChatUnreadSummary.
type ChatUnreadSummary struct {
	TotalUnread   int              `json:"totalUnread"`
	TotalMentions int              `json:"totalMentions"`
	Pages         []ChatUnreadItem `json:"pages"`
}

// WorkspaceChatPermissions mirrors server/page-chat-types.ts WorkspaceChatPermissions.
type WorkspaceChatPermissions struct {
	Role              string
	CanPost           bool
	CanUpload         bool
	CanManage         bool
	CanPin            bool
	CanMentionMembers bool
	PublicChatOpen    bool
}

type messageRow struct {
	id                string
	scope             string
	pageID            string
	authorUserID      string
	authorTokenID     sql.NullString
	authorName        string
	authorAvatar      sql.NullString
	source            string
	body              string
	mentionsJSON      string
	attachmentsJSON   string
	replyToID         sql.NullString
	quoteBlockID      sql.NullString
	quotePreview      sql.NullString
	quoteSnapshotJSON sql.NullString
	pinned            int
	pinnedAt          sql.NullString
	pinnedBy          sql.NullString
	editedAt          sql.NullString
	agentHop          int
	createdAt         string
}

const msgSelectCols = `id, scope, page_id, author_user_id, author_token_id, author_name, author_avatar,
	source, body, mentions_json, attachments_json, reply_to_id, quote_block_id, quote_preview,
	quote_snapshot_json, pinned, pinned_at, pinned_by, edited_at, agent_hop, created_at`

func scanMessageRow(sc interface{ Scan(...any) error }) (messageRow, error) {
	var r messageRow
	err := sc.Scan(
		&r.id, &r.scope, &r.pageID, &r.authorUserID, &r.authorTokenID, &r.authorName, &r.authorAvatar,
		&r.source, &r.body, &r.mentionsJSON, &r.attachmentsJSON, &r.replyToID, &r.quoteBlockID, &r.quotePreview,
		&r.quoteSnapshotJSON, &r.pinned, &r.pinnedAt, &r.pinnedBy, &r.editedAt, &r.agentHop, &r.createdAt,
	)
	return r, err
}

func queryMessageRowsQ(q store.Querier, query string, args ...any) ([]messageRow, error) {
	rows, err := q.Query(query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []messageRow
	for rows.Next() {
		r, err := scanMessageRow(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// SupportsPageChat mirrors src/core/page-chat.ts supportsPageChat.
func SupportsPageChat(kind string) bool {
	return kind != "memo" && kind != "todo"
}

// NormalizeChatMode mirrors src/core/page-chat.ts normalizeChatMode.
func NormalizeChatMode(raw string) string {
	switch raw {
	case "readonly", "hidden":
		return raw
	default:
		return "open"
	}
}

func ExtractMentionedPageIDs(body string) []string {
	matches := rePageMention.FindAllStringSubmatch(body, -1)
	seen := map[string]bool{}
	var out []string
	for _, m := range matches {
		if len(m) >= 2 && !seen[m[1]] {
			seen[m[1]] = true
			out = append(out, m[1])
		}
	}
	return out
}

func ExtractMentionedUserIDs(body string) []string {
	matches := reUserMention.FindAllStringSubmatch(body, -1)
	seen := map[string]bool{}
	var out []string
	for _, m := range matches {
		if len(m) >= 2 && !seen[m[1]] {
			seen[m[1]] = true
			out = append(out, m[1])
		}
	}
	return out
}

func ExtractMentionedAgentTokenIDs(body string) []string {
	matches := reAgentMention.FindAllStringSubmatch(body, -1)
	seen := map[string]bool{}
	var out []string
	for _, m := range matches {
		if len(m) >= 2 && !seen[m[1]] {
			seen[m[1]] = true
			out = append(out, m[1])
		}
	}
	return out
}

// FormatChatPlainText mirrors src/core/page-chat.ts formatChatPlainText.
func FormatChatPlainText(
	body string,
	resolvePage func(pageID string) string,
	resolveUser func(userID, fallback string) string,
	resolveAgent func(tokenID, fallback string) string,
) string {
	s := rePageMention.ReplaceAllStringFunc(body, func(match string) string {
		sub := rePageMention.FindStringSubmatch(match)
		if len(sub) < 2 {
			return match
		}
		if resolvePage != nil {
			if title := resolvePage(sub[1]); title != "" {
				return title
			}
		}
		return "未公开页面"
	})
	s = strings.ReplaceAll(s, "[[private-page]]", "未公开页面")
	s = reUserMention.ReplaceAllStringFunc(s, func(match string) string {
		sub := reUserMention.FindStringSubmatch(match)
		if len(sub) < 2 {
			return match
		}
		fb := ""
		if len(sub) >= 3 {
			fb = sub[2]
		}
		name := fb
		if resolveUser != nil {
			name = resolveUser(sub[1], fb)
		}
		if name == "" {
			name = "用户"
		}
		return "@" + name
	})
	s = reAgentMention.ReplaceAllStringFunc(s, func(match string) string {
		sub := reAgentMention.FindStringSubmatch(match)
		if len(sub) < 2 {
			return match
		}
		fb := ""
		if len(sub) >= 3 {
			fb = sub[2]
		}
		name := fb
		if resolveAgent != nil {
			name = resolveAgent(sub[1], fb)
		}
		if name == "" {
			name = "Agent"
		}
		return "@" + name
	})
	return s
}

// RedactPrivatePagesInBody mirrors src/core/page-chat.ts redactPrivatePagesInBody.
func RedactPrivatePagesInBody(body string, allowedPageIDs map[string]bool) string {
	return rePageMention.ReplaceAllStringFunc(body, func(match string) string {
		sub := rePageMention.FindStringSubmatch(match)
		if len(sub) >= 2 && allowedPageIDs[sub[1]] {
			return match
		}
		return "[[private-page]]"
	})
}

// StripAgentMentions mirrors src/core/page-chat.ts stripAgentMentions.
func StripAgentMentions(body string) string {
	return reAgentMention.ReplaceAllStringFunc(body, func(match string) string {
		sub := reAgentMention.FindStringSubmatch(match)
		if len(sub) >= 3 && sub[2] != "" {
			return "@" + sub[2]
		}
		return ""
	})
}

func stripPublicNonEditorMentions(body string) string {
	noUsers := reUserMention.ReplaceAllStringFunc(body, func(match string) string {
		sub := reUserMention.FindStringSubmatch(match)
		if len(sub) >= 3 && sub[2] != "" {
			return "@" + sub[2]
		}
		return ""
	})
	return StripAgentMentions(noUsers)
}

func sanitizePublicAvatar(raw *string) *string {
	if raw == nil || *raw == "" {
		return nil
	}
	if strings.HasPrefix(*raw, "http://") || strings.HasPrefix(*raw, "https://") {
		v := *raw
		return &v
	}
	return nil
}

func parseQuoteSnapshot(raw sql.NullString) *ChatQuoteSnapshot {
	if !raw.Valid || strings.TrimSpace(raw.String) == "" {
		return nil
	}
	var snap ChatQuoteSnapshot
	if json.Unmarshal([]byte(raw.String), &snap) != nil || snap.Selected == "" || snap.BlockText == "" {
		return nil
	}
	return &snap
}

func parseStoredFilesJSON(raw string) []core.StoredFile {
	if raw == "" || raw == "[]" {
		return []core.StoredFile{}
	}
	var out []core.StoredFile
	if json.Unmarshal([]byte(raw), &out) != nil || out == nil {
		return []core.StoredFile{}
	}
	return out
}

func notePageDisplayName(p *core.NotePage) string {
	if p == nil {
		return "Untitled"
	}
	if len(p.TitleContent) > 0 {
		if s := strings.TrimSpace(core.InlinePlainText(p.TitleContent)); s != "" {
			return s
		}
	}
	if s := strings.TrimSpace(p.Title); s != "" {
		return s
	}
	return "Untitled"
}

func extractTitleFromRawPage(rec store.Row) string {
	if rec == nil {
		return ""
	}
	runs := core.ContentOfRuns(rec["title_content"])
	if len(runs) > 0 {
		if s := strings.TrimSpace(core.InlinePlainText(runs)); s != "" {
			return s
		}
	}
	if s := strings.TrimSpace(strVal(rec["title"])); s != "" {
		return s
	}
	return "Untitled"
}

func lookupUserQ(q store.Querier, userID string) *store.User {
	var id, handle, displayName, siteRole string
	var createdAt sql.NullString
	if q.QueryRow("SELECT id, handle, display_name, site_role, created_at FROM users WHERE id=?", userID).
		Scan(&id, &handle, &displayName, &siteRole, &createdAt) != nil {
		return nil
	}
	var avURL *string
	var avPath string
	if q.QueryRow("SELECT path FROM avatars WHERE user_id=?", userID).Scan(&avPath) == nil && avPath != "" {
		u := fmt.Sprintf("/api/account/avatars/%s/%s", url.PathEscape(userID), url.PathEscape(avPath))
		avURL = &u
	} else {
		var provID string
		if q.QueryRow("SELECT provider_user_id FROM oauth_identities WHERE provider='github' AND user_id=?", userID).Scan(&provID) == nil && provID != "" {
			u := fmt.Sprintf("https://avatars.githubusercontent.com/u/%s?s=96", url.QueryEscape(provID))
			avURL = &u
		}
	}
	var createdPtr *string
	if createdAt.Valid {
		c := createdAt.String
		createdPtr = &c
	}
	return &store.User{
		ID: id, Handle: handle, DisplayName: displayName, AvatarURL: avURL, SiteRole: siteRole, CreatedAt: createdPtr,
	}
}

func pageAncestryIDsQ(st *store.Store, q store.Querier, scope, pageID string) []string {
	var ids []string
	seen := map[string]bool{}
	cur := pageID
	for cur != "" && !seen[cur] {
		seen[cur] = true
		ids = append(ids, cur)
		rec, _ := st.RecordQ(q, scope, "pages", cur)
		if rec == nil {
			break
		}
		cur = strVal(rec["parent_id"])
	}
	return ids
}

func isPagePublicChatOpenQ(st *store.Store, q store.Querier, scope, pageID string) bool {
	anc := pageAncestryIDsQ(st, q, scope, pageID)
	if len(anc) == 0 {
		return false
	}
	marks, args := inPlaceholders(anc)
	args = append([]any{scope}, args...)
	var one int
	return q.QueryRow(
		"SELECT 1 FROM shares WHERE scope=? AND page_id IN ("+marks+") AND COALESCE(chat_mode,'open')='open' LIMIT 1",
		args...,
	).Scan(&one) == nil
}

// BlockQuoteCountsQ builds blockId -> quote message count for a page.
func BlockQuoteCountsQ(q store.Querier, scope, pageID string) map[string]int {
	counts := map[string]int{}
	rows, err := q.Query(
		"SELECT quote_block_id, COUNT(*) FROM page_messages WHERE scope=? AND page_id=? AND quote_block_id IS NOT NULL GROUP BY quote_block_id",
		scope, pageID,
	)
	if err != nil {
		return counts
	}
	defer rows.Close()
	for rows.Next() {
		var bid sql.NullString
		var n int
		if rows.Scan(&bid, &n) == nil && bid.Valid && bid.String != "" {
			counts[bid.String] = n
		}
	}
	return counts
}

// PublicChatFileRefs collects attachment file refs used by public-visible chat messages.
func PublicChatFileRefs(st *store.Store, scope string, pageIDs []string) []core.StoredFile {
	if len(pageIDs) == 0 {
		return nil
	}
	var refs []core.StoredFile
	_ = st.WithLock(func() error {
		for i := 0; i < len(pageIDs); i += 400 {
			end := min(i+400, len(pageIDs))
			marks, args := inPlaceholders(pageIDs[i:end])
			args = append([]any{scope}, args...)
			rows, err := st.DB.Query(
				"SELECT attachments_json FROM page_messages WHERE scope=? AND page_id IN ("+marks+") AND attachments_json != '[]'",
				args...,
			)
			if err != nil {
				continue
			}
			for rows.Next() {
				var raw string
				if rows.Scan(&raw) == nil {
					for _, f := range parseStoredFilesJSON(raw) {
						if f.Path != "" && f.Owner != "" && f.Name != "" {
							refs = append(refs, f)
						}
					}
				}
			}
			rows.Close()
		}
		return nil
	})
	return refs
}

// ChatCountsForPages returns pageId -> message count across pageIDs in scope.
func ChatCountsForPages(st *store.Store, scope string, pageIDs []string) map[string]int {
	counts := map[string]int{}
	if len(pageIDs) == 0 {
		return counts
	}
	_ = st.WithLock(func() error {
		for i := 0; i < len(pageIDs); i += 400 {
			end := min(i+400, len(pageIDs))
			marks, args := inPlaceholders(pageIDs[i:end])
			args = append([]any{scope}, args...)
			rows, err := st.DB.Query(
				"SELECT page_id, COUNT(*) FROM page_messages WHERE scope=? AND page_id IN ("+marks+") GROUP BY page_id",
				args...,
			)
			if err != nil {
				continue
			}
			for rows.Next() {
				var pid string
				var n int
				if rows.Scan(&pid, &n) == nil {
					counts[pid] = n
				}
			}
			rows.Close()
		}
		return nil
	})
	return counts
}

// WorkspacePermissionsQ computes effective chat permissions for who on (scope, pageID).
func WorkspacePermissionsQ(st *store.Store, q store.Querier, who store.Actor, scope, pageID string, archived bool) (WorkspaceChatPermissions, error) {
	role := "owner"
	if !strings.HasPrefix(scope, "user:") {
		var err error
		role, err = st.RoleQ(q, who, scope)
		if err != nil {
			return WorkspaceChatPermissions{}, err
		}
	}
	publicOpen := isPagePublicChatOpenQ(st, q, scope, pageID)
	if archived || who.TokenAccess == "read" {
		return WorkspaceChatPermissions{Role: role, PublicChatOpen: publicOpen}, nil
	}
	isEditor := role == "owner" || role == "admin" || role == "editor"
	isManager := role == "owner" || role == "admin"
	return WorkspaceChatPermissions{
		Role:              role,
		CanPost:           isEditor || (role == "viewer" && publicOpen),
		CanUpload:         isEditor,
		CanManage:         isManager,
		CanPin:            isEditor,
		CanMentionMembers: isEditor,
		PublicChatOpen:    publicOpen,
	}, nil
}

func inPlaceholders(items []string) (string, []any) {
	marks := make([]string, len(items))
	args := make([]any, len(items))
	for i, v := range items {
		marks[i] = "?"
		args[i] = v
	}
	return strings.Join(marks, ","), args
}

func sliceRunes(s string, maxLen int) string {
	r := []rune(s)
	if len(r) <= maxLen {
		return s
	}
	return string(r[:maxLen])
}

func foldSearch(s string) string {
	return search.FoldSearch(s)
}

func nullStrPtr(ns sql.NullString) *string {
	if !ns.Valid || ns.String == "" {
		return nil
	}
	s := ns.String
	return &s
}

func tokenMatchesScope(ownerUserID, canonicalScope string, rawAllowed sql.NullString) bool {
	allowed := parseAllowedScopes(rawAllowed)
	if allowed == nil {
		return true
	}
	ext := canonicalScope
	if canonicalScope == "user:"+ownerUserID {
		ext = "personal"
	}
	for _, item := range allowed {
		if item == ext {
			return true
		}
	}
	return false
}
