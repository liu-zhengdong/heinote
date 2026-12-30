package chatnet

import (
	"database/sql"
	"encoding/json"
	"slices"
	"sort"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/core"
	"github.com/liu-zhengdong/heinote/backend/internal/search"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

// SearchWorkspaceChatMessages delegates to backend/internal/search using the derived FTS5 chat index.
func (s *Service) SearchWorkspaceChatMessages(who store.Actor, query, wantedScope string) ([]search.ChatSearchMatch, error) {
	var scopes []string
	err := s.deps.Store.WithLock(func() error {
		if wantedScope != "" {
			if s.deps.Store.ScopeAllowed(who, wantedScope) {
				scopes = append(scopes, wantedScope)
			}
			return nil
		}
		if s.deps.Store.ScopeAllowed(who, "personal") {
			scopes = append(scopes, "user:"+who.User.ID)
		}
		rows, err := s.deps.Store.DB.Query("SELECT space_id FROM members WHERE user_id=?", who.User.ID)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var sid string
			if rows.Scan(&sid) == nil && s.deps.Store.ScopeAllowed(who, sid) {
				scopes = append(scopes, sid)
			}
		}
		return rows.Err()
	})
	if err != nil || len(scopes) == 0 {
		return nil, err
	}
	return search.SearchWorkspaceChatMessages(s.deps.Store.DB, s.deps.Store.Search, scopes, query)
}

// PublicChatSearchHit matches GET /api/public/:token/messages/search hit entries.
type PublicChatSearchHit struct {
	PageID     string `json:"pageId"`
	MessageID  string `json:"messageId"`
	AuthorName string `json:"authorName"`
	Excerpt    string `json:"excerpt"`
	CreatedAt  string `json:"createdAt"`
}

func (h *chatHandler) searchPublicChatMessages(token, query string) ([]PublicChatSearchHit, error) {
	q := foldSearch(strings.TrimSpace(query))
	if q == "" {
		return []PublicChatSearchHit{}, nil
	}
	pub, err := h.resolvePublicTree(token)
	if err != nil {
		return nil, err
	}
	if NormalizeChatMode(pub.ChatMode) == "hidden" {
		return []PublicChatSearchHit{}, nil
	}
	allowedPages := make(map[string]*core.NotePage, len(pub.Pages))
	allowedIDs := make(map[string]bool, len(pub.Pages))
	pageIDList := make([]string, 0, len(pub.Pages))
	for _, p := range pub.Pages {
		allowedPages[p.ID] = p
		allowedIDs[p.ID] = true
		pageIDList = append(pageIDList, p.ID)
	}
	if len(pageIDList) == 0 {
		return []PublicChatSearchHit{}, nil
	}

	mayMatchRedacted := strings.Contains("私密页面", q)
	var candidateIDs []string
	if !mayMatchRedacted && h.svc.deps.Store.Search != nil {
		cands, err := h.svc.deps.Store.Search.FindChatCandidates([]string{pub.Scope}, q)
		if err == nil {
			for _, c := range cands {
				if allowedIDs[c.PageID] {
					candidateIDs = append(candidateIDs, c.MessageID)
				}
			}
		}
	}

	var results []PublicChatSearchHit
	err = h.svc.deps.Store.WithLock(func() error {
		db := h.svc.deps.Store.DB
		var rows []messageRow
		if !mayMatchRedacted && h.svc.deps.Store.Search != nil {
			for i := 0; i < len(candidateIDs); i += 400 {
				end := min(i+400, len(candidateIDs))
				marks, args := inPlaceholders(candidateIDs[i:end])
				part, err := queryMessageRowsQ(db, "SELECT "+msgSelectCols+" FROM page_messages WHERE id IN ("+marks+")", args...)
				if err == nil {
					rows = append(rows, part...)
				}
			}
		} else {
			for i := 0; i < len(pageIDList); i += 400 {
				end := min(i+400, len(pageIDList))
				marks, args := inPlaceholders(pageIDList[i:end])
				args = append([]any{pub.Scope}, args...)
				part, err := queryMessageRowsQ(db, "SELECT "+msgSelectCols+" FROM page_messages WHERE scope=? AND page_id IN ("+marks+") ORDER BY created_at DESC", args...)
				if err == nil {
					rows = append(rows, part...)
				}
			}
		}
		sort.Slice(rows, func(i, j int) bool { return rows[i].createdAt > rows[j].createdAt })

		userCache := map[string]*store.User{}
		getUser := func(uid string) *store.User {
			if u, ok := userCache[uid]; ok {
				return u
			}
			u := lookupUserQ(db, uid)
			userCache[uid] = u
			return u
		}
		seenPages := map[string]bool{}
		for _, row := range rows {
			if seenPages[row.pageID] {
				continue
			}
			redacted := RedactPrivatePagesInBody(row.body, allowedIDs)
			plain := FormatChatPlainText(
				redacted,
				func(pid string) string {
					if p := allowedPages[pid]; p != nil {
						return notePageDisplayName(p)
					}
					return ""
				},
				func(uid, fb string) string {
					if u := getUser(uid); u != nil && u.DisplayName != "" {
						return u.DisplayName
					}
					return nonEmptyOr(fb, "用户")
				},
				nil,
			)
			hitText := ""
			if strings.Contains(foldSearch(plain), q) {
				hitText = plain
			} else if row.quotePreview.Valid && strings.Contains(foldSearch(row.quotePreview.String), q) {
				hitText = row.quotePreview.String
			}
			if hitText == "" {
				continue
			}
			seenPages[row.pageID] = true
			results = append(results, PublicChatSearchHit{
				PageID:     row.pageID,
				MessageID:  row.id,
				AuthorName: resolveAuthorNameQ(getUser, row),
				Excerpt:    sliceRunes(hitText, 100),
				CreatedAt:  row.createdAt,
			})
		}
		return nil
	})
	if results == nil {
		results = []PublicChatSearchHit{}
	}
	return results, err
}

