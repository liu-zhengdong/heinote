package mcp

import (
	"crypto/rand"
	"encoding/hex"
	"net/url"
	"sort"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/chatnet"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

func (h *AgentRunnerHub) issueDelegatedToken(runID, userID, agentID, displayName, avatar, canonicalScope, extScope, pageID, access string) string {
	buf := make([]byte, 24)
	_, _ = rand.Read(buf)
	raw := "hnd_" + hex.EncodeToString(buf)
	entry := &delegatedRunToken{
		rawToken: raw, runID: runID, userID: userID, agentID: agentID,
		displayName: displayName, avatar: avatar, canonicalScope: canonicalScope,
		externalScope: extScope, pageID: pageID, access: access,
		expiresAt: h.svc.deps.Now().Add(delegatedTokenTTL),
	}
	h.mu.Lock()
	h.delegatedTokens[httpx.SHA256Hex(raw)] = entry
	h.mu.Unlock()
	return raw
}

func (h *AgentRunnerHub) ResolveDelegatedToken(rawToken string) *store.Actor {
	if !strings.HasPrefix(rawToken, "hnd_") {
		return nil
	}
	th := httpx.SHA256Hex(rawToken)
	h.mu.Lock()
	entry := h.delegatedTokens[th]
	if entry == nil {
		h.mu.Unlock()
		return nil
	}
	if h.svc.deps.Now().After(entry.expiresAt) {
		delete(h.delegatedTokens, th)
		h.mu.Unlock()
		return nil
	}
	cp := *entry
	h.mu.Unlock()

	user, err := h.svc.deps.Store.UserByID(cp.userID)
	if err != nil || user == nil || h.svc.deps.Store.IsUserDisabled(user.ID) {
		h.mu.Lock()
		delete(h.delegatedTokens, th)
		h.mu.Unlock()
		return nil
	}
	return &store.Actor{
		User:               *user,
		TokenID:            cp.agentID,
		TokenAccess:        cp.access,
		TokenAllowedScopes: []string{cp.externalScope},
		DisplayName:        cp.displayName,
		Avatar:             cp.avatar,
	}
}

func (h *AgentRunnerHub) MarkTokenReplied(tokenID, pageID string) {
	if !strings.HasPrefix(tokenID, "ra_") {
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	for _, r := range h.activeRuns {
		if r.agentID == tokenID && r.pageID == pageID {
			r.repliedInChat = true
		}
	}
	for _, d := range h.delegatedTokens {
		if d.agentID == tokenID && d.pageID == pageID {
			d.repliedInChat = true
		}
	}
}

func (h *AgentRunnerHub) finishRun(runID, finalText string, selfReplied bool, errMsg string, cancelled bool) {
	h.mu.Lock()
	run, ok := h.activeRuns[runID]
	if !ok {
		h.mu.Unlock()
		return
	}
	delEntry := h.delegatedTokens[httpx.SHA256Hex(run.delegatedToken)]
	alreadyReplied := run.repliedInChat || selfReplied || (delEntry != nil && delEntry.repliedInChat)
	rawTok := run.delegatedToken
	pageID, triggerID := run.pageID, run.triggerMessageID
	h.mu.Unlock()

	trimmedFinal := strings.TrimSpace(finalText)
	if !cancelled && errMsg == "" && !alreadyReplied && trimmedFinal != "" {
		if actor := h.ResolveDelegatedToken(rawTok); actor != nil {
			if _, err := h.svc.callInternal(*actor, "POST", "/api/v1/pages/"+url.PathEscape(pageID)+"/messages", map[string]any{
				"body": sliceRunes(trimmedFinal, 7900), "replyToId": triggerID,
			}); err != nil {
				errMsg = err.Error()
			}
		}
	}

	h.mu.Lock()
	delete(h.activeRuns, runID)
	delete(h.delegatedTokens, httpx.SHA256Hex(rawTok))
	phase, detail := "done", "已完成"
	if cancelled {
		phase, detail = "cancelled", "已停止"
	} else if errMsg != "" {
		phase, detail = "error", errMsg
	}
	run.status["phase"] = phase
	run.status["detail"] = detail
	if errMsg != "" {
		run.status["error"] = errMsg
	}
	run.status["updatedAt"] = httpx.NowISO()
	statusCopy := cloneMap(run.status)
	scope, userID := run.canonicalScope, run.userID
	h.mu.Unlock()

	h.emitRunStatus(scope, userID, statusCopy)
}

func (h *AgentRunnerHub) ResolveProfileActor(userID, profileID, requiredDeviceID string) *ProfileActor {
	if !strings.HasPrefix(profileID, "ra_") || requiredDeviceID == "" {
		return nil
	}
	h.mu.Lock()
	if cid, ok := h.agentToConn[profileID]; ok {
		if c := h.connections[cid]; c != nil && c.userID == userID && c.deviceID == requiredDeviceID {
			for _, a := range c.agents {
				if a.id == profileID {
					out := &ProfileActor{ID: a.id, DeviceID: a.deviceID, Key: a.key, DisplayName: a.displayName, Avatar: a.avatar}
					h.mu.Unlock()
					return out
				}
			}
		}
	}
	h.mu.Unlock()

	var out *ProfileActor
	_ = h.svc.deps.Store.WithLock(func() error {
		var p ProfileActor
		if h.svc.deps.Store.DB.QueryRow(
			"SELECT id, device_id, agent_key, display_name, avatar FROM runner_agents WHERE id=? AND user_id=? AND device_id=?",
			profileID, userID, requiredDeviceID,
		).Scan(&p.ID, &p.DeviceID, &p.Key, &p.DisplayName, &p.Avatar) == nil {
			p.Avatar = nonEmptyOr(p.Avatar, "initial")
			out = &p
		}
		return nil
	})
	return out
}

// ListMentionableForScope implements chatnet.RunnerBridge.
func (h *AgentRunnerHub) ListMentionableForScope(who store.Actor, canonicalScope string) []chatnet.ChatAgentCandidate {
	isPersonal := strings.HasPrefix(canonicalScope, "user:")
	if isPersonal && strings.TrimPrefix(canonicalScope, "user:") != who.User.ID {
		return nil
	}
	h.mu.Lock()
	devsByUser := map[string]map[string]bool{}
	type snapConn struct {
		userID, ownerName, deviceID, deviceName string
		allowedScopes                           []string
		agents                                  []onlineAgent
	}
	var snaps []snapConn
	for _, c := range h.connections {
		if c.deviceID == "" || len(c.agents) == 0 {
			continue
		}
		if devsByUser[c.userID] == nil {
			devsByUser[c.userID] = map[string]bool{}
		}
		devsByUser[c.userID][c.deviceID] = true
		sc := snapConn{
			userID: c.userID, ownerName: c.ownerName, deviceID: c.deviceID, deviceName: c.deviceName,
			allowedScopes: c.allowedScopes,
		}
		for _, a := range c.agents {
			sc.agents = append(sc.agents, *a)
		}
		snaps = append(snaps, sc)
	}
	h.mu.Unlock()

	var memberSet map[string]bool
	if !isPersonal {
		otherUsers := make([]string, 0, len(snaps))
		seenUser := make(map[string]bool, len(snaps))
		for _, c := range snaps {
			if c.userID == who.User.ID || seenUser[c.userID] || !scopeMatchesAllowed(c.userID, canonicalScope, c.allowedScopes) {
				continue
			}
			seenUser[c.userID] = true
			otherUsers = append(otherUsers, c.userID)
		}
		if len(otherUsers) > 0 {
			memberSet, _ = store.SpaceMembersQ(h.svc.deps.Store.DB, canonicalScope, otherUsers)
		}
	}

	selfID := nonEmptyOr(who.AgentProfileID, who.TokenID)
	var out []chatnet.ChatAgentCandidate
	for _, c := range snaps {
		if !scopeMatchesAllowed(c.userID, canonicalScope, c.allowedScopes) {
			continue
		}
		isOwn := c.userID == who.User.ID
		if !isOwn {
			if isPersonal || !memberSet[c.userID] {
				continue
			}
		}
		multi := len(devsByUser[c.userID]) > 1
		for _, a := range c.agents {
			if (!isOwn && !a.sharedTrigger) || (selfID != "" && selfID == a.id) {
				continue
			}
			name := a.displayName
			if multi {
				name = a.displayName + " (" + c.deviceName + ")"
			}
			out = append(out, chatnet.ChatAgentCandidate{
				TokenID: a.id, Name: name, Avatar: a.avatar, OwnerUserID: c.userID, OwnerName: c.ownerName,
				IsOwn: isOwn, SharedTrigger: a.sharedTrigger, Kind: "runner", Online: true, Channel: "runner",
				DeviceName: c.deviceName, Adapter: a.adapter,
			})
		}
	}
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].IsOwn != out[j].IsOwn {
			return out[i].IsOwn
		}
		return out[i].Name < out[j].Name
	})
	return out
}

