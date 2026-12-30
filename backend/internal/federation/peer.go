package federation

import (
	"net/http"
	"net/netip"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

const (
	peerCookie       = "notes_peer_browser"
	peerPath         = "/api/auth/peer"
	peerFlowTTL      = 10 * time.Minute
	peerAssertionTTL = 2 * time.Minute
)

var (
	browserCookiePattern = regexp.MustCompile(`^[A-Za-z0-9_-]{20,128}$`)
	peerContextID        = regexp.MustCompile(`^[A-Za-z0-9_-]{8,128}$`)
)

func browserCookieValue(r *http.Request, name string) string {
	c, err := r.Cookie(name)
	if err != nil || !browserCookiePattern.MatchString(c.Value) {
		return ""
	}
	return c.Value
}

// Login and mount have separate nonce stores and cookie paths, but both use
// the same browser binding and atomic one-shot consumption.
type browserFlow struct {
	BrowserHash, Aud, PeerOrigin         string
	AuthRequest, OAuthRequest, ShareJoin string
	LinkToken, Note                      string
	Expires                              int64
}

type browserFlows struct {
	mu      sync.Mutex
	pending map[string]browserFlow
}

func (b *browserFlows) put(nonce string, flow browserFlow, now int64) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.pending == nil {
		b.pending = make(map[string]browserFlow)
	}
	for key, f := range b.pending {
		if f.Expires <= now {
			delete(b.pending, key)
		}
	}
	if len(b.pending) >= 1000 {
		return httpx.Fail(429, "跨实例请求过多，请稍后重试。", "rate_limited")
	}
	b.pending[httpx.SHA256Hex(nonce)] = flow
	return nil
}

func (b *browserFlows) take(nonce, browser string) (browserFlow, bool) {
	key := httpx.SHA256Hex(nonce)
	b.mu.Lock()
	defer b.mu.Unlock()
	f, ok := b.pending[key]
	if !ok || browser == "" || f.BrowserHash != httpx.SHA256Hex(browser) {
		return browserFlow{}, false
	}
	delete(b.pending, key)
	return f, true
}

// ParseHTTPOrigin strips URL paths, fragments, queries and default ports.
func ParseHTTPOrigin(raw, label string) (string, error) {
	u, err := parsePeerURL(raw, label)
	if err != nil {
		return "", err
	}
	return u.Scheme + "://" + u.Host, nil
}

func parsePeerURL(raw, label string) (*url.URL, error) {
	invalid := httpx.Fail(400, label+" 必须是完整的 http:// 或 https:// 地址。", "bad_request")
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Hostname() == "" {
		return nil, invalid
	}
	if u.User != nil || (u.Scheme != "http" && u.Scheme != "https") {
		return nil, httpx.Fail(400, label+" 仅支持 http:// 或 https:// 地址，不能包含账号密码。", "bad_request")
	}
	host := strings.ToLower(u.Hostname())
	if strings.Contains(host, ":") || strings.HasPrefix(u.Host, "[") {
		addr, err := netip.ParseAddr(host)
		if err != nil || !addr.Is6() || addr.Zone() != "" {
			return nil, invalid
		}
		host = "[" + addr.String() + "]"
	}
	if port := u.Port(); port != "" {
		n, err := strconv.ParseUint(port, 10, 16)
		if err != nil {
			return nil, invalid
		}
		if !(n == 80 && u.Scheme == "http") && !(n == 443 && u.Scheme == "https") {
			host += ":" + strconv.FormatUint(n, 10)
		}
	}
	u.Host = host
	if u.Path == "" {
		u.Path = "/"
	}
	return u, nil
}

type peerState struct {
	peerFlows                         browserFlows
	peerStartLimit, peerCompleteLimit *httpx.BoundedRateLimiter
}

