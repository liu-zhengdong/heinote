package federation

import (
	"database/sql"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/collab"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

const MountTokenPrefix = "hm_"

type mountState struct {
	mountFlows                          browserFlows
	mountStartLimit, mountCompleteLimit *httpx.BoundedRateLimiter
	ticketMu                            sync.Mutex
	tickets                             map[string]mountTicket
}

func (s *Service) registerMounts(mux *http.ServeMux) {
	s.tickets = make(map[string]mountTicket)
	s.mountStartLimit = httpx.NewBoundedRateLimiter(10*time.Minute, 40)
	s.mountCompleteLimit = httpx.NewBoundedRateLimiter(10*time.Minute, 40)
	// /public/mount/{token} and /public/{token}/files intersect. Let the
	// existing literal file (and chat) routes win over the two-segment form.
	handle(mux, "GET /api/public/{kind}/{token}", s.previewMount)
	handle(mux, "POST /api/mount/start", s.startMount)
	handle(mux, "POST /api/mount/complete", s.completeMount)
	handle(mux, "GET /api/mount/bootstrap", s.bootstrapMount)
	handle(mux, "POST /api/mount/ticket", s.renewMount)
	handle(mux, "POST /api/mount/revoke", s.leaveMount)
	handle(mux, "GET /api/v1/mount-links", s.listLinks)
	handle(mux, "POST /api/v1/mount-links", s.saveLink)
	handle(mux, "DELETE /api/v1/mount-links/{id}", s.deleteLink)
	handle(mux, "DELETE /api/mount-links/grants/{grantId}", s.deleteGrant)
	handle(mux, "GET /api/mount-links/join-requests", s.listMountRequests)
	handle(mux, "POST /api/mount-links/join-requests/{id}/resolve", s.resolveMountRequest)
	handle(mux, "GET /api/remote-mounts", s.listPointers)
	handle(mux, "POST /api/remote-mounts", s.savePointer)
	handle(mux, "PATCH /api/remote-mounts/{id}", s.patchPointer)
	handle(mux, "DELETE /api/remote-mounts/{id}", s.deletePointer)
	handle(mux, "GET /api/v1/remote-mounts", s.listPointers)
	handle(mux, "DELETE /api/v1/remote-mounts/{id}", s.deletePointer)
}

func IsMountTokenHeader(header string) bool {
	return strings.HasPrefix(header, "Bearer "+MountTokenPrefix)
}

var mountMedia = regexp.MustCompile(`^/api/(files/[^/]+|account/avatars/[^/]+/[^/]+|tokens/[^/]+/avatar/[^/]+)/?$`)
var mountUploads = regexp.MustCompile(`^/api/files/uploads(/[^/]+(/(parts/[0-9]+|complete))?)?/?$`)
var mountV1 = regexp.MustCompile(`^/api/v1/((pages|databases)/[^/]+|files)(/.*)?$`)
var mountGet = regexp.MustCompile(`^/api/(records/[^/]+/[^/]+|collaboration/[^/]+/[^/]+(/ops)?|spaces/[^/]+/(roster|presence)|files/[^/]+/list)/?$`)
var mountPost = regexp.MustCompile(`^/api/(records/[^/]+/[^/]+/[^/]+|pages/[^/]+/purge|spaces/[^/]+/(presence|leave))/?$`)
var mountFile = regexp.MustCompile(`^/api/files/[^/]+/?$`)

func isMountMediaPath(path, method string) bool {
	return (method == "GET" || method == "HEAD") && mountMedia.MatchString(path)
}

func IsMountAccessiblePath(path, method string) bool {
	method = strings.ToUpper(method)
	if isMountMediaPath(path, method) || mountUploads.MatchString(path) || mountV1.MatchString(path) {
		return true
	}
	switch method {
	case "GET":
		return path == "/api/mount/bootstrap" || path == "/api/records/locate" || path == "/api/v1/search" || path == "/api/v1/agents" || path == "/api/v1/chat/unread" || mountGet.MatchString(path)
	case "POST":
		return path == "/api/mount/ticket" || path == "/api/mount/revoke" || path == "/api/records/batch" || path == "/api/files/clone" || mountPost.MatchString(path)
	case "PUT":
		return mountFile.MatchString(path)
	}
	return false
}

// Remember revoked peers for CORS only. They still need to read the 401
// response to remove a stale pointer from the originating instance.
func (s *Service) IsAllowedCorsOrigin(origin string) bool {
	if origin == "" {
		return false
	}
	var one int
	return s.Store.DB.QueryRow("SELECT 1 FROM mount_grants WHERE peer_origin=? LIMIT 1", origin).Scan(&one) == nil
}

// MountCORS runs before the normal CSRF check. Preflight responses are
// complete. Only a mount bearer can authorize a cross-site mutation.
func (s *Service) MountCORS(w http.ResponseWriter, r *http.Request) (handled, bearer bool) {
	origin := r.Header.Get("Origin")
	method := r.Method
	if method == "OPTIONS" {
		method = strings.ToUpper(r.Header.Get("Access-Control-Request-Method"))
	}
	bearer = IsMountTokenHeader(r.Header.Get("Authorization"))
	media := isMountMediaPath(r.URL.Path, r.Method) && strings.TrimSpace(r.URL.Query().Get("mount_ticket")) != ""
	if media {
		w.Header().Set("Cross-Origin-Resource-Policy", "cross-origin")
	}
	if (!bearer && !media && r.Method != "OPTIONS") || !IsMountAccessiblePath(r.URL.Path, method) || !s.IsAllowedCorsOrigin(origin) {
		return false, false
	}
	h := w.Header()
	h.Set("Access-Control-Allow-Origin", origin)
	h.Add("Vary", "Origin")
	if r.Method == "OPTIONS" {
		h.Set("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS")
		h.Set("Access-Control-Allow-Headers", "Authorization, Content-Type, X-File-Name, X-HeiNote-Profile")
		h.Set("Access-Control-Max-Age", "600")
		w.WriteHeader(http.StatusNoContent)
		return true, false
	}
	h.Set("Access-Control-Expose-Headers", "ETag, Content-Disposition, X-HeiNote-Version")
	return false, bearer
}

type mountGrant struct {
	id, scope, user, origin, role string
	allowAgent                    bool
}
type mountTicket struct {
	grant, origin, scope, user string
	expires                    int64
	media                      bool
}

func (s *Service) mintMountTickets(g mountGrant) row {
	now := s.Now().UnixMilli()
	ws, media := httpx.RandomSecret(), httpx.RandomSecret()
	t := mountTicket{g.id, g.origin, g.scope, g.user, now + 120000, false}
	s.ticketMu.Lock()
	defer s.ticketMu.Unlock()
	// Bound memory without scanning all outstanding media tickets on every mint.
	if len(s.tickets) > 19998 {
		for k, v := range s.tickets {
			if v.expires <= now {
				delete(s.tickets, k)
			}
		}
		for len(s.tickets) > 19998 {
			var oldest string
			for k, v := range s.tickets {
				if oldest == "" || v.expires < s.tickets[oldest].expires {
					oldest = k
				}
			}
			delete(s.tickets, oldest)
		}
	}
	s.tickets[httpx.SHA256Hex(ws)] = t
	t.media = true
	t.expires = now + 900000
	s.tickets[httpx.SHA256Hex(media)] = t
	return row{"wsTicket": ws, "mediaTicket": media, "expiresAt": httpx.FormatMillisISO(t.expires)}
}

func (s *Service) lookupTicket(raw string, media bool) (mountTicket, bool) {
	key := httpx.SHA256Hex(raw)
	now := s.Now().UnixMilli()
	s.ticketMu.Lock()
	defer s.ticketMu.Unlock()
	t, ok := s.tickets[key]
	if !ok || t.media != media {
		return mountTicket{}, false
	}
	if !media || t.expires <= now {
		delete(s.tickets, key)
	}
	return t, t.expires > now
}

// ConsumeMountTicket is the callback for collab.HubConfig. The hub rechecks
// live membership, user status and grant on connect and on each revocation.
func (s *Service) ConsumeMountTicket(raw string) (grantID, peerOrigin string, ok bool) {
	t, ok := s.lookupTicket(raw, false)
	if !ok {
		return "", "", false
	}
	return t.grant, t.origin, true
}

func (s *Service) forgetTickets(scope, user, grant string) {
	s.ticketMu.Lock()
	defer s.ticketMu.Unlock()
	for k, t := range s.tickets {
		if t.scope == scope && (user == "" || t.user == user) && (grant == "" || t.grant == grant) {
			delete(s.tickets, k)
		}
	}
}

func mountRevoked() error {
	return httpx.Fail(401, "远程挂载凭证已失效或被撤销。", "mount_revoked")
}

func loadGrant(q store.Querier, key string, byToken bool) (mountGrant, error) {
	column := "g.id"
	if byToken {
		column = "g.token_hash"
		key = httpx.SHA256Hex(key)
	}
	var g mountGrant
	var disabled bool
	err := q.QueryRow(`SELECT g.id,g.space_id,g.user_id,g.peer_origin,m.role,g.allow_agent,u.disabled
 FROM mount_grants g JOIN members m ON m.space_id=g.space_id AND m.user_id=g.user_id
 JOIN users u ON u.id=g.user_id WHERE g.revoked_at IS NULL AND `+column+"=?", key).Scan(&g.id, &g.scope, &g.user, &g.origin, &g.role, &g.allowAgent, &disabled)
	if err == sql.ErrNoRows {
		return g, mountRevoked()
	}
	if disabled {
		return g, httpx.Fail(403, "此账号已被管理员停用。", "account_disabled")
	}
	return g, err
}

// ResolveMountActor returns (nil,nil) only for requests outside mount auth.
// An invalid mount credential must never fall back to a browser cookie.
func (s *Service) ResolveMountActor(r *http.Request) (*store.Actor, error) {
	auth := r.Header.Get("Authorization")
	bearer := IsMountTokenHeader(auth)
	key := strings.TrimPrefix(auth, "Bearer ")
	if !bearer {
		if !isMountMediaPath(r.URL.Path, r.Method) {
			return nil, nil
		}
		raw := strings.TrimSpace(r.URL.Query().Get("mount_ticket"))
		if raw == "" {
			return nil, nil
		}
		entry, ok := s.lookupTicket(raw, true)
		if !ok {
			return nil, httpx.Fail(401, "媒体访问票据已过期。", "mount_ticket_expired")
		}
		key = entry.grant
	}
	g, err := loadGrant(s.Store.DB, key, bearer)
	if err != nil {
		return nil, err
	}
	if origin := r.Header.Get("Origin"); len(r.Header.Values("Origin")) > 1 || (origin != "" && origin != g.origin) {
		return nil, httpx.Fail(403, "挂载来源站点与授权来源不匹配。", "origin_mismatch")
	}
	if !IsMountAccessiblePath(r.URL.Path, r.Method) {
		return nil, httpx.Fail(403, "远程挂载凭证不可访问此接口。", "forbidden")
	}
	if bearer {
		result, err := s.Store.DB.Exec("UPDATE mount_grants SET last_used_at=? WHERE id=? AND revoked_at IS NULL", s.nowISO(), g.id)
		if err != nil {
			return nil, err
		}
		if n, err := result.RowsAffected(); err != nil {
			return nil, err
		} else if n == 0 {
			return nil, mountRevoked()
		}
	}
	user, err := s.Store.UserByID(g.user)
	if err != nil {
		return nil, err
	}
	if user == nil {
		return nil, mountRevoked()
	}
	access := "read"
	if bearer && g.role != "viewer" {
		access = "write"
	}
	return &store.Actor{User: *user, TokenAccess: access, TokenAllowedScopes: []string{g.scope}, MountGrantID: g.id, MountSpaceID: g.scope, MountPeerOrigin: g.origin}, nil
}

func (s *Service) nowISO() string { return httpx.FormatMillisISO(s.Now().UnixMilli()) }

func (s *Service) invalidateMount(scope, user, grant string) {
	s.forgetTickets(scope, user, grant)
	s.Store.Collab.NotifyPermissionChange(collab.PermissionChangeFilter{Scope: scope, UserID: user})
}

// Call after a membership transaction commits, outside the store lock.
func (s *Service) RevokeGrantsForMember(spaceID, userID string) error {
	_, err := s.Store.DB.Exec("UPDATE mount_grants SET revoked_at=? WHERE space_id=? AND user_id=? AND revoked_at IS NULL", s.nowISO(), spaceID, userID)
	if err == nil {
		s.invalidateMount(spaceID, userID, "")
	}
	return err
}

func (s *Service) RevokeGrantsForSpace(spaceID string) error {
	_, err := s.Store.DB.Exec("UPDATE mount_grants SET revoked_at=? WHERE space_id=? AND revoked_at IS NULL", s.nowISO(), spaceID)
	if err == nil {
		s.invalidateMount(spaceID, "", "")
	}
	return err
}