func accumulateUnreadRowQ(
	st *store.Store, db store.Querier, userID string, spaceNames, replyAuthors map[string]string,
	getUser func(string) *store.User, grouped map[string]*ChatUnreadItem, row messageRow,
) {
	rec, _ := st.RecordQ(db, row.scope, "pages", row.pageID)
	if rec == nil || rec["purging"] == true || !SupportsPageChat(strVal(rec["kind"])) {
		return
	}
	archived, purging := pageTrashStateQ(st, db, row.scope, row.pageID)
	if archived || purging {
		return
	}
	spaceID := "personal"
	if !strings.HasPrefix(row.scope, "user:") && st.KnowledgeBaseQ(db, row.scope) != nil {
		spaceID = row.scope
	}

	isMention := slices.Contains(ExtractMentionedUserIDs(row.body), userID)
	if !isMention && row.mentionsJSON != "" && row.mentionsJSON != "[]" {
		var parsed []struct {
			Kind   string `json:"kind"`
			UserID string `json:"userId"`
		}
		if json.Unmarshal([]byte(row.mentionsJSON), &parsed) == nil {
			for _, m := range parsed {
				if m.Kind == "user" && m.UserID == userID {
					isMention = true
					break
				}
			}
		}
	}
	isReply := row.replyToID.Valid && replyAuthors[row.replyToID.String] == userID
	isPublic := row.source == "public"

	key := row.scope + "\x00" + row.pageID
	if existing := grouped[key]; existing != nil {
		existing.UnreadCount++
		if isMention {
			existing.MentionCount++
		}
		if isReply {
			existing.ReplyCount++
		}
		if isPublic {
			existing.PublicCount++
		}
		return
	}
	files := parseStoredFilesJSON(row.attachmentsJSON)
	plain := FormatChatPlainText(
		row.body,
		func(pid string) string {
			r, _ := st.RecordQ(db, row.scope, "pages", pid)
			return extractTitleFromRawPage(r)
		},
		func(uid, fb string) string {
			if u := getUser(uid); u != nil && u.DisplayName != "" {
				return u.DisplayName
			}
			return nonEmptyOr(fb, "用户")
		},
		nil,
	)
	excerpt := plain
	if excerpt == "" && len(files) > 0 {
		excerpt = "[附件] " + files[0].Name
	}
	src := "workspace"
	if isPublic {
		src = "public"
	}
	item := &ChatUnreadItem{
		PageID: row.pageID, Scope: externalScope(row.scope), SpaceID: spaceID,
		SpaceName: nonEmptyOr(spaceNames[row.scope], row.scope),
		PageTitle: extractTitleFromRawPage(rec), PageIcon: strVal(rec["icon"]),
		UnreadCount: 1, LatestMessageID: row.id, LatestAuthorName: resolveAuthorNameQ(getUser, row),
		LatestExcerpt: sliceRunes(excerpt, 90), LatestSource: src, LatestAt: row.createdAt,
	}
	if isMention {
		item.MentionCount = 1
	}
	if isReply {
		item.ReplyCount = 1
	}
	if isPublic {
		item.PublicCount = 1
	}
	grouped[key] = item
}

