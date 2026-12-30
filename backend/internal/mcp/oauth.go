package mcp

import (
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"html"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/collab"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

const (
	oauthAccessTTL      = 24 * time.Hour
	oauthRefreshTTL     = 90 * 24 * time.Hour
	oauthAuthReqTTL     = 10 * time.Minute
	oauthAuthCodeTTL    = 5 * time.Minute
	maxPendingOAuthReqs = 500
	oauthAuthorizePerIP = 60
	oauthTokenPerIP     = 120
)

var (
	reCodeChallenge = regexp.MustCompile(`^[A-Za-z0-9_-]{43,128}$`)
	reUploadAvatar  = regexp.MustCompile(`^upload:[0-9a-f]{64}\.(?:webp|png|jpg)$`)
	namePresetRules = []struct {
		re     *regexp.Regexp
		preset string
	}{
		{regexp.MustCompile(`(?i)deepseek`), "deepseek"},
		{regexp.MustCompile(`(?i)claude|anthropic`), "claude"},
		{regexp.MustCompile(`(?i)codex|openai|chatgpt|gpt`), "gpt"},
		{regexp.MustCompile(`(?i)gemini|google`), "gemini"},
		{regexp.MustCompile(`(?i)cursor`), "cursor"},
	}
)

// OAuthManager implements MCP OAuth 2.1 (RFC 9728 / RFC 8414 / PKCE / DCR / CIMD).
type OAuthManager struct {
	svc              *Service
	resolver         *clientResolver
	dcrLimiter       *httpx.BoundedRateLimiter
	authorizeLimiter *httpx.BoundedRateLimiter
	tokenLimiter     *httpx.BoundedRateLimiter
}

func newOAuthManager(svc *Service) *OAuthManager {
	return &OAuthManager{
		svc:              svc,
		resolver:         newClientResolver(svc.deps.Store, svc.deps.CimdFetcher, svc.deps.Now),
		dcrLimiter:       httpx.NewBoundedRateLimiter(oauthRateWindow, dcrPerIP),
		authorizeLimiter: httpx.NewBoundedRateLimiter(oauthRateWindow, oauthAuthorizePerIP),
		tokenLimiter:     httpx.NewBoundedRateLimiter(oauthRateWindow, oauthTokenPerIP),
	}
}

func (m *OAuthManager) registerRoutes(mux *http.ServeMux) {
	opt := func(w http.ResponseWriter, _ *http.Request) {
		setOAuthCORS(w, false)
		w.WriteHeader(http.StatusNoContent)
	}
	for _, p := range []string{
		"/.well-known/oauth-protected-resource",
		"/.well-known/oauth-protected-resource/mcp",
		"/.well-known/oauth-authorization-server",
		"/.well-known/openid-configuration",
		"/oauth/register",
		"/oauth/authorize",
		"/oauth/token",
		"/oauth/revoke",
	} {
		mux.HandleFunc("OPTIONS "+p, opt)
	}

	mux.HandleFunc("GET /.well-known/oauth-protected-resource", m.handleProtectedResource)
	mux.HandleFunc("GET /.well-known/oauth-protected-resource/mcp", m.handleProtectedResource)
	mux.HandleFunc("GET /.well-known/oauth-authorization-server", m.handleAuthServerMetadata)
	mux.HandleFunc("GET /.well-known/openid-configuration", m.handleAuthServerMetadata)
	mux.HandleFunc("POST /oauth/register", m.handleRegisterClient)
	mux.HandleFunc("GET /oauth/authorize", m.handleAuthorize)
	mux.HandleFunc("POST /oauth/token", m.handleToken)
	mux.HandleFunc("POST /oauth/revoke", m.handleRevoke)

	handleErr := func(pattern string, fn func(http.ResponseWriter, *http.Request) error) {
		mux.HandleFunc(pattern, func(w http.ResponseWriter, r *http.Request) {
			if err := fn(w, r); err != nil {
				httpx.WriteError(w, err)
			}
		})
	}
	handleErr("GET /api/oauth/requests/{id}", m.handleGetAuthRequest)
	handleErr("POST /api/oauth/requests/{id}/decision", m.handleAuthDecision)
}

func setOAuthCORS(w http.ResponseWriter, noStore bool) {
	w.Header().Set("Access-Control-Allow-Origin", "*")
	w.Header().Set("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS")
	w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id")
	w.Header().Set("Access-Control-Expose-Headers", "WWW-Authenticate, MCP-Protocol-Version, Mcp-Session-Id")
	if noStore {
		w.Header().Set("Cache-Control", "no-store")
	}
}

func sendOAuthError(w http.ResponseWriter, status int, errCode, desc string) {
	httpx.WriteJSON(w, status, map[string]string{"error": errCode, "error_description": desc})
}

func sendOAuthHTMLError(w http.ResponseWriter, status int, title, message string) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.WriteHeader(status)
	_, _ = fmt.Fprintf(w, `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>%s — 小黑笔记</title></head><body><div><h1>%s</h1><p>%s</p></div></body></html>`,
		html.EscapeString(title), html.EscapeString(title), html.EscapeString(message))
}

