package chatnet

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"sync"

	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

const (
	maxSSEPerToken     = 8
	maxSSEGlobal       = 200
	maxSSEReplayEvents = 200
	sseSendQueueCap    = 64
)

type sseFrame struct {
	raw   string
	close bool
}

type sseSubscriber struct {
	id            string
	tokenID       string
	userID        string
	agentName     string
	allowedScopes []string
	sharedTrigger bool
	events        map[string]bool
	filter        EventStreamFilter
	once          bool
	ch            chan sseFrame
	done          chan struct{}
	closeOnce     sync.Once
}

func (sub *sseSubscriber) finish() {
	sub.closeOnce.Do(func() {
		close(sub.done)
	})
}

func (sub *sseSubscriber) enqueue(raw string, closeAfter bool) bool {
	select {
	case <-sub.done:
		return false
	default:
	}
	select {
	case sub.ch <- sseFrame{raw: raw, close: closeAfter}:
		return true
	default:
		// Slow consumer: drop and close stream cleanly.
		sub.finish()
		return false
	}
}

type storedAgentEvent struct {
	seq           int64
	eventType     string
	scope         string
	actorUserID   string
	actorTokenID  string
	targetTokenID string
	resourceID    string
	payloadJSON   string
}

type streamHub struct {
	store *store.Store
	mu    sync.Mutex
	subs  map[string]*sseSubscriber
}

func newStreamHub(st *store.Store) *streamHub {
	return &streamHub{
		store: st,
		subs:  make(map[string]*sseSubscriber),
	}
}

func (h *streamHub) subscribe(sub *sseSubscriber) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	if len(h.subs) >= maxSSEGlobal {
		return httpx.Fail(429, fmt.Sprintf("全站事件流连接数已达上限（%d），请稍后重试。", maxSSEGlobal), "too_many_streams")
	}
	perToken := 0
	for _, s := range h.subs {
		if s.tokenID == sub.tokenID {
			perToken++
		}
	}
	if perToken >= maxSSEPerToken {
		return httpx.Fail(429, fmt.Sprintf("此令牌的并发事件流已达上限（%d），请关闭旧连接后再试。", maxSSEPerToken), "too_many_streams")
	}
	h.subs[sub.id] = sub
	return nil
}

func (h *streamHub) unsubscribe(id string) {
	h.mu.Lock()
	sub, ok := h.subs[id]
	if ok {
		delete(h.subs, id)
	}
	h.mu.Unlock()
	if sub != nil {
		sub.finish()
	}
}

func (h *streamHub) hasToken(tokenID string) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	for _, s := range h.subs {
		if s.tokenID == tokenID {
			return true
		}
	}
	return false
}

func (h *streamHub) disconnectToken(tokenID string) {
	h.mu.Lock()
	var victims []*sseSubscriber
	for id, sub := range h.subs {
		if sub.tokenID == tokenID {
			victims = append(victims, sub)
			delete(h.subs, id)
		}
	}
	h.mu.Unlock()
	for _, sub := range victims {
		sub.finish()
	}
}

func (h *streamHub) closeAll() {
	h.mu.Lock()
	victims := make([]*sseSubscriber, 0, len(h.subs))
	for id, sub := range h.subs {
		victims = append(victims, sub)
		delete(h.subs, id)
	}
	h.mu.Unlock()
	for _, sub := range victims {
		sub.finish()
	}
}

func (h *streamHub) latestSeqQ(q store.Querier) int64 {
	var seq int64
	_ = q.QueryRow("SELECT COALESCE(MAX(seq), 0) FROM agent_events").Scan(&seq)
	return seq
}

