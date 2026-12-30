package mcp

import (
	"database/sql"
	"net/url"
	"sort"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/chatnet"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

const (
	maxRunPageExcerptChars = 16_000
	maxRunRecentMessages   = 30
	maxRunRecentChatChars  = 16_000
	maxRunSingleMsgChars   = 2_500
	maxRunPinnedMessages   = 5
)

// HandleChatMessage dispatches `@agent` mentions or replies targeting online runner agents.
func (h *AgentRunnerHub) HandleChatMessage(input RunnerChatDispatchInput) []string {
	if input.Source == "public" {
		return nil
	}
	if input.SenderTokenID != "" && input.AgentHop >= h.maxAgentHop {
		return nil
	}
	targetSet := map[string]bool{}
	for _, tid := range input.MentionedAgentTokenIDs {
		if strings.HasPrefix(tid, "ra_") && tid != input.SenderTokenID {
			targetSet[tid] = true
		}
	}
	if strings.HasPrefix(input.ReplyToTokenID, "ra_") && input.ReplyToTokenID != input.SenderTokenID {
		targetSet[input.ReplyToTokenID] = true
	}
	if len(targetSet) == 0 {
		return nil
	}

	extScope := externalScope(input.CanonicalScope)
	siteURL := strings.TrimRight(nonEmptyOr(input.SiteURLOverride, h.defaultSite), "/")
	pagePath := "/?page=" + url.QueryEscape(input.PageID) + "&chat=" + url.QueryEscape(input.Message.ID)
	pageURL := pagePath
	mcpURL := "/mcp"
	if siteURL != "" {
		pageURL = siteURL + pagePath
		mcpURL = siteURL + "/mcp"
	}

	var dispatched []string
	for agentID := range targetSet {
		if rid := h.dispatchOneRunner(agentID, input, extScope, siteURL, pageURL, mcpURL); rid != "" {
			dispatched = append(dispatched, rid)
		}
	}
	return dispatched
}

func (h *AgentRunnerHub) dispatchOneRunner(agentID string, input RunnerChatDispatchInput, extScope, siteURL, pageURL, mcpURL string) string {
	h.mu.Lock()
	connID := h.agentToConn[agentID]
	conn := h.connections[connID]
	if conn == nil {
		h.mu.Unlock()
		return ""
	}
	var agent *onlineAgent
	for _, a := range conn.agents {
		if a.id == agentID {
			cp := *a
			agent = &cp
			break
		}
	}
	if agent == nil || !scopeMatchesAllowed(conn.userID, input.CanonicalScope, conn.allowedScopes) {
		h.mu.Unlock()
		return ""
	}
	isOwn := conn.userID == input.SenderUserID
	if !isOwn && (!agent.sharedTrigger || strings.HasPrefix(input.CanonicalScope, "user:")) {
		h.mu.Unlock()
		return ""
	}
	// Steer active run if agent supports mid-turn steering.
	for _, ex := range h.activeRuns {
		if ex.canonicalScope == input.CanonicalScope && ex.pageID == input.PageID && ex.agentID == agentID && ex.supportsSteer {
			rid := ex.runID
			h.mu.Unlock()
			h.sendJSON(conn, map[string]any{
				"type": "run_steer", "runId": rid, "messageId": input.Message.ID,
				"senderName": input.Message.Author.Name, "text": nonEmptyOr(input.Message.PlainText, input.Message.Body),
			})
			return rid
		}
	}
	userRunCount := 0
	for _, r := range h.activeRuns {
		if r.userID == conn.userID {
			userRunCount++
		}
	}
	if userRunCount >= maxActiveRunsPerUser {
		h.mu.Unlock()
		return ""
	}
	ownerID, tokenAccess, deviceName := conn.userID, conn.tokenAccess, conn.deviceName
	h.mu.Unlock()

	if !isOwn {
		var one int
		err := h.svc.deps.Store.WithLock(func() error {
			return h.svc.deps.Store.DB.QueryRow("SELECT 1 FROM members WHERE space_id=? AND user_id=?", input.CanonicalScope, ownerID).Scan(&one)
		})
		if err != nil {
			return ""
		}
	}
	ownerUser, err := h.svc.deps.Store.UserByID(ownerID)
	if err != nil || ownerUser == nil || h.svc.deps.Store.IsUserDisabled(ownerUser.ID) {
		return ""
	}
	access := tokenAccess
	if !strings.HasPrefix(input.CanonicalScope, "user:") {
		var role string
		err := h.svc.deps.Store.WithLock(func() error {
			var e error
			role, e = h.svc.deps.Store.RoleQ(h.svc.deps.Store.DB, store.Actor{User: *ownerUser}, input.CanonicalScope)
			return e
		})
		if err != nil {
			return ""
		}
		if role == "viewer" {
			access = "read"
		}
	}

	runID := "run_" + strings.ReplaceAll(httpx.NewUUID(), "-", "")[:16]
	rawTok := h.issueDelegatedToken(runID, ownerID, agent.id, agent.displayName, agent.avatar, input.CanonicalScope, extScope, input.PageID, access)
	startedAt := httpx.NowISO()
	status := map[string]any{
		"runId": runID, "pageId": input.PageID, "scope": extScope,
		"agentId": agent.id, "agentName": agent.displayName, "agentAvatar": agent.avatar,
		"deviceName": deviceName, "phase": "starting", "detail": "正在连接本机 " + deviceName + "…",
		"replyToId": input.Message.ID, "startedAt": startedAt, "updatedAt": startedAt,
	}
	run := &activeRun{
		runID: runID, connID: connID, userID: ownerID, triggeredByUserID: input.SenderUserID,
		agentID: agent.id, agentKey: agent.key, agentName: agent.displayName, agentAvatar: agent.avatar,
		deviceName: deviceName, supportsSteer: agent.supportsSteer,
		canonicalScope: input.CanonicalScope, externalScope: extScope, pageID: input.PageID,
		triggerMessageID: input.Message.ID, delegatedToken: rawTok, status: status,
		expiresAt: h.svc.deps.Now().Add(delegatedTokenTTL),
	}
	h.mu.Lock()
	h.activeRuns[runID] = run
	h.mu.Unlock()
	h.emitRunStatus(input.CanonicalScope, ownerID, cloneMap(status))

	actor := h.ResolveDelegatedToken(rawTok)
	if actor == nil {
		actor = &store.Actor{User: *ownerUser}
	}
	ctxData := h.buildRunContext(*actor, input, extScope, siteURL)

	payload := map[string]any{
		"type": "run_start", "runId": runID, "agentId": agent.id, "agentKey": agent.key,
		"agentName": agent.displayName, "scope": extScope, "spaceName": ctxData["spaceName"],
		"pageId": input.PageID, "pageTitle": input.PageTitle, "pageKind": input.PageKind,
		"pageUrl": pageURL, "messageId": input.Message.ID, "replyToId": input.Message.ID,
		"senderName": input.Message.Author.Name, "triggerText": nonEmptyOr(input.Message.PlainText, input.Message.Body),
		"pageExcerpt": ctxData["pageExcerpt"], "pageTotalChars": ctxData["pageTotalChars"],
		"pageTruncated": ctxData["pageTruncated"], "recentMessages": ctxData["recentMessages"],
		"totalMessages": ctxData["totalMessages"], "siteUrl": siteURL, "mcpUrl": mcpURL,
		"delegatedToken": rawTok, "tokenAccess": access,
	}
	h.sendJSON(conn, payload)
	return runID
}

func (h *AgentRunnerHub) buildRunContext(actor store.Actor, input RunnerChatDispatchInput, extScope, siteURL string) map[string]any {
	spaceName := "个人空间"
	if !strings.HasPrefix(input.CanonicalScope, "user:") {
		_ = h.svc.deps.Store.WithLock(func() error {
			var n string
			if h.svc.deps.Store.DB.QueryRow("SELECT name FROM spaces WHERE id=?", input.CanonicalScope).Scan(&n) == nil && n != "" {
				spaceName = n
			} else {
				spaceName = "共享空间"
			}
			return nil
		})
	}
	excerpt, totalChars, truncated := "", 0, false
	if md, err := h.svc.callInternal(actor, "GET", "/api/v1/pages/"+url.PathEscape(input.PageID)+"/markdown", nil); err == nil {
		full := "# " + nonEmptyOr(strVal(md["title"]), input.PageTitle) + "\n\n" + strVal(md["markdown"])
		totalChars = len([]rune(full))
		if totalChars > maxRunPageExcerptChars {
			truncated = true
			excerpt = sliceRunes(full, maxRunPageExcerptChars)
		} else {
			excerpt = full
		}
	}

	var totalMsgs int
	recent := make([]map[string]any, 0)
	_ = h.svc.deps.Store.WithLock(func() error {
		db := h.svc.deps.Store.DB
		_ = db.QueryRow("SELECT COUNT(*) FROM page_messages WHERE scope=? AND page_id=?", input.CanonicalScope, input.PageID).Scan(&totalMsgs)
		rows, err := db.Query(`
			SELECT id, author_name, author_token_id, body, created_at
			FROM page_messages WHERE scope=? AND page_id=? AND id!=?
			ORDER BY created_at DESC, id DESC LIMIT ?`,
			input.CanonicalScope, input.PageID, input.Message.ID, maxRunRecentMessages)
		if err != nil {
			return nil
		}
		defer rows.Close()
		used := 0
		for rows.Next() {
			var mid, author, body, createdAt string
			var tok sql.NullString
			if rows.Scan(&mid, &author, &tok, &body, &createdAt) != nil {
				continue
			}
			txt := sliceRunes(chatnet.FormatChatPlainText(body, nil, nil, nil), maxRunSingleMsgChars)
			if len(recent) > 0 && used+len(txt)+48 > maxRunRecentChatChars {
				break
			}
			used += len(txt) + 48
			recent = append(recent, map[string]any{
				"id": mid, "author": nonEmptyOr(author, "用户"),
				"isAgent": tok.Valid && tok.String != "", "text": txt, "createdAt": createdAt,
			})
		}
		return nil
	})
	for i, j := 0, len(recent)-1; i < j; i, j = i+1, j-1 {
		recent[i], recent[j] = recent[j], recent[i]
	}
	return map[string]any{
		"spaceName": spaceName, "pageExcerpt": excerpt, "pageTotalChars": totalChars,
		"pageTruncated": truncated, "recentMessages": recent, "totalMessages": totalMsgs,
	}
}

func (h *AgentRunnerHub) CancelRun(who store.Actor, runID string) (map[string]any, error) {
	h.mu.Lock()
	run := h.activeRuns[runID]
	if run == nil {
		h.mu.Unlock()
		return nil, httpx.Fail(404, "该运行任务已结束或不存在。", "not_found")
	}
	if run.userID != who.User.ID && run.triggeredByUserID != who.User.ID {
		h.mu.Unlock()
		return nil, httpx.Fail(403, "无权停止该 Agent 任务。", "forbidden")
	}
	conn := h.connections[run.connID]
	h.mu.Unlock()
	if conn != nil {
		h.sendJSON(conn, map[string]any{"type": "run_cancel", "runId": runID, "reason": "用户主动停止"})
	}
	h.finishRun(runID, "", false, "", true)
	return map[string]any{"ok": true, "runId": runID}, nil
}

func (h *AgentRunnerHub) ListRunnersForUser(userID string) map[string]any {
	h.mu.Lock()
	devices := make([]map[string]any, 0)
	liveMap := map[string]onlineAgent{}
	for _, c := range h.connections {
		if c.userID != userID || c.deviceID == "" {
			continue
		}
		devices = append(devices, map[string]any{
			"connectionId": c.id, "deviceId": c.deviceID, "deviceName": c.deviceName,
			"platform": c.platform, "cliVersion": c.cliVersion,
			"connectedAt": c.connectedAt, "agentCount": len(c.agents),
		})
		for _, a := range c.agents {
			liveMap[a.id] = *a
		}
	}
	h.mu.Unlock()

	agents := make([]map[string]any, 0)
	_ = h.svc.deps.Store.WithLock(func() error {
		rows, err := h.svc.deps.Store.DB.Query(`
			SELECT id, device_id, device_name, agent_key, adapter, display_name, avatar, protocol, shared_trigger, created_at, last_seen_at
			FROM runner_agents WHERE user_id=? ORDER BY last_seen_at DESC, created_at ASC`, userID)
		if err != nil {
			return nil
		}
		defer rows.Close()
		for rows.Next() {
			var id, devID, devName, key, adapter, disp, av, proto, createdAt, lastSeen string
			var shared int
			if rows.Scan(&id, &devID, &devName, &key, &adapter, &disp, &av, &proto, &shared, &createdAt, &lastSeen) != nil {
				continue
			}
			live, online := liveMap[id]
			var ver any
			supportsSteer := false
			isShared := shared == 1
			if online {
				devName, adapter, disp, av, proto = live.deviceName, live.adapter, live.displayName, live.avatar, live.protocol
				isShared, supportsSteer = live.sharedTrigger, live.supportsSteer
				if live.version != "" {
					ver = live.version
				}
			}
			agents = append(agents, map[string]any{
				"id": id, "deviceId": devID, "deviceName": devName, "key": key,
				"adapter": adapter, "displayName": disp, "avatar": nonEmptyOr(av, "initial"),
				"protocol": nonEmptyOr(proto, "acp"), "sharedTrigger": isShared,
				"online": online, "supportsSteer": supportsSteer, "version": ver,
				"createdAt": createdAt, "lastSeenAt": lastSeen,
			})
		}
		return nil
	})
	sort.SliceStable(agents, func(i, j int) bool {
		oi, _ := agents[i]["online"].(bool)
		oj, _ := agents[j]["online"].(bool)
		if oi != oj {
			return oi
		}
		return strVal(agents[i]["lastSeenAt"]) > strVal(agents[j]["lastSeenAt"])
	})
	return map[string]any{"devices": devices, "agents": agents}
}

type upsertProfileInput struct {
	DeviceID    string
	DeviceName  string
	Key         string
	DisplayName *string
	Avatar      *string
	Adapter     string
	Update      bool
}

func (h *AgentRunnerHub) UpsertProfile(userID string, in upsertProfileInput) (created bool, profile map[string]any, err error) {
	devID := strings.TrimSpace(in.DeviceID)
	devName := nonEmptyOr(strings.TrimSpace(in.DeviceName), "My-PC")
	key := strings.TrimSpace(in.Key)
	adapter := nonEmptyOr(strings.TrimSpace(in.Adapter), "profile")
	agentID := stableRunnerAgentID(userID, devID, key)
	nowISO := httpx.NowISO()

	var updatedName, updatedAvatar string
	err = h.svc.deps.Store.Transaction(func(tx *sql.Tx) error {
		var exDisp, exAv, exDevName, exAdapter string
		err := tx.QueryRow("SELECT display_name, avatar, device_name, adapter FROM runner_agents WHERE id=? AND user_id=?", agentID, userID).
			Scan(&exDisp, &exAv, &exDevName, &exAdapter)
		if err == nil {
			disp, av, dn := exDisp, nonEmptyOr(exAv, "initial"), nonEmptyOr(exDevName, devName)
			if in.Update {
				if in.DisplayName != nil {
					t := strings.TrimSpace(*in.DisplayName)
					if t == "" || len([]rune(t)) > 80 {
						return badReq("名称须为 1–80 个字符。")
					}
					disp = t
				}
				if in.Avatar != nil {
					av = normalizeRunnerAvatar(nonEmptyOr(exAdapter, adapter), disp, *in.Avatar)
				}
				if strings.TrimSpace(in.DeviceName) != "" {
					dn = strings.TrimSpace(in.DeviceName)
				}
			}
			updatedName, updatedAvatar = disp, av
			_, err = tx.Exec("UPDATE runner_agents SET device_name=?, display_name=?, avatar=?, last_seen_at=? WHERE id=? AND user_id=?",
				dn, disp, av, nowISO, agentID, userID)
			return err
		}
		var devCount, userCount int
		_ = tx.QueryRow("SELECT COUNT(*) FROM runner_agents WHERE user_id=? AND device_id=?", userID, devID).Scan(&devCount)
		if devCount >= maxProfilesPerDevice {
			return httpx.Fail(400, "单台设备最多注册 64 个 Agent Profile。", "limit_exceeded")
		}
		_ = tx.QueryRow("SELECT COUNT(*) FROM runner_agents WHERE user_id=?", userID).Scan(&userCount)
		if userCount >= maxProfilesPerUser {
			return httpx.Fail(400, "当前账号最多注册 256 个本机 Agent Profile。", "limit_exceeded")
		}
		disp := key
		if in.DisplayName != nil && strings.TrimSpace(*in.DisplayName) != "" {
			disp = strings.TrimSpace(*in.DisplayName)
		}
		avReq := ""
		if in.Avatar != nil {
			avReq = *in.Avatar
		}
		av := normalizeRunnerAvatar(adapter, disp, avReq)
		created = true
		_, err = tx.Exec(`
			INSERT INTO runner_agents(id, user_id, device_id, device_name, agent_key, adapter, display_name, avatar, protocol, shared_trigger, created_at, last_seen_at)
			VALUES(?,?,?,?,?,?,?,?, 'cli', 0, ?, ?)`,
			agentID, userID, devID, devName, key, adapter, disp, av, nowISO, nowISO)
		return err
	})
	if err != nil {
		return false, nil, err
	}
	if !created {
		h.mu.Lock()
		if cid, ok := h.agentToConn[agentID]; ok {
			if c := h.connections[cid]; c != nil {
				for _, a := range c.agents {
					if a.id == agentID {
						a.displayName, a.avatar = updatedName, updatedAvatar
					}
				}
			}
		}
		h.mu.Unlock()
		if in.Update {
			h.broadcastAgentsChanged(userID)
		}
	}
	for _, a := range h.ListRunnersForUser(userID)["agents"].([]map[string]any) {
		if a["id"] == agentID {
			profile = a
			break
		}
	}
	return created, profile, nil
}

func (h *AgentRunnerHub) UpdateRunnerAgent(userID, agentID string, displayName, avatar *string, sharedTrigger *bool) (map[string]any, error) {
	var nextDisp, nextAv string
	err := h.svc.deps.Store.Transaction(func(tx *sql.Tx) error {
		var adapter, curDisp, curAv string
		var curShared int
		if tx.QueryRow("SELECT adapter, display_name, avatar, shared_trigger FROM runner_agents WHERE id=? AND user_id=?", agentID, userID).
			Scan(&adapter, &curDisp, &curAv, &curShared) != nil {
			return httpx.Fail(404, "未找到该本机 Agent。", "not_found")
		}
		nextDisp, nextAv = curDisp, curAv
		if displayName != nil {
			t := strings.TrimSpace(*displayName)
			if t == "" || len([]rune(t)) > 80 {
				return badReq("名称须为 1–80 个字符。")
			}
			nextDisp = t
		}
		if avatar != nil {
			nextAv = normalizeRunnerAvatar(adapter, nextDisp, *avatar)
		}
		nextShared := curShared
		if sharedTrigger != nil {
			if *sharedTrigger {
				nextShared = 1
			} else {
				nextShared = 0
			}
		}
		_, err := tx.Exec("UPDATE runner_agents SET display_name=?, avatar=?, shared_trigger=? WHERE id=? AND user_id=?",
			nextDisp, nextAv, nextShared, agentID, userID)
		return err
	})
	if err != nil {
		return nil, err
	}
	h.mu.Lock()
	if cid, ok := h.agentToConn[agentID]; ok {
		if c := h.connections[cid]; c != nil {
			for _, a := range c.agents {
				if a.id == agentID {
					a.displayName, a.avatar = nextDisp, nextAv
					if sharedTrigger != nil {
						a.sharedTrigger = *sharedTrigger
					}
				}
			}
		}
	}
	h.mu.Unlock()
	h.broadcastAgentsChanged(userID)
	var agent map[string]any
	for _, a := range h.ListRunnersForUser(userID)["agents"].([]map[string]any) {
		if a["id"] == agentID {
			agent = a
			break
		}
	}
	return map[string]any{"agent": agent}, nil
}

func (h *AgentRunnerHub) DeleteRunnerAgent(userID, agentID string) error {
	err := h.svc.deps.Store.Transaction(func(tx *sql.Tx) error {
		res, err := tx.Exec("DELETE FROM runner_agents WHERE id=? AND user_id=?", agentID, userID)
		if err != nil {
			return err
		}
		if n, _ := res.RowsAffected(); n == 0 {
			return httpx.Fail(404, "未找到该本机 Agent。", "not_found")
		}
		return nil
	})
	if err != nil {
		return err
	}
	h.mu.Lock()
	if cid, ok := h.agentToConn[agentID]; ok {
		if c := h.connections[cid]; c != nil {
			for k, a := range c.agents {
				if a.id == agentID {
					delete(c.agents, k)
				}
			}
		}
		delete(h.agentToConn, agentID)
	}
	h.mu.Unlock()
	h.broadcastAgentsChanged(userID)
	return nil
}

func (h *AgentRunnerHub) RequestDeviceRescan(userID, deviceID string) error {
	h.mu.Lock()
	var target *runnerConn
	for _, c := range h.connections {
		if c.userID == userID && c.deviceID == deviceID {
			target = c
			break
		}
	}
	h.mu.Unlock()
	if target == nil {
		return httpx.Fail(404, "该设备当前未在线。", "not_found")
	}
	h.sendJSON(target, map[string]any{"type": "rescan"})
	return nil
}
