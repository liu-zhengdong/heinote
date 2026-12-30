package chatnet

import (
	"database/sql"
	"encoding/json"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/core"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

type chatHandler struct {
	svc             *Service
	publicPostRate  *httpx.BoundedRateLimiter
	publicReactRate *httpx.BoundedRateLimiter
}

func newChatHandler(svc *Service) *chatHandler {
	return &chatHandler{
		svc:             svc,
		publicPostRate:  httpx.NewBoundedRateLimiter(publicPostWindowMs*time.Millisecond, publicPostLimit),
		publicReactRate: httpx.NewBoundedRateLimiter(publicPostWindowMs*time.Millisecond, publicReactionLimit),
	}
}

// --- Workspace / Agent HTTP Handlers ---

func (h *chatHandler) handleListAgents(w http.ResponseWriter, r *http.Request) error {
	who, err := h.svc.actor(r)
	if err != nil {
		return err
	}
	out, err := h.listDiscoverableAgents(who, r.URL.Query().Get("space"))
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusOK, out)
	return nil
}

func (h *chatHandler) handleUnread(w http.ResponseWriter, r *http.Request) error {
	who, err := h.svc.actor(r)
	if err != nil {
		return err
	}
	out, err := h.getChatUnreadSummary(who)
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusOK, out)
	return nil
}

func (h *chatHandler) handleListQuotes(w http.ResponseWriter, r *http.Request) error {
	who, err := h.svc.actor(r)
	if err != nil {
		return err
	}
	out, err := h.listPageQuotes(who, r.PathValue("id"))
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusOK, out)
	return nil
}

func (h *chatHandler) handleListMessages(w http.ResponseWriter, r *http.Request) error {
	who, err := h.svc.actor(r)
	if err != nil {
		return err
	}
	q := r.URL.Query()
	limit, _ := strconv.Atoi(q.Get("limit"))
	opts := listMessagesOpts{
		limit:      limit,
		before:     q.Get("before"),
		after:      q.Get("after"),
		around:     q.Get("around"),
		q:          q.Get("q"),
		pinnedOnly: q.Get("pinned") == "1" || q.Get("pinned") == "true",
	}
	out, err := h.listPageMessages(who, r.PathValue("id"), opts)
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusOK, out)
	return nil
}

func (h *chatHandler) handlePostMessage(w http.ResponseWriter, r *http.Request) error {
	who, err := h.svc.actor(r)
	if err != nil {
		return err
	}
	var in createMessageInput
	if err := decodeStrictJSON(r, 128<<10, &in); err != nil {
		return err
	}
	dto, err := h.postWorkspaceMessage(who, r.PathValue("id"), in, h.svc.requestSiteURL(r))
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusCreated, dto)
	return nil
}

func (h *chatHandler) handleUpdateMessage(w http.ResponseWriter, r *http.Request) error {
	who, err := h.svc.actor(r)
	if err != nil {
		return err
	}
	var in struct {
		Pinned *bool `json:"pinned"`
	}
	if err := decodeStrictJSON(r, 16<<10, &in); err != nil {
		return err
	}
	if in.Pinned == nil {
		return badReq("pinned 字段必须为布尔值。")
	}
	dto, err := h.updateWorkspaceMessage(who, r.PathValue("id"), r.PathValue("messageId"), *in.Pinned)
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusOK, dto)
	return nil
}

func (h *chatHandler) handleDeleteMessage(w http.ResponseWriter, r *http.Request) error {
	who, err := h.svc.actor(r)
	if err != nil {
		return err
	}
	msgID := r.PathValue("messageId")
	if err := h.deleteWorkspaceMessage(who, r.PathValue("id"), msgID); err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"ok": true, "messageId": msgID})
	return nil
}

