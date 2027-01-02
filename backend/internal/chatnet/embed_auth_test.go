package chatnet_test

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/chatnet"
)

func TestEmbedSessionLifecycleAndBoundaries(t *testing.T) {
	t.Parallel()
	h := newTestHarness(t, true)

	// 1. Browser session (no token) rejected
	resp, _ := h.doReq("POST", "/api/v1/embed/tickets", map[string]any{"origin": "https://portal.example.com"}, nil, h.aliceSess)
	if resp.StatusCode != 403 {
		t.Fatalf("expected 403 for browser session, got %d", resp.StatusCode)
	}

	// 2. Token without embed=1 rejected
	resp, _ = h.doReq("POST", "/api/v1/embed/tickets", map[string]any{"origin": "https://portal.example.com"}, map[string]string{
		"Authorization": "Bearer " + h.aliceTokRaw,
	}, "")
	if resp.StatusCode != 403 {
		t.Fatalf("expected 403 for non-embed token, got %d", resp.StatusCode)
	}

	// 3. Mismatched Origin header vs body origin rejected
	resp, _ = h.doReq("POST", "/api/v1/embed/tickets", map[string]any{"origin": "https://other.example.com"}, map[string]string{
		"Authorization": "Bearer " + h.aliceEmbedRaw,
		"Origin":        "https://portal.example.com",
	}, "")
	if resp.StatusCode != 400 {
		t.Fatalf("expected 400 for mismatched origins, got %d", resp.StatusCode)
	}

	// 4. Valid ticket mint
	resp, raw := h.doReq("POST", "/api/v1/embed/tickets", map[string]any{"origin": "https://portal.example.com"}, map[string]string{
		"Authorization": "Bearer " + h.aliceEmbedRaw,
		"Origin":        "https://portal.example.com",
	}, "")
	if resp.StatusCode != 201 {
		t.Fatalf("expected 201, got %d: %s", resp.StatusCode, raw)
	}
	ticket := decodeMap(t, raw)["ticket"].(string)
	if ticket == "" {
		t.Fatal("empty ticket")
	}

	// 5. Reject non-iframe Sec-Fetch-Dest (ticket consumed on attempt, mint fresh)
	resp, _ = h.doReq("GET", "/api/v1/embed/session?t="+ticket, nil, map[string]string{
		"Sec-Fetch-Dest": "document",
		"Referer":        "https://portal.example.com/app",
	}, "")
	if resp.StatusCode != 403 {
		t.Fatalf("expected 403 for non-iframe, got %d", resp.StatusCode)
	}
	// Replay of consumed ticket returns 401
	resp, _ = h.doReq("GET", "/api/v1/embed/session?t="+ticket, nil, map[string]string{
		"Sec-Fetch-Dest": "iframe",
		"Referer":        "https://portal.example.com/app",
	}, "")
	if resp.StatusCode != 401 {
		t.Fatalf("expected 401 on replay, got %d", resp.StatusCode)
	}

	// 6. Mint fresh ticket & redeem with wrong Referer -> 403
	_, raw = h.doReq("POST", "/api/v1/embed/tickets", map[string]any{"origin": "https://portal.example.com"}, map[string]string{
		"Authorization": "Bearer " + h.aliceEmbedRaw,
	}, "")
	ticket2 := decodeMap(t, raw)["ticket"].(string)
	resp, _ = h.doReq("GET", "/api/v1/embed/session?t="+ticket2, nil, map[string]string{
		"Sec-Fetch-Dest": "iframe",
		"Referer":        "https://evil.example.com/",
	}, "")
	if resp.StatusCode != 403 {
		t.Fatalf("expected 403 for wrong referer, got %d", resp.StatusCode)
	}

	// 7. Mint & valid iframe redeem -> 302 + Partitioned cookie + CSP frame-ancestors
	_, raw = h.doReq("POST", "/api/v1/embed/tickets", map[string]any{"origin": "https://portal.example.com"}, map[string]string{
		"Authorization": "Bearer " + h.aliceEmbedRaw,
	}, "")
	ticket3 := decodeMap(t, raw)["ticket"].(string)
	resp, _ = h.doReq("GET", "/api/v1/embed/session?t="+ticket3, nil, map[string]string{
		"Sec-Fetch-Dest": "iframe",
		"Referer":        "https://portal.example.com/embed",
	}, "")
	if resp.StatusCode != 302 {
		t.Fatalf("expected 302, got %d", resp.StatusCode)
	}
	if csp := resp.Header.Get("Content-Security-Policy"); csp != "frame-ancestors 'self' https://portal.example.com" {
		t.Fatalf("unexpected CSP: %q", csp)
	}
	setCookie := resp.Header.Get("Set-Cookie")
	if !strings.Contains(setCookie, "notes_embed=") || !strings.Contains(setCookie, "Partitioned") {
		t.Fatalf("expected Partitioned notes_embed cookie, got %q", setCookie)
	}
	cookieVal := strings.Split(strings.Split(setCookie, ";")[0], "=")[1]

	// 8. Verify Resolve / FrameOrigin / ActorFor / Denied boundary
	mkReq := func(method, path string) *http.Request {
		r := httptest.NewRequest(method, "https://notes.local"+path, nil)
		r.Header.Set("Cookie", "notes_embed="+cookieVal)
		return r
	}
	if origin := h.svc.FrameOrigin(mkReq("GET", "/")); origin != "https://portal.example.com" {
		t.Fatalf("FrameOrigin mismatch: %q", origin)
	}
	actor, err := h.svc.ActorFor(mkReq("POST", "/api/records/batch"))
	if err != nil || actor == nil || actor.TokenID != h.aliceEmbedID {
		t.Fatalf("expected embed actor on /api/records/batch, got actor=%+v err=%v", actor, err)
	}
	if _, err := h.svc.ActorFor(mkReq("GET", "/api/v1/pages")); err == nil {
		t.Fatal("expected embed session to be denied on /api/v1/pages")
	}
	if _, err := h.svc.ActorFor(mkReq("GET", "/api/tokens")); err == nil {
		t.Fatal("expected embed session to be denied on /api/tokens")
	}
	if h.svc.Denied("/api/tokens/abc/avatar/x.webp", "GET") {
		t.Fatal("expected token avatar GET to be allowed for embed sessions")
	}
	if h.svc.Denied("/api/spaces/space-1/presence", "POST") {
		t.Fatal("expected space presence POST to be allowed for embed sessions")
	}
	if !h.svc.Denied("/api/admin/users", "GET") || !h.svc.Denied("/api/knowledge-bases", "GET") {
		t.Fatal("expected admin and knowledge-bases to be denied for embed sessions")
	}
}

