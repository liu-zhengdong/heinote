package chatnet

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

func hostLabelOfURL(raw string) string {
	if u, err := url.Parse(raw); err == nil && u.Host != "" {
		return u.Host
	}
	return sliceRunes(raw, 120)
}

func recordWebhookTokenEventQ(tx store.Querier, tokenID, action, pageTitle string) {
	if tokenID == "" {
		return
	}
	_, _ = tx.Exec(
		"INSERT INTO token_events(id,token_id,action,page_id,page_title,version_id,created_at) VALUES(?,?,?,?,?,NULL,?)",
		httpx.NewUUID(), tokenID, action, "", pageTitle, httpx.NowISO(),
	)
}

func (m *WebhookManager) requireAgentToken(actorFn func(*http.Request) (store.Actor, error), r *http.Request) (store.Actor, error) {
	who, err := actorFn(r)
	if err != nil {
		return store.Actor{}, err
	}
	if who.TokenID == "" {
		return store.Actor{}, httpx.Fail(403, "此接口仅支持 Agent Bearer 令牌访问。", "token_required")
	}
	return who, nil
}

func (m *WebhookManager) handleGetWebhook(actorFn func(*http.Request) (store.Actor, error)) func(http.ResponseWriter, *http.Request) error {
	return func(w http.ResponseWriter, r *http.Request) error {
		who, err := m.requireAgentToken(actorFn, r)
		if err != nil {
			return err
		}
		var cfg *WebhookConfigDTO
		err = m.store.WithLock(func() error {
			row, err := m.loadTokenRowQ(m.store.DB, who.TokenID)
			if err != nil {
				return err
			}
			cfg = webhookConfigFromRow(row)
			return nil
		})
		if err != nil {
			return err
		}
		httpx.WriteJSON(w, http.StatusOK, map[string]any{"configured": cfg != nil, "webhook": cfg})
		return nil
	}
}

func (m *WebhookManager) handlePutWebhook(actorFn func(*http.Request) (store.Actor, error)) func(http.ResponseWriter, *http.Request) error {
	return func(w http.ResponseWriter, r *http.Request) error {
		who, err := m.requireAgentToken(actorFn, r)
		if err != nil {
			return err
		}
		var in struct {
			URL           *string  `json:"url"`
			Events        []string `json:"events"`
			Enabled       *bool    `json:"enabled"`
			SharedTrigger *bool    `json:"sharedTrigger"`
			RotateSecret  bool     `json:"rotateSecret"`
		}
		if err := decodeStrictJSON(r, 32<<10, &in); err != nil {
			return err
		}
		var normURL *string
		if in.URL != nil {
			u, err := m.ValidateURL(*in.URL)
			if err != nil {
				return err
			}
			normURL = &u
		}
		var normEvents []string
		if in.Events != nil {
			normEvents, err = validateWebhookEventsInput(in.Events)
			if err != nil {
				return err
			}
		}

		var cfg *WebhookConfigDTO
		var revealedSecret string
		err = m.store.Transaction(func(tx *sql.Tx) error {
			row, err := m.loadTokenRowQ(tx, who.TokenID)
			if err != nil {
				return err
			}
			if row == nil {
				return httpx.Fail(404, "令牌不存在。", "not_found")
			}
			nextURL := strings.TrimSpace(row.url.String)
			if normURL != nil {
				nextURL = *normURL
			}
			if nextURL == "" {
				return badReq("首次配置 Webhook 必须提供 url。")
			}
			nextEvents := ParseWebhookEvents(row.events.String)
			if normEvents != nil {
				nextEvents = normEvents
			}
			nextEnabled := row.enabled
			if in.Enabled != nil {
				if *in.Enabled {
					nextEnabled = 1
				} else {
					nextEnabled = 0
				}
			} else if !row.url.Valid || strings.TrimSpace(row.url.String) == "" {
				nextEnabled = 1
			}
			nextShared := row.sharedTrigger
			if in.SharedTrigger != nil {
				if *in.SharedTrigger {
					nextShared = 1
				} else {
					nextShared = 0
				}
			}
			nextSecret := row.secret.String
			if nextSecret == "" || in.RotateSecret {
				nextSecret = GenerateWebhookSecret()
				revealedSecret = nextSecret
			}
			evBytes, _ := json.Marshal(nextEvents)
			resetFail := (in.Enabled != nil && *in.Enabled) || normURL != nil
			if resetFail {
				_, err = tx.Exec(`
					UPDATE tokens
					SET webhook_url=?, webhook_secret=?, webhook_events=?, webhook_enabled=?, webhook_shared_trigger=?,
					    webhook_fail_count=0, webhook_paused_reason=NULL
					WHERE id=?`, nextURL, nextSecret, string(evBytes), nextEnabled, nextShared, who.TokenID)
			} else {
				_, err = tx.Exec(`
					UPDATE tokens
					SET webhook_url=?, webhook_secret=?, webhook_events=?, webhook_enabled=?, webhook_shared_trigger=?
					WHERE id=?`, nextURL, nextSecret, string(evBytes), nextEnabled, nextShared, who.TokenID)
			}
			if err != nil {
				return err
			}
			recordWebhookTokenEventQ(tx, who.TokenID, "webhook_update", hostLabelOfURL(nextURL))
			updated, err := m.loadTokenRowQ(tx, who.TokenID)
			if err != nil {
				return err
			}
			cfg = webhookConfigFromRow(updated)
			return nil
		})
		if err != nil {
			return err
		}
		if cfg != nil && !cfg.Enabled {
			m.CancelDeliveriesForToken(who.TokenID)
		}
		resp := map[string]any{"configured": cfg != nil, "webhook": cfg}
		if revealedSecret != "" {
			resp["webhookSecret"] = revealedSecret
		}
		httpx.WriteJSON(w, http.StatusOK, resp)
		return nil
	}
}

