package mcp_test

import (
	"bytes"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/liu-zhengdong/heinote/backend/internal/chatnet"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/mcp"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

type mcpTestEnv struct {
	st            *store.Store
	svc           *mcp.Service
	chat          *chatnet.Service
	mux           *http.ServeMux
	alice         store.User
	bob           store.User
	writeToken    string
	readToken     string
	deviceToken   string
	deviceTokenID string
	sessionUser   *store.User
	importBusy    atomic.Bool
}

func newMCPTestEnv(t *testing.T, cimd mcp.CimdFetcher) *mcpTestEnv {
	t.Helper()
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	aliceID := httpx.NewUUID()
	bobID := httpx.NewUUID()
	writeRaw := "hnt_" + httpx.RandomSecret()
	readRaw := "hnt_" + httpx.RandomSecret()
	devRaw := "hnt_" + httpx.RandomSecret()
	devTokID := httpx.NewUUID()

	if err := st.Transaction(func(tx *sql.Tx) error {
		now := httpx.NowISO()
		for _, u := range []struct{ id, handle, name, role string }{
			{aliceID, "alice", "Alice", "admin"},
			{bobID, "bob", "Bob", "user"},
		} {
			if _, err := tx.Exec(
				"INSERT INTO users(id,handle,display_name,password,site_role,created_at) VALUES(?,?,?,?,?,?)",
				u.id, u.handle, u.name, "", u.role, now,
			); err != nil {
				return err
			}
		}
		if _, err := tx.Exec(
			"INSERT INTO tokens(id,hash,user_id,name,access,created_at) VALUES(?,?,?,?,?,?)",
			httpx.NewUUID(), httpx.SHA256Hex(writeRaw), aliceID, "write-cli", "write", now,
		); err != nil {
			return err
		}
		if _, err := tx.Exec(
			"INSERT INTO tokens(id,hash,user_id,name,access,created_at) VALUES(?,?,?,?,?,?)",
			httpx.NewUUID(), httpx.SHA256Hex(readRaw), aliceID, "read-cli", "read", now,
		); err != nil {
			return err
		}
		if _, err := tx.Exec(
			"INSERT INTO tokens(id,hash,user_id,name,access,created_at,device_id,device_name) VALUES(?,?,?,?,?,?,?,?)",
			devTokID, httpx.SHA256Hex(devRaw), aliceID, "runner-mac", "write", now, "dev-mac-1", "Mac Mini",
		); err != nil {
			return err
		}
		return nil
	}); err != nil {
		t.Fatalf("seed db: %v", err)
	}

	alice, _ := st.UserByID(aliceID)
	bob, _ := st.UserByID(bobID)
	env := &mcpTestEnv{
		st:            st,
		mux:           http.NewServeMux(),
		alice:         *alice,
		bob:           *bob,
		writeToken:    writeRaw,
		readToken:     readRaw,
		deviceToken:   devRaw,
		deviceTokenID: devTokID,
		sessionUser:   alice,
	}

	resolveActor := func(r *http.Request) (store.Actor, error) {
		auth := strings.TrimSpace(r.Header.Get("Authorization"))
		if strings.HasPrefix(strings.ToLower(auth), "bearer ") {
			tok := strings.TrimSpace(auth[7:])
			if env.svc != nil {
				if a := env.svc.ResolveDelegatedToken(tok); a != nil {
					return *a, nil
				}
			}
			a, err := st.ResolveBearerActor(tok)
			if err != nil {
				return store.Actor{}, err
			}
			if a != nil {
				return *a, nil
			}
			return store.Actor{}, httpx.Fail(401, "无效令牌。", "unauthorized")
		}
		if r.Header.Get("X-Test-Session") == "alice" && env.sessionUser != nil {
			return store.Actor{User: *env.sessionUser}, nil
		}
		return store.Actor{}, httpx.Fail(401, "请先登录。", "unauthorized")
	}

	env.chat = chatnet.Register(env.mux, chatnet.Deps{
		Store: st,
		Actor: resolveActor,
	})
	env.svc = mcp.Register(env.mux, mcp.Deps{
		Store:   st,
		Chatnet: env.chat,
		Actor:   resolveActor,
		SessionUser: func(r *http.Request) *store.User {
			if r.Header.Get("X-Test-Session") == "alice" {
				return env.sessionUser
			}
			return nil
		},
		ImportCommitting: func() bool { return env.importBusy.Load() },
		CimdFetcher:      cimd,
		PublicURL:        "https://notes.example.com",
		AppName:          "heinote",
		AppVersion:       "0.2.0",
	})
	env.svc.Start()
	t.Cleanup(func() {
		env.svc.Stop()
		env.chat.Stop()
	})
	return env
}

func doReq(t *testing.T, h http.Handler, method, path string, body any, headers map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	var r io.Reader
	if s, ok := body.(string); ok {
		r = strings.NewReader(s)
	} else if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			t.Fatalf("marshal body: %v", err)
		}
		r = bytes.NewReader(b)
	}
	req := httptest.NewRequest(method, path, r)
	if _, isStr := body.(string); !isStr && body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func pkceS256(verifier string) string {
	sum := sha256.Sum256([]byte(verifier))
	return base64.RawURLEncoding.EncodeToString(sum[:])
}