func appendQueryParams(baseURI string, params map[string]string) string {
	u, err := url.Parse(baseURI)
	if err != nil {
		return baseURI
	}
	q := u.Query()
	for k, v := range params {
		if v != "" {
			q.Set(k, v)
		}
	}
	u.RawQuery = q.Encode()
	return u.String()
}

func normalizeResource(v string) string {
	return strings.TrimRight(strings.TrimSpace(v), "/")
}

func matchesMcpResource(resource, origin, expectedBound string) bool {
	if expectedBound != "" {
		return resource == expectedBound
	}
	return resource == origin+"/mcp" || resource == origin
}

func parseScopeAccess(scopeText string) string {
	fields := strings.Fields(scopeText)
	if slices.Contains(fields, "mcp:read") && !slices.Contains(fields, "mcp:write") {
		return "read"
	}
	return "write"
}

func presetForName(name string) string {
	for _, rule := range namePresetRules {
		if rule.re.MatchString(name) {
			return rule.preset
		}
	}
	return ""
}

func tokenAvatarURL(tokenID, raw string) string {
	if !reUploadAvatar.MatchString(raw) {
		return ""
	}
	file := strings.TrimPrefix(raw, "upload:")
	return "/api/tokens/" + url.PathEscape(tokenID) + "/avatar/" + url.PathEscape(file)
}

func parseAllowedScopes(raw sql.NullString) []string {
	if !raw.Valid || strings.TrimSpace(raw.String) == "" {
		return nil
	}
	var list []string
	if json.Unmarshal([]byte(raw.String), &list) != nil {
		return nil
	}
	return list
}

func (m *OAuthManager) handleProtectedResource(w http.ResponseWriter, r *http.Request) {
	setOAuthCORS(w, false)
	origin := m.svc.publicOrigin(r)
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"resource":                 origin + "/mcp",
		"authorization_servers":    []string{origin},
		"bearer_methods_supported": []string{"header"},
		"scopes_supported":         []string{"mcp:read", "mcp:write"},
		"resource_name":            "小黑笔记 (HeiNote)",
	})
}

func (m *OAuthManager) handleAuthServerMetadata(w http.ResponseWriter, r *http.Request) {
	setOAuthCORS(w, false)
	origin := m.svc.publicOrigin(r)
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"issuer":                                origin,
		"authorization_endpoint":                origin + "/oauth/authorize",
		"token_endpoint":                        origin + "/oauth/token",
		"registration_endpoint":                 origin + "/oauth/register",
		"revocation_endpoint":                   origin + "/oauth/revoke",
		"response_types_supported":              []string{"code"},
		"grant_types_supported":                 []string{"authorization_code", "refresh_token"},
		"token_endpoint_auth_methods_supported": []string{"none", "client_secret_post", "client_secret_basic"},
		"code_challenge_methods_supported":      []string{"S256"},
		"scopes_supported":                      []string{"mcp:read", "mcp:write"},
		"client_id_metadata_document_supported": true,
	})
}

