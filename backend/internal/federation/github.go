package federation

import (
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"net/http"
	"net/url"
	"regexp"
	"sync"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
)

const (
	githubTTL     = 10 * time.Minute
	githubBrowser = "notes_github_browser"
)

type loginState struct {
	qr          qrState
	githubMu    sync.Mutex
	githubFlows map[string]githubFlow
	githubLimit *httpx.BoundedRateLimiter
}

type githubSession struct{ id, key string }

// A flow first authorizes a browser, then (only for a handle collision)
// a fresh ticket can confirm signup. No access token is retained.
type githubFlow struct {
	session                              githubSession
	browserHash                          string
	expires                              time.Time
	verifier, redirect                   string
	authRequest, oauthRequest, shareJoin string
	profile                              githubProfile
}

func (s *Service) GitHubEnabled() bool { return s.GitHub != nil }

func (s *Service) registerLogin(mux *http.ServeMux) {
	s.registerQR(mux)
	s.githubFlows = make(map[string]githubFlow)
	s.githubLimit = httpx.NewBoundedRateLimiter(githubTTL, 30)
	handle(mux, "GET /api/auth/github", s.githubStart)
	handle(mux, "POST /api/auth/github/link", s.githubStart)
	handle(mux, "GET /api/auth/github/status", s.githubManage)
	handle(mux, "DELETE /api/auth/github/link", s.githubManage)
	handle(mux, "GET /api/auth/github/callback", s.githubCallback)
	for _, method := range []string{"GET", "POST", "DELETE"} {
		handle(mux, method+" /api/auth/github/signup", s.githubSignup)
	}
}

func (s *Service) githubCheckOrigin(r *http.Request) (string, error) {
	raw := s.origin(r)
	if s.GitHub != nil && s.GitHub.PublicURL != "" {
		raw = s.GitHub.PublicURL
	}
	origin := githubOrigin(raw)
	if origin == "" || r.Header.Get("Sec-Fetch-Site") == "cross-site" {
		return "", httpx.Fail(403, "请求来源无效。")
	}
	for _, h := range []string{"Origin", "Referer"} {
		if v := r.Header.Get(h); v != "" && githubOrigin(v) != origin {
			return "", httpx.Fail(403, "请求来源无效。")
		}
	}
	return origin, nil
}

func (s *Service) githubCurrent(r *http.Request) githubSession {
	var session githubSession
	if c, err := r.Cookie("notes_session"); err == nil && c.Value != "" {
		session.key = httpx.SHA256Hex(c.Value)
	}
	if u := s.SessionUser(r); u != nil {
		session.id = u.ID
	}
	return session
}

func (s *Service) githubRemember(flow githubFlow) (string, error) {
	s.githubMu.Lock()
	defer s.githubMu.Unlock()
	now := s.Now()
	for key, f := range s.githubFlows {
		if !f.expires.After(now) {
			delete(s.githubFlows, key)
		}
	}
	if len(s.githubFlows) >= 1000 {
		return "", httpx.Fail(429, "授权请求过多，请稍后重试。")
	}
	token := httpx.RandomSecret()
	flow.expires = now.Add(githubTTL)
	s.githubFlows[httpx.SHA256Hex(token)] = flow
	return token, nil
}

var githubToken = regexp.MustCompile(`^[A-Za-z0-9_-]+$`)

func githubCookie(r *http.Request) string {
	if c, err := r.Cookie(githubBrowser); err == nil && len(c.Value) == 43 && githubToken.MatchString(c.Value) {
		return c.Value
	}
	return ""
}

func (s *Service) githubRead(r *http.Request, token string, signup, consume bool) (githubFlow, error) {
	if !s.GitHubEnabled() {
		return githubFlow{}, githubFailure("disabled", 503)
	}
	session := s.githubCurrent(r)
	key := httpx.SHA256Hex(token)
	browser := githubCookie(r)
	s.githubMu.Lock()
	defer s.githubMu.Unlock()
	f, ok := s.githubFlows[key]
	if !ok || (f.profile.id != "") != signup || browser == "" || f.browserHash != httpx.SHA256Hex(browser) {
		return githubFlow{}, githubFailure("invalid_request", 400)
	}
	if !f.expires.After(s.Now()) {
		delete(s.githubFlows, key)
		return githubFlow{}, githubFailure("invalid_request", 400)
	}
	if session != f.session {
		return githubFlow{}, githubFailure("session_changed", 409)
	}
	if consume {
		delete(s.githubFlows, key)
	}
	return f, nil
}

