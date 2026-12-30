package collab

import (
	"slices"
	"strings"
)

func (h *CollabHub) Revalidate(f PermissionChangeFilter) {
	h.mu.Lock()
	defer h.mu.Unlock()
	target := f.Scope
	if strings.HasPrefix(target, "user:") {
		target = ""
	}
	if target != "" && f.UserID != "" {
		h.removePresence(func(k presenceKey, _ presenceEntry) bool { return k.space == target && k.user == f.UserID })
	}
	for c := range h.clients {
		if c.matches(f) && !h.refresh(c) {
			continue
		}
		if f.SessionHash != "" || f.TokenID != "" || target == "" && f.UserID == "" {
			continue
		}
		if c.creds.grantID != "" && c.creds.mountSpace != target {
			continue
		}
		own := f.UserID == c.creds.userID
		if !own && (target == "" || (!c.watches(target) && !h.member(target, c.creds.userID))) {
			continue
		}
		a, ok := h.who(c)
		if !ok || target != "" && !a.allows(target) {
			continue
		}
		event := frame{"type": "spaces_changed"}
		if target != "" {
			event["spaceId"] = target
		}
		h.send(c, event)
	}
}

func (h *CollabHub) broadcast(n CommitNotification) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for c := range h.clients {
		if !slices.ContainsFunc(n.Scopes, c.watches) || !h.refresh(c) {
			continue
		}
		docs := []DocumentEvent{}
		uncovered := map[string]bool{}
		for _, e := range n.Events {
			name := e.Scope
			if name == "user:"+c.creds.userID {
				name = "personal"
			}
			k := documentKey{name, e.PageID}
			sub, ok := c.pages[k]
			if !ok || e.Type != "op" {
				uncovered[e.Scope] = true
			}
			if !ok {
				continue
			}
			if e.Type == "removed" {
				h.revoke(c, k)
				continue
			}
			// A subscription or role refresh may have read this commit before
			// publication. Its snapshot already includes these operations.
			if e.Epoch == sub.epoch && e.Seq <= sub.seq {
				continue
			}
			sub.epoch, sub.seq = e.Epoch, e.Seq
			c.pages[k] = sub
			e.Scope = name
			docs = append(docs, e)
		}
		var watched, deltas []string
		for name := range c.spaces {
			scope := canonical(c.creds.userID, name)
			if !slices.Contains(n.Scopes, scope) {
				continue
			}
			watched = append(watched, name)
			if uncovered[scope] || slices.Contains(n.RawScopes, scope) {
				deltas = append(deltas, name)
			}
		}
		if len(docs) > 0 {
			msg := frame{"type": "commit", "documents": docs}
			if n.RequestID != "" {
				msg["requestId"] = n.RequestID
			}
			if len(watched) > 0 {
				msg["scopes"] = watched
			}
			h.send(c, msg)
		}
		if len(deltas) > 0 {
			h.send(c, frame{"type": "space_delta", "scopes": deltas})
		}
	}
}

// Account and desktop notifications select browser sessions. Auth requests
// additionally require explicit subscription.
func (h *CollabHub) sendUser(id string, event any, eligible func(*client) bool) int {
	h.mu.Lock()
	defer h.mu.Unlock()
	sent := 0
	for c := range h.clients {
		if c.creds.userID != id || !eligible(c) {
			continue
		}
		if _, ok := h.who(c); ok && h.send(c, event) {
			sent++
		}
	}
	return sent
}

func (h *CollabHub) NotifyAuthRequests(userID string, pending any) {
	h.sendUser(userID, frame{"type": "auth_requests", "pending": pending}, func(c *client) bool { return c.authRequests })
}

func (h *CollabHub) NotifyUser(userID string, event any) {
	h.sendUser(userID, event, func(c *client) bool { return c.creds.browser() })
}

func (h *CollabHub) NotifyDesktopNavigate(userID, path string) int {
	return h.sendUser(userID, frame{"type": "desktop_navigate", "path": path}, func(c *client) bool { return c.local && c.creds.browser() })
}

func (h *CollabHub) NotifyJoinRequests(userID string, pending any, event ...any) {
	m := frame{"type": "join_requests", "pending": pending}
	if len(event) > 0 && event[0] != nil {
		m["event"] = event[0]
	}
	h.NotifyUser(userID, m)
}

func (h *CollabHub) NotifyJoinResolved(userID string, detail any) {
	h.NotifyUser(userID, frame{"type": "join_request_resolved", "detail": detail})
}

func (h *CollabHub) NotifyImportUpdate(scope, userID string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	name := scope
	if strings.HasPrefix(scope, "user:") {
		name = "personal"
	}
	for c := range h.clients {
		own := c.creds.userID == userID
		if !own && (name == "personal" || !c.spaces[name]) {
			continue
		}
		a, ok := h.who(c)
		if !ok || !a.allows(name) {
			continue
		}
		if !own {
			p, err := authorize(h.store.db, a, name, false)
			if err != nil || p.role == "viewer" {
				continue
			}
		}
		h.send(c, frame{"type": "import_update", "scope": name})
	}
}

func (h *CollabHub) NotifyChat(scope string, event any, ownerUserID ...string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	owner, personal := strings.CutPrefix(scope, "user:")
	if !personal && len(ownerUserID) > 0 {
		owner = ownerUserID[0]
	}
	for c := range h.clients {
		if personal && c.creds.userID != owner {
			continue
		}
		a, ok := h.who(c)
		if !ok {
			continue
		}
		if personal {
			if a.allows("personal") {
				h.send(c, event)
			}
			continue
		}
		if !a.allows(scope) {
			continue
		}
		if owner == a.UserID || h.member(scope, a.UserID) {
			h.send(c, event)
		}
	}
}