func (m *OAuthManager) handleAuthorize(w http.ResponseWriter, r *http.Request) {
	setOAuthCORS(w, true)
	ip := httpx.ClientIPFromRequest(r, m.svc.deps.TrustProxy)
	if !m.authorizeLimiter.Hit(ip) {
		sendOAuthHTMLError(w, 429, "请求过于频繁", "授权请求过于频繁，请稍后再试。")
		return
	}
	q := r.URL.Query()
	clientID := q.Get("client_id")
	redirectURI := q.Get("redirect_uri")
	responseType := q.Get("response_type")
	codeChallenge := q.Get("code_challenge")
	codeChallengeMethod := q.Get("code_challenge_method")
	state := q.Get("state")
	scope := nonEmptyOr(strings.TrimSpace(q.Get("scope")), "mcp:read mcp:write")
	resource := strings.TrimSpace(q.Get("resource"))

	client := m.resolver.resolve(clientID)
	if client == nil || redirectURI == "" || !slices.Contains(client.RedirectURIs, redirectURI) {
		sendOAuthHTMLError(w, 400, "无效的授权请求", "客户端未注册或回调地址不匹配，已拦截重定向。")
		return
	}
	redirectErr := func(code, desc string) {
		http.Redirect(w, r, appendQueryParams(redirectURI, map[string]string{
			"error": code, "error_description": desc, "state": state,
		}), http.StatusFound)
	}
	if responseType != "code" {
		redirectErr("unsupported_response_type", "只支持 response_type=code。")
		return
	}
	if codeChallengeMethod != "S256" || !reCodeChallenge.MatchString(codeChallenge) {
		redirectErr("invalid_request", "必须提供有效的 S256 code_challenge。")
		return
	}
	var normResArg any
	if resource != "" {
		cleaned := normalizeResource(resource)
		if !matchesMcpResource(cleaned, m.svc.publicOrigin(r), "") {
			redirectErr("invalid_target", "请求的 resource 与本 MCP 服务不匹配。")
			return
		}
		normResArg = cleaned
	}

	reqID := httpx.NewUUID()
	nowMs := m.svc.deps.Now().UnixMilli()
	var stateArg any
	if state != "" {
		stateArg = state
	}
	var overCap bool
	err := m.svc.deps.Store.Transaction(func(tx *sql.Tx) error {
		_, _ = tx.Exec("DELETE FROM oauth_auth_requests WHERE expires <= ?", nowMs)
		var pending int
		if err := tx.QueryRow("SELECT COUNT(*) FROM oauth_auth_requests WHERE status='pending' AND expires > ?", nowMs).Scan(&pending); err != nil {
			return err
		}
		if pending >= maxPendingOAuthReqs {
			overCap = true
			return nil
		}
		_, err := tx.Exec(`
			INSERT INTO oauth_auth_requests(id,client_id,client_name,redirect_uri,state,scope,resource,code_challenge,code_challenge_method,status,created_at,expires)
			VALUES(?,?,?,?,?,?,?,?,?,'pending',?,?)`,
			reqID, client.ID, client.Name, redirectURI, stateArg, scope, normResArg,
			codeChallenge, codeChallengeMethod, httpx.FormatMillisISO(nowMs), nowMs+oauthAuthReqTTL.Milliseconds(),
		)
		return err
	})
	if err != nil {
		sendOAuthHTMLError(w, 500, "授权失败", "无法创建授权请求。")
		return
	}
	if overCap {
		sendOAuthHTMLError(w, 429, "请求过多", "当前待处理的授权请求过多，请稍后再试。")
		return
	}
	http.Redirect(w, r, "/?oauth_request="+url.QueryEscape(reqID), http.StatusFound)
}

func (m *OAuthManager) requireCookieUser(r *http.Request) (*store.User, error) {
	if r.Header.Get("Authorization") != "" {
		return nil, httpx.Fail(403, "授权确认必须使用浏览器登录会话。", "forbidden")
	}
	user := m.svc.sessionUser(r)
	if user == nil {
		return nil, httpx.Fail(401, "请先登录。", "unauthorized")
	}
	return user, nil
}

