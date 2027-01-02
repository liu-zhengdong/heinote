package chatnet_test

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/chatnet"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

func TestWebhookSSRFGuard(t *testing.T) {
	t.Parallel()
	strict := chatnet.SecurityPolicy{AllowPrivateNet: false}
	for _, blocked := range []string{
		"http://169.254.169.254/latest/meta-data",
		"http://metadata.google.internal/computeMetadata/v1/",
		"http://127.0.0.1:8080/hook",
		"http://localhost:8080/hook",
		"http://10.0.0.5/hook",
		"http://192.168.1.1/hook",
		"http://[::1]:8080/hook",
		"http://[fe80::1]/hook",
		"http://[64:ff9b::169.254.169.254]/hook",
		"ftp://example.com/hook",
		"https://user:pass@example.com/hook",
	} {
		if _, err := chatnet.ValidateWebhookURL(blocked, strict); err == nil {
			t.Errorf("expected SSRF block for %s", blocked)
		}
	}
	if _, err := chatnet.ValidateWebhookURL("https://hooks.example.com/cb", strict); err != nil {
		t.Errorf("expected public HTTPS URL to pass, got %v", err)
	}
	allowPriv := chatnet.SecurityPolicy{AllowPrivateNet: true}
	if _, err := chatnet.ValidateWebhookURL("http://127.0.0.1:9000/hook", allowPriv); err != nil {
		t.Errorf("expected loopback URL to pass with AllowPrivateNet=true, got %v", err)
	}
	// Cloud metadata remains forbidden even with AllowPrivateNet=true
	if _, err := chatnet.ValidateWebhookURL("http://169.254.169.254/latest", allowPriv); err == nil {
		t.Error("metadata IP must stay blocked even with AllowPrivateNet=true")
	}
}

