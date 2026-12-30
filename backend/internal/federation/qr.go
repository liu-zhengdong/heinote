package federation

import (
	"crypto/rand"
	"encoding/base64"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
)

const (
	qrDefaultTTL = 2 * time.Minute
	qrMaxTickets = 256
	qrMaxPending = 3
)

var qrCode = regexp.MustCompile(`^[a-zA-Z0-9_-]{16,128}$`)

// Tickets stay in creation order. This single bounded list also retains
// redeemed IDs for the desktop's status poll. Only the digest is stored.
type qrTicket struct {
	id, user, digest string
	expires          time.Time
	redeemed         bool
}

type qrState struct {
	mu                       sync.Mutex
	tickets                  []qrTicket
	createLimit, redeemLimit *httpx.BoundedRateLimiter
}

func (s *Service) registerQR(mux *http.ServeMux) {
	if s.QRTTL == 0 {
		s.QRTTL = qrDefaultTTL
	}
	s.QRTTL = max(50*time.Millisecond, s.QRTTL)
	s.qr.createLimit = httpx.NewBoundedRateLimiter(10*time.Minute, 30)
	s.qr.redeemLimit = httpx.NewBoundedRateLimiter(10*time.Minute, 30)
	handle(mux, "POST /api/auth/qr/create", s.qrManage)
	handle(mux, "GET /api/auth/qr/status/{ticketId}", s.qrManage)
	handle(mux, "DELETE /api/auth/qr/{ticketId}", s.qrManage)
	handle(mux, "POST /api/auth/qr/redeem", s.qrRedeem)
}

// RevokeUserTickets invalidates pending tickets after a password change.
func (s *Service) RevokeUserTickets(userID string) {
	q := &s.qr
	q.mu.Lock()
	defer q.mu.Unlock()
	q.tickets = slices.DeleteFunc(q.tickets, func(t qrTicket) bool { return t.user == userID && t.digest != "" })
}

func (s *Service) qrManage(w http.ResponseWriter, r *http.Request) error {
	if s.IsEmbed(r) {
		return httpx.Fail(403, "嵌入会话不可生成扫码登录凭证。", "forbidden")
	}
	if r.Header.Get("Authorization") != "" {
		return httpx.Fail(403, "仅浏览器登录会话可生成扫码登录凭证。", "forbidden")
	}
	user := s.SessionUser(r)
	if user == nil {
		return httpx.Fail(401, "请先登录。", "unauthorized")
	}
	if r.Method == http.MethodPost {
		if err := s.qr.createLimit.Consume(user.ID, "生成登录二维码过于频繁，请稍后再试。"); err != nil {
			return err
		}
	}
	status, payload := s.qr.manage(r.Method, user.ID, r.PathValue("ticketId"), s.Now(), s.QRTTL)
	w.Header().Set("Cache-Control", "no-store")
	httpx.WriteJSON(w, status, payload)
	return nil
}

func (q *qrState) manage(method, user, id string, now time.Time, ttl time.Duration) (int, row) {
	q.mu.Lock()
	defer q.mu.Unlock()
	q.tickets = slices.DeleteFunc(q.tickets, func(t qrTicket) bool { return !t.expires.After(now) })
	if method == http.MethodDelete {
		q.tickets = slices.DeleteFunc(q.tickets, func(t qrTicket) bool { return t.id == id && t.user == user })
		return 200, row{"ok": true}
	}
	pending, oldest := 0, -1
	for i, t := range q.tickets {
		if t.user != user {
			continue
		}
		if t.id == id {
			if t.redeemed {
				return 200, row{"status": "redeemed"}
			}
			return 200, row{"status": "pending", "expiresAt": httpx.FormatMillisISO(t.expires.UnixMilli())}
		}
		if t.digest != "" {
			if pending == 0 {
				oldest = i
			}
			pending++
		}
	}
	if method != http.MethodPost {
		return 200, row{"status": "expired"}
	}
	if pending >= qrMaxPending {
		q.tickets = slices.Delete(q.tickets, oldest, oldest+1)
	}
	if len(q.tickets) >= qrMaxTickets {
		q.tickets = slices.Delete(q.tickets, 0, 1)
	}
	var raw [24]byte
	rand.Read(raw[:])
	code := base64.RawURLEncoding.EncodeToString(raw[:])
	t := qrTicket{id: httpx.NewUUID(), user: user, digest: httpx.SHA256Hex(code), expires: now.Add(ttl)}
	q.tickets = append(q.tickets, t)
	return 201, row{"ticketId": t.id, "code": code, "expiresAt": httpx.FormatMillisISO(t.expires.UnixMilli()), "expiresInMs": ttl.Milliseconds()}
}

func (q *qrState) take(digest string, now time.Time) qrTicket {
	q.mu.Lock()
	defer q.mu.Unlock()
	for i, t := range q.tickets {
		if t.digest != digest {
			continue
		}
		if !t.expires.After(now) {
			q.tickets = slices.Delete(q.tickets, i, i+1)
			break
		}
		// Keep polling pending while the session is being created, but
		// remove the digest before any I/O so a second request cannot win.
		q.tickets[i].digest = ""
		return t
	}
	return qrTicket{}
}

func (q *qrState) finish(id string, now time.Time, success bool) {
	q.mu.Lock()
	defer q.mu.Unlock()
	for i, t := range q.tickets {
		if t.id != id {
			continue
		}
		if success {
			q.tickets[i].redeemed = true
			q.tickets[i].expires = now.Add(time.Minute)
		} else {
			q.tickets = slices.Delete(q.tickets, i, i+1)
		}
		return
	}
}

func (s *Service) qrRedeem(w http.ResponseWriter, r *http.Request) error {
	q := &s.qr
	if err := q.redeemLimit.Consume(httpx.ClientIPFromRequest(r, s.TrustProxy), "扫码登录尝试过于频繁，请稍后再试。"); err != nil {
		return err
	}
	var in map[string]string
	if err := strictJSON(r, &in); err != nil || len(in) != 1 || !qrCode.MatchString(strings.TrimSpace(in["code"])) {
		return httpx.Fail(401, "登录二维码无效或格式不正确，请在电脑端刷新后重扫。", "qr_login_invalid")
	}
	t := q.take(httpx.SHA256Hex(strings.TrimSpace(in["code"])), s.Now())
	if t.id == "" {
		return httpx.Fail(401, "登录二维码已失效或已被使用，请在电脑端刷新后重扫。", "qr_login_invalid")
	}
	success := false
	defer func() { q.finish(t.id, s.Now(), success) }()
	u, err := s.Store.UserByID(t.user)
	if err != nil {
		return err
	}
	if u == nil {
		return httpx.Fail(401, "登录二维码已失效，请在电脑端刷新后重扫。", "qr_login_invalid")
	}
	if s.Store.IsUserDisabled(u.ID) {
		return httpx.Fail(403, "此账号已被管理员停用，请联系站点管理员。", "account_disabled")
	}
	if err = s.Login(w, r, u.ID, "qr"); err != nil {
		return err
	}
	success = true
	httpx.WriteJSON(w, 200, row{"user": u})
	return nil
}