func (h *chatHandler) getChatUnreadSummary(who store.Actor) (ChatUnreadSummary, error) {
	summary := ChatUnreadSummary{Pages: []ChatUnreadItem{}}
	st := h.svc.deps.Store
	err := st.WithLock(func() error {
		db := st.DB
		userID := who.User.ID
		var scopes []string
		spaceNames := map[string]string{}
		if st.ScopeAllowed(who, "personal") {
			scopes = append(scopes, "user:"+userID)
			spaceNames["user:"+userID] = "个人空间"
		}
		srows, err := db.Query("SELECT s.id, s.name FROM spaces s JOIN members m ON s.id=m.space_id WHERE m.user_id=?", userID)
		if err != nil {
			return err
		}
		for srows.Next() {
			var sid, name string
			if srows.Scan(&sid, &name) == nil && st.ScopeAllowed(who, sid) {
				scopes = append(scopes, sid)
				spaceNames[sid] = name
			}
		}
		srows.Close()
		if len(scopes) == 0 {
			return nil
		}

		marks, scopeArgs := inPlaceholders(scopes)
		args := make([]any, 0, len(scopeArgs)+2)
		args = append(args, userID)
		args = append(args, scopeArgs...)
		args = append(args, userID)

		rows, err := queryMessageRowsQ(db, `
			SELECT m.id, m.scope, m.page_id, m.author_user_id, m.author_token_id, m.author_name, m.author_avatar,
			       m.source, m.body, m.mentions_json, m.attachments_json, m.reply_to_id, m.quote_block_id, m.quote_preview,
			       m.quote_snapshot_json, m.pinned, m.pinned_at, m.pinned_by, m.edited_at, m.agent_hop, m.created_at
			FROM page_messages m
			LEFT JOIN page_chat_reads r ON r.user_id=? AND r.scope=m.scope AND r.page_id=m.page_id
			WHERE m.scope IN (`+marks+`)
			  AND (r.last_read_at IS NULL OR m.created_at > r.last_read_at)
			  AND NOT (m.author_user_id=? AND m.author_token_id IS NULL)
			ORDER BY m.created_at DESC`, args...)
		if err != nil || len(rows) == 0 {
			return err
		}

		replySeen := map[string]bool{}
		var replyIDs []string
		for _, r := range rows {
			if r.replyToID.Valid && r.replyToID.String != "" && !replySeen[r.replyToID.String] {
				replySeen[r.replyToID.String] = true
				replyIDs = append(replyIDs, r.replyToID.String)
			}
		}
		replyAuthors := map[string]string{}
		for i := 0; i < len(replyIDs); i += 400 {
			end := min(i+400, len(replyIDs))
			rMarks, rArgs := inPlaceholders(replyIDs[i:end])
			rr, err := db.Query("SELECT id, author_user_id FROM page_messages WHERE id IN ("+rMarks+")", rArgs...)
			if err != nil {
				continue
			}
			for rr.Next() {
				var id, uid string
				if rr.Scan(&id, &uid) == nil {
					replyAuthors[id] = uid
				}
			}
			rr.Close()
		}

		userCache := map[string]*store.User{}
		getUser := func(uid string) *store.User {
			if u, ok := userCache[uid]; ok {
				return u
			}
			u := lookupUserQ(db, uid)
			userCache[uid] = u
			return u
		}

		grouped := map[string]*ChatUnreadItem{}
		for _, row := range rows {
			accumulateUnreadRowQ(st, db, userID, spaceNames, replyAuthors, getUser, grouped, row)
		}
		for _, item := range grouped {
			summary.Pages = append(summary.Pages, *item)
			summary.TotalUnread += item.UnreadCount
			summary.TotalMentions += item.MentionCount
		}
		sort.Slice(summary.Pages, func(i, j int) bool { return summary.Pages[i].LatestAt > summary.Pages[j].LatestAt })
		return nil
	})
	return summary, err
}