func (h *streamHub) loadReplayEventsQ(q store.Querier, afterSeq int64, sub *sseSubscriber) (events []storedAgentEvent, truncated bool) {
	rows, err := q.Query(`
		SELECT seq, event_type, scope, actor_user_id, actor_token_id, target_token_id, resource_id, payload_json
		FROM agent_events
		WHERE seq > ?
		ORDER BY seq ASC
		LIMIT ?`, afterSeq, maxSSEReplayEvents*4+1)
	if err != nil {
		return nil, false
	}
	var scanned []storedAgentEvent
	for rows.Next() {
		var ev storedAgentEvent
		var actorTok, targetTok sql.NullString
		if rows.Scan(&ev.seq, &ev.eventType, &ev.scope, &ev.actorUserID, &actorTok, &targetTok, &ev.resourceID, &ev.payloadJSON) != nil {
			continue
		}
		ev.actorTokenID = actorTok.String
		ev.targetTokenID = targetTok.String
		scanned = append(scanned, ev)
	}
	rows.Close()

	for _, ev := range scanned {
		if !h.matchesSubscriberQ(q, sub, ev, nil) {
			continue
		}
		if len(events) >= maxSSEReplayEvents {
			truncated = true
			break
		}
		events = append(events, ev)
	}
	return events, truncated
}

func (h *streamHub) matchesSubscriberQ(q store.Querier, sub *sseSubscriber, ev storedAgentEvent, mentionedTokens map[string]bool) bool {
	if !sub.events[ev.eventType] {
		return false
	}
	if ev.actorTokenID != "" && ev.actorTokenID == sub.tokenID {
		return false
	}
	if ev.targetTokenID != "" && ev.targetTokenID != sub.tokenID {
		return false
	}
	if ev.eventType == "chat.message" && sub.events["chat.mention"] && mentionedTokens != nil && mentionedTokens[sub.tokenID] {
		return false
	}
	if ev.actorUserID != sub.userID && !sub.sharedTrigger {
		return false
	}
	if !hasScopeReadPermissionQ(q, sub.userID, ev.scope, sub.allowedScopes) {
		return false
	}
	var parsed StoredEventPayload
	if json.Unmarshal([]byte(ev.payloadJSON), &parsed) != nil {
		return false
	}
	return matchesEventFilter(ev.eventType, ev.scope, sub.userID, parsed.Data, sub.filter)
}

func formatSSEEvent(seq int64, eventType, jsonData string) string {
	return fmt.Sprintf("id: %d\nevent: %s\ndata: %s\n\n", seq, eventType, jsonData)
}

func formatSSENamed(eventType string, payload any) string {
	b, _ := json.Marshal(payload)
	return fmt.Sprintf("event: %s\ndata: %s\n\n", eventType, string(b))
}

func (h *streamHub) dispatchStoredEvent(ev storedAgentEvent, mentionedTokens map[string]bool) {
	h.mu.Lock()
	if len(h.subs) == 0 {
		h.mu.Unlock()
		return
	}
	snapshot := make([]*sseSubscriber, 0, len(h.subs))
	for _, sub := range h.subs {
		snapshot = append(snapshot, sub)
	}
	h.mu.Unlock()

	var parsed StoredEventPayload
	if json.Unmarshal([]byte(ev.payloadJSON), &parsed) != nil {
		return
	}

	var matched []*sseSubscriber
	_ = h.store.WithLock(func() error {
		for _, sub := range snapshot {
			if h.matchesSubscriberQ(h.store.DB, sub, ev, mentionedTokens) {
				matched = append(matched, sub)
			}
		}
		return nil
	})
	if len(matched) == 0 {
		return
	}

	// Deduplicate replay edge case: if a subscriber matches both chat.mention and chat.message
	// in the same dispatch cycle, mentionedTokens skips the chat.message frame.
	for _, sub := range matched {
		body := materializeEventPayload(ev.seq, parsed, sub.tokenID, sub.agentName, sub.userID)
		frame := formatSSEEvent(ev.seq, ev.eventType, body)
		sub.enqueue(frame, sub.once)
		if sub.once {
			h.unsubscribe(sub.id)
		}
	}
}

func writeSSEHeaders(w http.ResponseWriter) {
	w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache, no-transform")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)
}