type oauthAuthReqRow struct {
	id, clientID, clientName, redirectURI, scope, codeChallenge, status string
	state, resource                                                     sql.NullString
	expires                                                             int64
}

func (m *OAuthManager) loadPendingAuthRequestQ(q store.Querier, reqID string) (*oauthAuthReqRow, error) {
	var r oauthAuthReqRow
	err := q.QueryRow(`
		SELECT id, client_id, client_name, redirect_uri, state, scope, resource, code_challenge, status, expires
		FROM oauth_auth_requests WHERE id=?`, reqID).Scan(
		&r.id, &r.clientID, &r.clientName, &r.redirectURI, &r.state, &r.scope, &r.resource, &r.codeChallenge, &r.status, &r.expires,
	)
	if err == sql.ErrNoRows {
		return nil, httpx.Fail(404, "授权请求不存在。", "not_found")
	}
	if err != nil {
		return nil, err
	}
	if r.expires <= m.svc.deps.Now().UnixMilli() {
		return nil, httpx.Fail(410, "授权请求已过期。", "gone")
	}
	if r.status != "pending" {
		return nil, httpx.Fail(409, "该授权请求已被处理。", "conflict")
	}
	return &r, nil
}

func (m *OAuthManager) handleGetAuthRequest(w http.ResponseWriter, r *http.Request) error {
	if _, err := m.requireCookieUser(r); err != nil {
		return err
	}
	var out map[string]any
	err := m.svc.deps.Store.WithLock(func() error {
		row, err := m.loadPendingAuthRequestQ(m.svc.deps.Store.DB, r.PathValue("id"))
		if err != nil {
			return err
		}
		u, _ := url.Parse(row.redirectURI)
		host := ""
		if u != nil {
			host = u.Host
		}
		out = map[string]any{
			"id":            row.id,
			"clientName":    row.clientName,
			"redirectUri":   row.redirectURI,
			"redirectHost":  host,
			"defaultAccess": parseScopeAccess(row.scope),
			"expiresAt":     httpx.FormatMillisISO(row.expires),
		}
		return nil
	})
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusOK, out)
	return nil
}

func (m *OAuthManager) handleAuthDecision(w http.ResponseWriter, r *http.Request) error {
	user, err := m.requireCookieUser(r)
	if err != nil {
		return err
	}
	var in struct {
		Approve *bool   `json:"approve"`
		Access  *string `json:"access"`
	}
	if err := decodeStrictJSON(r, 16<<10, &in); err != nil {
		return err
	}
	if in.Approve == nil {
		return badReq("缺少 approve 参数。")
	}
	if in.Access != nil && *in.Access != "read" && *in.Access != "write" {
		return badReq("access 必须为 read 或 write。")
	}
	reqID := r.PathValue("id")
	var redirectTo string
	err = m.svc.deps.Store.Transaction(func(tx *sql.Tx) error {
		row, err := m.loadPendingAuthRequestQ(tx, reqID)
		if err != nil {
			return err
		}
		if !*in.Approve {
			res, err := tx.Exec("UPDATE oauth_auth_requests SET status='denied' WHERE id=? AND status='pending'", reqID)
			if err != nil {
				return err
			}
			if n, _ := res.RowsAffected(); n != 1 {
				return httpx.Fail(409, "该授权请求已被处理。", "conflict")
			}
			redirectTo = appendQueryParams(row.redirectURI, map[string]string{
				"error": "access_denied", "error_description": "用户拒绝了访问授权。", "state": row.state.String,
			})
			return nil
		}
		access := parseScopeAccess(row.scope)
		if in.Access != nil {
			access = *in.Access
		}
		scope := "mcp:read mcp:write"
		if access == "read" {
			scope = "mcp:read"
		}
		res, err := tx.Exec("UPDATE oauth_auth_requests SET status='approved' WHERE id=? AND status='pending'", reqID)
		if err != nil {
			return err
		}
		if n, _ := res.RowsAffected(); n != 1 {
			return httpx.Fail(409, "该授权请求已被处理。", "conflict")
		}
		code := httpx.RandomSecret()
		var resArg any
		if row.resource.Valid {
			resArg = row.resource.String
		}
		_, err = tx.Exec(`
			INSERT INTO oauth_codes(code_hash,client_id,client_name,user_id,redirect_uri,access,scope,resource,code_challenge,used,token_id,expires)
			VALUES(?,?,?,?,?,?,?,?,?,0,NULL,?)`,
			httpx.SHA256Hex(code), row.clientID, row.clientName, user.ID, row.redirectURI,
			access, scope, resArg, row.codeChallenge, m.svc.deps.Now().UnixMilli()+oauthAuthCodeTTL.Milliseconds(),
		)
		if err != nil {
			return err
		}
		redirectTo = appendQueryParams(row.redirectURI, map[string]string{"code": code, "state": row.state.String})
		return nil
	})
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]string{"redirectTo": redirectTo})
	return nil
}