type agentTokenRow struct {
	id, userID, name string
	displayName      sql.NullString
	avatar           sql.NullString
	allowedScopes    sql.NullString
	whEnabled        int
	whURL, whSecret  sql.NullString
	whShared         int
	ownerName        string
}

func queryAgentTokensQ(q store.Querier, scope, viewerUserID string, excludeEmbedOAuth bool) []agentTokenRow {
	extraFilter := ""
	if excludeEmbedOAuth {
		extraFilter = " AND COALESCE(t.embed, 0) = 0 AND NOT EXISTS (SELECT 1 FROM oauth_grants g WHERE g.token_id = t.id)"
	}
	var rows *sql.Rows
	var err error
	if strings.HasPrefix(scope, "user:") {
		ownerID := strings.TrimPrefix(scope, "user:")
		if ownerID != viewerUserID {
			return nil
		}
		rows, err = q.Query(`
			SELECT t.id, t.user_id, t.name, t.display_name, t.avatar, t.allowed_scopes,
			       t.webhook_enabled, t.webhook_url, t.webhook_secret, t.webhook_shared_trigger, u.display_name
			FROM tokens t JOIN users u ON u.id = t.user_id
			WHERE t.user_id = ? AND t.device_id IS NULL`+extraFilter+`
			ORDER BY t.created_at ASC`, ownerID)
	} else {
		rows, err = q.Query(`
			SELECT t.id, t.user_id, t.name, t.display_name, t.avatar, t.allowed_scopes,
			       t.webhook_enabled, t.webhook_url, t.webhook_secret, t.webhook_shared_trigger, u.display_name
			FROM tokens t
			JOIN members m ON m.user_id = t.user_id AND m.space_id = ?
			JOIN users u ON u.id = t.user_id
			WHERE t.device_id IS NULL`+extraFilter+`
			  AND (t.user_id = ? OR t.webhook_shared_trigger = 1)
			ORDER BY CASE WHEN t.user_id = ? THEN 0 ELSE 1 END, t.created_at ASC`,
			scope, viewerUserID, viewerUserID)
	}
	if err != nil {
		return nil
	}
	defer rows.Close()
	var out []agentTokenRow
	for rows.Next() {
		var r agentTokenRow
		if rows.Scan(&r.id, &r.userID, &r.name, &r.displayName, &r.avatar, &r.allowedScopes, &r.whEnabled, &r.whURL, &r.whSecret, &r.whShared, &r.ownerName) == nil {
			out = append(out, r)
		}
	}
	return out
}