func TestAgentAuthRequestsFlow(t *testing.T) {
	t.Parallel()
	h := newTestHarness(t, true)
	avatarData := makeTinyPNGDataURL(t)

	// 1. SSRF metadata webhookUrl blocked even when allowPrivateNet=true
	resp, _ := h.doReq("POST", "/api/v1/auth/requests", map[string]any{
		"name":       "BadAgent",
		"webhookUrl": "http://169.254.169.254/latest/meta-data",
	}, nil, "")
	if resp.StatusCode != 400 {
		t.Fatalf("expected 400 SSRF block, got %d", resp.StatusCode)
	}

	// 2. Create auth request with avatarData + requestedScopes + webhookUrl
	resp, raw := h.doReq("POST", "/api/v1/auth/requests", map[string]any{
		"name":            "Claude Helper",
		"displayName":     "小帮手",
		"avatarData":      avatarData,
		"requestedScopes": []string{"personal", h.spaceID},
		"deviceId":        "mac-mini.01",
		"access":          "write",
		"webhookUrl":      "http://127.0.0.1:9999/hook",
		"webhookEvents":   []string{"chat.mention", "todo.created"},
	}, nil, "")
	if resp.StatusCode != 201 {
		t.Fatalf("expected 201, got %d: %s", resp.StatusCode, raw)
	}
	created := decodeMap(t, raw)
	reqID := created["id"].(string)
	if created["status"] != "pending" {
		t.Fatalf("expected pending, got %v", created["status"])
	}

	// 3. Poll while pending -> no token
	resp, raw = h.doReq("GET", "/api/v1/auth/requests/"+reqID, nil, nil, "")
	if resp.StatusCode != 200 {
		t.Fatalf("poll pending failed: %d", resp.StatusCode)
	}
	if _, hasTok := decodeMap(t, raw)["token"]; hasTok {
		t.Fatal("pending request must not expose token")
	}

	// 4. Alice claims -> Bob gets 404 on claim
	resp, raw = h.doReq("POST", "/api/auth/requests/"+reqID+"/claim", nil, nil, h.aliceSess)
	if resp.StatusCode != 200 {
		t.Fatalf("alice claim failed: %d: %s", resp.StatusCode, raw)
	}
	resp, _ = h.doReq("POST", "/api/auth/requests/"+reqID+"/claim", nil, nil, h.bobSess)
	if resp.StatusCode != 404 {
		t.Fatalf("expected 404 for Bob claiming Alice's request, got %d", resp.StatusCode)
	}

	// 5. Alice lists pending -> sees reqID
	resp, raw = h.doReq("GET", "/api/auth/requests", nil, nil, h.aliceSess)
	if resp.StatusCode != 200 {
		t.Fatalf("list pending failed: %d", resp.StatusCode)
	}
	reqs := decodeMap(t, raw)["requests"].([]any)
	if len(reqs) != 1 {
		t.Fatalf("expected 1 pending request, got %d", len(reqs))
	}

	// 6. Alice approves -> mints token, stores normalized upload avatar, generates webhookSecret
	resp, raw = h.doReq("POST", "/api/auth/requests/"+reqID+"/approve", map[string]any{}, nil, h.aliceSess)
	if resp.StatusCode != 200 {
		t.Fatalf("approve failed: %d: %s", resp.StatusCode, raw)
	}
	approved := decodeMap(t, raw)
	if approved["status"] != "approved" {
		t.Fatalf("expected approved, got %v", approved["status"])
	}
	if av, _ := approved["avatar"].(string); !strings.HasPrefix(av, "upload:") {
		t.Fatalf("expected uploaded avatar ref from avatarData, got %q", av)
	}

	// Double-approve returns 409
	resp, _ = h.doReq("POST", "/api/auth/requests/"+reqID+"/approve", map[string]any{}, nil, h.aliceSess)
	if resp.StatusCode != 409 {
		t.Fatalf("expected 409 on double approve, got %d", resp.StatusCode)
	}

	// 7. First poll returns token + webhookSecret ONCE
	resp, raw = h.doReq("GET", "/api/v1/auth/requests/"+reqID, nil, nil, "")
	if resp.StatusCode != 200 {
		t.Fatalf("poll approved failed: %d", resp.StatusCode)
	}
	firstPoll := decodeMap(t, raw)
	tok, _ := firstPoll["token"].(string)
	sec, _ := firstPoll["webhookSecret"].(string)
	if !strings.HasPrefix(tok, "notes_") || !strings.HasPrefix(sec, "whsec_") {
		t.Fatalf("expected token and webhookSecret on first poll, got %+v", firstPoll)
	}

	// Second poll omits one-time secrets
	resp, raw = h.doReq("GET", "/api/v1/auth/requests/"+reqID, nil, nil, "")
	secondPoll := decodeMap(t, raw)
	if _, hasTok := secondPoll["token"]; hasTok {
		t.Fatal("second poll must not expose token")
	}
	if _, hasSec := secondPoll["webhookSecret"]; hasSec {
		t.Fatal("second poll must not expose webhookSecret")
	}

	// 8. Deny flow
	_, raw = h.doReq("POST", "/api/v1/auth/requests", map[string]any{"name": "DenyMe"}, nil, "")
	denyID := decodeMap(t, raw)["id"].(string)
	resp, _ = h.doReq("POST", "/api/auth/requests/"+denyID+"/deny", nil, nil, h.aliceSess)
	if resp.StatusCode != 200 {
		t.Fatalf("deny failed: %d", resp.StatusCode)
	}
	_, raw = h.doReq("GET", "/api/v1/auth/requests/"+denyID, nil, nil, "")
	if decodeMap(t, raw)["status"] != "denied" {
		t.Fatalf("expected denied status, got %s", raw)
	}

	// 9. Expired request returns 410 on approve
	now := time.Now()
	hExp := newTestHarness(t, true, func(d *chatnet.Deps) {
		d.AuthRequestTTL = time.Millisecond
		d.Now = func() time.Time { return now }
	})
	_, raw = hExp.doReq("POST", "/api/v1/auth/requests", map[string]any{"name": "ExpireMe"}, nil, "")
	expID := decodeMap(t, raw)["id"].(string)
	now = now.Add(time.Minute)
	resp, _ = hExp.doReq("POST", "/api/auth/requests/"+expID+"/approve", map[string]any{}, nil, hExp.aliceSess)
	if resp.StatusCode != 410 {
		t.Fatalf("expected 410 for expired auth request, got %d", resp.StatusCode)
	}
}