func (s *Service) registerPeer(mux *http.ServeMux) {
	s.peerStartLimit = httpx.NewBoundedRateLimiter(peerFlowTTL, 30)
	s.peerCompleteLimit = httpx.NewBoundedRateLimiter(peerFlowTTL, 30)
	handle(mux, "GET "+peerPath+"/identity", s.peerIdentity)
	handle(mux, "POST "+peerPath+"/start", s.peerStart)
	handle(mux, "POST "+peerPath+"/sign", s.peerSign)
	handle(mux, "POST "+peerPath+"/complete", s.peerComplete)
}

func (s *Service) peerUser(r *http.Request) (*store.User, error) {
	if r.Header.Get("Authorization") != "" || s.IsEmbed(r) {
		return nil, httpx.Fail(403, "跨实例身份签发仅支持浏览器会话。", "forbidden")
	}
	user := s.SessionUser(r)
	if user == nil {
		return nil, httpx.Fail(401, "请先登录你的小黑笔记实例。", "unauthorized")
	}
	return user, nil
}

func (s *Service) peerIdentity(w http.ResponseWriter, r *http.Request) error {
	u, err := s.peerUser(r)
	if err != nil {
		return err
	}
	key, err := s.peerKeyFor(u.ID)
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, 200, row{"publicKeyHash": httpx.SHA256Hex(key.public), "handle": u.Handle, "displayName": u.DisplayName, "avatarUrl": u.AvatarURL, "origin": s.origin(r)})
	return nil
}

func (s *Service) peerStart(w http.ResponseWriter, r *http.Request) error {
	if err := s.peerStartLimit.Consume(httpx.ClientIPFromRequest(r, s.TrustProxy), "跨实例登录请求过于频繁，请稍后重试。"); err != nil {
		return err
	}
	var in map[string]string
	if err := strictJSON(r, &in); err != nil {
		return err
	}
	for key, val := range in {
		if key == "peerUrl" {
			continue
		}
		limit := map[string]int{"authRequest": 40, "oauthRequest": 64, "shareJoin": 128}[key]
		if !peerContextID.MatchString(val) || len(val) > limit {
			return badInput()
		}
	}
	raw := strings.TrimSpace(in["peerUrl"])
	if !peerLength(raw, 1, 512) {
		return badInput()
	}
	issuer, err := ParseHTTPOrigin(raw, "小黑笔记实例地址")
	if err != nil {
		return err
	}
	aud := s.origin(r)
	if issuer == aud {
		return httpx.Fail(400, "不能填入当前站点自身地址，请填写你的另一个小黑笔记实例地址。", "same_origin")
	}
	browser := browserCookieValue(r, peerCookie)
	if browser == "" {
		browser = httpx.RandomSecret()
	}
	nonce := httpx.RandomSecret()
	now := s.Now().UnixMilli()
	flow := browserFlow{BrowserHash: httpx.SHA256Hex(browser), Aud: aud, PeerOrigin: issuer, Expires: now + peerFlowTTL.Milliseconds(),
		AuthRequest: in["authRequest"], OAuthRequest: in["oauthRequest"], ShareJoin: in["shareJoin"]}
	if err = s.peerFlows.put(nonce, flow, now); err != nil {
		return err
	}
	http.SetCookie(w, &http.Cookie{Name: peerCookie, Value: browser, Path: peerPath, HttpOnly: true, Secure: s.Secure, SameSite: http.SameSiteLaxMode, MaxAge: int(peerFlowTTL.Seconds())})
	params := url.Values{"peer_handoff": {"1"}, "aud": {aud}, "nonce": {nonce}, "return_to": {aud + "/?peer_callback=1"}}
	httpx.WriteJSON(w, 200, row{"redirectUrl": issuer + "/?" + params.Encode(), "peerOrigin": issuer, "aud": aud})
	return nil
}