func TestWebhookPingSignatureRedirectRetryAndAutoPause(t *testing.T) {
	// serial: timing-sensitive webhook debounce and auto-pause delivery
	var (
		mu       sync.Mutex
		received []struct {
			event, delivery, ts, sig, tokenID, body string
		}
		mode atomic.Int32 // 0=200, 1=500 once then 200, 2=302 redirect, 3=always 500
		hits atomic.Int32
	)
	receiver := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		n := hits.Add(1)
		switch mode.Load() {
		case 1:
			if n == 1 {
				w.WriteHeader(500)
				_, _ = w.Write([]byte("transient err"))
				return
			}
		case 2:
			http.Redirect(w, r, "http://127.0.0.1:1/evil", http.StatusFound)
			return
		case 3:
			w.WriteHeader(500)
			_, _ = w.Write([]byte("permanent fail"))
			return
		}
		mu.Lock()
		received = append(received, struct {
			event, delivery, ts, sig, tokenID, body string
		}{
			event:    r.Header.Get("X-HeiNote-Event"),
			delivery: r.Header.Get("X-HeiNote-Delivery"),
			ts:       r.Header.Get("X-HeiNote-Timestamp"),
			sig:      r.Header.Get("X-HeiNote-Signature"),
			tokenID:  r.Header.Get("X-HeiNote-Token-Id"),
			body:     string(body),
		})
		mu.Unlock()
		w.WriteHeader(200)
		_, _ = w.Write([]byte("ok"))
	}))
	defer receiver.Close()

	h := newTestHarness(t, true)
	authAliceTok := map[string]string{"Authorization": "Bearer " + h.aliceTokRaw}

	// 1. Configure webhook via PUT /api/v1/webhook
	resp, raw := h.doReq("PUT", "/api/v1/webhook", map[string]any{
		"url":    receiver.URL + "/hook",
		"events": []string{"chat.mention", "database.row.created", "database.row.updated", "memo.created", "todo.completed"},
	}, authAliceTok, "")
	if resp.StatusCode != 200 {
		t.Fatalf("PUT webhook failed: %d %s", resp.StatusCode, raw)
	}
	putResp := decodeMap(t, raw)
	secret := putResp["webhookSecret"].(string)
	if !strings.HasPrefix(secret, "whsec_") {
		t.Fatalf("expected webhookSecret, got %q", secret)
	}

	// 2. Test ping & verify HMAC-SHA256 signature
	resp, raw = h.doReq("POST", "/api/v1/webhook/test", nil, authAliceTok, "")
	if resp.StatusCode != 200 {
		t.Fatalf("webhook test failed: %d %s", resp.StatusCode, raw)
	}
	ping := decodeMap(t, raw)
	if ping["ok"] != true {
		t.Fatalf("expected ok=true, got %+v", ping)
	}
	mu.Lock()
	if len(received) != 1 {
		mu.Unlock()
		t.Fatalf("expected 1 webhook call, got %d", len(received))
	}
	got := received[0]
	mu.Unlock()
	tsInt, _ := strconv.ParseInt(got.ts, 10, 64)
	wantSig := chatnet.SignWebhookPayload(secret, tsInt, got.body)
	if got.sig != wantSig || got.event != "ping" || got.tokenID != h.aliceTokID {
		t.Fatalf("signature/header mismatch: got=%+v wantSig=%s", got, wantSig)
	}

	// 3. Redirect must be blocked without following
	mode.Store(2)
	resp, raw = h.doReq("POST", "/api/tokens/"+h.aliceTokID+"/webhook/test", nil, nil, h.aliceSess)
	if resp.StatusCode != 200 || decodeMap(t, raw)["ok"] != false {
		t.Fatalf("expected redirect ping to fail safely, got %d %s", resp.StatusCode, raw)
	}

	// 4. Transient 500 -> automatic retry succeeds
	mode.Store(1)
	hits.Store(0)
	h.svc.OnPageMutation(chatnet.PageMutationEvent{
		Actor:  store.Actor{User: h.bob},
		Scope:  h.spaceID,
		PageID: h.dbRowID,
		Next: store.Row{
			"kind": "document", "parent_id": h.dbID,
			"title_content": []any{map[string]any{"text": "Fix bug"}},
			"properties":    map[string]any{"status": "todo"},
		},
	})
	if err := h.svc.Webhooks.WaitForIdle(2 * time.Second); err != nil {
		t.Fatalf("WaitForIdle: %v", err)
	}
	// Retry delay is 25ms, wait a bit more for retry completion
	time.Sleep(80 * time.Millisecond)
	if err := h.svc.Webhooks.WaitForIdle(2 * time.Second); err != nil {
		t.Fatalf("WaitForIdle after retry: %v", err)
	}
	resp, raw = h.doReq("GET", "/api/v1/webhook/deliveries?limit=5", nil, authAliceTok, "")
	if resp.StatusCode != 200 {
		t.Fatalf("list deliveries: %d", resp.StatusCode)
	}
	dlvs := decodeMap(t, raw)["deliveries"].([]any)
	foundSuccessRetry := false
	var lastDlvID string
	for _, item := range dlvs {
		m := item.(map[string]any)
		if m["event"] == "database.row.created" && m["status"] == "delivered" && m["attempts"].(float64) == 2 {
			foundSuccessRetry = true
			lastDlvID = m["id"].(string)
		}
	}
	if !foundSuccessRetry {
		t.Fatalf("expected database.row.created to succeed on attempt 2, got %s", raw)
	}

	// 5. Manual retry endpoint re-enqueues delivery
	mode.Store(0)
	resp, raw = h.doReq("POST", "/api/tokens/"+h.aliceTokID+"/webhook/deliveries/"+lastDlvID+"/retry", nil, nil, h.aliceSess)
	if resp.StatusCode != 200 {
		t.Fatalf("manual retry failed: %d %s", resp.StatusCode, raw)
	}
	if err := h.svc.Webhooks.WaitForIdle(2 * time.Second); err != nil {
		t.Fatalf("WaitForIdle after manual retry: %v", err)
	}

	// 6. Consecutive failures auto-pause (MaxConsecutiveFailures=2 in harness)
	mode.Store(3)
	for i := 0; i < 2; i++ {
		h.svc.OnPageMutation(chatnet.PageMutationEvent{
			Actor:  store.Actor{User: h.bob},
			Scope:  h.spaceID,
			PageID: fmt.Sprintf("row-fail-%d", i),
			Next: store.Row{
				"kind": "document", "parent_id": h.dbID,
				"title_content": []any{map[string]any{"text": "Fail row"}},
				"properties":    map[string]any{"status": "done"},
			},
		})
		time.Sleep(120 * time.Millisecond)
		_ = h.svc.Webhooks.WaitForIdle(2 * time.Second)
	}
	resp, raw = h.doReq("GET", "/api/v1/webhook", nil, authAliceTok, "")
	wh := decodeMap(t, raw)["webhook"].(map[string]any)
	if wh["enabled"] != false || wh["pausedReason"] == nil {
		t.Fatalf("expected webhook to auto-pause after 2 terminal failures, got %+v", wh)
	}
}