func TestOAuthFullLifecycleAndReplayProtection(t *testing.T) {
	t.Parallel()
	cimdCalls := 0
	env := newMCPTestEnv(t, func(rawURL string) (map[string]any, error) {
		cimdCalls++
		return map[string]any{
			"client_id":                  rawURL,
			"client_name":                "CIMD Client",
			"redirect_uris":              []string{"https://client.example.org/cb"},
			"token_endpoint_auth_method": "none",
		}, nil
	})

	// 1. Metadata endpoints + 401 WWW-Authenticate on /mcp
	rec := doReq(t, env.mux, "GET", "/.well-known/oauth-protected-resource", nil, nil)
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), "https://notes.example.com/mcp") {
		t.Fatalf("protected resource metadata failed: %d %s", rec.Code, rec.Body.String())
	}
	rec = doReq(t, env.mux, "GET", "/.well-known/oauth-authorization-server", nil, nil)
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), "client_id_metadata_document_supported") {
		t.Fatalf("auth server metadata failed: %d %s", rec.Code, rec.Body.String())
	}
	unauth := doReq(t, env.mux, "POST", "/mcp", map[string]any{"jsonrpc": "2.0", "id": 1, "method": "ping"}, nil)
	if unauth.Code != 401 || !strings.Contains(unauth.Header().Get("WWW-Authenticate"), "resource_metadata=") {
		t.Fatalf("expected 401 with WWW-Authenticate, got %d %q", unauth.Code, unauth.Header().Get("WWW-Authenticate"))
	}

	// 2. DCR validation: reject non-HTTPS non-loopback & fragment
	badReg := doReq(t, env.mux, "POST", "/oauth/register", map[string]any{
		"client_name":   "Evil",
		"redirect_uris": []string{"http://evil.example.com/cb"},
	}, nil)
	if badReg.Code != 400 {
		t.Fatalf("expected 400 for non-https redirect_uri, got %d", badReg.Code)
	}
	fragReg := doReq(t, env.mux, "POST", "/oauth/register", map[string]any{
		"client_name":   "Frag",
		"redirect_uris": []string{"http://127.0.0.1:8080/cb#frag"},
	}, nil)
	if fragReg.Code != 400 {
		t.Fatalf("expected 400 for fragment redirect_uri, got %d", fragReg.Code)
	}

	// Valid DCR loopback client
	regRec := doReq(t, env.mux, "POST", "/oauth/register", map[string]any{
		"client_name":                "Local CLI",
		"redirect_uris":              []string{"http://127.0.0.1:9999/callback"},
		"token_endpoint_auth_method": "none",
	}, nil)
	if regRec.Code != 201 {
		t.Fatalf("DCR failed: %d %s", regRec.Code, regRec.Body.String())
	}
	var regResp struct {
		ClientID string `json:"client_id"`
	}
	_ = json.Unmarshal(regRec.Body.Bytes(), &regResp)
	if !strings.HasPrefix(regResp.ClientID, "mcp_") {
		t.Fatalf("unexpected client_id: %q", regResp.ClientID)
	}

	// 3. Authorize -> requires S256 PKCE
	verifier := "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~"
	challenge := pkceS256(verifier)
	authQuery := url.Values{
		"response_type":         {"code"},
		"client_id":             {regResp.ClientID},
		"redirect_uri":          {"http://127.0.0.1:9999/callback"},
		"code_challenge":        {challenge},
		"code_challenge_method": {"S256"},
		"scope":                 {"read write"},
		"state":                 {"st-123"},
		"resource":              {"https://notes.example.com/mcp"},
	}
	authRec := doReq(t, env.mux, "GET", "/oauth/authorize?"+authQuery.Encode(), nil, nil)
	if authRec.Code != 302 {
		t.Fatalf("authorize expected 302, got %d %s", authRec.Code, authRec.Body.String())
	}
	loc, err := url.Parse(authRec.Header().Get("Location"))
	if err != nil {
		t.Fatalf("bad Location: %v", err)
	}
	reqID := loc.Query().Get("oauth_request")
	if reqID == "" {
		t.Fatalf("missing oauth_request in redirect: %s", loc.String())
	}

	// Inspect & approve as Alice
	getReq := doReq(t, env.mux, "GET", "/api/oauth/requests/"+reqID, nil, map[string]string{"X-Test-Session": "alice"})
	if getReq.Code != 200 || !strings.Contains(getReq.Body.String(), "Local CLI") {
		t.Fatalf("get oauth request failed: %d %s", getReq.Code, getReq.Body.String())
	}
	decRec := doReq(t, env.mux, "POST", "/api/oauth/requests/"+reqID+"/decision", map[string]any{
		"approve": true,
		"access":  "write",
	}, map[string]string{"X-Test-Session": "alice"})
	if decRec.Code != 200 {
		t.Fatalf("approve oauth request failed: %d %s", decRec.Code, decRec.Body.String())
	}
	var decResp struct {
		RedirectTo string `json:"redirectTo"`
	}
	_ = json.Unmarshal(decRec.Body.Bytes(), &decResp)
	cbURL, _ := url.Parse(decResp.RedirectTo)
	code := cbURL.Query().Get("code")
	if code == "" || cbURL.Query().Get("state") != "st-123" {
		t.Fatalf("unexpected callback url: %s", decResp.RedirectTo)
	}

	// 4. Token exchange with wrong PKCE verifier fails, valid succeeds
	badTok := doReq(t, env.mux, "POST", "/oauth/token", url.Values{
		"grant_type":    {"authorization_code"},
		"code":          {code},
		"redirect_uri":  {"http://127.0.0.1:9999/callback"},
		"client_id":     {regResp.ClientID},
		"code_verifier": {"wrong-verifier-value-that-is-long-enough-for-pkce-check-123456"},
	}.Encode(), map[string]string{"Content-Type": "application/x-www-form-urlencoded"})
	if badTok.Code != 400 {
		t.Fatalf("expected 400 on wrong PKCE verifier, got %d %s", badTok.Code, badTok.Body.String())
	}

	tokForm := url.Values{
		"grant_type":    {"authorization_code"},
		"code":          {code},
		"redirect_uri":  {"http://127.0.0.1:9999/callback"},
		"client_id":     {regResp.ClientID},
		"code_verifier": {verifier},
		"resource":      {"https://notes.example.com/mcp"},
	}
	tokRec := doReq(t, env.mux, "POST", "/oauth/token", tokForm.Encode(), map[string]string{
		"Content-Type": "application/x-www-form-urlencoded",
	})
	if tokRec.Code != 200 {
		t.Fatalf("token exchange failed: %d %s", tokRec.Code, tokRec.Body.String())
	}
	var tokResp struct {
		AccessToken  string `json:"access_token"`
		RefreshToken string `json:"refresh_token"`
		Scope        string `json:"scope"`
	}
	_ = json.Unmarshal(tokRec.Body.Bytes(), &tokResp)
	if !strings.HasPrefix(tokResp.AccessToken, "notes_mcp_") || !strings.HasPrefix(tokResp.RefreshToken, "notes_rt_") {
		t.Fatalf("unexpected oauth tokens: %+v", tokResp)
	}

	// Token works on /mcp
	pingRec := doReq(t, env.mux, "POST", "/mcp", map[string]any{"jsonrpc": "2.0", "id": 1, "method": "ping"}, map[string]string{
		"Authorization": "Bearer " + tokResp.AccessToken,
	})
	if pingRec.Code != 200 {
		t.Fatalf("oauth access token rejected by /mcp: %d %s", pingRec.Code, pingRec.Body.String())
	}

	// 5. Refresh token rotation
	refRec := doReq(t, env.mux, "POST", "/oauth/token", map[string]any{
		"grant_type":    "refresh_token",
		"refresh_token": tokResp.RefreshToken,
		"client_id":     regResp.ClientID,
	}, nil)
	if refRec.Code != 200 {
		t.Fatalf("refresh token failed: %d %s", refRec.Code, refRec.Body.String())
	}
	var refResp struct {
		AccessToken  string `json:"access_token"`
		RefreshToken string `json:"refresh_token"`
	}
	_ = json.Unmarshal(refRec.Body.Bytes(), &refResp)
	if refResp.AccessToken == tokResp.AccessToken || refResp.RefreshToken == tokResp.RefreshToken {
		t.Fatalf("refresh rotation did not mint new tokens")
	}

	// Old access token no longer works, new access token works
	oldPing := doReq(t, env.mux, "POST", "/mcp", map[string]any{"jsonrpc": "2.0", "id": 2, "method": "ping"}, map[string]string{
		"Authorization": "Bearer " + tokResp.AccessToken,
	})
	if oldPing.Code != 401 {
		t.Fatalf("expected old access token revoked after refresh, got %d", oldPing.Code)
	}
	newPing := doReq(t, env.mux, "POST", "/mcp", map[string]any{"jsonrpc": "2.0", "id": 3, "method": "ping"}, map[string]string{
		"Authorization": "Bearer " + refResp.AccessToken,
	})
	if newPing.Code != 200 {
		t.Fatalf("refreshed access token failed: %d %s", newPing.Code, newPing.Body.String())
	}

	// 6. Replay of authorization code MUST revoke the entire grant (including refreshed token!)
	replayRec := doReq(t, env.mux, "POST", "/oauth/token", tokForm.Encode(), map[string]string{
		"Content-Type": "application/x-www-form-urlencoded",
	})
	if replayRec.Code != 400 {
		t.Fatalf("expected 400 on code replay, got %d", replayRec.Code)
	}
	afterReplay := doReq(t, env.mux, "POST", "/mcp", map[string]any{"jsonrpc": "2.0", "id": 4, "method": "ping"}, map[string]string{
		"Authorization": "Bearer " + refResp.AccessToken,
	})
	if afterReplay.Code != 401 {
		t.Fatalf("expected grant revoked after code replay, got %d", afterReplay.Code)
	}

	// 7. CIMD client resolution + cache hit
	cimdURL := "https://client.example.org/oauth/client.json"
	cimdQ := url.Values{
		"response_type":         {"code"},
		"client_id":             {cimdURL},
		"redirect_uri":          {"https://client.example.org/cb"},
		"code_challenge":        {challenge},
		"code_challenge_method": {"S256"},
	}
	c1 := doReq(t, env.mux, "GET", "/oauth/authorize?"+cimdQ.Encode(), nil, nil)
	c2 := doReq(t, env.mux, "GET", "/oauth/authorize?"+cimdQ.Encode(), nil, nil)
	if c1.Code != 302 || c2.Code != 302 || cimdCalls != 1 {
		t.Fatalf("expected cached CIMD fetch (calls=1), got c1=%d c2=%d calls=%d", c1.Code, c2.Code, cimdCalls)
	}
}