func (h *chatHandler) handleToggleReaction(w http.ResponseWriter, r *http.Request) error {
	who, err := h.svc.actor(r)
	if err != nil {
		return err
	}
	var in struct {
		Emoji string `json:"emoji"`
	}
	if err := decodeStrictJSON(r, 8<<10, &in); err != nil {
		return err
	}
	dto, err := h.toggleWorkspaceReaction(who, r.PathValue("id"), r.PathValue("messageId"), in.Emoji)
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusOK, dto)
	return nil
}

func (h *chatHandler) handleMarkRead(w http.ResponseWriter, r *http.Request) error {
	who, err := h.svc.actor(r)
	if err != nil {
		return err
	}
	var in struct {
		MessageID string `json:"messageId"`
	}
	if _, err := decodeOptionalStrictJSON(r, 8<<10, &in); err != nil {
		return err
	}
	out, err := h.markPageChatRead(who, r.PathValue("id"), in.MessageID)
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusOK, out)
	return nil
}

// --- Public Share Chat ---

type publicRouteContext struct {
	chatMode     string
	scope        string
	ownerID      string
	allowedPages map[string]*core.NotePage
	allowedIDs   map[string]bool
	pageID       string
	page         *core.NotePage
}

func (h *chatHandler) resolvePublicTree(token string) (*PublicShareTree, error) {
	if h.svc.deps.ResolvePublicShare != nil {
		return h.svc.deps.ResolvePublicShare(token)
	}
	st := h.svc.deps.Store
	var tree *PublicShareTree
	err := st.WithLock(func() error {
		db := st.DB
		var shareID, userID, scope, rootID, chatMode string
		err := db.QueryRow(
			"SELECT id, user_id, scope, page_id, COALESCE(chat_mode,'open') FROM shares WHERE token=? OR slug=?",
			token, token,
		).Scan(&shareID, &userID, &scope, &rootID, &chatMode)
		if err == sql.ErrNoRows {
			return httpx.Fail(404, "分享链接已失效。", "not_found")
		}
		if err != nil {
			return err
		}
		pageRows, err := st.RecordsQ(db, scope, "pages")
		if err != nil {
			return err
		}
		// Collect non-archived, non-purging subtree rooted at rootID.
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
			return httpx.Fail(404, "分享页面已不存在。", "not_found")
		}
		var published []*core.NotePage
		seen := map[string]bool{}
		queue := []*core.NotePage{root}
		for len(queue) > 0 {
			cur := queue[0]
			queue = queue[1:]
			if seen[cur.ID] {
				continue
			}
			seen[cur.ID] = true
			published = append(published, cur)
			queue = append(queue, children[cur.ID]...)
		}
		tree = &PublicShareTree{
			ShareID: shareID, UserID: userID, Scope: scope, PageID: rootID,
			ChatMode: NormalizeChatMode(chatMode), Pages: published,
		}
		return nil
	})
	return tree, err
}

func (h *chatHandler) resolvePublicContext(token, requestedPageID string) (*publicRouteContext, error) {
	pub, err := h.resolvePublicTree(token)
	if err != nil {
		return nil, err
	}
	allowedPages := make(map[string]*core.NotePage, len(pub.Pages))
	allowedIDs := make(map[string]bool, len(pub.Pages))
	for _, p := range pub.Pages {
		allowedPages[p.ID] = p
		allowedIDs[p.ID] = true
	}
	targetID := requestedPageID
	if targetID == "" {
		targetID = pub.PageID
	}
	target := allowedPages[targetID]
	if target == nil {
		return nil, httpx.Fail(404, "页面不属于此公开分享。", "not_found")
	}
	if !SupportsPageChat(target.Kind) {
		return nil, httpx.Fail(400, "该类型页面不支持聊天室。", "chat_unsupported")
	}
	return &publicRouteContext{
		chatMode: NormalizeChatMode(pub.ChatMode), scope: pub.Scope, ownerID: pub.UserID,
		allowedPages: allowedPages, allowedIDs: allowedIDs, pageID: targetID, page: target,
	}, nil
}