func parseOAuthFormOrJSON(r *http.Request) map[string]string {
	out := map[string]string{}
	raw, err := io.ReadAll(io.LimitReader(r.Body, 64<<10))
	if err != nil || len(raw) == 0 {
		return out
	}
	ct := strings.ToLower(r.Header.Get("Content-Type"))
	if strings.Contains(ct, "application/json") {
		var m map[string]any
		if json.Unmarshal(raw, &m) == nil {
			for k, v := range m {
				if s, ok := v.(string); ok {
					out[k] = s
				}
			}
		}
		return out
	}
	if vals, err := url.ParseQuery(string(raw)); err == nil {
		for k, list := range vals {
			if len(list) > 0 {
				out[k] = list[0]
			}
		}
	}
	return out
}

func (m *OAuthManager) revokeTokenByID(tokenID string) {
	_ = m.svc.deps.Store.Collab.Transaction("", func(b *collab.Batch) error {
		tx := b.Tx
		_, _ = tx.Exec("DELETE FROM token_events WHERE token_id=?", tokenID)
		_, _ = tx.Exec("DELETE FROM webhook_deliveries WHERE token_id=?", tokenID)
		_, _ = tx.Exec("UPDATE agent_auth_requests SET token_id=NULL, granted_token=NULL, granted_webhook_secret=NULL WHERE token_id=?", tokenID)
		_, _ = tx.Exec("UPDATE oauth_codes SET token_id=NULL WHERE token_id=?", tokenID)
		_, _ = tx.Exec("DELETE FROM oauth_grants WHERE token_id=?", tokenID)
		_, _ = tx.Exec("DELETE FROM sessions WHERE token_id=?", tokenID)
		_, _ = tx.Exec("DELETE FROM tokens WHERE id=?", tokenID)
		b.NotifyPermissionChange(collab.PermissionChangeFilter{TokenID: tokenID})
		return nil
	})
}

func (m *OAuthManager) handleToken(w http.ResponseWriter, r *http.Request) {
	setOAuthCORS(w, true)
	w.Header().Set("Pragma", "no-cache")
	ip := httpx.ClientIPFromRequest(r, m.svc.deps.TrustProxy)
	if !m.tokenLimiter.Hit(ip) {
		sendOAuthError(w, 429, "too_many_requests", "令牌请求过于频繁，请稍后再试。")
		return
	}
	body := parseOAuthFormOrJSON(r)
	grantType := body["grant_type"]
	creds := extractClientCredentials(r, body)
	if creds.Conflict {
		sendOAuthError(w, 400, "invalid_request", "客户端标识不一致。")
		return
	}
	if creds.ClientID == "" {
		sendOAuthError(w, 400, "invalid_request", "缺少 client_id。")
		return
	}
	client := m.resolver.resolve(creds.ClientID)
	if client == nil || !verifyClientSecret(client, creds.ClientSecret, creds.UsedBasic) {
		sendOAuthError(w, 401, "invalid_client", "无效的客户端或凭据校验失败。")
		return
	}
	switch grantType {
	case "authorization_code":
		m.exchangeAuthCode(w, r, body, creds.ClientID)
	case "refresh_token":
		m.exchangeRefreshToken(w, body, creds.ClientID)
	default:
		sendOAuthError(w, 400, "unsupported_grant_type", "不支持的 grant_type。")
	}
}

