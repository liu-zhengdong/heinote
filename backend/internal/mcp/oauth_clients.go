package mcp

import (
	"context"
	"crypto/subtle"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/chatnet"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

const (
	oauthRateWindow     = 10 * time.Minute
	dcrPerIP            = 60
	maxOAuthClients     = 2000
	cimdTimeout         = 5 * time.Second
	cimdMaxBytes        = 64 * 1024
	cimdCacheTTL        = 5 * time.Minute
	cimdCacheMaxEntries = 500
)

// OAuthClientRecord mirrors server/mcp-oauth-clients.ts OAuthClientRecord.
type OAuthClientRecord struct {
	ID                      string
	Name                    string
	RedirectURIs            []string
	TokenEndpointAuthMethod string // "none" | "client_secret_post" | "client_secret_basic"
	SecretHash              string
}

// CimdFetcher fetches a Client ID Metadata Document JSON payload (test seam).
type CimdFetcher func(targetURL string) (map[string]any, error)

// ExtractedClientCredentials holds client credentials parsed from Basic auth or request body.
type ExtractedClientCredentials struct {
	Conflict     bool
	ClientID     string
	ClientSecret string
	UsedBasic    bool
}

func isLoopbackHostname(host string) bool {
	h := strings.ToLower(strings.TrimSuffix(strings.Trim(host, "[]"), "."))
	return h == "localhost" || h == "127.0.0.1" || h == "::1"
}

// IsValidRedirectURI allows HTTPS or loopback HTTP without fragment.
func IsValidRedirectURI(raw string) bool {
	u, err := url.Parse(raw)
	if err != nil || u.Fragment != "" || u.Host == "" {
		return false
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme == "https" {
		return true
	}
	return scheme == "http" && isLoopbackHostname(u.Hostname())
}

func isSafeCimdURL(raw string) (*url.URL, bool) {
	u, err := url.Parse(raw)
	if err != nil || strings.ToLower(u.Scheme) != "https" {
		return nil, false
	}
	if u.Path == "" || u.Path == "/" || u.User != nil || u.Fragment != "" {
		return nil, false
	}
	host := strings.ToLower(strings.TrimSuffix(strings.Trim(u.Hostname(), "[]"), "."))
	if host == "" || host == "localhost" || strings.HasSuffix(host, ".local") || strings.HasSuffix(host, ".internal") {
		return nil, false
	}
	if _, err := netip.ParseAddr(host); err == nil {
		return nil, false
	}
	return u, true
}

// SafeEqual performs constant-time string equality comparison.
func SafeEqual(a, b string) bool {
	if len(a) != len(b) || len(a) == 0 {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1
}

var errCimdRedirectBlocked = errors.New("cimd redirect blocked")

func defaultCimdFetch(targetURL string) (map[string]any, error) {
	u, err := url.Parse(targetURL)
	if err != nil {
		return nil, err
	}
	addrs, err := net.LookupHost(u.Hostname())
	if err != nil || len(addrs) == 0 {
		return nil, errors.New("CIMD DNS 解析失败。")
	}
	for _, addr := range addrs {
		if chatnet.ClassifyIPAddress(addr) != "public" {
			return nil, errors.New("CIMD 目标地址解析为受限网络地址。")
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), cimdTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, targetURL, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "application/json")
	dialer := &net.Dialer{Timeout: cimdTimeout}
	client := &http.Client{
		Timeout:       cimdTimeout,
		CheckRedirect: func(*http.Request, []*http.Request) error { return errCimdRedirectBlocked },
		Transport: &http.Transport{
			DisableKeepAlives: true,
			DialContext: func(dctx context.Context, network, addr string) (net.Conn, error) {
				_, port, err := net.SplitHostPort(addr)
				if err != nil {
					return nil, err
				}
				return dialer.DialContext(dctx, network, net.JoinHostPort(addrs[0], port))
			},
		},
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, errors.New("无法获取客户端元数据文档。")
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, cimdMaxBytes+1))
	if err != nil || len(raw) > cimdMaxBytes {
		return nil, errors.New("客户端元数据文档过大。")
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		return nil, err
	}
	return doc, nil
}

type cimdCacheEntry struct {
	client    OAuthClientRecord
	expiresAt time.Time
}

type clientResolver struct {
	store     *store.Store
	fetchCimd CimdFetcher
	now       func() time.Time
	mu        sync.Mutex
	cache     map[string]cimdCacheEntry
}

func newClientResolver(st *store.Store, fetcher CimdFetcher, nowFn func() time.Time) *clientResolver {
	if fetcher == nil {
		fetcher = defaultCimdFetch
	}
	if nowFn == nil {
		nowFn = time.Now
	}
	return &clientResolver{
		store:     st,
		fetchCimd: fetcher,
		now:       nowFn,
		cache:     make(map[string]cimdCacheEntry),
	}
}

func (cr *clientResolver) resolve(clientID string) *OAuthClientRecord {
	if clientID == "" {
		return nil
	}
	var rec *OAuthClientRecord
	_ = cr.store.WithLock(func() error {
		var id, name, urisJSON, method string
		var secretHash sql.NullString
		err := cr.store.DB.QueryRow(
			"SELECT id, name, redirect_uris, token_endpoint_auth_method, secret_hash FROM oauth_clients WHERE id=?",
			clientID,
		).Scan(&id, &name, &urisJSON, &method, &secretHash)
		if err != nil {
			return nil
		}
		var uris []string
		if json.Unmarshal([]byte(urisJSON), &uris) != nil {
			return nil
		}
		rec = &OAuthClientRecord{
			ID: id, Name: name, RedirectURIs: uris,
			TokenEndpointAuthMethod: method, SecretHash: secretHash.String,
		}
		return nil
	})
	if rec != nil {
		return rec
	}

	cimdURL, ok := isSafeCimdURL(clientID)
	if !ok {
		return nil
	}
	now := cr.now()
	cr.mu.Lock()
	if entry, found := cr.cache[clientID]; found && entry.expiresAt.After(now) {
		c := entry.client
		cr.mu.Unlock()
		return &c
	}
	cr.mu.Unlock()

	doc, err := cr.fetchCimd(cimdURL.String())
	if err != nil || doc == nil {
		return nil
	}
	if strVal(doc["client_id"]) != clientID {
		return nil
	}
	var uris []string
	switch v := doc["redirect_uris"].(type) {
	case []any:
		if len(v) == 0 || len(v) > 20 {
			return nil
		}
		uris = make([]string, 0, len(v))
		for _, item := range v {
			s, ok := item.(string)
			if !ok || len(s) > 2048 || !IsValidRedirectURI(s) {
				return nil
			}
			uris = append(uris, s)
		}
	case []string:
		if len(v) == 0 || len(v) > 20 {
			return nil
		}
		uris = make([]string, 0, len(v))
		for _, s := range v {
			if len(s) > 2048 || !IsValidRedirectURI(s) {
				return nil
			}
			uris = append(uris, s)
		}
	default:
		return nil
	}
	name := strings.TrimSpace(strVal(doc["client_name"]))
	if name == "" {
		name = cimdURL.Hostname()
	}
	if len([]rune(name)) > 100 {
		return nil
	}
	client := OAuthClientRecord{
		ID: clientID, Name: name, RedirectURIs: uris, TokenEndpointAuthMethod: "none",
	}
	cr.mu.Lock()
	if len(cr.cache) >= cimdCacheMaxEntries {
		for k, e := range cr.cache {
			if !e.expiresAt.After(now) {
				delete(cr.cache, k)
			}
		}
		if len(cr.cache) >= cimdCacheMaxEntries {
			for k := range cr.cache {
				delete(cr.cache, k)
				break
			}
		}
	}
	cr.cache[clientID] = cimdCacheEntry{client: client, expiresAt: now.Add(cimdCacheTTL)}
	cr.mu.Unlock()
	return &client
}

func (m *OAuthManager) handleRegisterClient(w http.ResponseWriter, r *http.Request) {
	setOAuthCORS(w, true)
	ip := httpx.ClientIPFromRequest(r, m.svc.deps.TrustProxy)
	if !m.dcrLimiter.Allowed(ip) {
		sendOAuthError(w, 429, "too_many_requests", "注册请求过于频繁，请稍后再试。")
		return
	}
	raw, err := io.ReadAll(io.LimitReader(r.Body, 64<<10+1))
	if err != nil || len(raw) > 64<<10 {
		sendOAuthError(w, 400, "invalid_client_metadata", "客户端元数据无效。")
		return
	}
	var in struct {
		ClientName              *string  `json:"client_name"`
		RedirectURIs            []string `json:"redirect_uris"`
		TokenEndpointAuthMethod string   `json:"token_endpoint_auth_method"`
	}
	if json.Unmarshal(raw, &in) != nil || len(in.RedirectURIs) == 0 || len(in.RedirectURIs) > 20 {
		sendOAuthError(w, 400, "invalid_client_metadata", "客户端元数据无效。")
		return
	}
	method := nonEmptyOr(in.TokenEndpointAuthMethod, "none")
	if method != "none" && method != "client_secret_post" && method != "client_secret_basic" {
		sendOAuthError(w, 400, "invalid_client_metadata", "不支持的 token_endpoint_auth_method。")
		return
	}
	for _, uri := range in.RedirectURIs {
		if uri == "" || len(uri) > 2048 || !IsValidRedirectURI(uri) {
			sendOAuthError(w, 400, "invalid_redirect_uri", "回调地址必须为 HTTPS 或本机回环 HTTP，且不能包含片段 #。")
			return
		}
	}
	clientName := ""
	if in.ClientName != nil {
		clientName = strings.TrimSpace(*in.ClientName)
		if clientName == "" || len([]rune(clientName)) > 100 {
			sendOAuthError(w, 400, "invalid_client_metadata", "client_name 必须为 1-100 个字符。")
			return
		}
	} else {
		if u, err := url.Parse(in.RedirectURIs[0]); err == nil {
			clientName = u.Hostname()
		}
	}

	now := m.svc.deps.Now()
	clientID := "mcp_" + httpx.RandomSecret()[:18]
	var clientSecret string
	var secretHashArg any
	if method != "none" {
		clientSecret = "mcp_sec_" + httpx.RandomSecret()
		secretHashArg = httpx.SHA256Hex(clientSecret)
	}
	urisJSON, _ := json.Marshal(in.RedirectURIs)
	var limitErr bool
	err = m.svc.deps.Store.Transaction(func(tx *sql.Tx) error {
		var total int
		if err := tx.QueryRow("SELECT COUNT(*) FROM oauth_clients").Scan(&total); err != nil {
			return err
		}
		if total >= maxOAuthClients {
			limitErr = true
			return nil
		}
		_, err := tx.Exec(
			"INSERT INTO oauth_clients(id,name,redirect_uris,token_endpoint_auth_method,secret_hash,created_at) VALUES(?,?,?,?,?,?)",
			clientID, clientName, string(urisJSON), method, secretHashArg, now.UTC().Format("2006-01-02T15:04:05.000Z"),
		)
		return err
	})
	if err != nil {
		sendOAuthError(w, 500, "server_error", "客户端注册失败。")
		return
	}
	if limitErr {
		sendOAuthError(w, 429, "too_many_requests", "已注册客户端数量达到上限。")
		return
	}
	m.dcrLimiter.Record(ip)

	resp := map[string]any{
		"client_id":                  clientID,
		"client_name":                clientName,
		"redirect_uris":              in.RedirectURIs,
		"token_endpoint_auth_method": method,
		"grant_types":                []string{"authorization_code", "refresh_token"},
		"response_types":             []string{"code"},
		"client_id_issued_at":        now.Unix(),
	}
	if clientSecret != "" {
		resp["client_secret"] = clientSecret
		resp["client_secret_expires_at"] = 0
	}
	httpx.WriteJSON(w, http.StatusCreated, resp)
}

func extractClientCredentials(r *http.Request, body map[string]string) ExtractedClientCredentials {
	var basicID, basicSecret string
	usedBasic := false
	auth := r.Header.Get("Authorization")
	if len(auth) > 6 && strings.EqualFold(auth[:6], "Basic ") {
		if decoded, err := base64.StdEncoding.DecodeString(strings.TrimSpace(auth[6:])); err == nil {
			s := string(decoded)
			if sep := strings.IndexByte(s, ':'); sep >= 0 {
				if u, err := url.QueryUnescape(s[:sep]); err == nil {
					basicID = u
				} else {
					basicID = s[:sep]
				}
				if p, err := url.QueryUnescape(s[sep+1:]); err == nil {
					basicSecret = p
				} else {
					basicSecret = s[sep+1:]
				}
				usedBasic = true
			}
		}
	}
	bodyID := body["client_id"]
	bodySecret := body["client_secret"]
	if usedBasic && basicID != "" && bodyID != "" && basicID != bodyID {
		return ExtractedClientCredentials{Conflict: true, UsedBasic: true}
	}
	cid := basicID
	if cid == "" {
		cid = bodyID
	}
	csec := basicSecret
	if csec == "" {
		csec = bodySecret
	}
	return ExtractedClientCredentials{ClientID: cid, ClientSecret: csec, UsedBasic: usedBasic}
}

func verifyClientSecret(client *OAuthClientRecord, clientSecret string, usedBasic bool) bool {
	if client == nil || client.TokenEndpointAuthMethod == "none" {
		return true
	}
	if client.TokenEndpointAuthMethod == "client_secret_basic" && !usedBasic {
		return false
	}
	if client.SecretHash == "" || clientSecret == "" {
		return false
	}
	return SafeEqual(httpx.SHA256Hex(clientSecret), client.SecretHash)
}
