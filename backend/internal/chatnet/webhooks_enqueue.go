package chatnet

import (
	"database/sql"
	"net/url"
	"slices"
	"strings"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/core"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

func (m *WebhookManager) allowTokenRate(tokenID string) bool {
	nowMs := time.Now().UnixMilli()
	cutoff := nowMs - 60_000
	m.mu.Lock()
	defer m.mu.Unlock()
	list := m.rateWindow[tokenID]
	kept := list[:0]
	for _, ts := range list {
		if ts >= cutoff {
			kept = append(kept, ts)
		}
	}
	if len(kept) >= m.rateLimit {
		m.rateWindow[tokenID] = kept
		return false
	}
	m.rateWindow[tokenID] = append(kept, nowMs)
	return true
}

func (m *WebhookManager) loadEnabledTokensQ(q store.Querier) []tokenWebhookRow {
	rows, err := q.Query(`
		SELECT id, user_id, name, display_name, allowed_scopes,
		       webhook_url, webhook_secret, webhook_events, webhook_enabled, webhook_shared_trigger,
		       webhook_fail_count, webhook_paused_reason, webhook_last_status, webhook_last_at
		FROM tokens
		WHERE webhook_enabled = 1 AND webhook_url IS NOT NULL AND webhook_url != ''`)
	if err != nil {
		return nil
	}
	defer rows.Close()
	var out []tokenWebhookRow
	for rows.Next() {
		var r tokenWebhookRow
		if rows.Scan(
			&r.id, &r.userID, &r.name, &r.displayName, &r.allowedScopes,
			&r.url, &r.secret, &r.events, &r.enabled, &r.sharedTrigger,
			&r.failCount, &r.pausedReason, &r.lastStatus, &r.lastAt,
		) == nil {
			out = append(out, r)
		}
	}
	return out
}

func (m *WebhookManager) EnqueueChatMessageEvent(input ChatWebhookEventInput) {
	if input.Source == "public" {
		return
	}
	if input.SenderTokenID != "" && input.AgentHop >= m.maxAgentHop {
		m.mu.Lock()
		m.hopSuppressed++
		m.mu.Unlock()
		return
	}

	siteURL := strings.TrimRight(nonEmptyOr(input.SiteURLOverride, m.opts.SiteURL), "/")
	extScope := externalScope(input.CanonicalScope)
	pageURL := "/?page=" + url.QueryEscape(input.PageID)
	if siteURL != "" {
		pageURL = siteURL + pageURL
	}
	createdAt := nonEmptyOr(input.Message.CreatedAt, httpx.NowISO())

	mentionedSet := map[string]bool{}
	for _, tid := range input.MentionedAgentTokenIDs {
		if tid != "" && tid != input.SenderTokenID {
			mentionedSet[tid] = true
		}
	}
	if input.ReplyToTokenID != "" && input.ReplyToTokenID != input.SenderTokenID {
		mentionedSet[input.ReplyToTokenID] = true
	}

	var storedEvents []storedAgentEvent
	var enqueuedAny bool

	_ = m.store.Transaction(func(tx *sql.Tx) error {
		spaceName := resolveSpaceNameQ(tx, input.CanonicalScope)
		mentionData := buildChatEventDataQ(tx, input, "mention", extScope, spaceName, pageURL)
		replyData := buildChatEventDataQ(tx, input, "reply", extScope, spaceName, pageURL)
		msgData := buildChatEventDataQ(tx, input, "message", extScope, spaceName, pageURL)

		var actorTokArg any
		if input.SenderTokenID != "" {
			actorTokArg = input.SenderTokenID
		}

		for targetTok := range mentionedSet {
			data := mentionData
			if !slices.Contains(input.MentionedAgentTokenIDs, targetTok) && input.ReplyToTokenID == targetTok {
				data = replyData
			}
			payload := StoredEventPayload{Event: "chat.mention", OccurredAt: createdAt, SiteURL: siteURL, Data: data}
			pBytes, _ := core.MarshalJSONNoEscape(payload)
			res, err := tx.Exec(`
				INSERT INTO agent_events(event_type, scope, actor_user_id, actor_token_id, target_token_id, resource_id, payload_json, created_at)
				VALUES('chat.mention', ?, ?, ?, ?, ?, ?, ?)`,
				input.CanonicalScope, input.SenderUserID, actorTokArg, targetTok, input.Message.ID, string(pBytes), createdAt)
			if err == nil {
				seq, _ := res.LastInsertId()
				storedEvents = append(storedEvents, storedAgentEvent{
					seq: seq, eventType: "chat.mention", scope: input.CanonicalScope,
					actorUserID: input.SenderUserID, actorTokenID: input.SenderTokenID,
					targetTokenID: targetTok, resourceID: input.Message.ID, payloadJSON: string(pBytes),
				})
			}
		}

		msgPayload := StoredEventPayload{Event: "chat.message", OccurredAt: createdAt, SiteURL: siteURL, Data: msgData}
		msgBytes, _ := core.MarshalJSONNoEscape(msgPayload)
		if res, err := tx.Exec(`
			INSERT INTO agent_events(event_type, scope, actor_user_id, actor_token_id, target_token_id, resource_id, payload_json, created_at)
			VALUES('chat.message', ?, ?, ?, NULL, ?, ?, ?)`,
			input.CanonicalScope, input.SenderUserID, actorTokArg, input.Message.ID, string(msgBytes), createdAt); err == nil {
			seq, _ := res.LastInsertId()
			storedEvents = append(storedEvents, storedAgentEvent{
				seq: seq, eventType: "chat.message", scope: input.CanonicalScope,
				actorUserID: input.SenderUserID, actorTokenID: input.SenderTokenID,
				resourceID: input.Message.ID, payloadJSON: string(msgBytes),
			})
		}

		enqueuedAny = m.enqueueChatDeliveriesTx(tx, input, mentionedSet, mentionData, replyData, msgData, siteURL, createdAt)
		return nil
	})

	for _, ev := range storedEvents {
		m.streams.dispatchStoredEvent(ev, mentionedSet)
	}
	if enqueuedAny {
		m.wake()
	}
}

func (m *WebhookManager) enqueueChatDeliveriesTx(
	tx *sql.Tx, input ChatWebhookEventInput, mentionedSet map[string]bool,
	mentionData, replyData, msgData map[string]any, siteURL, createdAt string,
) bool {
	tokens := m.loadEnabledTokensQ(tx)
	nowMs := time.Now().UnixMilli()
	enqueued := false
	for _, tok := range tokens {
		if tok.id == input.SenderTokenID {
			continue
		}
		if input.SenderUserID != tok.userID && tok.sharedTrigger == 0 {
			continue
		}
		if !hasScopeReadPermissionQ(tx, tok.userID, input.CanonicalScope, parseAllowedScopes(tok.allowedScopes)) {
			continue
		}
		events := ParseWebhookEvents(tok.events.String)
		var chosenEvent string
		var chosenData map[string]any
		if mentionedSet[tok.id] && slices.Contains(events, "chat.mention") {
			chosenEvent = "chat.mention"
			if slices.Contains(input.MentionedAgentTokenIDs, tok.id) {
				chosenData = mentionData
			} else {
				chosenData = replyData
			}
		} else if slices.Contains(events, "chat.message") {
			chosenEvent = "chat.message"
			chosenData = msgData
		}
		if chosenEvent == "" || !m.allowTokenRate(tok.id) {
			continue
		}
		deliveryID := "dlv_" + httpx.NewUUID()
		agentName := nonEmptyOr(tok.displayName.String, tok.name)
		bodyBytes, _ := core.MarshalJSONNoEscape(map[string]any{
			"event": chosenEvent, "deliveryId": deliveryID, "occurredAt": createdAt, "siteUrl": siteURL,
			"agent": map[string]any{"tokenId": tok.id, "name": agentName, "ownerUserId": tok.userID},
			"data":  chosenData,
		})
		if _, err := tx.Exec(`
			INSERT INTO webhook_deliveries(id, token_id, event_type, scope, page_id, message_id, target_url, payload_json, status, attempts, next_attempt_at, created_at)
			VALUES(?,?,?,?,?,?,?,?,'pending',0,?,?)`,
			deliveryID, tok.id, chosenEvent, input.CanonicalScope, input.PageID, input.Message.ID,
			strings.TrimSpace(tok.url.String), string(bodyBytes), nowMs, createdAt); err == nil {
			enqueued = true
		}
	}
	return enqueued
}

func (m *WebhookManager) EnqueuePageMutationEvent(change PageMutationEvent) {
	if m.isImportActive != nil && m.isImportActive() {
		return
	}
	siteURL := strings.TrimRight(m.opts.SiteURL, "/")
	createdAt := httpx.NowISO()
	var stored *storedAgentEvent
	var enqueuedAny bool

	_ = m.store.Transaction(func(tx *sql.Tx) error {
		resolved := resolvePageMutationEventQ(m.store, tx, change, siteURL, createdAt)
		if resolved == nil {
			return nil
		}
		var actorTokArg any
		if change.Actor.TokenID != "" {
			actorTokArg = change.Actor.TokenID
		}
		payload := StoredEventPayload{
			Event: resolved.eventType, OccurredAt: resolved.occurredAt, SiteURL: siteURL, Data: resolved.data,
		}
		pBytes, _ := core.MarshalJSONNoEscape(payload)
		if res, err := tx.Exec(`
			INSERT INTO agent_events(event_type, scope, actor_user_id, actor_token_id, target_token_id, resource_id, payload_json, created_at)
			VALUES(?, ?, ?, ?, NULL, ?, ?, ?)`,
			resolved.eventType, change.Scope, change.Actor.User.ID, actorTokArg, change.PageID, string(pBytes), createdAt); err == nil {
			seq, _ := res.LastInsertId()
			stored = &storedAgentEvent{
				seq: seq, eventType: resolved.eventType, scope: change.Scope,
				actorUserID: change.Actor.User.ID, actorTokenID: change.Actor.TokenID,
				resourceID: change.PageID, payloadJSON: string(pBytes),
			}
		}

		tokens := m.loadEnabledTokensQ(tx)
		nowMs := time.Now().UnixMilli()
		for _, tok := range tokens {
			if change.Actor.TokenID != "" && tok.id == change.Actor.TokenID {
				continue
			}
			if change.Actor.User.ID != tok.userID && tok.sharedTrigger == 0 {
				continue
			}
			if !slices.Contains(ParseWebhookEvents(tok.events.String), resolved.eventType) {
				continue
			}
			if !hasScopeReadPermissionQ(tx, tok.userID, change.Scope, parseAllowedScopes(tok.allowedScopes)) {
				continue
			}
			if !m.allowTokenRate(tok.id) {
				continue
			}
			deliveryID := "dlv_" + httpx.NewUUID()
			agentName := nonEmptyOr(tok.displayName.String, tok.name)
			bodyBytes, _ := core.MarshalJSONNoEscape(map[string]any{
				"event": resolved.eventType, "deliveryId": deliveryID, "occurredAt": resolved.occurredAt, "siteUrl": siteURL,
				"agent": map[string]any{"tokenId": tok.id, "name": agentName, "ownerUserId": tok.userID},
				"data":  resolved.data,
			})
			if _, err := tx.Exec(`
				INSERT INTO webhook_deliveries(id, token_id, event_type, scope, page_id, message_id, target_url, payload_json, status, attempts, next_attempt_at, created_at)
				VALUES(?,?,?,?,?,NULL,?,?,'pending',0,?,?)`,
				deliveryID, tok.id, resolved.eventType, change.Scope, change.PageID,
				strings.TrimSpace(tok.url.String), string(bodyBytes), nowMs, createdAt); err == nil {
				enqueuedAny = true
			}
		}
		return nil
	})

	if stored != nil {
		m.streams.dispatchStoredEvent(*stored, nil)
	}
	if enqueuedAny {
		m.wake()
	}
}