func mcpCall(t *testing.T, h http.Handler, token, toolName string, args map[string]any) (map[string]any, bool) {
	t.Helper()
	rec := doReq(t, h, "POST", "/mcp", map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"method":  "tools/call",
		"params": map[string]any{
			"name":      toolName,
			"arguments": args,
		},
	}, map[string]string{"Authorization": "Bearer " + token})
	if rec.Code != 200 {
		t.Fatalf("tools/call %s HTTP %d: %s", toolName, rec.Code, rec.Body.String())
	}
	var env struct {
		Result struct {
			Content []struct {
				Text string `json:"text"`
			} `json:"content"`
			IsError bool `json:"isError"`
		} `json:"result"`
		Error any `json:"error"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &env); err != nil {
		t.Fatalf("decode rpc resp: %v (%s)", err, rec.Body.String())
	}
	if env.Error != nil {
		t.Fatalf("tools/call %s rpc error: %v", toolName, env.Error)
	}
	if len(env.Result.Content) == 0 {
		return nil, env.Result.IsError
	}
	var payload map[string]any
	if json.Unmarshal([]byte(env.Result.Content[0].Text), &payload) != nil {
		payload = map[string]any{"raw": env.Result.Content[0].Text}
	}
	return payload, env.Result.IsError
}

func TestMCPJSONRPCAndToolsEndToEnd(t *testing.T) {
	t.Parallel()
	env := newMCPTestEnv(t, nil)

	// HTTP verbs: OPTIONS 204, GET 405, DELETE 204
	if r := doReq(t, env.mux, "OPTIONS", "/mcp", nil, nil); r.Code != 204 {
		t.Fatalf("OPTIONS /mcp = %d", r.Code)
	}
	if r := doReq(t, env.mux, "GET", "/mcp", nil, map[string]string{"Authorization": "Bearer " + env.writeToken}); r.Code != 405 {
		t.Fatalf("GET /mcp = %d", r.Code)
	}
	if r := doReq(t, env.mux, "DELETE", "/mcp", nil, map[string]string{"Authorization": "Bearer " + env.writeToken}); r.Code != 204 {
		t.Fatalf("DELETE /mcp = %d", r.Code)
	}

	// initialize + notification 202 + batch
	initRec := doReq(t, env.mux, "POST", "/mcp", map[string]any{
		"jsonrpc": "2.0", "id": 1, "method": "initialize",
		"params": map[string]any{"protocolVersion": "2025-03-26"},
	}, map[string]string{"Authorization": "Bearer " + env.writeToken})
	if initRec.Code != 200 || !strings.Contains(initRec.Body.String(), `"protocolVersion":"2025-03-26"`) {
		t.Fatalf("initialize failed: %d %s", initRec.Code, initRec.Body.String())
	}
	notifRec := doReq(t, env.mux, "POST", "/mcp", map[string]any{
		"jsonrpc": "2.0", "method": "notifications/initialized",
	}, map[string]string{"Authorization": "Bearer " + env.writeToken})
	if notifRec.Code != 202 {
		t.Fatalf("notification expected 202, got %d", notifRec.Code)
	}

	// tools/list write (14) vs read-only (8)
	writeList := doReq(t, env.mux, "POST", "/mcp", map[string]any{"jsonrpc": "2.0", "id": 2, "method": "tools/list"}, map[string]string{
		"Authorization": "Bearer " + env.writeToken,
	})
	readList := doReq(t, env.mux, "POST", "/mcp", map[string]any{"jsonrpc": "2.0", "id": 3, "method": "tools/list"}, map[string]string{
		"Authorization": "Bearer " + env.readToken,
	})
	var wl, rl struct {
		Result struct {
			Tools []struct{ Name string } `json:"tools"`
		} `json:"result"`
	}
	_ = json.Unmarshal(writeList.Body.Bytes(), &wl)
	_ = json.Unmarshal(readList.Body.Bytes(), &rl)
	if len(wl.Result.Tools) != 14 || len(rl.Result.Tools) != 8 {
		t.Fatalf("unexpected tool counts: write=%d read=%d", len(wl.Result.Tools), len(rl.Result.Tools))
	}

	// Read-only token calling write tool returns isError=true
	_, isErr := mcpCall(t, env.mux, env.readToken, "create_page", map[string]any{"title": "Nope"})
	if !isErr {
		t.Fatalf("expected read-only create_page to fail with isError=true")
	}

	// create_page -> read_page -> edit_page (append & rename) -> list_pages -> search
	created, isErr := mcpCall(t, env.mux, env.writeToken, "create_page", map[string]any{
		"title":    "架构方案",
		"markdown": "第一段关键设计说明。",
	})
	if isErr {
		t.Fatalf("create_page failed: %v", created)
	}
	pageID, _ := created["id"].(string)
	if pageID == "" {
		t.Fatalf("missing page id: %v", created)
	}

	edited, isErr := mcpCall(t, env.mux, env.writeToken, "edit_page", map[string]any{
		"pageId":   pageID,
		"action":   "append",
		"markdown": "第二段补充测试内容。",
	})
	if isErr || edited["id"] != pageID {
		t.Fatalf("edit_page append failed: %v", edited)
	}

	readBack, isErr := mcpCall(t, env.mux, env.writeToken, "read_page", map[string]any{"pageId": pageID})
	if isErr {
		t.Fatalf("read_page failed: %v", readBack)
	}
	md, _ := readBack["markdown"].(string)
	if !strings.Contains(md, "第一段关键设计说明") || !strings.Contains(md, "第二段补充测试内容") {
		t.Fatalf("read_page markdown mismatch: %q", md)
	}

	listed, isErr := mcpCall(t, env.mux, env.writeToken, "list_pages", map[string]any{})
	if isErr {
		t.Fatalf("list_pages failed: %v", listed)
	}
	pages, _ := listed["pages"].([]any)
	if len(pages) < 1 {
		t.Fatalf("list_pages returned empty: %v", listed)
	}

	searched, isErr := mcpCall(t, env.mux, env.writeToken, "search", map[string]any{"query": "架构方案"})
	if isErr {
		t.Fatalf("search failed: %v", searched)
	}
	hits, _ := searched["hits"].([]any)
	if len(hits) < 1 {
		t.Fatalf("search did not find created page: %v", searched)
	}

	// Memos & Todos
	memo, isErr := mcpCall(t, env.mux, env.writeToken, "save_memo", map[string]any{
		"markdown": "一条闪念记录 #工作",
	})
	if isErr || memo["id"] == "" {
		t.Fatalf("save_memo failed: %v", memo)
	}
	memos, isErr := mcpCall(t, env.mux, env.writeToken, "list_memos", map[string]any{})
	if isErr || len(memos["memos"].([]any)) < 1 {
		t.Fatalf("list_memos failed: %v", memos)
	}

	todo, isErr := mcpCall(t, env.mux, env.writeToken, "save_todo", map[string]any{
		"title": "完成 Wave 5 单测",
		"color": "blue",
	})
	if isErr || todo["id"] == "" {
		t.Fatalf("save_todo failed: %v", todo)
	}
	todos, isErr := mcpCall(t, env.mux, env.writeToken, "list_todos", map[string]any{})
	if isErr || len(todos["todos"].([]any)) < 1 {
		t.Fatalf("list_todos failed: %v", todos)
	}

	// Page Chat & List Agents
	chatPost, isErr := mcpCall(t, env.mux, env.writeToken, "post_page_chat", map[string]any{
		"pageId": pageID,
		"action": "send",
		"body":   "MCP 留言测试",
	})
	if isErr {
		t.Fatalf("post_page_chat failed: %v", chatPost)
	}
	chatList, isErr := mcpCall(t, env.mux, env.writeToken, "list_page_chat", map[string]any{"pageId": pageID})
	if isErr || len(chatList["messages"].([]any)) < 1 {
		t.Fatalf("list_page_chat failed: %v", chatList)
	}
	agents, isErr := mcpCall(t, env.mux, env.writeToken, "list_agents", map[string]any{})
	if isErr || agents == nil {
		t.Fatalf("list_agents failed: %v", agents)
	}

	// ImportCommitting blocks write tools
	env.importBusy.Store(true)
	_, isErr = mcpCall(t, env.mux, env.writeToken, "create_page", map[string]any{"title": "Blocked"})
	if !isErr {
		t.Fatalf("expected create_page blocked during ImportCommitting")
	}
	env.importBusy.Store(false)

	// Batch >20 rejected with -32600
	bigBatch := make([]map[string]any, 21)
	for i := range bigBatch {
		bigBatch[i] = map[string]any{"jsonrpc": "2.0", "id": i + 1, "method": "ping"}
	}
	batchRec := doReq(t, env.mux, "POST", "/mcp", bigBatch, map[string]string{
		"Authorization": "Bearer " + env.writeToken,
	})
	if !strings.Contains(batchRec.Body.String(), "-32600") {
		t.Fatalf("expected -32600 for batch > 20, got %s", batchRec.Body.String())
	}
}
