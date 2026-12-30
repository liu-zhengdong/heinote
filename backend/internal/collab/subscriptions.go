package collab

import (
	"encoding/json"
	"errors"

	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/ot"
)

type frame = map[string]any

func (h *CollabHub) who(c *client) (Actor, bool) {
	if !h.clients[c] {
		return Actor{}, false
	}
	a, ok := h.resolve(&c.creds)
	if !ok {
		h.disconnect(c, true)
	}
	return a, ok
}

func (h *CollabHub) handleMessage(c *client, data []byte, limited bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if limited {
		h.send(c, frame{"type": "error", "error": "消息过于频繁，请稍后再试。"})
		return
	}
	var input frame
	if json.Unmarshal(data, &input) != nil {
		h.send(c, frame{"type": "error", "error": "消息格式无效。"})
		return
	}
	a, ok := h.who(c)
	if !ok {
		return
	}
	if err := h.subscribe(c, a, input); err != nil {
		message := "订阅失败。"
		var apiErr *httpx.APIError
		if errors.As(err, &apiErr) {
			message = apiErr.Message
		}
		h.send(c, frame{"type": "error", "error": message})
	}
}

func (h *CollabHub) subscribe(c *client, a Actor, m frame) error {
	name, _ := m["scope"].(string)
	id, _ := m["pageId"].(string)
	key := documentKey{name, id}
	bad := httpx.Fail(400, "订阅消息格式无效。")
	switch m["type"] {
	case "subscribe_auth_requests":
		if len(m) != 1 {
			return bad
		}
		if !c.creds.browser() {
			return httpx.Fail(403, "只有账号会话可以订阅授权事件。")
		}
		c.authRequests = true
		h.send(c, frame{"type": "auth_requests_subscribed"})
	case "subscribe", "unsubscribe":
		if len(m) != 3 || !validID(name, 256) || !validID(id, 256) {
			return bad
		}
		if m["type"] == "unsubscribe" {
			delete(c.pages, key)
			return nil
		}
		if _, ok := c.pages[key]; !ok && len(c.pages) >= maxSubscriptions {
			return httpx.Fail(400, "单连接最多同时订阅 100 个页面。")
		}
		return h.document(c, a, key)
	case "subscribe_space", "unsubscribe_space":
		if len(m) != 2 || !validID(name, 256) {
			return bad
		}
		if m["type"] == "unsubscribe_space" {
			delete(c.spaces, name)
			return nil
		}
		if !c.spaces[name] && len(c.spaces) >= maxSubscriptions {
			return httpx.Fail(400, "单连接最多同时订阅 100 个空间。")
		}
		if _, err := authorize(h.store.db, a, name, false); err != nil {
			return err
		}
		c.spaces[name] = true
		if name != "personal" {
			h.send(c, h.presenceFrame(name))
		}
	case "presence":
		space, _ := m["spaceId"].(string)
		raw, present := m["state"]
		state, object := raw.(ot.Record)
		clientID := c.id
		count := 3
		if v, exists := m["clientId"]; exists {
			clientID, _ = v.(string)
			count++
		}
		if !validID(space, 256) || space == "personal" || !present || (raw != nil && !object) || !validID(clientID, 100) || len(m) != count {
			return bad
		}
		if _, err := authorize(h.store.db, a, space, false); err != nil {
			return err
		}
		return h.setPresence(presenceKey{space, a.UserID, clientID}, state, c.id)
	default:
		return bad
	}
	return nil
}

func (h *CollabHub) document(c *client, a Actor, k documentKey) error {
	snap, err := h.store.Snapshot(a, k.scope, k.pageID)
	if err != nil {
		return err
	}
	c.pages[k] = subscription{snap.CanEdit, snap.Epoch, snap.Seq}
	h.send(c, frame{"type": "document", "snapshot": snap})
	return nil
}

func (h *CollabHub) revoke(c *client, k documentKey) {
	delete(c.pages, k)
	h.send(c, frame{"type": "revoked", "scope": k.scope, "pageId": k.pageID})
}

// A role downgrade refreshes the snapshot. Losing page access revokes that
// subscription. Expiring the credential closes the entire connection.
func (h *CollabHub) refresh(c *client) bool {
	a, ok := h.who(c)
	if !ok {
		return false
	}
	for k, sub := range c.pages {
		edit, err := h.store.Permission(a, k.scope, k.pageID)
		if err != nil || (edit != sub.canEdit && h.document(c, a, k) != nil) {
			h.revoke(c, k)
		}
	}
	for name := range c.spaces {
		if _, err := authorize(h.store.db, a, name, false); err != nil {
			delete(c.spaces, name)
		}
	}
	return h.clients[c]
}

func (c *client) watches(scope string) bool {
	for name := range c.spaces {
		if canonical(c.creds.userID, name) == scope {
			return true
		}
	}
	for k := range c.pages {
		if canonical(c.creds.userID, k.scope) == scope {
			return true
		}
	}
	return false
}

func (c *client) matches(f PermissionChangeFilter) bool {
	return (f.SessionHash == "" || f.SessionHash == c.creds.sessionHash) &&
		(f.TokenID == "" || f.TokenID == c.creds.tokenID) &&
		(f.UserID == "" || f.UserID == c.creds.userID) &&
		(f.Scope == "" || f.Scope == c.creds.mountSpace || c.watches(f.Scope))
}
