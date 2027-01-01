package collab

import (
	"database/sql"
	"encoding/json"
	"net/http"
	"strings"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
)

type HubConfig struct {
	Version, BuildID, PublicURL string
	Secure, TrustProxy          bool
	DesktopMode                 bool
	ShareOrigin                 func(*http.Request) httpx.ShareOriginResolution
	// The mount service owns the single-use, expiring WS ticket table. Never
	// accept a grant ID, bearer credential or HTTP media ticket in its place.
	ConsumeMountTicket func(ticket string) (grantID, peerOrigin string, ok bool)
}

// Retain only the session hash or mount grant, never the browser cookie.
// Re-resolving must not turn a revoked embed into a normal browser session.
type credentials struct {
	userID, sessionHash, tokenID    string
	embed                           bool
	grantID, mountSpace, peerOrigin string
}

func (c credentials) browser() bool { return !c.embed && c.grantID == "" }

func (h *CollabHub) authenticate(r *http.Request) (credentials, bool) {
	var c credentials
	origins := r.Header.Values("Origin")
	if len(origins) > 1 {
		return c, false
	}
	origin := r.Header.Get("Origin")
	if ticket := strings.TrimSpace(r.URL.Query().Get("mount_ticket")); ticket != "" {
		if h.cfg.ConsumeMountTicket == nil {
			return c, false
		}
		grant, peer, ok := h.cfg.ConsumeMountTicket(ticket)
		if !ok || grant == "" || peer == "" || (origin != "" && origin != peer) {
			return c, false
		}
		c.grantID, c.peerOrigin = grant, peer
		_, ok = h.resolve(&c)
		return c, ok
	}
	if r.Header.Get("Authorization") != "" {
		return c, false
	}
	if !httpx.IsAllowedRequestOrigin(r, httpx.RequestSecurityPolicy{
		PublicURL:   h.cfg.PublicURL,
		Secure:      h.cfg.Secure,
		TrustProxy:  h.cfg.TrustProxy,
		DesktopMode: h.cfg.DesktopMode,
	}) {
		return c, false
	}
	for _, name := range []string{"notes_embed", "notes_session"} {
		cookie, err := r.Cookie(name)
		if err != nil || cookie.Value == "" {
			continue
		}
		c = credentials{sessionHash: httpx.SHA256Hex(cookie.Value), embed: name == "notes_embed"}
		if _, ok := h.resolve(&c); ok {
			return c, true
		}
	}
	return credentials{}, false
}

// Resolve the same identity on every recheck. Token scope changes, member
// removal, account disablement and grant revocation are effective immediately.
func (h *CollabHub) resolve(c *credentials) (Actor, bool) {
	var a Actor
	var err error
	db := h.store.db
	now := time.Now().UnixMilli()
	switch {
	case c.grantID != "":
		var role, scope string
		err = db.QueryRow(`SELECT g.user_id,g.space_id,m.role FROM mount_grants g
   JOIN users u ON u.id=g.user_id AND u.disabled=0
   JOIN members m ON m.space_id=g.space_id AND m.user_id=g.user_id
   WHERE g.id=? AND g.peer_origin=? AND g.revoked_at IS NULL`, c.grantID, c.peerOrigin).Scan(&a.UserID, &scope, &role)
		if err != nil || scope == "" || (c.mountSpace != "" && scope != c.mountSpace) {
			return Actor{}, false
		}
		c.mountSpace = scope
		a.TokenAllowedScopes = []string{scope}
		if role == "viewer" {
			a.TokenAccess = "read"
		}
	case c.embed:
		var allowed sql.NullString
		var token string
		err = db.QueryRow(`SELECT s.user_id,t.id,t.access,t.allowed_scopes FROM sessions s
   JOIN users u ON u.id=s.user_id AND u.disabled=0
   JOIN tokens t ON t.id=s.token_id AND t.user_id=s.user_id AND t.embed=1
   WHERE s.hash=? AND s.expires>?`, c.sessionHash, now).Scan(&a.UserID, &token, &a.TokenAccess, &allowed)
		if err != nil || token == "" || (c.tokenID != "" && c.tokenID != token) {
			return Actor{}, false
		}
		if allowed.Valid && json.Unmarshal([]byte(allowed.String), &a.TokenAllowedScopes) != nil {
			return Actor{}, false
		}
		c.tokenID = token
	default:
		err = db.QueryRow(`SELECT s.user_id FROM sessions s JOIN users u ON u.id=s.user_id
   WHERE s.hash=? AND s.expires>? AND s.token_id IS NULL AND u.disabled=0`, c.sessionHash, now).Scan(&a.UserID)
	}
	if err != nil || a.UserID == "" || (c.userID != "" && a.UserID != c.userID) {
		return Actor{}, false
	}
	c.userID = a.UserID
	return a, true
}