func TestSSEEventStreamLiveReplayFilterAndDedup(t *testing.T) {
	t.Parallel()
	h := newTestHarness(t, true)

	// Browser session (not Bearer token) -> 403 token_required
	resp, _ := h.doReq("GET", "/api/v1/events", nil, nil, h.aliceSess)
	if resp.StatusCode != 403 {
		t.Fatalf("expected 403 for non-token SSE, got %d", resp.StatusCode)
	}
	// value without property -> 400
	resp, _ = h.doReq("GET", "/api/v1/events?value=done", nil, map[string]string{
		"Authorization": "Bearer " + h.aliceTokRaw,
	}, "")
	if resp.StatusCode != 400 {
		t.Fatalf("expected 400 for value without property, got %d", resp.StatusCode)
	}

	// Open live SSE stream subscribing to both chat.mention and chat.message with once=1
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, "GET", h.srv.URL+"/api/v1/events?events=chat.mention,chat.message&once=1", nil)
	req.Header.Set("Authorization", "Bearer "+h.aliceTokRaw)
	sseResp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("open SSE: %v", err)
	}
	defer sseResp.Body.Close()
	if sseResp.StatusCode != 200 {
		t.Fatalf("expected 200 SSE, got %d", sseResp.StatusCode)
	}

	scanner := bufio.NewScanner(sseResp.Body)
	readEvent := func() (evName, id, data string) {
		for scanner.Scan() {
			line := scanner.Text()
			if line == "" {
				if evName != "" || data != "" {
					return
				}
				continue
			}
			if strings.HasPrefix(line, ":") {
				continue
			}
			if v, ok := strings.CutPrefix(line, "event: "); ok {
				evName = v
			} else if v, ok := strings.CutPrefix(line, "id: "); ok {
				id = v
			} else if v, ok := strings.CutPrefix(line, "data: "); ok {
				data = v
			}
		}
		return
	}

	ev, _, readyData := readEvent()
	if ev != "ready" {
		t.Fatalf("expected ready event first, got %q (%s)", ev, readyData)
	}
	// Verify IsTokenSSEOnline sees active stream via /api/v1/agents
	_, rawAgents := h.doReq("GET", "/api/v1/agents?space="+h.spaceID, nil, nil, h.bobSess)
	agents := decodeMap(t, rawAgents)["agents"].([]any)
	sawOnlineSSE := false
	for _, item := range agents {
		m := item.(map[string]any)
		if m["tokenId"] == h.aliceTokID && m["channel"] == "sse" && m["online"] == true {
			sawOnlineSSE = true
		}
	}
	if !sawOnlineSSE {
		t.Fatalf("expected AliceBot to show channel=sse online in /api/v1/agents, got %s", rawAgents)
	}

	// Bob posts a chat message mentioning AliceBot -> should deliver chat.mention once and close
	resp, rawMsg := h.doReq("POST", "/api/v1/pages/"+h.sharedPageID+"/messages", map[string]any{
		"body": "Hey @[agent:" + h.aliceTokID + ":AliceBot] check this!",
	}, nil, h.bobSess)
	if resp.StatusCode != 201 {
		t.Fatalf("post mention msg: %d %s", resp.StatusCode, rawMsg)
	}

	ev, evID, evData := readEvent()
	if ev != "chat.mention" || evID == "" {
		t.Fatalf("expected chat.mention event with id, got ev=%q id=%q data=%s", ev, evID, evData)
	}
	// once=1 must close stream cleanly (no duplicate chat.message)
	ev2, _, _ := readEvent()
	if ev2 != "" {
		t.Fatalf("expected stream closed after once=1, got extra event %q", ev2)
	}

	// Replay with Last-Event-ID=0 and database+property+value filter
	h.svc.OnPageMutation(chatnet.PageMutationEvent{
		Actor:  store.Actor{User: h.bob},
		Scope:  h.spaceID,
		PageID: "row-filter",
		Previous: store.Row{
			"kind": "document", "parent_id": h.dbID,
			"title_content": []any{map[string]any{"text": "Task A"}},
			"properties":    map[string]any{"status": "todo"},
		},
		Next: store.Row{
			"kind": "document", "parent_id": h.dbID,
			"title_content": []any{map[string]any{"text": "Task A"}},
			"properties":    map[string]any{"status": "done"},
		},
	})
	req2, _ := http.NewRequestWithContext(ctx, "GET", h.srv.URL+"/api/v1/events?database="+h.dbID+"&property=状态&value=已完成&once=1", nil)
	req2.Header.Set("Authorization", "Bearer "+h.aliceTokRaw)
	req2.Header.Set("Last-Event-ID", "0")
	sseResp2, err := http.DefaultClient.Do(req2)
	if err != nil {
		t.Fatalf("open replay SSE: %v", err)
	}
	defer sseResp2.Body.Close()
	sc2 := bufio.NewScanner(sseResp2.Body)
	var replayEvents []string
	for sc2.Scan() {
		if v, ok := strings.CutPrefix(sc2.Text(), "event: "); ok {
			replayEvents = append(replayEvents, v)
		}
	}
	if len(replayEvents) != 2 || replayEvents[0] != "ready" || replayEvents[1] != "database.row.updated" {
		t.Fatalf("unexpected filtered replay events: %v", replayEvents)
	}
}

