package chatnet

import (
	"database/sql"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/core"
	"github.com/liu-zhengdong/heinote/backend/internal/db"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

type hydrateContext struct {
	scope              string
	viewerUserID       string
	viewerActor        *store.Actor
	canManage          bool
	canPin             bool
	canEditOwn         bool
	publicMode         bool
	publicAllowedPages map[string]*core.NotePage
	isTokenSSEOnline   func(tokenID string) bool
	runners            RunnerBridge
}

func resolveAuthorNameQ(getUser func(string) *store.User, row messageRow) string {
	if row.authorTokenID.Valid && row.authorTokenID.String != "" {
		return nonEmptyOr(row.authorName, "Agent")
	}
	if u := getUser(row.authorUserID); u != nil && u.DisplayName != "" {
		return u.DisplayName
	}
	return nonEmptyOr(row.authorName, "用户")
}

func resolveAuthorAvatarQ(getUser func(string) *store.User, row messageRow, publicMode bool) *string {
	var raw *string
	if row.authorTokenID.Valid && row.authorTokenID.String != "" {
		raw = nullStrPtr(row.authorAvatar)
	} else if u := getUser(row.authorUserID); u != nil && u.AvatarURL != nil && *u.AvatarURL != "" {
		raw = u.AvatarURL
	} else {
		raw = nullStrPtr(row.authorAvatar)
	}
	if publicMode {
		return sanitizePublicAvatar(raw)
	}
	return raw
}

func batchReactionsQ(q store.Querier, msgIDs []string, getUser func(string) *store.User) map[string][]ChatReactionSummary {
	type rawReact struct {
		msgID, userID, emoji string
	}
	var all []rawReact
	_ = db.QueryInChunks(
		q,
		"SELECT message_id, user_id, emoji FROM page_message_reactions WHERE message_id IN (",
		") ORDER BY created_at ASC",
		nil,
		msgIDs,
		nil,
		func(rows *sql.Rows) error {
			var rr rawReact
			if rows.Scan(&rr.msgID, &rr.userID, &rr.emoji) == nil {
				all = append(all, rr)
			}
			return nil
		},
	)

	type emojiBucket struct {
		order []string
		users map[string][]ChatReactionUser
	}
	grouped := map[string]*emojiBucket{}
	for _, rr := range all {
		b := grouped[rr.msgID]
		if b == nil {
			b = &emojiBucket{users: map[string][]ChatReactionUser{}}
			grouped[rr.msgID] = b
		}
		if _, seen := b.users[rr.emoji]; !seen {
			b.order = append(b.order, rr.emoji)
		}
		name := "用户"
		if u := getUser(rr.userID); u != nil && u.DisplayName != "" {
			name = u.DisplayName
		}
		b.users[rr.emoji] = append(b.users[rr.emoji], ChatReactionUser{ID: rr.userID, Name: name})
	}

	out := make(map[string][]ChatReactionSummary, len(grouped))
	for mid, b := range grouped {
		list := make([]ChatReactionSummary, 0, len(b.order))
		for _, emoji := range b.order {
			users := b.users[emoji]
			list = append(list, ChatReactionSummary{Emoji: emoji, Count: len(users), Users: users})
		}
		out[mid] = list
	}
	return out
}

func batchReplyTargetsQ(q store.Querier, scope string, replyIDs []string) map[string]messageRow {
	out := map[string]messageRow{}
	for i := 0; i < len(replyIDs); i += 400 {
		end := min(i+400, len(replyIDs))
		marks, args := inPlaceholders(replyIDs[i:end])
		args = append([]any{scope}, args...)
		found, err := queryMessageRowsQ(q, "SELECT "+msgSelectCols+" FROM page_messages WHERE scope=? AND id IN ("+marks+")", args...)
		if err != nil {
			continue
		}
		for _, r := range found {
			out[r.id] = r
		}
	}
	return out
}

type mentionResolvers struct {
	resolvePage  func(pageID string) ChatResolvedPage
	resolveUser  func(userID, fallback string) ChatResolvedUser
	resolveAgent func(tokenID, fallback string) ChatResolvedAgent
}

func createMentionResolversQ(st *store.Store, q store.Querier, ctx hydrateContext, getUser func(string) *store.User) mentionResolvers {
	pageCache := map[string]ChatResolvedPage{}
	resolvePage := func(pid string) ChatResolvedPage {
		if cached, ok := pageCache[pid]; ok {
			return cached
		}
		var res ChatResolvedPage
		if ctx.publicMode {
			if p := ctx.publicAllowedPages[pid]; p != nil {
				res = ChatResolvedPage{ID: p.ID, Title: notePageDisplayName(p), Icon: p.Icon, Accessible: true}
			} else {
				res = ChatResolvedPage{ID: "", Title: "未公开页面", Icon: "", Accessible: false, PrivateRedacted: true}
			}
		} else if ctx.viewerActor != nil {
			if rec, _ := locateReadablePageQ(st, q, *ctx.viewerActor, pid); rec != nil && rec["purging"] != true {
				res = ChatResolvedPage{ID: pid, Title: extractTitleFromRawPage(rec), Icon: strVal(rec["icon"]), Accessible: true}
			} else {
				res = ChatResolvedPage{ID: pid, Title: "不可访问页面", Icon: "", Accessible: false}
			}
		} else {
			res = ChatResolvedPage{ID: pid, Title: "不可访问页面", Icon: "", Accessible: false}
		}
		pageCache[pid] = res
		return res
	}

	resolveUser := func(uid, fallback string) ChatResolvedUser {
		u := getUser(uid)
		if u == nil {
			return ChatResolvedUser{ID: uid, DisplayName: nonEmptyOr(fallback, "用户")}
		}
		handle := u.Handle
		av := u.AvatarURL
		if ctx.publicMode {
			handle = ""
			av = sanitizePublicAvatar(av)
		}
		return ChatResolvedUser{ID: u.ID, Handle: handle, DisplayName: u.DisplayName, AvatarURL: av}
	}

	agentCache := map[string]*ChatResolvedAgent{}
	resolveAgent := func(tokenID, fallback string) ChatResolvedAgent {
		if ctx.publicMode {
			return ChatResolvedAgent{Name: nonEmptyOr(fallback, "Agent"), Avatar: "initial"}
		}
		if cached, ok := agentCache[tokenID]; ok && cached != nil {
			return *cached
		}
		var (
			id, ownerID, name string
			disp, av, whURL   sql.NullString
			whEnabled         int
			resolved          ChatResolvedAgent
		)
		err := q.QueryRow(
			"SELECT id, user_id, name, display_name, avatar, webhook_enabled, webhook_url FROM tokens WHERE id=?",
			tokenID,
		).Scan(&id, &ownerID, &name, &disp, &av, &whEnabled, &whURL)
		if err == nil {
			active := (whEnabled == 1 && whURL.Valid && whURL.String != "") || (ctx.isTokenSSEOnline != nil && ctx.isTokenSSEOnline(tokenID))
			resolved = ChatResolvedAgent{
				TokenID: id, Name: nonEmptyOr(disp.String, name),
				Avatar: nonEmptyOr(av.String, "initial"), OwnerUserID: ownerID, Active: active,
			}
		} else if strings.HasPrefix(tokenID, "ra_") {
			if ctx.runners != nil {
				if live := ctx.runners.ResolveAgentMeta(tokenID); live != nil {
					resolved = *live
				}
			}
			if resolved.TokenID == "" {
				var rid, ruid, rdn, rav string
				if q.QueryRow("SELECT id, user_id, display_name, avatar FROM runner_agents WHERE id=?", tokenID).
					Scan(&rid, &ruid, &rdn, &rav) == nil {
					resolved = ChatResolvedAgent{
						TokenID: rid, Name: nonEmptyOr(rdn, nonEmptyOr(fallback, "Agent")),
						Avatar: nonEmptyOr(rav, "initial"), OwnerUserID: ruid, Active: false,
					}
				}
			}
		}
		if resolved.TokenID == "" {
			resolved = ChatResolvedAgent{TokenID: tokenID, Name: nonEmptyOr(fallback, "Agent"), Avatar: "initial"}
		}
		copyRes := resolved
		agentCache[tokenID] = &copyRes
		return resolved
	}

	return mentionResolvers{resolvePage: resolvePage, resolveUser: resolveUser, resolveAgent: resolveAgent}
}

func buildReplyPreview(replyID string, replyMap map[string]messageRow, ctx hydrateContext, allowedIDs map[string]bool, resolvers mentionResolvers, getUser func(string) *store.User) *ChatReplyPreview {
	target, ok := replyMap[replyID]
	if !ok {
		return &ChatReplyPreview{ID: replyID, Excerpt: "原消息已删除", Deleted: true}
	}
	tb := target.body
	if ctx.publicMode && allowedIDs != nil {
		tb = RedactPrivatePagesInBody(tb, allowedIDs)
	}
	tp := FormatChatPlainText(
		tb,
		func(pid string) string {
			if rp := resolvers.resolvePage(pid); rp.Accessible {
				return rp.Title
			}
			return ""
		},
		func(uid, fb string) string { return resolvers.resolveUser(uid, fb).DisplayName },
		func(tid, fb string) string { return resolvers.resolveAgent(tid, fb).Name },
	)
	excerpt := tp
	if excerpt == "" {
		if tfiles := parseStoredFilesJSON(target.attachmentsJSON); len(tfiles) > 0 {
			excerpt = "[附件] " + tfiles[0].Name
		}
	}
	return &ChatReplyPreview{
		ID: target.id, AuthorName: resolveAuthorNameQ(getUser, target),
		Excerpt: sliceRunes(excerpt, 120), Deleted: false,
	}
}

func hydrateMessagesQ(st *store.Store, q store.Querier, rows []messageRow, ctx hydrateContext) []ChatMessageDTO {
	if len(rows) == 0 {
		return []ChatMessageDTO{}
	}
	msgIDs := make([]string, len(rows))
	replySeen := map[string]bool{}
	var replyIDs []string
	for i, r := range rows {
		msgIDs[i] = r.id
		if r.replyToID.Valid && r.replyToID.String != "" && !replySeen[r.replyToID.String] {
			replySeen[r.replyToID.String] = true
			replyIDs = append(replyIDs, r.replyToID.String)
		}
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

	reactionsByMsg := batchReactionsQ(q, msgIDs, getUser)
	replyMap := batchReplyTargetsQ(q, ctx.scope, replyIDs)
	var allowedIDs map[string]bool
	if ctx.publicAllowedPages != nil {
		allowedIDs = make(map[string]bool, len(ctx.publicAllowedPages))
		for k := range ctx.publicAllowedPages {
			allowedIDs[k] = true
		}
	}
	resolvers := createMentionResolversQ(st, q, ctx, getUser)

	out := make([]ChatMessageDTO, 0, len(rows))
	for _, row := range rows {
		safeBody := row.body
		if ctx.publicMode && allowedIDs != nil {
			safeBody = RedactPrivatePagesInBody(row.body, allowedIDs)
		}
		resolvedPages := map[string]ChatResolvedPage{}
		for _, pid := range ExtractMentionedPageIDs(safeBody) {
			resolvedPages[pid] = resolvers.resolvePage(pid)
		}
		resolvedUsers := map[string]ChatResolvedUser{}
		for _, uid := range ExtractMentionedUserIDs(safeBody) {
			resolvedUsers[uid] = resolvers.resolveUser(uid, "")
		}
		resolvedAgents := map[string]ChatResolvedAgent{}
		for _, tid := range ExtractMentionedAgentTokenIDs(safeBody) {
			resolvedAgents[tid] = resolvers.resolveAgent(tid, "")
		}
		plainText := FormatChatPlainText(
			safeBody,
			func(pid string) string {
				if rp, ok := resolvedPages[pid]; ok && rp.Accessible {
					return rp.Title
				}
				return ""
			},
			func(uid, fb string) string {
				return nonEmptyOr(resolvedUsers[uid].DisplayName, nonEmptyOr(fb, "用户"))
			},
			func(tid, fb string) string { return nonEmptyOr(resolvedAgents[tid].Name, nonEmptyOr(fb, "Agent")) },
		)
		var replyPreview *ChatReplyPreview
		if row.replyToID.Valid && row.replyToID.String != "" {
			replyPreview = buildReplyPreview(row.replyToID.String, replyMap, ctx, allowedIDs, resolvers, getUser)
		}

		reactions := reactionsByMsg[row.id]
		if reactions == nil {
			reactions = []ChatReactionSummary{}
		} else {
			cloned := make([]ChatReactionSummary, len(reactions))
			for i, r := range reactions {
				for _, u := range r.Users {
					if ctx.viewerUserID != "" && u.ID == ctx.viewerUserID {
						r.Reacted = true
						break
					}
				}
				cloned[i] = r
			}
			reactions = cloned
		}

		viewerTok := ""
		if ctx.viewerActor != nil {
			viewerTok = ctx.viewerActor.TokenID
		}
		isOwn := ctx.viewerUserID != "" && row.authorUserID == ctx.viewerUserID &&
			((viewerTok != "" && row.authorTokenID.String == viewerTok) ||
				(viewerTok == "" && (!row.authorTokenID.Valid || row.authorTokenID.String == "" || ctx.canManage)))

		src := "workspace"
		if row.source == "public" {
			src = "public"
		}
		out = append(out, ChatMessageDTO{
			ID: row.id, PageID: row.pageID,
			Author: ChatAuthorDTO{
				UserID: row.authorUserID, TokenID: nullStrPtr(row.authorTokenID),
				Name: resolveAuthorNameQ(getUser, row), AvatarURL: resolveAuthorAvatarQ(getUser, row, ctx.publicMode),
				IsAgent: row.authorTokenID.Valid && row.authorTokenID.String != "",
			},
			Source: src, Body: safeBody, PlainText: plainText,
			Attachments: parseStoredFilesJSON(row.attachmentsJSON),
			ReplyToID:   nullStrPtr(row.replyToID), ReplyTo: replyPreview,
			QuoteBlockID: nullStrPtr(row.quoteBlockID), QuotePreview: nullStrPtr(row.quotePreview),
			QuoteSnapshot: parseQuoteSnapshot(row.quoteSnapshotJSON),
			Pinned:        row.pinned != 0, PinnedAt: nullStrPtr(row.pinnedAt), EditedAt: nullStrPtr(row.editedAt),
			CreatedAt: row.createdAt, Reactions: reactions,
			ResolvedPages: resolvedPages, ResolvedUsers: resolvedUsers, ResolvedAgents: resolvedAgents,
			CanEdit: false, CanDelete: ctx.canManage || (ctx.canEditOwn && isOwn), CanPin: ctx.canPin,
		})
	}
	return out
}

func hydrateQuoteItemsQ(st *store.Store, q store.Querier, rows []messageRow, scope, viewerUserID, lastReadAt string, publicMode bool, publicPages map[string]*core.NotePage) []ChatBlockQuoteItem {
	var allowedIDs map[string]bool
	if publicPages != nil {
		allowedIDs = make(map[string]bool, len(publicPages))
		for k := range publicPages {
			allowedIDs[k] = true
		}
	}
	pageCache := map[string]string{}
	resolvePage := func(pid string) string {
		if publicMode {
			if p := publicPages[pid]; p != nil {
				return notePageDisplayName(p)
			}
			return ""
		}
		if t, ok := pageCache[pid]; ok {
			return t
		}
		rec, _ := st.RecordQ(q, scope, "pages", pid)
		t := extractTitleFromRawPage(rec)
		pageCache[pid] = t
		return t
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

	out := make([]ChatBlockQuoteItem, 0, len(rows))
	for _, row := range rows {
		if !row.quoteBlockID.Valid || row.quoteBlockID.String == "" {
			continue
		}
		snap := parseQuoteSnapshot(row.quoteSnapshotJSON)
		qp := row.quotePreview.String
		selected := strings.TrimSpace(qp)
		if snap != nil && strings.TrimSpace(snap.Selected) != "" {
			selected = strings.TrimSpace(snap.Selected)
		}
		safeBody := row.body
		if publicMode && allowedIDs != nil {
			safeBody = RedactPrivatePagesInBody(row.body, allowedIDs)
		}
		plain := FormatChatPlainText(
			safeBody,
			resolvePage,
			func(uid, fb string) string {
				if u := getUser(uid); u != nil && u.DisplayName != "" {
					return u.DisplayName
				}
				return nonEmptyOr(fb, "用户")
			},
			func(tid, fb string) string {
				var name string
				if q.QueryRow("SELECT name FROM tokens WHERE id=?", tid).Scan(&name) == nil && name != "" {
					return name
				}
				return nonEmptyOr(fb, "Agent")
			},
		)
		files := parseStoredFilesJSON(row.attachmentsJSON)
		excerpt := plain
		if excerpt == "" && len(files) > 0 {
			excerpt = "[附件] " + files[0].Name
		}
		isOwnHuman := viewerUserID != "" && row.authorUserID == viewerUserID && (!row.authorTokenID.Valid || row.authorTokenID.String == "")
		unread := !publicMode && viewerUserID != "" && !isOwnHuman && (lastReadAt == "" || row.createdAt > lastReadAt)
		src := "workspace"
		if row.source == "public" {
			src = "public"
		}
		out = append(out, ChatBlockQuoteItem{
			MessageID:     row.id,
			BlockID:       row.quoteBlockID.String,
			Selected:      selected,
			QuotePreview:  nonEmptyOr(qp, selected),
			QuoteSnapshot: snap,
			Author: ChatAuthorDTO{
				UserID:    row.authorUserID,
				TokenID:   nullStrPtr(row.authorTokenID),
				Name:      resolveAuthorNameQ(getUser, row),
				AvatarURL: resolveAuthorAvatarQ(getUser, row, publicMode),
				IsAgent:   row.authorTokenID.Valid && row.authorTokenID.String != "",
			},
			Source:    src,
			Excerpt:   sliceRunes(excerpt, 180),
			CreatedAt: row.createdAt,
			Unread:    unread,
		})
	}
	return out
}

func validateAndNormalizeAttachmentsQ(q store.Querier, who store.Actor, scope string, items []core.StoredFile) ([]core.StoredFile, error) {
	if len(items) == 0 {
		return []core.StoredFile{}, nil
	}
	if len(items) > maxChatAttachments {
		return nil, badReq("单条消息最多附加 8 个文件。")
	}
	needSet := make(map[string]bool, len(items)*2)
	needPaths := make([]string, 0, len(items)*2)
	for _, item := range items {
		if item.Path == "" || len(item.Path) > 512 || item.Name == "" || len(item.Name) > 255 || item.Type == "" {
			return nil, badReq("附件参数无效。")
		}
		if !needSet[item.Path] {
			needSet[item.Path] = true
			needPaths = append(needPaths, item.Path)
		}
		if item.Preview != "" && !needSet[item.Preview] {
			needSet[item.Preview] = true
			needPaths = append(needPaths, item.Preview)
		}
	}
	type fileInfo struct {
		fileType string
		fileSize int
	}
	existing := make(map[string]fileInfo, len(needPaths))
	if err := db.QueryInChunks(
		q,
		"SELECT path, type, size FROM files WHERE scope=? AND path IN (",
		")",
		[]any{scope},
		needPaths,
		nil,
		func(rows *sql.Rows) error {
			var p, ft string
			var fs int
			if err := rows.Scan(&p, &ft, &fs); err != nil {
				return err
			}
			existing[p] = fileInfo{fileType: ft, fileSize: fs}
			return nil
		},
	); err != nil {
		return nil, err
	}

	out := make([]core.StoredFile, 0, len(items))
	for _, item := range items {
		info, ok := existing[item.Path]
		if !ok {
			return nil, httpx.Fail(400, "附件 "+item.Name+" 尚未上传到当前页面空间。", "attachment_missing")
		}
		if item.Preview != "" {
			if _, ok := existing[item.Preview]; !ok {
				return nil, httpx.Fail(400, "附件预览 "+item.Name+" 缺失。", "attachment_missing")
			}
		}
		owner := item.Owner
		if owner == "" {
			owner = who.User.ID
		}
		space := ""
		if !strings.HasPrefix(scope, "user:") {
			space = scope
		}
		out = append(out, core.StoredFile{
			Path: item.Path, Owner: owner, Space: space, Name: item.Name,
			Size: info.fileSize, Type: nonEmptyOr(info.fileType, item.Type),
			Width: item.Width, Height: item.Height, Preview: item.Preview,
		})
	}
	return out, nil
}
