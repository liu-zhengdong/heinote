package chatnet

import (
	"database/sql"
	"encoding/json"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/core"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

func locateReadablePageQ(st *store.Store, q store.Querier, who store.Actor, pageID string) (store.Row, string) {
	personal := "user:" + who.User.ID
	if st.ScopeAllowed(who, "personal") {
		if rec, _ := st.RecordQ(q, personal, "pages", pageID); rec != nil {
			if shareSpace := strVal(rec["share_space_id"]); shareSpace != "" {
				if _, err := st.RoleQ(q, who, shareSpace); err == nil {
					if sharedRec, _ := st.RecordQ(q, shareSpace, "pages", pageID); sharedRec != nil {
						return sharedRec, shareSpace
					}
				}
			}
			return rec, personal
		}
	}
	rows, err := q.Query("SELECT space_id FROM members WHERE user_id=?", who.User.ID)
	if err != nil {
		return nil, ""
	}
	var spaces []string
	for rows.Next() {
		var sid string
		if rows.Scan(&sid) == nil && st.ScopeAllowed(who, sid) {
			spaces = append(spaces, sid)
		}
	}
	rows.Close()
	for _, sid := range spaces {
		if rec, _ := st.RecordQ(q, sid, "pages", pageID); rec != nil {
			return rec, sid
		}
	}
	return nil, ""
}

func pageTrashStateQ(st *store.Store, q store.Querier, scope, pageID string) (archived, purging bool) {
	seen := map[string]bool{}
	cur := pageID
	for cur != "" && !seen[cur] {
		seen[cur] = true
		rec, _ := st.RecordQ(q, scope, "pages", cur)
		if rec == nil {
			break
		}
		if rec["purging"] == true {
			purging = true
		}
		if rec["archived"] == true {
			archived = true
		}
		cur = strVal(rec["parent_id"])
	}
	return archived, purging
}

func resolveChatPageQ(st *store.Store, q store.Querier, who store.Actor, pageID string) (scope string, rec store.Row, archived bool, err error) {
	rec, scope = locateReadablePageQ(st, q, who, pageID)
	if rec == nil || scope == "" {
		return "", nil, false, httpx.Fail(404, "页面不存在。", "not_found")
	}
	if !SupportsPageChat(strVal(rec["kind"])) {
		return "", nil, false, httpx.Fail(400, "该类型页面不支持聊天室。", "chat_unsupported")
	}
	archived, purging := pageTrashStateQ(st, q, scope, pageID)
	if purging {
		return "", nil, false, httpx.Fail(404, "页面不存在。", "not_found")
	}
	return scope, rec, archived, nil
}

func (h *chatHandler) listPageQuotes(who store.Actor, pageID string) (map[string]any, error) {
	st := h.svc.deps.Store
	var out map[string]any
	err := st.WithLock(func() error {
		db := st.DB
		scope, _, _, err := resolveChatPageQ(st, db, who, pageID)
		if err != nil {
			return err
		}
		rows, err := queryMessageRowsQ(db,
			"SELECT "+msgSelectCols+" FROM page_messages WHERE scope=? AND page_id=? AND quote_block_id IS NOT NULL ORDER BY created_at ASC, id ASC",
			scope, pageID)
		if err != nil {
			return err
		}
		var totalCount int
		_ = db.QueryRow("SELECT COUNT(*) FROM page_messages WHERE scope=? AND page_id=?", scope, pageID).Scan(&totalCount)
		var lastReadAt string
		_ = db.QueryRow("SELECT last_read_at FROM page_chat_reads WHERE user_id=? AND scope=? AND page_id=?", who.User.ID, scope, pageID).Scan(&lastReadAt)
		out = map[string]any{
			"pageId":     pageID,
			"scope":      externalScope(scope),
			"totalCount": totalCount,
			"quotes":     hydrateQuoteItemsQ(st, db, rows, scope, who.User.ID, lastReadAt, false, nil),
		}
		return nil
	})
	return out, err
}

func (h *chatHandler) listPageMessages(who store.Actor, pageID string, opts listMessagesOpts) (map[string]any, error) {
	if opts.limit <= 0 {
		opts.limit = defaultChatLimit
	}
	if opts.limit > maxChatLimit {
		opts.limit = maxChatLimit
	}
	opts.q = foldSearch(strings.TrimSpace(opts.q))

	st := h.svc.deps.Store
	var out map[string]any
	err := st.WithLock(func() error {
		db := st.DB
		scope, _, archived, err := resolveChatPageQ(st, db, who, pageID)
		if err != nil {
			return err
		}
		perms, err := WorkspacePermissionsQ(st, db, who, scope, pageID, archived)
		if err != nil {
			return err
		}
		win, err := queryWorkspaceWindowQ(st, db, scope, pageID, opts)
		if err != nil {
			return err
		}
		pinnedRows, err := queryMessageRowsQ(db,
			"SELECT "+msgSelectCols+" FROM page_messages WHERE scope=? AND page_id=? AND pinned=1 ORDER BY pinned_at DESC, created_at DESC",
			scope, pageID)
		if err != nil {
			return err
		}
		var totalCount int
		_ = db.QueryRow("SELECT COUNT(*) FROM page_messages WHERE scope=? AND page_id=?", scope, pageID).Scan(&totalCount)
		var lastReadAt string
		var lastReadMsgID sql.NullString
		_ = db.QueryRow("SELECT last_read_at, last_read_message_id FROM page_chat_reads WHERE user_id=? AND scope=? AND page_id=?", who.User.ID, scope, pageID).Scan(&lastReadAt, &lastReadMsgID)
		var unreadCount int
		_ = db.QueryRow(`
			SELECT COUNT(*) FROM page_messages
			WHERE scope=? AND page_id=? AND (? = '' OR created_at > ?)
			  AND NOT (author_user_id=? AND author_token_id IS NULL)`,
			scope, pageID, lastReadAt, lastReadAt, who.User.ID).Scan(&unreadCount)

		hctx := hydrateContext{
			scope: scope, viewerUserID: who.User.ID, viewerActor: &who,
			canManage: perms.CanManage, canPin: perms.CanPin, canEditOwn: perms.CanPost,
			publicMode: false, isTokenSSEOnline: h.svc.Webhooks.IsTokenSSEOnline, runners: h.svc.deps.Runners,
		}
		activeRuns := []map[string]any{}
		if h.svc.deps.Runners != nil {
			if runs := h.svc.deps.Runners.ListActiveRuns(scope, pageID); runs != nil {
				activeRuns = runs
			}
		}
		out = map[string]any{
			"pageId":            pageID,
			"scope":             externalScope(scope),
			"messages":          hydrateMessagesQ(st, db, win.rows, hctx),
			"pinnedMessages":    hydrateMessagesQ(st, db, pinnedRows, hctx),
			"hasMore":           win.hasMore,
			"nextBefore":        win.nextBefore,
			"totalCount":        totalCount,
			"unreadCount":       unreadCount,
			"lastReadMessageId": nullStrPtr(lastReadMsgID),
			"blockCounts":       BlockQuoteCountsQ(db, scope, pageID),
			"canPost":           perms.CanPost,
			"canUpload":         perms.CanUpload,
			"canManage":         perms.CanManage,
			"canMentionMembers": perms.CanMentionMembers,
			"publicChatOpen":    perms.PublicChatOpen,
			"agents":            h.listMentionableAgentsQ(db, who, scope, perms.CanMentionMembers),
			"activeRuns":        activeRuns,
		}
		return nil
	})
	return out, err
}

type createMessageInput struct {
	Body          string             `json:"body"`
	Attachments   []core.StoredFile  `json:"attachments"`
	ReplyToID     *string            `json:"replyToId"`
	QuoteBlockID  *string            `json:"quoteBlockId"`
	QuotePreview  *string            `json:"quotePreview"`
	QuoteSnapshot *ChatQuoteSnapshot `json:"quoteSnapshot"`
}

func validateQuoteSnapshot(snap *ChatQuoteSnapshot) error {
	if snap == nil {
		return nil
	}
	snap.Selected = strings.TrimSpace(snap.Selected)
	snap.BlockText = strings.TrimSpace(snap.BlockText)
	if snap.Selected == "" || len([]rune(snap.Selected)) > 400 {
		return badReq("引用选中文本无效。")
	}
	if snap.BlockText == "" || len([]rune(snap.BlockText)) > 1200 {
		return badReq("引用段落文本无效。")
	}
	return nil
}

func resolveReplyAndHopQ(q store.Querier, scope, pageID string, who store.Actor, replyToID *string) (replyAuthorID, replyTokenID string, agentHop int, err error) {
	var replyHop *int
	if replyToID != nil && *replyToID != "" {
		var uid string
		var tok sql.NullString
		var hop int
		if q.QueryRow("SELECT author_user_id, author_token_id, agent_hop FROM page_messages WHERE scope=? AND page_id=? AND id=?", scope, pageID, *replyToID).Scan(&uid, &tok, &hop) != nil {
			return "", "", 0, httpx.Fail(404, "被回复的消息不存在。", "reply_not_found")
		}
		replyAuthorID = uid
		replyTokenID = tok.String
		hVal := 0
		if tok.Valid && tok.String != "" {
			hVal = max(1, hop)
		}
		replyHop = &hVal
	}
	if who.TokenID != "" {
		if replyHop != nil {
			agentHop = *replyHop + 1
		} else {
			var tok sql.NullString
			var hop int
			if q.QueryRow("SELECT author_token_id, agent_hop FROM page_messages WHERE scope=? AND page_id=? ORDER BY created_at DESC, id DESC LIMIT 1", scope, pageID).Scan(&tok, &hop) == nil && tok.Valid && tok.String != "" {
				agentHop = max(1, hop) + 1
			} else {
				agentHop = 1
			}
		}
	}
	return replyAuthorID, replyTokenID, agentHop, nil
}

type postedMessageMeta struct {
	dto             ChatMessageDTO
	canonical       string
	pageTitle       string
	pageKind        string
	source          string
	replyAuthorID   string
	replyTokenID    string
	agentHop        int
	mentionedUsers  []string
	mentionedAgents []string
}

func (h *chatHandler) insertWorkspaceMessageTx(tx *sql.Tx, who store.Actor, pageID, trimmedBody string, input createMessageInput) (postedMessageMeta, error) {
	st := h.svc.deps.Store
	scope, rec, archived, err := resolveChatPageQ(st, tx, who, pageID)
	if err != nil {
		return postedMessageMeta{}, err
	}
	if archived {
		return postedMessageMeta{}, httpx.Fail(409, "回收站中的页面无法发送消息，请先恢复。", "archived")
	}
	perms, err := WorkspacePermissionsQ(st, tx, who, scope, pageID, false)
	if err != nil {
		return postedMessageMeta{}, err
	}
	if !perms.CanPost {
		return postedMessageMeta{}, httpx.Fail(403, "当前权限为仅查看，无法在此页面聊天室发言。", "forbidden")
	}
	if len(input.Attachments) > 0 && !perms.CanUpload {
		return postedMessageMeta{}, httpx.Fail(403, "当前角色仅支持发送文字消息，不能上传聊天附件。", "forbidden")
	}
	replyAuthorID, replyTokenID, agentHop, err := resolveReplyAndHopQ(tx, scope, pageID, who, input.ReplyToID)
	if err != nil {
		return postedMessageMeta{}, err
	}
	attachments, err := validateAndNormalizeAttachmentsQ(tx, who, scope, input.Attachments)
	if err != nil {
		return postedMessageMeta{}, err
	}
	mentionedPages := ExtractMentionedPageIDs(trimmedBody)
	var mentionedUsers, mentionedAgents []string
	if perms.CanMentionMembers {
		mentionedUsers = ExtractMentionedUserIDs(trimmedBody)
		mentionedAgents = ExtractMentionedAgentTokenIDs(trimmedBody)
	}
	mentions := make([]map[string]string, 0, len(mentionedPages)+len(mentionedUsers)+len(mentionedAgents))
	for _, pid := range mentionedPages {
		mentions = append(mentions, map[string]string{"kind": "page", "pageId": pid})
	}
	for _, uid := range mentionedUsers {
		mentions = append(mentions, map[string]string{"kind": "user", "userId": uid})
	}
	for _, tid := range mentionedAgents {
		mentions = append(mentions, map[string]string{"kind": "agent", "tokenId": tid})
	}

	msgID, createdAt := httpx.NewUUID(), httpx.NowISO()
	authorName := nonEmptyOr(who.DisplayName, who.User.DisplayName)
	var tokArg, avArg, replyArg, qBlockArg, qPrevArg, qSnapArg any
	if who.TokenID != "" {
		tokArg = nonEmptyOr(who.AgentProfileID, who.TokenID)
		if who.Avatar != "" {
			avArg = who.Avatar
		}
	} else if who.User.AvatarURL != nil && *who.User.AvatarURL != "" {
		avArg = *who.User.AvatarURL
	}
	source := "workspace"
	if perms.Role == "viewer" {
		source = "public"
	}
	if input.ReplyToID != nil && *input.ReplyToID != "" {
		replyArg = *input.ReplyToID
	}
	if input.QuoteBlockID != nil && *input.QuoteBlockID != "" {
		qBlockArg = *input.QuoteBlockID
		if input.QuoteSnapshot != nil {
			b, _ := json.Marshal(input.QuoteSnapshot)
			qSnapArg = string(b)
		}
	}
	if input.QuotePreview != nil && strings.TrimSpace(*input.QuotePreview) != "" {
		qPrevArg = strings.TrimSpace(*input.QuotePreview)
	}
	mentionsBytes, _ := json.Marshal(mentions)
	attBytes, _ := json.Marshal(attachments)

	if _, err := tx.Exec(`
		INSERT INTO page_messages(
			id, scope, page_id, author_user_id, author_token_id, author_name, author_avatar,
			source, body, mentions_json, attachments_json, reply_to_id, quote_block_id, quote_preview,
			quote_snapshot_json, pinned, agent_hop, created_at
		) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,?,?)`,
		msgID, scope, pageID, who.User.ID, tokArg, authorName, avArg,
		source, trimmedBody, string(mentionsBytes), string(attBytes),
		replyArg, qBlockArg, qPrevArg, qSnapArg, agentHop, createdAt); err != nil {
		return postedMessageMeta{}, err
	}
	if who.TokenID == "" {
		_, _ = tx.Exec(`
			INSERT INTO page_chat_reads(user_id, scope, page_id, last_read_at, last_read_message_id)
			VALUES(?,?,?,?,?)
			ON CONFLICT(user_id, scope, page_id) DO UPDATE SET last_read_at=excluded.last_read_at, last_read_message_id=excluded.last_read_message_id`,
			who.User.ID, scope, pageID, createdAt, msgID)
	}
	inserted, err := queryMessageRowsQ(tx, "SELECT "+msgSelectCols+" FROM page_messages WHERE id=?", msgID)
	if err != nil || len(inserted) == 0 {
		return postedMessageMeta{}, err
	}
	dto := hydrateMessagesQ(st, tx, inserted, hydrateContext{
		scope: scope, viewerUserID: who.User.ID, viewerActor: &who,
		canManage: perms.CanManage, canPin: perms.CanPin, canEditOwn: perms.CanPost,
		publicMode: false, isTokenSSEOnline: h.svc.Webhooks.IsTokenSSEOnline, runners: h.svc.deps.Runners,
	})[0]
	return postedMessageMeta{
		dto: dto, canonical: scope, pageTitle: extractTitleFromRawPage(rec),
		pageKind: nonEmptyOr(strVal(rec["kind"]), "document"), source: source,
		replyAuthorID: replyAuthorID, replyTokenID: replyTokenID, agentHop: agentHop,
		mentionedUsers: mentionedUsers, mentionedAgents: mentionedAgents,
	}, nil
}

func (h *chatHandler) postWorkspaceMessage(who store.Actor, pageID string, input createMessageInput, siteURL string) (ChatMessageDTO, error) {
	if len([]rune(input.Body)) > maxWorkspaceChatBody {
		return ChatMessageDTO{}, badReq("消息内容超出长度限制。")
	}
	if err := validateQuoteSnapshot(input.QuoteSnapshot); err != nil {
		return ChatMessageDTO{}, err
	}
	trimmedBody := strings.TrimSpace(input.Body)
	if trimmedBody == "" && len(input.Attachments) == 0 {
		return ChatMessageDTO{}, httpx.Fail(400, "消息内容与附件不能同时为空。", "empty_message")
	}

	var meta postedMessageMeta
	err := h.svc.deps.Store.Transaction(func(tx *sql.Tx) error {
		var err error
		meta, err = h.insertWorkspaceMessageTx(tx, who, pageID, trimmedBody, input)
		return err
	})
	if err != nil {
		return ChatMessageDTO{}, err
	}

	if h.svc.deps.Runners != nil && who.TokenID != "" {
		h.svc.deps.Runners.MarkTokenReplied(who.TokenID, pageID)
	}
	if h.svc.deps.Hub != nil {
		excerpt := meta.dto.PlainText
		if excerpt == "" && len(meta.dto.Attachments) > 0 {
			excerpt = "[附件] " + meta.dto.Attachments[0].Name
		}
		var replyPtr any
		if meta.replyAuthorID != "" {
			replyPtr = meta.replyAuthorID
		}
		h.svc.deps.Hub.NotifyChat(meta.canonical, map[string]any{
			"type": "chat_event", "action": "created", "scope": externalScope(meta.canonical), "pageId": pageID,
			"messageId": meta.dto.ID, "message": meta.dto, "source": meta.source,
			"authorUserId": who.User.ID, "authorName": meta.dto.Author.Name,
			"excerpt":          sliceRunes(excerpt, 100),
			"mentionedUserIds": nonNilStrings(meta.mentionedUsers), "mentionedAgentTokenIds": nonNilStrings(meta.mentionedAgents),
			"replyToAuthorId": replyPtr,
		})
	}
	evt := ChatWebhookEventInput{
		CanonicalScope: meta.canonical, PageID: pageID, PageTitle: meta.pageTitle, PageKind: meta.pageKind,
		Message: meta.dto, Source: meta.source, SenderUserID: who.User.ID, SenderTokenID: who.TokenID,
		MentionedAgentTokenIDs: meta.mentionedAgents, ReplyToTokenID: meta.replyTokenID, AgentHop: meta.agentHop,
		SiteURLOverride: siteURL,
	}
	h.svc.Webhooks.EnqueueChatMessageEvent(evt)
	if h.svc.deps.OnChatWebhookEvent != nil {
		h.svc.deps.OnChatWebhookEvent(evt)
	}
	return meta.dto, nil
}

func (h *chatHandler) updateWorkspaceMessage(who store.Actor, pageID, messageID string, pinned bool) (ChatMessageDTO, error) {
	st := h.svc.deps.Store
	var dto ChatMessageDTO
	var canonical string
	err := st.Transaction(func(tx *sql.Tx) error {
		scope, _, archived, err := resolveChatPageQ(st, tx, who, pageID)
		if err != nil {
			return err
		}
		if archived {
			return httpx.Fail(409, "回收站中的页面无法修改聊天消息。", "archived")
		}
		perms, err := WorkspacePermissionsQ(st, tx, who, scope, pageID, false)
		if err != nil {
			return err
		}
		existing, err := queryMessageRowsQ(tx, "SELECT "+msgSelectCols+" FROM page_messages WHERE scope=? AND page_id=? AND id=?", scope, pageID, messageID)
		if err != nil {
			return err
		}
		if len(existing) == 0 {
			return httpx.Fail(404, "消息不存在。", "not_found")
		}
		if !perms.CanPin {
			return httpx.Fail(403, "只有可编辑成员可以置顶或取消置顶消息。", "forbidden")
		}
		pinVal := 0
		var pinAt, pinBy any
		if pinned {
			pinVal, pinAt, pinBy = 1, httpx.NowISO(), who.User.ID
		}
		if _, err := tx.Exec("UPDATE page_messages SET pinned=?, pinned_at=?, pinned_by=? WHERE id=?", pinVal, pinAt, pinBy, messageID); err != nil {
			return err
		}
		updated, err := queryMessageRowsQ(tx, "SELECT "+msgSelectCols+" FROM page_messages WHERE id=?", messageID)
		if err != nil || len(updated) == 0 {
			return err
		}
		dto = hydrateMessagesQ(st, tx, updated, hydrateContext{
			scope: scope, viewerUserID: who.User.ID, viewerActor: &who,
			canManage: perms.CanManage, canPin: perms.CanPin, canEditOwn: perms.CanPost,
		})[0]
		canonical = scope
		return nil
	})
	if err != nil {
		return ChatMessageDTO{}, err
	}
	if h.svc.deps.Hub != nil {
		h.svc.deps.Hub.NotifyChat(canonical, map[string]any{
			"type": "chat_event", "action": "updated", "scope": externalScope(canonical), "pageId": pageID,
			"messageId": messageID, "message": dto,
		})
	}
	return dto, nil
}

func (h *chatHandler) deleteWorkspaceMessage(who store.Actor, pageID, messageID string) error {
	st := h.svc.deps.Store
	var canonical string
	err := st.Transaction(func(tx *sql.Tx) error {
		scope, _, archived, err := resolveChatPageQ(st, tx, who, pageID)
		if err != nil {
			return err
		}
		if archived {
			return httpx.Fail(409, "回收站中的页面无法删除聊天消息。", "archived")
		}
		perms, err := WorkspacePermissionsQ(st, tx, who, scope, pageID, false)
		if err != nil {
			return err
		}
		existing, err := queryMessageRowsQ(tx, "SELECT "+msgSelectCols+" FROM page_messages WHERE scope=? AND page_id=? AND id=?", scope, pageID, messageID)
		if err != nil {
			return err
		}
		if len(existing) == 0 {
			return httpx.Fail(404, "消息不存在。", "not_found")
		}
		row := existing[0]
		isOwn := row.authorUserID == who.User.ID &&
			((who.TokenID != "" && row.authorTokenID.String == who.TokenID) ||
				(who.TokenID == "" && (!row.authorTokenID.Valid || row.authorTokenID.String == "" || perms.CanManage)))
		if !perms.CanManage && !(perms.CanPost && isOwn) {
			return httpx.Fail(403, "没有删除该消息的权限。", "forbidden")
		}
		if _, err := tx.Exec("DELETE FROM page_messages WHERE id=?", messageID); err != nil {
			return err
		}
		canonical = scope
		return nil
	})
	if err != nil {
		return err
	}
	if h.svc.deps.Hub != nil {
		h.svc.deps.Hub.NotifyChat(canonical, map[string]any{
			"type": "chat_event", "action": "deleted", "scope": externalScope(canonical), "pageId": pageID, "messageId": messageID,
		})
	}
	return nil
}

func (h *chatHandler) toggleWorkspaceReaction(who store.Actor, pageID, messageID, emoji string) (ChatMessageDTO, error) {
	emoji = strings.TrimSpace(emoji)
	if emoji == "" || len([]rune(emoji)) > 32 {
		return ChatMessageDTO{}, badReq("emoji 参数无效。")
	}
	st := h.svc.deps.Store
	var dto ChatMessageDTO
	var canonical string
	err := st.Transaction(func(tx *sql.Tx) error {
		scope, _, archived, err := resolveChatPageQ(st, tx, who, pageID)
		if err != nil {
			return err
		}
		if archived {
			return httpx.Fail(409, "回收站中的页面无法回应消息。", "archived")
		}
		perms, err := WorkspacePermissionsQ(st, tx, who, scope, pageID, false)
		if err != nil {
			return err
		}
		if !perms.CanPost {
			return httpx.Fail(403, "当前权限为仅查看，无法回应消息。", "forbidden")
		}
		var one int
		if tx.QueryRow("SELECT 1 FROM page_messages WHERE scope=? AND page_id=? AND id=?", scope, pageID, messageID).Scan(&one) != nil {
			return httpx.Fail(404, "消息不存在。", "not_found")
		}
		if tx.QueryRow("SELECT 1 FROM page_message_reactions WHERE message_id=? AND user_id=? AND emoji=?", messageID, who.User.ID, emoji).Scan(&one) == nil {
			_, err = tx.Exec("DELETE FROM page_message_reactions WHERE message_id=? AND user_id=? AND emoji=?", messageID, who.User.ID, emoji)
		} else {
			_, err = tx.Exec("INSERT INTO page_message_reactions(message_id, user_id, emoji, created_at) VALUES(?,?,?,?)", messageID, who.User.ID, emoji, httpx.NowISO())
		}
		if err != nil {
			return err
		}
		updated, err := queryMessageRowsQ(tx, "SELECT "+msgSelectCols+" FROM page_messages WHERE id=?", messageID)
		if err != nil || len(updated) == 0 {
			return err
		}
		dto = hydrateMessagesQ(st, tx, updated, hydrateContext{
			scope: scope, viewerUserID: who.User.ID, viewerActor: &who,
			canManage: perms.CanManage, canPin: perms.CanPin, canEditOwn: perms.CanPost,
		})[0]
		canonical = scope
		return nil
	})
	if err != nil {
		return ChatMessageDTO{}, err
	}
	if h.svc.deps.Hub != nil {
		h.svc.deps.Hub.NotifyChat(canonical, map[string]any{
			"type": "chat_event", "action": "reaction", "scope": externalScope(canonical), "pageId": pageID,
			"messageId": messageID, "message": dto,
		})
	}
	return dto, nil
}

func (h *chatHandler) markPageChatRead(who store.Actor, pageID, messageID string) (map[string]any, error) {
	st := h.svc.deps.Store
	var out map[string]any
	err := st.Transaction(func(tx *sql.Tx) error {
		scope, _, _, err := resolveChatPageQ(st, tx, who, pageID)
		if err != nil {
			return err
		}
		targetAt := httpx.NowISO()
		var targetID any
		var targetIDStr *string
		if messageID != "" {
			var mid, cat string
			if tx.QueryRow("SELECT id, created_at FROM page_messages WHERE scope=? AND page_id=? AND id=?", scope, pageID, messageID).Scan(&mid, &cat) == nil {
				targetAt, targetID, targetIDStr = cat, mid, &mid
			}
		} else {
			var mid, cat string
			if tx.QueryRow("SELECT id, created_at FROM page_messages WHERE scope=? AND page_id=? ORDER BY created_at DESC, id DESC LIMIT 1", scope, pageID).Scan(&mid, &cat) == nil {
				targetAt, targetID, targetIDStr = cat, mid, &mid
			}
		}
		_, err = tx.Exec(`
			INSERT INTO page_chat_reads(user_id, scope, page_id, last_read_at, last_read_message_id)
			VALUES(?,?,?,?,?)
			ON CONFLICT(user_id, scope, page_id) DO UPDATE SET
				last_read_at = CASE WHEN excluded.last_read_at > page_chat_reads.last_read_at THEN excluded.last_read_at ELSE page_chat_reads.last_read_at END,
				last_read_message_id = COALESCE(excluded.last_read_message_id, page_chat_reads.last_read_message_id)`,
			who.User.ID, scope, pageID, targetAt, targetID)
		if err != nil {
			return err
		}
		out = map[string]any{"ok": true, "pageId": pageID, "lastReadAt": targetAt, "lastReadMessageId": targetIDStr}
		return nil
	})
	return out, err
}

func nonNilStrings(s []string) []string {
	if s == nil {
		return []string{}
	}
	return s
}