func TestPageChatWorkspacePublicAndAgentHopLimit(t *testing.T) {
	t.Parallel()
	h := newTestHarness(t, true)

	// 1. Memo page does not support chat -> 400
	resp, _ := h.doReq("GET", "/api/v1/pages/"+h.memoPageID+"/messages", nil, nil, h.aliceSess)
	if resp.StatusCode != 400 {
		t.Fatalf("expected 400 for memo page chat, got %d", resp.StatusCode)
	}
	// Archived page cannot post -> 409
	resp, _ = h.doReq("POST", "/api/v1/pages/"+h.archivedPageID+"/messages", map[string]any{"body": "hi"}, nil, h.aliceSess)
	if resp.StatusCode != 409 {
		t.Fatalf("expected 409 for archived page post, got %d", resp.StatusCode)
	}
	// Read-only token cannot post -> 403
	resp, _ = h.doReq("POST", "/api/v1/pages/"+h.sharedPageID+"/messages", map[string]any{"body": "hi"}, map[string]string{
		"Authorization": "Bearer " + h.aliceReadRaw,
	}, "")
	if resp.StatusCode != 403 {
		t.Fatalf("expected 403 for read-only token post, got %d", resp.StatusCode)
	}

	// 2. Alice posts quoted message referencing private page + Bob
	resp, raw := h.doReq("POST", "/api/v1/pages/"+h.sharedPageID+"/messages", map[string]any{
		"body":         "Check [[page:" + h.privatePageID + "]] and [[page:" + h.subPageID + "]] @[user:" + h.bob.ID + ":Bob]",
		"quoteBlockId": "blk-1",
		"quotePreview": "Selected line",
		"quoteSnapshot": map[string]any{
			"selected":  "Selected line",
			"blockText": "Full paragraph containing Selected line",
		},
	}, nil, h.aliceSess)
	if resp.StatusCode != 201 {
		t.Fatalf("alice post failed: %d %s", resp.StatusCode, raw)
	}
	msg1 := decodeMap(t, raw)
	msg1ID := msg1["id"].(string)

	// 3. Pin + Reaction + Quotes + Unread + Mark Read
	resp, raw = h.doReq("PATCH", "/api/v1/pages/"+h.sharedPageID+"/messages/"+msg1ID, map[string]any{"pinned": true}, nil, h.aliceSess)
	if resp.StatusCode != 200 || decodeMap(t, raw)["pinned"] != true {
		t.Fatalf("pin failed: %d %s", resp.StatusCode, raw)
	}
	resp, raw = h.doReq("POST", "/api/v1/pages/"+h.sharedPageID+"/messages/"+msg1ID+"/reactions", map[string]any{"emoji": "👍"}, nil, h.bobSess)
	if resp.StatusCode != 200 {
		t.Fatalf("react failed: %d %s", resp.StatusCode, raw)
	}
	if len(decodeMap(t, raw)["reactions"].([]any)) != 1 {
		t.Fatalf("expected 1 reaction, got %s", raw)
	}
	// Toggle reaction off
	resp, raw = h.doReq("POST", "/api/v1/pages/"+h.sharedPageID+"/messages/"+msg1ID+"/reactions", map[string]any{"emoji": "👍"}, nil, h.bobSess)
	if len(decodeMap(t, raw)["reactions"].([]any)) != 0 {
		t.Fatalf("expected reaction toggled off, got %s", raw)
	}

	// Unread summary for Bob should include 1 unread + 1 mention
	resp, raw = h.doReq("GET", "/api/v1/chat/unread", nil, nil, h.bobSess)
	if resp.StatusCode != 200 {
		t.Fatalf("unread failed: %d", resp.StatusCode)
	}
	unread := decodeMap(t, raw)
	if unread["totalUnread"].(float64) < 1 || unread["totalMentions"].(float64) < 1 {
		t.Fatalf("expected Bob unread>=1 & mention>=1, got %s", raw)
	}
	// Quotes list
	resp, raw = h.doReq("GET", "/api/v1/pages/"+h.sharedPageID+"/chat/quotes", nil, nil, h.bobSess)
	if resp.StatusCode != 200 || len(decodeMap(t, raw)["quotes"].([]any)) != 1 {
		t.Fatalf("quotes failed: %d %s", resp.StatusCode, raw)
	}
	// Mark read clears Bob's unread count
	resp, _ = h.doReq("POST", "/api/v1/pages/"+h.sharedPageID+"/chat/read", map[string]any{"messageId": msg1ID}, nil, h.bobSess)
	if resp.StatusCode != 200 {
		t.Fatalf("mark read failed: %d", resp.StatusCode)
	}
	_, raw = h.doReq("GET", "/api/v1/chat/unread", nil, nil, h.bobSess)
	if decodeMap(t, raw)["totalUnread"].(float64) != 0 {
		t.Fatalf("expected 0 unread after mark read, got %s", raw)
	}

	// 4. Public share chat: redacts private page mention, allows open post, strips non-editor mentions, blocks readonly/hidden
	resp, raw = h.doReq("GET", "/api/public/tok-open/messages", nil, nil, "")
	if resp.StatusCode != 200 {
		t.Fatalf("public list failed: %d %s", resp.StatusCode, raw)
	}
	pubMsgs := decodeMap(t, raw)["messages"].([]any)
	firstPubBody := pubMsgs[0].(map[string]any)["body"].(string)
	if strings.Contains(firstPubBody, h.privatePageID) || !strings.Contains(firstPubBody, "[[private-page]]") {
		t.Fatalf("expected private page mention redacted on public read, got %q", firstPubBody)
	}
	// Outsider posts in open share -> mentions stripped, source="public"
	resp, raw = h.doReq("POST", "/api/public/tok-open/messages", map[string]any{
		"body": "Public hello @[agent:" + h.aliceTokID + ":AliceBot] @[user:" + h.bob.ID + ":Bob]",
	}, nil, h.outsiderSess)
	if resp.StatusCode != 201 {
		t.Fatalf("public post failed: %d %s", resp.StatusCode, raw)
	}
	pubPosted := decodeMap(t, raw)
	if pubPosted["source"] != "public" || strings.Contains(pubPosted["body"].(string), "@[agent:") || strings.Contains(pubPosted["body"].(string), "@[user:") {
		t.Fatalf("expected non-editor mentions stripped and source=public, got %+v", pubPosted)
	}
	pubMsgID := pubPosted["id"].(string)

	// Outsider cannot mention private page on public post -> 403
	resp, _ = h.doReq("POST", "/api/public/tok-open/messages", map[string]any{
		"body": "Leak [[page:" + h.privatePageID + "]]",
	}, nil, h.outsiderSess)
	if resp.StatusCode != 403 {
		t.Fatalf("expected 403 for private page mention in public post, got %d", resp.StatusCode)
	}
	// Readonly share blocks outsider post -> 403
	resp, _ = h.doReq("POST", "/api/public/tok-readonly/messages", map[string]any{"body": "blocked"}, nil, h.outsiderSess)
	if resp.StatusCode != 403 {
		t.Fatalf("expected 403 for outsider post on readonly share, got %d", resp.StatusCode)
	}
	// Hidden share blocks list -> 403
	resp, _ = h.doReq("GET", "/api/public/tok-hidden/messages", nil, nil, "")
	if resp.StatusCode != 403 {
		t.Fatalf("expected 403 for hidden share, got %d", resp.StatusCode)
	}
	// Public search finds public message
	resp, raw = h.doReq("GET", "/api/public/tok-open/messages/search?q=Public+hello", nil, nil, "")
	if resp.StatusCode != 200 || len(decodeMap(t, raw)["hits"].([]any)) != 1 {
		t.Fatalf("expected 1 public search hit, got %d %s", resp.StatusCode, raw)
	}
	// Outsider can delete own public message
	resp, _ = h.doReq("DELETE", "/api/public/tok-open/messages/"+pubMsgID, nil, nil, h.outsiderSess)
	if resp.StatusCode != 200 {
		t.Fatalf("outsider delete own public msg failed: %d", resp.StatusCode)
	}

	// 5. Agent hop loop suppression (MaxAgentHop=4)
	// Chain replies: AliceBot (hop1) -> BobBot (hop2) -> AliceBot (hop3) -> BobBot (hop4, suppressed!)
	lastID := msg1ID
	tokens := []string{h.aliceTokRaw, h.bobTokRaw, h.aliceTokRaw, h.bobTokRaw}
	targets := []string{h.bobTokID, h.aliceTokID, h.bobTokID, h.aliceTokID}
	for i := 0; i < 4; i++ {
		resp, raw = h.doReq("POST", "/api/v1/pages/"+h.sharedPageID+"/messages", map[string]any{
			"body":      fmt.Sprintf("Ping %d @[agent:%s:Bot]", i+1, targets[i]),
			"replyToId": lastID,
		}, map[string]string{"Authorization": "Bearer " + tokens[i]}, "")
		if resp.StatusCode != 201 {
			t.Fatalf("hop %d post failed: %d %s", i+1, resp.StatusCode, raw)
		}
		lastID = decodeMap(t, raw)["id"].(string)
	}
	if h.svc.Webhooks.AgentHopSuppressed() < 1 {
		t.Fatalf("expected hop 4 to be suppressed by MaxAgentHop=4, suppressed=%d", h.svc.Webhooks.AgentHopSuppressed())
	}

	// 6. Workspace paging (around, before, after, pinned=1, q) + Delete + ChatCountsForPages + SearchWorkspaceChatMessages
	resp, raw = h.doReq("GET", "/api/v1/pages/"+h.sharedPageID+"/messages?pinned=1", nil, nil, h.aliceSess)
	if resp.StatusCode != 200 || len(decodeMap(t, raw)["messages"].([]any)) != 1 {
		t.Fatalf("pinned filter failed: %d %s", resp.StatusCode, raw)
	}
	resp, raw = h.doReq("GET", "/api/v1/pages/"+h.sharedPageID+"/messages?around="+msg1ID+"&limit=3", nil, nil, h.aliceSess)
	if resp.StatusCode != 200 || len(decodeMap(t, raw)["messages"].([]any)) == 0 {
		t.Fatalf("around query failed: %d %s", resp.StatusCode, raw)
	}
	resp, raw = h.doReq("GET", "/api/v1/pages/"+h.sharedPageID+"/messages?after="+msg1ID+"&limit=2", nil, nil, h.aliceSess)
	if resp.StatusCode != 200 || len(decodeMap(t, raw)["messages"].([]any)) != 2 {
		t.Fatalf("after query failed: %d %s", resp.StatusCode, raw)
	}
	resp, raw = h.doReq("GET", "/api/v1/pages/"+h.sharedPageID+"/messages?before="+lastID+"&limit=2", nil, nil, h.aliceSess)
	if resp.StatusCode != 200 || len(decodeMap(t, raw)["messages"].([]any)) != 2 {
		t.Fatalf("before query failed: %d %s", resp.StatusCode, raw)
	}
	resp, raw = h.doReq("GET", "/api/v1/pages/"+h.sharedPageID+"/messages?q=Ping+2", nil, nil, h.aliceSess)
	if resp.StatusCode != 200 || len(decodeMap(t, raw)["messages"].([]any)) != 1 {
		t.Fatalf("workspace q filter failed: %d %s", resp.StatusCode, raw)
	}
	counts := chatnet.ChatCountsForPages(h.st, h.spaceID, []string{h.sharedPageID})
	if counts[h.sharedPageID] != 5 {
		t.Fatalf("expected 5 messages in ChatCountsForPages, got %+v", counts)
	}
	hits, err := h.svc.SearchWorkspaceChatMessages(store.Actor{User: h.alice}, "Ping 2", h.spaceID)
	if err != nil || len(hits) != 1 {
		t.Fatalf("SearchWorkspaceChatMessages failed: hits=%+v err=%v", hits, err)
	}
	// Viewer cannot delete Alice's message -> 403; Alice (owner) can delete lastID -> 200
	resp, _ = h.doReq("DELETE", "/api/v1/pages/"+h.sharedPageID+"/messages/"+msg1ID, nil, nil, h.carolSess)
	if resp.StatusCode != 403 {
		t.Fatalf("expected 403 for viewer deleting owner msg, got %d", resp.StatusCode)
	}
	resp, _ = h.doReq("DELETE", "/api/v1/pages/"+h.sharedPageID+"/messages/"+lastID, nil, nil, h.aliceSess)
	if resp.StatusCode != 200 {
		t.Fatalf("owner delete failed: %d", resp.StatusCode)
	}

	// 7. Memo + Todo mutation events via SSE tag filter + DELETE /api/v1/webhook
	h.svc.OnPageMutation(chatnet.PageMutationEvent{
		Actor:  store.Actor{User: h.alice},
		Scope:  "user:" + h.alice.ID,
		PageID: "memo-evt-1",
		Next: store.Row{
			"kind": "memo", "tags": []any{"work/urgent"}, "created_at": httpx.NowISO(),
		},
	})
	h.svc.OnPageMutation(chatnet.PageMutationEvent{
		Actor:    store.Actor{User: h.alice},
		Scope:    "user:" + h.alice.ID,
		PageID:   "todo-evt-1",
		Previous: store.Row{"kind": "todo", "title_content": []any{map[string]any{"text": "Ship Go"}}},
		Next:     store.Row{"kind": "todo", "title_content": []any{map[string]any{"text": "Ship Go"}}, "completed_at": httpx.NowISO()},
	})
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, "GET", h.srv.URL+"/api/v1/events?tag=work&once=1", nil)
	req.Header.Set("Authorization", "Bearer "+h.aliceTokRaw)
	req.Header.Set("Last-Event-ID", "0")
	sseResp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("tag SSE failed: %v", err)
	}
	rawSSE, _ := io.ReadAll(sseResp.Body)
	sseResp.Body.Close()
	if !strings.Contains(string(rawSSE), "event: memo.created") {
		t.Fatalf("expected memo.created replay matching tag=work, got %s", rawSSE)
	}
	resp, _ = h.doReq("DELETE", "/api/v1/webhook", nil, map[string]string{"Authorization": "Bearer " + h.aliceTokRaw}, "")
	if resp.StatusCode != 200 {
		t.Fatalf("DELETE webhook failed: %d", resp.StatusCode)
	}
}