func (m *WebhookManager) handleDeleteWebhook(actorFn func(*http.Request) (store.Actor, error)) func(http.ResponseWriter, *http.Request) error {
	return func(w http.ResponseWriter, r *http.Request) error {
		who, err := m.requireAgentToken(actorFn, r)
		if err != nil {
			return err
		}
		defEv, _ := json.Marshal(DefaultWebhookEvents)
		err = m.store.Transaction(func(tx *sql.Tx) error {
			var prevURL sql.NullString
			_ = tx.QueryRow("SELECT webhook_url FROM tokens WHERE id=?", who.TokenID).Scan(&prevURL)
			if _, err := tx.Exec(`
				UPDATE tokens
				SET webhook_url=NULL, webhook_secret=NULL, webhook_events=?, webhook_enabled=0, webhook_fail_count=0,
				    webhook_paused_reason=NULL, webhook_last_status=NULL, webhook_last_at=NULL
				WHERE id=?`, string(defEv), who.TokenID); err != nil {
				return err
			}
			_, _ = tx.Exec("DELETE FROM webhook_deliveries WHERE token_id=?", who.TokenID)
			label := "Webhook"
			if prevURL.Valid && strings.TrimSpace(prevURL.String) != "" {
				label = hostLabelOfURL(prevURL.String)
			}
			recordWebhookTokenEventQ(tx, who.TokenID, "webhook_delete", label)
			return nil
		})
		if err != nil {
			return err
		}
		m.CancelDeliveriesForToken(who.TokenID)
		httpx.WriteJSON(w, http.StatusOK, map[string]any{"ok": true, "configured": false, "webhook": nil})
		return nil
	}
}

func (m *WebhookManager) handleTestWebhook(actorFn func(*http.Request) (store.Actor, error), siteURLFn func(*http.Request) string) func(http.ResponseWriter, *http.Request) error {
	return func(w http.ResponseWriter, r *http.Request) error {
		who, err := m.requireAgentToken(actorFn, r)
		if err != nil {
			return err
		}
		res, err := m.SendTestPing(who.TokenID, siteURLFn(r))
		if err != nil {
			return err
		}
		httpx.WriteJSON(w, http.StatusOK, res)
		return nil
	}
}

func (m *WebhookManager) handleListDeliveries(actorFn func(*http.Request) (store.Actor, error)) func(http.ResponseWriter, *http.Request) error {
	return func(w http.ResponseWriter, r *http.Request) error {
		who, err := m.requireAgentToken(actorFn, r)
		if err != nil {
			return err
		}
		limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
		list, err := m.ListDeliveries(who.TokenID, limit)
		if err != nil {
			return err
		}
		httpx.WriteJSON(w, http.StatusOK, map[string]any{"deliveries": list})
		return nil
	}
}

func (m *WebhookManager) ensureOwnedToken(actorFn func(*http.Request) (store.Actor, error), r *http.Request) (string, error) {
	who, err := actorFn(r)
	if err != nil {
		return "", err
	}
	tokenID := r.PathValue("id")
	var ownerID string
	err = m.store.WithLock(func() error {
		return m.store.DB.QueryRow("SELECT user_id FROM tokens WHERE id=?", tokenID).Scan(&ownerID)
	})
	if err == sql.ErrNoRows || ownerID != who.User.ID {
		return "", httpx.Fail(404, "令牌不存在。", "not_found")
	}
	if err != nil {
		return "", err
	}
	return tokenID, nil
}

