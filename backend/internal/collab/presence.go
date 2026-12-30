package collab

import (
	"bytes"
	"encoding/json"
	"slices"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/ot"
)

const (
	presenceTTL     = 45 * time.Second
	presenceLimit   = 5000
	presencePerUser = 10
)

type presenceKey struct{ space, user, client string }
type presenceEntry struct {
	socketID string
	time     time.Time
	state    json.RawMessage
}

// HTTP presence and WS presence use the same bounded table. HTTP handlers
// resolve the user and space before calling these methods.
func (h *CollabHub) SetPresence(space, user, clientID string, state ot.Record) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	if !h.member(space, user) {
		return httpx.Fail(403, "没有此空间的访问权限。", "forbidden")
	}
	return h.setPresence(presenceKey{space, user, clientID}, state, "")
}

func (h *CollabHub) ListPresence(space string) []map[string]any {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.listPresence(space)
}

func (h *CollabHub) setPresence(k presenceKey, state ot.Record, socketID string) error {
	if state == nil {
		if _, ok := h.presence[k]; ok {
			delete(h.presence, k)
			h.broadcastPresence(k.space)
		}
		return nil
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if enc.Encode(state) != nil || ot.UTF16Len(buf.String())-1 > 4096 {
		return httpx.Fail(400, "在线状态数据过大。")
	}
	now := time.Now()
	if _, exists := h.presence[k]; !exists {
		var oldest, oldestUser presenceKey
		count := 0
		for key, v := range h.presence {
			if now.Sub(v.time) > presenceTTL {
				delete(h.presence, key)
				continue
			}
			if oldest.space == "" || v.time.Before(h.presence[oldest].time) {
				oldest = key
			}
			if key.space == k.space && key.user == k.user {
				count++
				if oldestUser.space == "" || v.time.Before(h.presence[oldestUser].time) {
					oldestUser = key
				}
			}
		}
		if count >= presencePerUser {
			delete(h.presence, oldestUser)
		}
		if len(h.presence) >= presenceLimit {
			delete(h.presence, oldest)
		}
	}
	h.presence[k] = presenceEntry{socketID, now, buf.Bytes()}
	h.broadcastPresence(k.space)
	return nil
}

func (h *CollabHub) removePresence(match func(presenceKey, presenceEntry) bool) {
	spaces := map[string]bool{}
	for k, v := range h.presence {
		if match(k, v) {
			delete(h.presence, k)
			spaces[k.space] = true
		}
	}
	for space := range spaces {
		h.broadcastPresence(space)
	}
}

func (h *CollabHub) member(space, user string) bool {
	var exists int
	return h.store.db.QueryRow("SELECT 1 FROM members WHERE space_id=? AND user_id=?", space, user).Scan(&exists) == nil
}

func (h *CollabHub) listPresence(space string) []map[string]any {
	cutoff := time.Now().Add(-presenceTTL)
	latest := map[string]presenceEntry{}
	for k, v := range h.presence {
		if v.time.Before(cutoff) {
			delete(h.presence, k)
			continue
		}
		if k.space != space {
			continue
		}
		if latest[k.user].time.Before(v.time) {
			latest[k.user] = v
		}
	}
	out := make([]map[string]any, 0, len(latest))
	for id, v := range latest {
		if h.member(space, id) {
			out = append(out, frame{"userId": id, "state": slices.Clone(v.state), "online": true})
		} else {
			for key := range h.presence {
				if key.user == id && key.space == space {
					delete(h.presence, key)
				}
			}
		}
	}
	return out
}

func (h *CollabHub) presenceFrame(space string) frame {
	return frame{"type": "presence", "spaceId": space, "list": h.listPresence(space)}
}

func (h *CollabHub) broadcastPresence(space string) {
	var event frame
	for c := range h.clients {
		if !c.spaces[space] {
			continue
		}
		a, ok := h.who(c)
		if !ok {
			continue
		}
		if _, err := authorize(h.store.db, a, space, false); err != nil {
			delete(c.spaces, space)
			continue
		}
		if event == nil {
			event = h.presenceFrame(space)
		}
		h.send(c, event)
	}
}