func (m *OAuthManager) exchangeAuthCode(w http.ResponseWriter, r *http.Request, body map[string]string, clientID string) {
	code, redirectURI, verifier := body["code"], body["redirect_uri"], body["code_verifier"]
	resource := normalizeResource(body["resource"])
	if code == "" || redirectURI == "" || verifier == "" {
		sendOAuthError(w, 400, "invalid_request", "缺少 code、redirect_uri 或 code_verifier。")
		return
	}
	codeHash := httpx.SHA256Hex(code)
	var (
		cClientID, cClientName, cUserID, cRedirect, cAccess, cScope, cChallenge string
		cResource, cTokenID                                                     sql.NullString
		cUsed                                                                   int
		cExpires                                                                int64
	)
	var found bool
	_ = m.svc.deps.Store.WithLock(func() error {
		err := m.svc.deps.Store.DB.QueryRow(`
			SELECT client_id, client_name, user_id, redirect_uri, access, scope, resource, code_challenge, used, token_id, expires
			FROM oauth_codes WHERE code_hash=?`, codeHash).Scan(
			&cClientID, &cClientName, &cUserID, &cRedirect, &cAccess, &cScope, &cResource, &cChallenge, &cUsed, &cTokenID, &cExpires,
		)
		found = err == nil
		return nil
	})
	if !found {
		sendOAuthError(w, 400, "invalid_grant", "授权码无效。")
		return
	}
	if cUsed == 1 {
		if cTokenID.Valid && cTokenID.String != "" {
			m.revokeTokenByID(cTokenID.String)
		}
		sendOAuthError(w, 400, "invalid_grant", "检测到授权码重放，已撤销相关会话。")
		return
	}
	if cExpires <= m.svc.deps.Now().UnixMilli() {
		sendOAuthError(w, 400, "invalid_grant", "授权码已过期。")
		return
	}
	if cClientID != clientID || cRedirect != redirectURI {
		sendOAuthError(w, 400, "invalid_grant", "授权码与客户端或回调地址不匹配。")
		return
	}
	if resource != "" && !matchesMcpResource(resource, m.svc.publicOrigin(r), cResource.String) {
		sendOAuthError(w, 400, "invalid_target", "resource 参数与授权时不一致。")
		return
	}
	sum := sha256.Sum256([]byte(verifier))
	computed := base64.RawURLEncoding.EncodeToString(sum[:])
	if !SafeEqual(computed, cChallenge) {
		sendOAuthError(w, 400, "invalid_grant", "PKCE 校验失败。")
		return
	}

	nowMs := m.svc.deps.Now().UnixMilli()
	accessToken := "notes_mcp_" + httpx.RandomSecret()
	refreshToken := "notes_rt_" + httpx.RandomSecret()
	tokenID := httpx.NewUUID()
	avatar := "initial"
	if p := presetForName(cClientName); p != "" {
		avatar = "preset:" + p
	}
	var resArg any
	if cResource.Valid {
		resArg = cResource.String
	}
	var minted bool
	_ = m.svc.deps.Store.Transaction(func(tx *sql.Tx) error {
		res, err := tx.Exec("UPDATE oauth_codes SET used=1 WHERE code_hash=? AND used=0", codeHash)
		if err != nil {
			return err
		}
		if n, _ := res.RowsAffected(); n != 1 {
			return nil
		}
		if _, err := tx.Exec(
			"INSERT INTO tokens(id,hash,user_id,name,display_name,avatar,access,created_at,last_used_at,embed) VALUES(?,?,?,?,NULL,?,?,?,NULL,0)",
			tokenID, httpx.SHA256Hex(accessToken), cUserID, cClientName, avatar, cAccess, httpx.FormatMillisISO(nowMs),
		); err != nil {
			return err
		}
		if _, err := tx.Exec(
			"INSERT INTO oauth_grants(token_id,client_id,refresh_hash,scope,resource,access_expires,refresh_expires) VALUES(?,?,?,?,?,?,?)",
			tokenID, cClientID, httpx.SHA256Hex(refreshToken), cScope, resArg,
			nowMs+oauthAccessTTL.Milliseconds(), nowMs+oauthRefreshTTL.Milliseconds(),
		); err != nil {
			return err
		}
		_, err = tx.Exec("UPDATE oauth_codes SET token_id=? WHERE code_hash=?", tokenID, codeHash)
		if err == nil {
			minted = true
		}
		return err
	})
	if !minted {
		sendOAuthError(w, 400, "invalid_grant", "授权码已被使用。")
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"access_token":  accessToken,
		"token_type":    "Bearer",
		"expires_in":    int(oauthAccessTTL / time.Second),
		"refresh_token": refreshToken,
		"scope":         cScope,
	})
}