func (m *WebhookManager) handleTokenWebhookTest(actorFn func(*http.Request) (store.Actor, error), siteURLFn func(*http.Request) string) func(http.ResponseWriter, *http.Request) error {
	return func(w http.ResponseWriter, r *http.Request) error {
		tokenID, err := m.ensureOwnedToken(actorFn, r)
		if err != nil {
			return err
		}
		res, err := m.SendTestPing(tokenID, siteURLFn(r))
		if err != nil {
			return err
		}
		httpx.WriteJSON(w, http.StatusOK, res)
		return nil
	}
}

func (m *WebhookManager) handleTokenWebhookDeliveries(actorFn func(*http.Request) (store.Actor, error)) func(http.ResponseWriter, *http.Request) error {
	return func(w http.ResponseWriter, r *http.Request) error {
		tokenID, err := m.ensureOwnedToken(actorFn, r)
		if err != nil {
			return err
		}
		limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
		list, err := m.ListDeliveries(tokenID, limit)
		if err != nil {
			return err
		}
		httpx.WriteJSON(w, http.StatusOK, map[string]any{"deliveries": list})
		return nil
	}
}

func (m *WebhookManager) handleTokenWebhookRetry(actorFn func(*http.Request) (store.Actor, error)) func(http.ResponseWriter, *http.Request) error {
	return func(w http.ResponseWriter, r *http.Request) error {
		tokenID, err := m.ensureOwnedToken(actorFn, r)
		if err != nil {
			return err
		}
		if err := m.RetryDelivery(tokenID, r.PathValue("deliveryId")); err != nil {
			return err
		}
		httpx.WriteJSON(w, http.StatusOK, map[string]any{"ok": true})
		return nil
	}
}

func parseEventStreamQuery(r *http.Request) (events []string, filter EventStreamFilter, afterSeq int64, hasAfter bool, once bool, sharedTrigger bool, err error) {
	q := r.URL.Query()
	filter.Space = strings.TrimSpace(q.Get("space"))
	filter.Database = strings.TrimSpace(q.Get("database"))
	filter.Property = strings.TrimSpace(q.Get("property"))
	if q.Has("value") {
		v := q.Get("value")
		filter.Value = &v
		if filter.Property == "" {
			return nil, filter, 0, false, false, true, badReq("指定 value 过滤参数时必须同时指定 property。")
		}
	}
	if rawTag := strings.TrimSpace(q.Get("tag")); rawTag != "" {
		nt := normalizeMemoTag(rawTag)
		if nt == "" {
			return nil, filter, 0, false, false, true, badReq("tag 过滤参数无效。")
		}
		filter.Tag = nt
	}
	if rawEvents := strings.TrimSpace(q.Get("events")); rawEvents != "" {
		parts := strings.Split(rawEvents, ",")
		clean := make([]string, 0, len(parts))
		for _, p := range parts {
			if t := strings.TrimSpace(p); t != "" {
				clean = append(clean, t)
			}
		}
		events, err = validateWebhookEventsInput(clean)
		if err != nil {
			return nil, filter, 0, false, false, true, err
		}
	} else {
		switch {
		case filter.Database != "" || filter.Property != "":
			events = []string{"database.row.created", "database.row.updated"}
		case filter.Tag != "":
			events = []string{"memo.created"}
		default:
			events = []string{"chat.mention"}
		}
	}
	afterRaw := strings.TrimSpace(r.Header.Get("Last-Event-ID"))
	if afterRaw == "" {
		afterRaw = strings.TrimSpace(q.Get("after"))
	}
	if afterRaw != "" {
		n, parseErr := strconv.ParseInt(afterRaw, 10, 64)
		if parseErr != nil || n < 0 {
			return nil, filter, 0, false, false, true, badReq("Last-Event-ID / after 必须为非负整数。")
		}
		afterSeq, hasAfter = n, true
	}
	rawShared := strings.ToLower(strings.TrimSpace(q.Get("sharedTrigger")))
	sharedTrigger = rawShared != "0" && rawShared != "false"
	onceRaw := strings.ToLower(strings.TrimSpace(q.Get("once")))
	once = onceRaw == "1" || onceRaw == "true"
	return events, filter, afterSeq, hasAfter, once, sharedTrigger, nil
}