func (s *Service) githubStart(w http.ResponseWriter, r *http.Request) error {
	bind := r.Method == http.MethodPost
	if !bind {
		if err := s.githubLimit.Consume(httpx.ClientIPFromRequest(r, s.TrustProxy), "登录请求过于频繁，请稍后重试。"); err != nil {
			return err
		}
	}
	if !s.GitHubEnabled() {
		return githubFailure("disabled", 503)
	}
	origin, err := s.githubCheckOrigin(r)
	if err != nil {
		return err
	}
	session := s.githubCurrent(r)
	if bind {
		if r.Header.Get("Authorization") != "" {
			return httpx.Fail(403, "登录方式使用浏览器会话。")
		}
		if session.id == "" {
			return httpx.Fail(401, "请先登录。", "unauthorized")
		}
	} else if session.id != "" || r.Header.Get("Authorization") != "" {
		return githubFailure("session_changed", 409)
	}
	browser := githubCookie(r)
	if browser == "" {
		browser = httpx.RandomSecret()
	}
	q := r.URL.Query()
	param := func(name string, limit int) string {
		v := q.Get(name)
		if len(q[name]) == 1 && len(v) >= 8 && len(v) <= limit && githubToken.MatchString(v) {
			return v
		}
		return ""
	}
	flow := githubFlow{session: session, browserHash: httpx.SHA256Hex(browser), verifier: httpx.RandomSecret(), redirect: origin + "/api/auth/github/callback",
		authRequest: param("auth_request", 40), oauthRequest: param("oauth_request", 64), shareJoin: param("share_join", 128)}
	u, err := url.Parse(s.GitHub.endpoints().Authorize)
	if err != nil || u.Host == "" || u.Scheme != "https" && u.Scheme != "http" {
		return githubFailure("unavailable", 502)
	}
	state, err := s.githubRemember(flow)
	if err != nil {
		return err
	}
	hash := sha256.Sum256([]byte(flow.verifier))
	u.RawQuery = url.Values{"client_id": {s.GitHub.ClientID}, "redirect_uri": {flow.redirect}, "state": {state}, "scope": {""},
		"code_challenge": {base64.RawURLEncoding.EncodeToString(hash[:])}, "code_challenge_method": {"S256"}}.Encode()
	w.Header().Set("Cache-Control", "no-store")
	http.SetCookie(w, &http.Cookie{Name: githubBrowser, Value: browser, Path: "/api/auth/github", HttpOnly: true, Secure: s.Secure, SameSite: http.SameSiteLaxMode, MaxAge: int(githubTTL.Seconds())})
	if bind {
		httpx.WriteJSON(w, 200, row{"url": u.String()})
	} else {
		http.Redirect(w, r, u.String(), 302)
	}
	return nil
}

func (f githubFlow) target(ticket string) string {
	if f.shareJoin != "" {
		dest := "/s/" + f.shareJoin + "?join=1"
		if ticket != "" {
			dest += "&github_signup=" + ticket
		}
		return dest
	}
	if ticket != "" {
		dest := "/?github_signup=" + ticket
		if f.oauthRequest != "" {
			dest += "&oauth_request=" + f.oauthRequest
		}
		return dest
	}
	if f.authRequest != "" {
		return "/?auth_request=" + f.authRequest
	}
	if f.oauthRequest != "" {
		return "/?oauth_request=" + f.oauthRequest
	}
	return "/"
}

func (s *Service) githubCallback(w http.ResponseWriter, r *http.Request) error {
	w.Header().Set("Cache-Control", "no-store")
	q := r.URL.Query()
	flow, err := s.githubRead(r, q.Get("state"), false, true)
	var dest string
	if err == nil {
		dest, err = s.githubComplete(w, r, flow, q)
	}
	if err != nil {
		code := "unavailable"
		var apiErr *httpx.APIError
		if errors.As(err, &apiErr) && githubMessages[apiErr.Code] != "" {
			code = apiErr.Code
		}
		dest = "/?github=" + code
		if flow.shareJoin != "" {
			dest = "/s/" + flow.shareJoin + "?join=1&github=" + code
		}
	}
	http.Redirect(w, r, dest, 302)
	return nil
}

func (s *Service) githubComplete(w http.ResponseWriter, r *http.Request, flow githubFlow, q url.Values) (string, error) {
	if v := q.Get("error"); v != "" {
		if v == "access_denied" {
			return "", githubFailure("cancelled", 400)
		}
		return "", githubFailure("unavailable", 502)
	}
	if len(q["code"]) != 1 || q.Get("code") == "" || len(q["state"]) != 1 {
		return "", githubFailure("invalid_request", 400)
	}
	profile, err := s.GitHub.profile(r.Context(), q.Get("code"), flow)
	if err != nil {
		return "", err
	}
	if s.githubCurrent(r) != flow.session {
		return "", githubFailure("session_changed", 409)
	}
	user, created, err := s.githubAccount(flow.session, profile, false)
	if err != nil {
		return "", err
	}
	if flow.session.id != "" {
		return "/?github=linked", nil
	}
	if user == nil {
		flow.verifier, flow.redirect, flow.profile = "", "", profile
		ticket, err := s.githubRemember(flow)
		if err != nil {
			return "", err
		}
		return flow.target(ticket), nil
	}
	method := "github"
	if created {
		method = "register"
	}
	return flow.target(""), s.Login(w, r, user.ID, method)
}

func (s *Service) githubSignup(w http.ResponseWriter, r *http.Request) error {
	w.Header().Set("Cache-Control", "no-store")
	if !s.GitHubEnabled() {
		return githubFailure("disabled", 503)
	}
	ticket := r.URL.Query().Get("ticket")
	read := r.Method == http.MethodGet || r.Method == http.MethodHead
	if !read {
		if _, err := s.githubCheckOrigin(r); err != nil {
			return err
		}
		var body row
		if err := httpx.ReadJSON(r, 1<<20, &body); err != nil {
			return githubFailure("invalid_request", 400)
		}
		ticket, _ = body["ticket"].(string)
	}
	f, err := s.githubRead(r, ticket, true, !read)
	if err != nil {
		return err
	}
	switch {
	case read:
		httpx.WriteJSON(w, 200, row{"login": f.profile.login, "displayName": f.profile.name})
	case r.Method == http.MethodDelete:
		httpx.WriteJSON(w, 200, row{"ok": true})
	default:
		user, created, err := s.githubAccount(f.session, f.profile, true)
		if err != nil {
			return err
		}
		if err = s.Login(w, r, user.ID, "password"); err != nil {
			return err
		}
		status := 200
		if created {
			status = 201
		}
		httpx.WriteJSON(w, status, row{"user": user})
	}
	return nil
}