func publicViewerRoleQ(q store.Querier, scope, ownerID string, viewer *store.User) string {
	if viewer == nil {
		return ""
	}
	if viewer.ID == ownerID {
		return "owner"
	}
	if !strings.HasPrefix(scope, "user:") {
		var role string
		if q.QueryRow("SELECT role FROM members WHERE space_id=? AND user_id=?", scope, viewer.ID).Scan(&role) == nil {
			return role
		}
	}
	return ""
}

func (h *chatHandler) requirePublicBrowserUser(r *http.Request) (*store.User, error) {
	if r.Header.Get("Authorization") != "" {
		return nil, httpx.Fail(403, "公开分享讨论使用浏览器登录会话。", "forbidden")
	}
	user := h.svc.sessionUser(r)
	if user == nil {
		return nil, httpx.Fail(401, "请先登录后再参与讨论。", "unauthorized")
	}
	return user, nil
}

func (h *chatHandler) handlePublicSearch(w http.ResponseWriter, r *http.Request) error {
	hits, err := h.searchPublicChatMessages(r.PathValue("token"), r.URL.Query().Get("q"))
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"hits": hits})
	return nil
}

func (h *chatHandler) handlePublicQuotes(w http.ResponseWriter, r *http.Request) error {
	ctx, err := h.resolvePublicContext(r.PathValue("token"), r.URL.Query().Get("pageId"))
	if err != nil {
		return err
	}
	if ctx.chatMode == "hidden" {
		return httpx.Fail(403, "此公开链接已隐藏聊天室。", "chat_hidden")
	}
	st := h.svc.deps.Store
	var out map[string]any
	err = st.WithLock(func() error {
		rows, err := queryMessageRowsQ(st.DB,
			"SELECT "+msgSelectCols+" FROM page_messages WHERE scope=? AND page_id=? AND quote_block_id IS NOT NULL ORDER BY created_at ASC, id ASC",
			ctx.scope, ctx.pageID)
		if err != nil {
			return err
		}
		var totalCount int
		_ = st.DB.QueryRow("SELECT COUNT(*) FROM page_messages WHERE scope=? AND page_id=?", ctx.scope, ctx.pageID).Scan(&totalCount)
		out = map[string]any{
			"pageId":     ctx.pageID,
			"scope":      externalScope(ctx.scope),
			"totalCount": totalCount,
			"quotes":     hydrateQuoteItemsQ(st, st.DB, rows, ctx.scope, "", "", true, ctx.allowedPages),
		}
		return nil
	})
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusOK, out)
	return nil
}