func (s *Service) peerSign(w http.ResponseWriter, r *http.Request) error {
	u, err := s.peerUser(r)
	if err != nil {
		return err
	}
	var in map[string]string
	if err = strictJSON(r, &in); err != nil {
		return err
	}
	nonce, target, callback := strings.TrimSpace(in["nonce"]), strings.TrimSpace(in["aud"]), strings.TrimSpace(in["returnTo"])
	if len(in) != 3 || !peerLength(nonce, 16, 256) || !peerLength(target, 1, 512) || !peerLength(callback, 1, 1024) {
		return badInput()
	}
	aud, err := ParseHTTPOrigin(target, "目标实例地址")
	if err != nil {
		return err
	}
	redirect, err := parsePeerURL(callback, "回调地址")
	if err != nil || redirect.Scheme+"://"+redirect.Host != aud {
		return httpx.Fail(400, "回调地址与目标实例域名不一致。", "bad_request")
	}
	key, err := s.peerKeyFor(u.ID)
	if err != nil {
		return err
	}
	now := s.Now().UnixMilli()
	assertion, err := key.sign(PeerAssertion{V: 1, Iss: s.origin(r), Aud: aud, Nonce: nonce, Iat: float64(now), Exp: float64(now + peerAssertionTTL.Milliseconds()),
		Profile: PeerProfile{Handle: u.Handle, DisplayName: u.DisplayName, AvatarData: s.peerAvatarData(u.ID)}})
	if err != nil {
		return err
	}
	redirect.Fragment = "assertion=" + assertion
	httpx.WriteJSON(w, 200, row{"assertion": assertion, "redirectUrl": redirect.String(), "aud": aud})
	return nil
}

func (s *Service) peerComplete(w http.ResponseWriter, r *http.Request) error {
	if err := s.peerCompleteLimit.Consume(httpx.ClientIPFromRequest(r, s.TrustProxy), "跨实例登录请求过于频繁，请稍后重试。"); err != nil {
		return err
	}
	var in map[string]string
	if err := strictJSON(r, &in); err != nil {
		return err
	}
	raw := strings.TrimSpace(in["assertion"])
	if len(in) != 1 || !peerLength(raw, 32, 120000) {
		return badInput()
	}
	now := s.Now().UnixMilli()
	aud := s.origin(r)
	payload, fingerprint, err := VerifyPeerAssertion(raw, aud, now)
	if err != nil {
		return err
	}
	flow, ok := s.peerFlows.take(payload.Nonce, browserCookieValue(r, peerCookie))
	if !ok {
		return httpx.Fail(403, "跨实例登录会话已失效或浏览器不匹配，请重新发起。", "invalid_request")
	}
	if flow.Expires <= now || flow.Aud != aud {
		return httpx.Fail(400, "跨实例登录请求已过期，请重新发起。", "expired")
	}
	allow := s.IsRegistrationOpen()
	if !allow && flow.ShareJoin != "" {
		if err = s.Store.DB.QueryRow(`SELECT EXISTS(SELECT 1 FROM shares WHERE token=? AND (allow_join=1 OR COALESCE(chat_mode,'open')='open'))`, flow.ShareJoin).Scan(&allow); err != nil {
			return err
		}
	}
	user, created, err := s.UpsertPeerUser(payload, fingerprint, now, allow, "")
	if err != nil {
		return err
	}
	if err = s.Login(w, r, user.ID, "peer"); err != nil {
		return err
	}
	http.SetCookie(w, &http.Cookie{Name: peerCookie, Path: peerPath, MaxAge: -1, HttpOnly: true, Secure: s.Secure, SameSite: http.SameSiteLaxMode})
	redirect := "/"
	switch {
	case flow.ShareJoin != "":
		redirect = "/s/" + flow.ShareJoin + "?join=1"
	case flow.AuthRequest != "":
		redirect = "/?auth_request=" + flow.AuthRequest
	case flow.OAuthRequest != "":
		redirect = "/?oauth_request=" + flow.OAuthRequest
	}
	httpx.WriteJSON(w, 200, row{"user": user, "created": created, "redirectTo": redirect, "issuerOrigin": payload.Iss})
	return nil
}