func (h *chatHandler) listDiscoverableAgents(who store.Actor, requestedSpace string) (map[string]any, error) {
	st := h.svc.deps.Store
	agents := make([]DiscoverableAgentDTO, 0)
	byIdx := map[string]int{}

	err := st.WithLock(func() error {
		db := st.DB
		var targetScopes []string
		if trimmed := strings.TrimSpace(requestedSpace); trimmed != "" {
			reqScope := trimmed
			if reqScope != "personal" {
				reqScope = trimmed
			}
			canonical, err := st.ScopeQ(db, who, reqScope, false)
			if err != nil {
				return err
			}
			targetScopes = append(targetScopes, canonical)
		} else {
			if st.ScopeAllowed(who, "personal") {
				targetScopes = append(targetScopes, "user:"+who.User.ID)
			}
			rows, err := db.Query("SELECT space_id FROM members WHERE user_id=?", who.User.ID)
			if err == nil {
				for rows.Next() {
					var sid string
					if rows.Scan(&sid) == nil && st.ScopeAllowed(who, sid) {
						targetScopes = append(targetScopes, sid)
					}
				}
				rows.Close()
			}
		}

		for _, canonical := range targetScopes {
			extScope := externalScope(canonical)
			for _, row := range queryAgentTokensQ(db, canonical, who.User.ID, false) {
				if !tokenMatchesScope(row.userID, canonical, row.allowedScopes) {
					continue
				}
				if idx, ok := byIdx[row.id]; ok {
					if !slices.Contains(agents[idx].Scopes, extScope) {
						agents[idx].Scopes = append(agents[idx].Scopes, extScope)
					}
					continue
				}
				isOwn := row.userID == who.User.ID
				isSelf := who.TokenID != "" && who.TokenID == row.id
				shared := row.whShared == 1
				whReady := row.whEnabled == 1 && row.whURL.Valid && row.whURL.String != "" && row.whSecret.Valid && row.whSecret.String != ""
				sseOnline := h.svc.Webhooks.IsTokenSSEOnline(row.id)
				channel := "offline"
				if sseOnline {
					channel = "sse"
				} else if whReady {
					channel = "webhook"
				}
				byIdx[row.id] = len(agents)
				agents = append(agents, DiscoverableAgentDTO{
					TokenID: row.id, Name: row.name, DisplayName: nonEmptyOr(row.displayName.String, row.name),
					Avatar: nonEmptyOr(row.avatar.String, "initial"), OwnerUserID: row.userID, OwnerName: row.ownerName,
					IsOwn: isOwn, IsSelf: isSelf, SharedTrigger: shared, WebhookEnabled: whReady,
					CanMention: !isSelf && (isOwn || shared), Scopes: []string{extScope},
					Kind: "token", Online: sseOnline || whReady, Channel: channel,
				})
			}
			if h.svc.deps.Runners != nil {
				for _, c := range h.svc.deps.Runners.ListMentionableForScope(who, canonical) {
					if idx, ok := byIdx[c.TokenID]; ok {
						if !slices.Contains(agents[idx].Scopes, extScope) {
							agents[idx].Scopes = append(agents[idx].Scopes, extScope)
						}
						continue
					}
					isSelf := who.TokenID != "" && who.TokenID == c.TokenID
					byIdx[c.TokenID] = len(agents)
					agents = append(agents, DiscoverableAgentDTO{
						TokenID: c.TokenID, Name: c.Name, DisplayName: c.Name, Avatar: c.Avatar,
						OwnerUserID: c.OwnerUserID, OwnerName: c.OwnerName, IsOwn: c.IsOwn, IsSelf: isSelf,
						SharedTrigger: c.SharedTrigger, CanMention: !isSelf, Scopes: []string{extScope},
						Kind: "runner", Online: true, Channel: "runner", DeviceName: c.DeviceName, Adapter: c.Adapter,
					})
				}
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	scopeLabel := "all"
	if t := strings.TrimSpace(requestedSpace); t != "" {
		scopeLabel = t
	}
	return map[string]any{"scope": scopeLabel, "agents": agents}, nil
}

func (h *chatHandler) listMentionableAgentsQ(q store.Querier, who store.Actor, scope string, canMentionMembers bool) []ChatAgentCandidate {
	if !canMentionMembers {
		return []ChatAgentCandidate{}
	}
	rows := queryAgentTokensQ(q, scope, who.User.ID, true)
	out := make([]ChatAgentCandidate, 0, len(rows))
	if h.svc.deps.Runners != nil {
		out = append(out, h.svc.deps.Runners.ListMentionableForScope(who, scope)...)
	}
	for _, row := range rows {
		if !tokenMatchesScope(row.userID, scope, row.allowedScopes) {
			continue
		}
		if who.TokenID != "" && who.TokenID == row.id {
			continue
		}
		whReady := row.whEnabled == 1 && row.whURL.Valid && row.whURL.String != "" && row.whSecret.Valid && row.whSecret.String != ""
		sseOnline := h.svc.Webhooks.IsTokenSSEOnline(row.id)
		channel := "offline"
		if sseOnline {
			channel = "sse"
		} else if whReady {
			channel = "webhook"
		}
		out = append(out, ChatAgentCandidate{
			TokenID: row.id, Name: nonEmptyOr(row.displayName.String, row.name),
			Avatar: nonEmptyOr(row.avatar.String, "initial"), OwnerUserID: row.userID, OwnerName: row.ownerName,
			IsOwn: row.userID == who.User.ID, SharedTrigger: row.whShared == 1,
			Kind: "token", Online: sseOnline || whReady, Channel: channel,
		})
	}
	rank := func(ch string) int {
		switch ch {
		case "runner":
			return 0
		case "sse":
			return 1
		case "webhook":
			return 2
		default:
			return 3
		}
	}
	sort.SliceStable(out, func(i, j int) bool {
		ri, rj := rank(out[i].Channel), rank(out[j].Channel)
		if ri != rj {
			return ri < rj
		}
		if out[i].IsOwn != out[j].IsOwn {
			return out[i].IsOwn
		}
		return out[i].Name < out[j].Name
	})
	return out
}