// ResolveAgentMeta implements chatnet.RunnerBridge.
func (h *AgentRunnerHub) ResolveAgentMeta(agentID string) *chatnet.ChatResolvedAgent {
	if !strings.HasPrefix(agentID, "ra_") {
		return nil
	}
	h.mu.Lock()
	if cid, ok := h.agentToConn[agentID]; ok {
		if c := h.connections[cid]; c != nil {
			for _, a := range c.agents {
				if a.id == agentID {
					res := &chatnet.ChatResolvedAgent{
						TokenID: a.id, Name: a.displayName, Avatar: a.avatar, OwnerUserID: a.userID, Active: true,
					}
					h.mu.Unlock()
					return res
				}
			}
		}
	}
	h.mu.Unlock()
	var res *chatnet.ChatResolvedAgent
	var id, uid, name, av string
	if h.svc.deps.Store.DB.QueryRow("SELECT id, user_id, display_name, avatar FROM runner_agents WHERE id=?", agentID).Scan(&id, &uid, &name, &av) == nil {
		res = &chatnet.ChatResolvedAgent{TokenID: id, Name: name, Avatar: nonEmptyOr(av, "initial"), OwnerUserID: uid, Active: false}
	}
	return res
}

// ListActiveRuns implements chatnet.RunnerBridge.
func (h *AgentRunnerHub) ListActiveRuns(canonicalScope, pageID string) []map[string]any {
	h.mu.Lock()
	defer h.mu.Unlock()
	out := make([]map[string]any, 0)
	for _, r := range h.activeRuns {
		if r.canonicalScope == canonicalScope && r.pageID == pageID {
			out = append(out, cloneMap(r.status))
		}
	}
	return out
}

func cloneMap(src map[string]any) map[string]any {
	dst := make(map[string]any, len(src))
	for k, v := range src {
		dst[k] = v
	}
	return dst
}

func sliceRunes(s string, maxLen int) string {
	r := []rune(s)
	if len(r) <= maxLen {
		return s
	}
	return string(r[:maxLen])
}