func queryPublicWindowQ(q store.Querier, ctx *publicRouteContext, around, before, searchQ string, limit int) (messageWindow, error) {
	if around != "" {
		return queryAroundWindowQ(q, ctx.scope, ctx.pageID, around, limit)
	}
	if searchQ != "" {
		allRows, err := queryMessageRowsQ(q,
			"SELECT "+msgSelectCols+" FROM page_messages WHERE scope=? AND page_id=? ORDER BY created_at DESC, id DESC",
			ctx.scope, ctx.pageID)
		if err != nil {
			return messageWindow{}, err
		}
		userCache := map[string]*store.User{}
		getUser := func(uid string) *store.User {
			if u, ok := userCache[uid]; ok {
				return u
			}
			u := lookupUserQ(q, uid)
			userCache[uid] = u
			return u
		}
		var matched []messageRow
		for _, row := range allRows {
			safe := RedactPrivatePagesInBody(row.body, ctx.allowedIDs)
			plain := FormatChatPlainText(
				safe,
				func(pid string) string {
					if p := ctx.allowedPages[pid]; p != nil {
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
			if strings.Contains(foldSearch(plain), searchQ) ||
				strings.Contains(foldSearch(row.quotePreview.String), searchQ) ||
				strings.Contains(foldSearch(resolveAuthorNameQ(getUser, row)), searchQ) {
				matched = append(matched, row)
			}
		}
		hasMore := len(matched) > limit
		if hasMore {
			matched = matched[:limit]
		}
		slices.Reverse(matched)
		var nextBefore *string
		if hasMore && len(matched) > 0 {
			s := matched[0].id
			nextBefore = &s
		}
		return messageWindow{rows: matched, hasMore: hasMore, nextBefore: nextBefore}, nil
	}
	if before != "" {
		return queryBeforeWindowQ(q, ctx.scope, ctx.pageID, before, limit)
	}
	return queryLatestWindowQ(q, ctx.scope, ctx.pageID, limit)
}

func (h *chatHandler) handlePublicList(w http.ResponseWriter, r *http.Request) error {
	q := r.URL.Query()
	ctx, err := h.resolvePublicContext(r.PathValue("token"), q.Get("pageId"))
	if err != nil {
		return err
	}
	if ctx.chatMode == "hidden" {
		return httpx.Fail(403, "此公开链接已隐藏聊天室。", "chat_hidden")
	}
	viewer := h.svc.sessionUser(r)
	limit, _ := strconv.Atoi(q.Get("limit"))
	if limit <= 0 {
		limit = defaultChatLimit
	}
	if limit > maxChatLimit {
		limit = maxChatLimit
	}
	searchQ := foldSearch(strings.TrimSpace(q.Get("q")))

	st := h.svc.deps.Store
	var out map[string]any
	err = st.WithLock(func() error {
		db := st.DB
		role := publicViewerRoleQ(db, ctx.scope, ctx.ownerID, viewer)
		isManager := role == "owner" || role == "admin"
		isEditor := isManager || role == "editor"
		canPost := viewer != nil && (ctx.chatMode == "open" || isEditor)

		win, err := queryPublicWindowQ(db, ctx, q.Get("around"), q.Get("before"), searchQ, limit)
		if err != nil {
			return err
		}
		pinnedRows, err := queryMessageRowsQ(db,
			"SELECT "+msgSelectCols+" FROM page_messages WHERE scope=? AND page_id=? AND pinned=1 ORDER BY pinned_at DESC, created_at DESC",
			ctx.scope, ctx.pageID)
		if err != nil {
			return err
		}
		var totalCount int
		_ = db.QueryRow("SELECT COUNT(*) FROM page_messages WHERE scope=? AND page_id=?", ctx.scope, ctx.pageID).Scan(&totalCount)
		viewerID := ""
		if viewer != nil {
			viewerID = viewer.ID
		}
		hctx := hydrateContext{
			scope: ctx.scope, viewerUserID: viewerID, canManage: isManager, canPin: false,
			canEditOwn: canPost, publicMode: true, publicAllowedPages: ctx.allowedPages,
		}
		out = map[string]any{
			"pageId":         ctx.pageID,
			"chatMode":       ctx.chatMode,
			"messages":       hydrateMessagesQ(st, db, win.rows, hctx),
			"pinnedMessages": hydrateMessagesQ(st, db, pinnedRows, hctx),
			"hasMore":        win.hasMore,
			"nextBefore":     win.nextBefore,
			"totalCount":     totalCount,
			"blockCounts":    BlockQuoteCountsQ(db, ctx.scope, ctx.pageID),
			"canPost":        canPost,
			"canUpload":      false,
			"canManage":      isManager,
		}
		return nil
	})
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusOK, out)
	return nil
}

func (h *chatHandler) handlePublicPost(w http.ResponseWriter, r *http.Request) error {
	viewer, err := h.requirePublicBrowserUser(r)
	if err != nil {
		return err
	}
	var in struct {
		PageID        string             `json:"pageId"`
		Body          string             `json:"body"`
		ReplyToID     *string            `json:"replyToId"`
		QuoteBlockID  *string            `json:"quoteBlockId"`
		QuotePreview  *string            `json:"quotePreview"`
		QuoteSnapshot *ChatQuoteSnapshot `json:"quoteSnapshot"`
	}
	if err := decodeStrictJSON(r, 32<<10, &in); err != nil {
		return err
	}
	if len([]rune(in.Body)) > maxPublicChatBody {
		return badReq("消息内容超出长度限制。")
	}
	if err := validateQuoteSnapshot(in.QuoteSnapshot); err != nil {
		return err
	}
	ctx, err := h.resolvePublicContext(r.PathValue("token"), in.PageID)
	if err != nil {
		return err
	}
	if ctx.chatMode == "hidden" {
		return httpx.Fail(403, "此公开链接已隐藏聊天室。", "chat_hidden")
	}
	rawTrimmed := strings.TrimSpace(in.Body)
	if rawTrimmed == "" {
		return httpx.Fail(400, "请输入消息内容。", "empty_message")
	}
	for _, pid := range ExtractMentionedPageIDs(rawTrimmed) {
		if !ctx.allowedIDs[pid] {
			return httpx.Fail(403, "只能提及当前公开分享范围内的页面。", "forbidden")
		}
	}

	st := h.svc.deps.Store
	var dto ChatMessageDTO
	var source string
	var replyAuthorID string
	err = st.Transaction(func(tx *sql.Tx) error {
		role := publicViewerRoleQ(tx, ctx.scope, ctx.ownerID, viewer)
		isManager := role == "owner" || role == "admin"
		isEditor := isManager || role == "editor"
		if ctx.chatMode == "readonly" && !isEditor {
			return httpx.Fail(403, "此公开链接的聊天室仅开放查看。", "chat_readonly")
		}
		if !isEditor {
			if !h.publicPostRate.Allowed(viewer.ID) {
				return httpx.Fail(429, "发言过于频繁，请稍后再试。", "rate_limited")
			}
			h.publicPostRate.Record(viewer.ID)
		}

		cleanBody := rawTrimmed
		if !isEditor {
			cleanBody = stripPublicNonEditorMentions(rawTrimmed)
		}
		if in.ReplyToID != nil && *in.ReplyToID != "" {
			if tx.QueryRow("SELECT author_user_id FROM page_messages WHERE scope=? AND page_id=? AND id=?", ctx.scope, ctx.pageID, *in.ReplyToID).Scan(&replyAuthorID) != nil {
				return httpx.Fail(404, "被回复的消息不存在。", "reply_not_found")
			}
		}

		msgID := httpx.NewUUID()
		createdAt := httpx.NowISO()
		source = "public"
		if isEditor {
			source = "workspace"
		}
		mentions := make([]map[string]string, 0)
		for _, pid := range ExtractMentionedPageIDs(cleanBody) {
			mentions = append(mentions, map[string]string{"kind": "page", "pageId": pid})
		}
		mentionsBytes, _ := json.Marshal(mentions)
		var avArg, replyArg, qBlockArg, qPrevArg, qSnapArg any
		if viewer.AvatarURL != nil && *viewer.AvatarURL != "" {
			avArg = *viewer.AvatarURL
		}
		if in.ReplyToID != nil && *in.ReplyToID != "" {
			replyArg = *in.ReplyToID
		}
		if in.QuoteBlockID != nil && *in.QuoteBlockID != "" {
			qBlockArg = *in.QuoteBlockID
			if in.QuoteSnapshot != nil {
				b, _ := json.Marshal(in.QuoteSnapshot)
				qSnapArg = string(b)
			}
		}
		if in.QuotePreview != nil && strings.TrimSpace(*in.QuotePreview) != "" {
			qPrevArg = strings.TrimSpace(*in.QuotePreview)
		}

		if _, err := tx.Exec(`
			INSERT INTO page_messages(
				id, scope, page_id, author_user_id, author_token_id, author_name, author_avatar,
				source, body, mentions_json, attachments_json, reply_to_id, quote_block_id, quote_preview,
				quote_snapshot_json, pinned, created_at
			) VALUES(?,?,?,?,NULL,?,?,?,?,?,'[]',?,?,?,?,0,?)`,
			msgID, ctx.scope, ctx.pageID, viewer.ID, viewer.DisplayName, avArg,
			source, cleanBody, string(mentionsBytes), replyArg, qBlockArg, qPrevArg, qSnapArg, createdAt); err != nil {
			return err
		}
		if role != "" {
			_, _ = tx.Exec(`
				INSERT INTO page_chat_reads(user_id, scope, page_id, last_read_at, last_read_message_id)
				VALUES(?,?,?,?,?)
				ON CONFLICT(user_id, scope, page_id) DO UPDATE SET last_read_at=excluded.last_read_at, last_read_message_id=excluded.last_read_message_id`,
				viewer.ID, ctx.scope, ctx.pageID, createdAt, msgID)
		}
		inserted, err := queryMessageRowsQ(tx, "SELECT "+msgSelectCols+" FROM page_messages WHERE id=?", msgID)
		if err != nil || len(inserted) == 0 {
			return err
		}
		dto = hydrateMessagesQ(st, tx, inserted, hydrateContext{
			scope: ctx.scope, viewerUserID: viewer.ID, canManage: isManager,
			canPin: false, canEditOwn: true, publicMode: true, publicAllowedPages: ctx.allowedPages,
		})[0]
		return nil
	})
	if err != nil {
		return err
	}
	if h.svc.deps.Hub != nil {
		var replyPtr any
		if replyAuthorID != "" {
			replyPtr = replyAuthorID
		}
		h.svc.deps.Hub.NotifyChat(ctx.scope, map[string]any{
			"type": "chat_event", "action": "created", "scope": externalScope(ctx.scope), "pageId": ctx.pageID,
			"messageId": dto.ID, "message": dto, "source": source,
			"authorUserId": viewer.ID, "authorName": viewer.DisplayName,
			"excerpt": sliceRunes(dto.PlainText, 100), "mentionedUserIds": []string{}, "replyToAuthorId": replyPtr,
		}, ctx.ownerID)
	}
	httpx.WriteJSON(w, http.StatusCreated, dto)
	return nil
}

func (h *chatHandler) handlePublicDelete(w http.ResponseWriter, r *http.Request) error {
	viewer, err := h.requirePublicBrowserUser(r)
	if err != nil {
		return err
	}
	msgID := r.PathValue("messageId")
	st := h.svc.deps.Store

	var existingPageID, existingScope, existingAuthor string
	var existingTok sql.NullString
	err = st.WithLock(func() error {
		return st.DB.QueryRow("SELECT page_id, scope, author_user_id, author_token_id FROM page_messages WHERE id=?", msgID).
			Scan(&existingPageID, &existingScope, &existingAuthor, &existingTok)
	})
	if err == sql.ErrNoRows {
		return httpx.Fail(404, "消息不存在。", "not_found")
	}
	if err != nil {
		return err
	}
	ctx, err := h.resolvePublicContext(r.PathValue("token"), existingPageID)
	if err != nil {
		return err
	}
	if ctx.chatMode == "hidden" {
		return httpx.Fail(403, "此公开链接已隐藏聊天室。", "chat_hidden")
	}
	if existingScope != ctx.scope {
		return httpx.Fail(404, "消息不存在。", "not_found")
	}
	err = st.Transaction(func(tx *sql.Tx) error {
		role := publicViewerRoleQ(tx, ctx.scope, ctx.ownerID, viewer)
		isManager := role == "owner" || role == "admin"
		isOwn := existingAuthor == viewer.ID && (!existingTok.Valid || existingTok.String == "")
		if !isManager && !isOwn {
			return httpx.Fail(403, "没有删除该消息的权限。", "forbidden")
		}
		_, err := tx.Exec("DELETE FROM page_messages WHERE id=?", msgID)
		return err
	})
	if err != nil {
		return err
	}
	if h.svc.deps.Hub != nil {
		h.svc.deps.Hub.NotifyChat(ctx.scope, map[string]any{
			"type": "chat_event", "action": "deleted", "scope": externalScope(ctx.scope), "pageId": ctx.pageID, "messageId": msgID,
		}, ctx.ownerID)
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"ok": true, "messageId": msgID})
	return nil
}

func (h *chatHandler) handlePublicReaction(w http.ResponseWriter, r *http.Request) error {
	viewer, err := h.requirePublicBrowserUser(r)
	if err != nil {
		return err
	}
	var in struct {
		Emoji string `json:"emoji"`
	}
	if err := decodeStrictJSON(r, 8<<10, &in); err != nil {
		return err
	}
	emoji := strings.TrimSpace(in.Emoji)
	if emoji == "" || len([]rune(emoji)) > 32 {
		return badReq("emoji 参数无效。")
	}
	msgID := r.PathValue("messageId")
	st := h.svc.deps.Store

	var existingPageID, existingScope string
	err = st.WithLock(func() error {
		return st.DB.QueryRow("SELECT page_id, scope FROM page_messages WHERE id=?", msgID).Scan(&existingPageID, &existingScope)
	})
	if err == sql.ErrNoRows {
		return httpx.Fail(404, "消息不存在。", "not_found")
	}
	if err != nil {
		return err
	}
	ctx, err := h.resolvePublicContext(r.PathValue("token"), existingPageID)
	if err != nil {
		return err
	}
	if ctx.chatMode == "hidden" {
		return httpx.Fail(403, "此公开链接已隐藏聊天室。", "chat_hidden")
	}
	if existingScope != ctx.scope {
		return httpx.Fail(404, "消息不存在。", "not_found")
	}

	var dto ChatMessageDTO
	err = st.Transaction(func(tx *sql.Tx) error {
		role := publicViewerRoleQ(tx, ctx.scope, ctx.ownerID, viewer)
		isManager := role == "owner" || role == "admin"
		isEditor := isManager || role == "editor"
		if ctx.chatMode == "readonly" && !isEditor {
			return httpx.Fail(403, "此公开链接的聊天室仅开放查看。", "chat_readonly")
		}
		if !isEditor {
			if !h.publicReactRate.Allowed(viewer.ID) {
				return httpx.Fail(429, "操作过于频繁，请稍后再试。", "rate_limited")
			}
			h.publicReactRate.Record(viewer.ID)
		}
		var one int
		if tx.QueryRow("SELECT 1 FROM page_message_reactions WHERE message_id=? AND user_id=? AND emoji=?", msgID, viewer.ID, emoji).Scan(&one) == nil {
			_, err = tx.Exec("DELETE FROM page_message_reactions WHERE message_id=? AND user_id=? AND emoji=?", msgID, viewer.ID, emoji)
		} else {
			_, err = tx.Exec("INSERT INTO page_message_reactions(message_id, user_id, emoji, created_at) VALUES(?,?,?,?)", msgID, viewer.ID, emoji, httpx.NowISO())
		}
		if err != nil {
			return err
		}
		updated, err := queryMessageRowsQ(tx, "SELECT "+msgSelectCols+" FROM page_messages WHERE id=?", msgID)
		if err != nil || len(updated) == 0 {
			return err
		}
		dto = hydrateMessagesQ(st, tx, updated, hydrateContext{
			scope: ctx.scope, viewerUserID: viewer.ID, canManage: isManager,
			canPin: false, canEditOwn: true, publicMode: true, publicAllowedPages: ctx.allowedPages,
		})[0]
		return nil
	})
	if err != nil {
		return err
	}
	if h.svc.deps.Hub != nil {
		h.svc.deps.Hub.NotifyChat(ctx.scope, map[string]any{
			"type": "chat_event", "action": "reaction", "scope": externalScope(ctx.scope), "pageId": ctx.pageID,
			"messageId": msgID, "message": dto,
		}, ctx.ownerID)
	}
	httpx.WriteJSON(w, http.StatusOK, dto)
	return nil
}