func (m *WebhookManager) handleEventStream(actorFn func(*http.Request) (store.Actor, error), siteURLFn func(*http.Request) string) func(http.ResponseWriter, *http.Request) error {
	return func(w http.ResponseWriter, r *http.Request) error {
		who, err := m.requireAgentToken(actorFn, r)
		if err != nil {
			return err
		}
		events, filter, afterSeq, hasAfter, once, sharedTrigger, err := parseEventStreamQuery(r)
		if err != nil {
			return err
		}

		var tok *tokenWebhookRow
		var replay []storedAgentEvent
		var truncated bool
		var latestSeq int64
		err = m.store.WithLock(func() error {
			var err error
			tok, err = m.loadTokenRowQ(m.store.DB, who.TokenID)
			if err != nil {
				return err
			}
			if tok == nil {
				return httpx.Fail(401, "令牌无效或已撤销。", "unauthorized")
			}
			if filter.Space != "" {
				canonical := filter.Space
				if canonical == "personal" {
					canonical = "user:" + who.User.ID
				}
				if !hasScopeReadPermissionQ(m.store.DB, who.User.ID, canonical, parseAllowedScopes(tok.allowedScopes)) {
					return httpx.Fail(403, "无权监听该空间的事件。", "forbidden")
				}
			}
			latestSeq = m.streams.latestSeqQ(m.store.DB)
			return nil
		})
		if err != nil {
			return err
		}

		eventSet := make(map[string]bool, len(events))
		for _, ev := range events {
			eventSet[ev] = true
		}
		sub := &sseSubscriber{
			id:            httpx.NewUUID(),
			tokenID:       who.TokenID,
			userID:        who.User.ID,
			agentName:     nonEmptyOr(tok.displayName.String, tok.name),
			allowedScopes: parseAllowedScopes(tok.allowedScopes),
			sharedTrigger: sharedTrigger,
			events:        eventSet,
			filter:        filter,
			once:          once,
			ch:            make(chan sseFrame, sseSendQueueCap),
			done:          make(chan struct{}),
		}
		if err := m.streams.subscribe(sub); err != nil {
			return err
		}
		defer m.streams.unsubscribe(sub.id)

		if hasAfter {
			_ = m.store.WithLock(func() error {
				replay, truncated = m.streams.loadReplayEventsQ(m.store.DB, afterSeq, sub)
				latestSeq = m.streams.latestSeqQ(m.store.DB)
				return nil
			})
		}

		flusher, _ := w.(http.Flusher)
		writeSSEHeaders(w)
		flush := func(s string) bool {
			if _, err := fmt.Fprint(w, s); err != nil {
				return false
			}
			if flusher != nil {
				flusher.Flush()
			}
			return true
		}

		siteURL := ""
		if siteURLFn != nil {
			siteURL = siteURLFn(r)
		}
		if !flush(formatSSENamed("ready", map[string]any{
			"event":         "ready",
			"connectedAt":   httpx.NowISO(),
			"siteUrl":       siteURL,
			"agent":         map[string]any{"tokenId": who.TokenID, "name": sub.agentName, "ownerUserId": who.User.ID},
			"tokenId":       who.TokenID,
			"events":        events,
			"sharedTrigger": sub.sharedTrigger,
			"filters":       filter,
			"filter":        filter,
			"latestSeq":     latestSeq,
		})) {
			return nil
		}

		if stop := flushEventReplay(flush, replay, events, sub, once, truncated, afterSeq, latestSeq); stop {
			return nil
		}

		ticker := time.NewTicker(m.sseHeartbeat)
		defer ticker.Stop()
		for {
			select {
			case <-r.Context().Done():
				return nil
			case <-sub.done:
				return nil
			case <-m.ctx.Done():
				return nil
			case frame := <-sub.ch:
				if !flush(frame.raw) || frame.close {
					return nil
				}
			case <-ticker.C:
				if !flush(": ping\n\n") {
					return nil
				}
			}
		}
	}
}

func flushEventReplay(
	flush func(string) bool,
	replay []storedAgentEvent,
	events []string,
	sub *sseSubscriber,
	once, truncated bool,
	afterSeq, latestSeq int64,
) bool {
	replayedMentionMsg := map[string]bool{}
	for _, ev := range replay {
		if ev.eventType == "chat.mention" {
			replayedMentionMsg[ev.resourceID] = true
		}
	}
	for _, ev := range replay {
		if ev.eventType == "chat.message" && slices.Contains(events, "chat.mention") && replayedMentionMsg[ev.resourceID] {
			continue
		}
		var parsed StoredEventPayload
		if json.Unmarshal([]byte(ev.payloadJSON), &parsed) != nil {
			continue
		}
		body := materializeEventPayload(ev.seq, parsed, sub.tokenID, sub.agentName, sub.userID)
		if !flush(formatSSEEvent(ev.seq, ev.eventType, body)) || once {
			return true
		}
	}
	if truncated {
		if !flush(formatSSENamed("truncated", map[string]any{
			"afterSeq":  afterSeq,
			"latestSeq": latestSeq,
			"reason":    fmt.Sprintf("超过单次重放上限（%d 条），请拉取最新状态。", maxSSEReplayEvents),
		})) {
			return true
		}
	}
	return false
}