func (m *OAuthManager) exchangeRefreshToken(w http.ResponseWriter, body map[string]string, clientID string) {
	rt := body["refresh_token"]
	if rt == "" {
		sendOAuthError(w, 400, "invalid_request", "缺少 refresh_token。")
		return
	}
	var (
		tokenID, gClientID, scope, userID string
		refreshExpires                    int64
		disabled                          int
		found                             bool
	)
	_ = m.svc.deps.Store.WithLock(func() error {
		err := m.svc.deps.Store.DB.QueryRow(`
			SELECT g.token_id, g.client_id, g.scope, g.refresh_expires, t.user_id, COALESCE(u.disabled,0)
			FROM oauth_grants g
			JOIN tokens t ON t.id = g.token_id
			JOIN users u ON u.id = t.user_id
			WHERE g.refresh_hash=?`, httpx.SHA256Hex(rt)).Scan(
			&tokenID, &gClientID, &scope, &refreshExpires, &userID, &disabled,
		)
		found = err == nil
		return nil
	})
	if !found {
		sendOAuthError(w, 400, "invalid_grant", "刷新令牌无效或已撤销。")
		return
	}
	if disabled != 0 {
		sendOAuthError(w, 403, "invalid_grant", "此账号已被管理员停用。")
		return
	}
	if refreshExpires <= m.svc.deps.Now().UnixMilli() {
		sendOAuthError(w, 400, "invalid_grant", "刷新令牌已过期。")
		return
	}
	if gClientID != clientID {
		sendOAuthError(w, 400, "invalid_grant", "刷新令牌不属于该客户端。")
		return
	}
	nowMs := m.svc.deps.Now().UnixMilli()
	nextAccess := "notes_mcp_" + httpx.RandomSecret()
	nextRefresh := "notes_rt_" + httpx.RandomSecret()
	_ = m.svc.deps.Store.Transaction(func(tx *sql.Tx) error {
		if _, err := tx.Exec("UPDATE tokens SET hash=? WHERE id=?", httpx.SHA256Hex(nextAccess), tokenID); err != nil {
			return err
		}
		_, err := tx.Exec(
			"UPDATE oauth_grants SET refresh_hash=?, access_expires=?, refresh_expires=? WHERE token_id=?",
			httpx.SHA256Hex(nextRefresh), nowMs+oauthAccessTTL.Milliseconds(), nowMs+oauthRefreshTTL.Milliseconds(), tokenID,
		)
		return err
	})
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"access_token":  nextAccess,
		"token_type":    "Bearer",
		"expires_in":    int(oauthAccessTTL / time.Second),
		"refresh_token": nextRefresh,
		"scope":         scope,
	})
}

func (m *OAuthManager) handleRevoke(w http.ResponseWriter, r *http.Request) {
	setOAuthCORS(w, true)
	body := parseOAuthFormOrJSON(r)
	if tok := body["token"]; tok != "" {
		th := httpx.SHA256Hex(tok)
		var targetID string
		_ = m.svc.deps.Store.WithLock(func() error {
			if m.svc.deps.Store.DB.QueryRow("SELECT id FROM tokens WHERE hash=?", th).Scan(&targetID) != nil {
				_ = m.svc.deps.Store.DB.QueryRow("SELECT token_id FROM oauth_grants WHERE refresh_hash=?", th).Scan(&targetID)
			}
			return nil
		})
		if targetID != "" {
			m.revokeTokenByID(targetID)
		}
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{})
}
