package chatnet

import (
	"database/sql"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/collab"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

const (
	// EmbedCookie is the partitioned cross-site cookie backing iframe embed sessions.
	EmbedCookie     = "notes_embed"
	embedTicketTTL  = 60 * time.Second
	embedSessionTTL = 30 * 24 * time.Hour
	maxEmbedTickets = 1000
)

var (
	reEmbedCookie       = regexp.MustCompile(`(?:^|;\s*)notes_embed=([^;]+)`)
	reTokenAvatarPath   = regexp.MustCompile(`^/api/tokens/[^/]+/avatar/`)
	reSpacePresencePath = regexp.MustCompile(`^/api/spaces/[^/]+/presence$`)
)

// EmbedSession mirrors server/embed.ts EmbedSession.
type EmbedSession struct {
	User        store.User
	TokenID     string
	TokenAccess string
	DisplayName string
	Avatar      string
	EmbedOrigin string
	Key         string
}

type embedTicket struct {
	tokenID   string
	userID    string
	origin    string
	expiresMs int64
}

// EmbedManager implements UC-58 workbench iframe embed sessions.
type EmbedManager struct {
	store   *store.Store
	now     func() time.Time
	mu      sync.Mutex
	tickets map[string]embedTicket
}

// NewEmbedManager constructs an EmbedManager.
func NewEmbedManager(st *store.Store, nowFn func() time.Time) *EmbedManager {
	if nowFn == nil {
		nowFn = time.Now
	}
	return &EmbedManager{
		store:   st,
		now:     nowFn,
		tickets: make(map[string]embedTicket),
	}
}

// NormalizeOrigin validates scheme://host[:port] with no credentials.
func NormalizeOrigin(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	u, err := url.Parse(s)
	if err != nil {
		return ""
	}
	if (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || u.User != nil {
		return ""
	}
	return strings.ToLower(u.Scheme) + "://" + strings.ToLower(u.Host)
}

func setEmbedCookie(w http.ResponseWriter, value string, maxAgeSec int) {
	w.Header().Add("Set-Cookie", fmt.Sprintf(
		"%s=%s; Path=/; HttpOnly; Secure; SameSite=None; Partitioned; Max-Age=%d",
		EmbedCookie, value, maxAgeSec,
	))
}

// ClearEmbedCookie clears the notes_embed cookie.
func ClearEmbedCookie(w http.ResponseWriter) {
	setEmbedCookie(w, "", 0)
}

// CookieHash extracts and hashes the raw notes_embed cookie from a Cookie header.
func (m *EmbedManager) CookieHash(cookieHeader string) string {
	if match := reEmbedCookie.FindStringSubmatch(cookieHeader); len(match) == 2 && match[1] != "" {
		return httpx.SHA256Hex(match[1])
	}
	return ""
}

// ResolveByHash performs an uncached DB lookup by hashed embed session cookie.
func (m *EmbedManager) ResolveByHash(key string) *EmbedSession {
	if key == "" {
		return nil
	}
	var out *EmbedSession
	_ = m.store.WithLock(func() error {
		var (
			uid, handle, displayName, siteRole string
			createdAt                          sql.NullString
			expires                            int64
			embedOrigin, tokenID, tokenAccess  string
			tokenDisplay, tokenAvatar          sql.NullString
			tokenEmbed                         int
		)
		err := m.store.DB.QueryRow(`
			SELECT u.id, u.handle, u.display_name, u.site_role, u.created_at,
			       s.expires, s.embed_origin,
			       t.id, t.access, t.display_name, t.avatar, t.embed
			FROM sessions s
			JOIN tokens t ON t.id = s.token_id
			JOIN users u ON u.id = s.user_id
			WHERE s.hash = ? AND s.token_id IS NOT NULL AND COALESCE(u.disabled, 0) = 0`,
			key,
		).Scan(
			&uid, &handle, &displayName, &siteRole, &createdAt,
			&expires, &embedOrigin,
			&tokenID, &tokenAccess, &tokenDisplay, &tokenAvatar, &tokenEmbed,
		)
		if err != nil {
			return nil
		}
		if expires <= m.now().UnixMilli() || tokenEmbed != 1 {
			return nil
		}
		var createdPtr *string
		if createdAt.Valid {
			c := createdAt.String
			createdPtr = &c
		}
		avatarVal := ""
		if tokenAvatar.Valid && tokenAvatar.String != "" {
			if u := tokenAvatarURL(tokenID, tokenAvatar.String); u != "" {
				avatarVal = u
			} else {
				avatarVal = tokenAvatar.String
			}
		}
		out = &EmbedSession{
			User: store.User{
				ID:          uid,
				Handle:      handle,
				DisplayName: displayName,
				SiteRole:    siteRole,
				CreatedAt:   createdPtr,
			},
			TokenID:     tokenID,
			TokenAccess: tokenAccess,
			DisplayName: tokenDisplay.String,
			Avatar:      avatarVal,
			EmbedOrigin: embedOrigin,
			Key:         key,
		}
		return nil
	})
	return out
}

// Resolve returns the valid EmbedSession backing r, if any.
func (m *EmbedManager) Resolve(r *http.Request) *EmbedSession {
	key := m.CookieHash(r.Header.Get("Cookie"))
	if key == "" {
		return nil
	}
	return m.ResolveByHash(key)
}

// FrameOrigin returns the parent origin this request's embed session is pinned to.
func (m *EmbedManager) FrameOrigin(r *http.Request) string {
	if sess := m.Resolve(r); sess != nil {
		return sess.EmbedOrigin
	}
	return ""
}

// Denied reports whether an embed session is prohibited from calling path+method.
// Accepts either full `/api/...` paths or mount-relative paths (auto-prefixed with `/api`).
func (m *EmbedManager) Denied(path, method string) bool {
	if !strings.HasPrefix(path, "/api/") && path != "/api" {
		if strings.HasPrefix(path, "/") {
			path = "/api" + path
		} else {
			path = "/api/" + path
		}
	}
	if path == "/api/v1/embed/session" {
		return false
	}
	if strings.HasPrefix(path, "/api/v1/") {
		return true
	}
	if method == http.MethodGet || method == http.MethodHead || method == http.MethodOptions {
		if path == "/api/tokens" || strings.HasPrefix(path, "/api/tokens/") {
			return !reTokenAvatarPath.MatchString(path)
		}
		return strings.HasPrefix(path, "/api/admin") ||
			strings.HasPrefix(path, "/api/auth/") ||
			strings.HasPrefix(path, "/api/account") ||
			strings.HasPrefix(path, "/api/knowledge-bases")
	}
	return !(path == "/api/auth/logout" ||
		path == "/api/records/batch" ||
		strings.HasPrefix(path, "/api/records/") ||
		strings.HasPrefix(path, "/api/files/") ||
		reSpacePresencePath.MatchString(path))
}

// ActorFor resolves an embed session actor and enforces the token-identity boundary.
func (m *EmbedManager) ActorFor(r *http.Request) (*store.Actor, error) {
	sess := m.Resolve(r)
	if sess == nil {
		return nil, nil
	}
	if m.Denied(r.URL.Path, r.Method) {
		return nil, httpx.Fail(403, "嵌入会话不可访问账号管理。", "forbidden")
	}
	_ = m.store.WithLock(func() error {
		_, _ = m.store.DB.Exec("UPDATE tokens SET last_used_at=? WHERE id=?", m.now().UTC().Format("2006-01-02T15:04:05.000Z"), sess.TokenID)
		return nil
	})
	return &store.Actor{
		User:        sess.User,
		TokenID:     sess.TokenID,
		TokenAccess: sess.TokenAccess,
		DisplayName: sess.DisplayName,
		Avatar:      sess.Avatar,
	}, nil
}

func (m *EmbedManager) handleMintTicket(actorFn func(*http.Request) (store.Actor, error)) func(http.ResponseWriter, *http.Request) error {
	return func(w http.ResponseWriter, r *http.Request) error {
		who, err := actorFn(r)
		if err != nil {
			return err
		}
		if who.TokenID == "" {
			return httpx.Fail(403, "需要 Agent 令牌。", "forbidden")
		}
		var embedFlag int
		err = m.store.WithLock(func() error {
			return m.store.DB.QueryRow("SELECT embed FROM tokens WHERE id=?", who.TokenID).Scan(&embedFlag)
		})
		if err != nil || embedFlag != 1 {
			return httpx.Fail(403, "此令牌未开启嵌入。", "forbidden")
		}

		headerOrigin := NormalizeOrigin(r.Header.Get("Origin"))
		var bodyOrigin string
		var body struct {
			Origin *string `json:"origin"`
		}
		if _, err := decodeOptionalStrictJSON(r, 16<<10, &body); err != nil {
			return err
		}
		if body.Origin != nil {
			bodyOrigin = NormalizeOrigin(*body.Origin)
			if bodyOrigin == "" {
				return badReq("origin 必须是合法的 http(s) 源。")
			}
		}
		if headerOrigin != "" && bodyOrigin != "" && headerOrigin != bodyOrigin {
			return badReq("origin 与请求来源不一致。")
		}
		origin := headerOrigin
		if origin == "" {
			origin = bodyOrigin
		}
		if origin == "" {
			return badReq("无法确定父页面来源：请携带 Origin 头或 origin 参数。")
		}

		nowMs := m.now().UnixMilli()
		expiresMs := nowMs + embedTicketTTL.Milliseconds()
		m.mu.Lock()
		for k, t := range m.tickets {
			if t.expiresMs <= nowMs {
				delete(m.tickets, k)
			}
		}
		if len(m.tickets) >= maxEmbedTickets {
			m.mu.Unlock()
			return httpx.Fail(429, "票据请求过多，请稍后重试。", "rate_limited")
		}
		ticket := httpx.RandomSecret()
		m.tickets[httpx.SHA256Hex(ticket)] = embedTicket{
			tokenID:   who.TokenID,
			userID:    who.User.ID,
			origin:    origin,
			expiresMs: expiresMs,
		}
		m.mu.Unlock()

		httpx.WriteJSON(w, http.StatusCreated, map[string]any{
			"ticket":    ticket,
			"expiresAt": httpx.FormatMillisISO(expiresMs),
		})
		return nil
	}
}

func (m *EmbedManager) handleRedeemSession(w http.ResponseWriter, r *http.Request) error {
	rawT := r.URL.Query().Get("t")
	key := httpx.SHA256Hex(rawT)
	m.mu.Lock()
	ticket, ok := m.tickets[key]
	if ok {
		delete(m.tickets, key)
	}
	m.mu.Unlock()

	nowMs := m.now().UnixMilli()
	if !ok || ticket.expiresMs <= nowMs {
		return httpx.Fail(401, "嵌入票据无效或已过期。", "unauthorized")
	}
	if r.Header.Get("Sec-Fetch-Dest") != "iframe" {
		return httpx.Fail(403, "嵌入会话只能在 iframe 中建立。", "forbidden")
	}
	navOrigin := NormalizeOrigin(r.Header.Get("Referer"))
	if navOrigin == "" {
		navOrigin = NormalizeOrigin(r.Header.Get("Origin"))
	}
	if navOrigin == "" || navOrigin != ticket.origin {
		return httpx.Fail(403, "嵌入来源与授权来源不一致。", "forbidden")
	}

	var embedFlag int
	err := m.store.WithLock(func() error {
		return m.store.DB.QueryRow("SELECT embed FROM tokens WHERE id=?", ticket.tokenID).Scan(&embedFlag)
	})
	if err != nil || embedFlag != 1 {
		return httpx.Fail(401, "令牌已失效。", "unauthorized")
	}

	sessionSecret := httpx.RandomSecret()
	err = m.store.Collab.Transaction("", func(b *collab.Batch) error {
		if _, err := b.Tx.Exec("DELETE FROM sessions WHERE token_id=? AND embed_origin IS NOT NULL", ticket.tokenID); err != nil {
			return err
		}
		if _, err := b.Tx.Exec(
			"INSERT INTO sessions(hash,user_id,expires,token_id,embed_origin) VALUES(?,?,?,?,?)",
			httpx.SHA256Hex(sessionSecret), ticket.userID, nowMs+embedSessionTTL.Milliseconds(), ticket.tokenID, ticket.origin,
		); err != nil {
			return err
		}
		b.NotifyPermissionChange(collab.PermissionChangeFilter{TokenID: ticket.tokenID})
		return nil
	})
	if err != nil {
		return err
	}

	w.Header().Del("X-Frame-Options")
	w.Header().Set("Content-Security-Policy", "frame-ancestors 'self' "+ticket.origin)
	setEmbedCookie(w, sessionSecret, int(embedSessionTTL/time.Second))
	http.Redirect(w, r, "/", http.StatusFound)
	return nil
}
