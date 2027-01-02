package mcp_test

import (
	"context"
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"

	"github.com/liu-zhengdong/heinote/backend/internal/chatnet"
	"github.com/liu-zhengdong/heinote/backend/internal/mcp"
)

func dialRunnerWS(t *testing.T, baseURL, path, token string) *websocket.Conn {
	t.Helper()
	wsURL := "ws" + strings.TrimPrefix(baseURL, "http") + path
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	conn, _, err := websocket.Dial(ctx, wsURL, &websocket.DialOptions{
		HTTPHeader: map[string][]string{"Authorization": {"Bearer " + token}},
	})
	if err != nil {
		t.Fatalf("dial %s: %v", wsURL, err)
	}
	t.Cleanup(func() { _ = conn.Close(websocket.StatusNormalClosure, "test done") })
	return conn
}

func readFrame(t *testing.T, conn *websocket.Conn) map[string]any {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	var frame map[string]any
	if err := wsjson.Read(ctx, conn, &frame); err != nil {
		t.Fatalf("read ws frame: %v", err)
	}
	return frame
}

func writeFrame(t *testing.T, conn *websocket.Conn, payload any) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := wsjson.Write(ctx, conn, payload); err != nil {
		t.Fatalf("write ws frame: %v", err)
	}
}

func TestRunnerWSHubDispatchSteerFallbackAndManagement(t *testing.T) {
	t.Parallel()
	env := newMCPTestEnv(t, nil)
	srv := httptest.NewServer(env.mux)
	t.Cleanup(srv.Close)

	// 1. Verify profiles require a device token (plain writeToken -> 403)
	nonDevRec := doReq(t, env.mux, "POST", "/api/v1/runners/profiles", map[string]any{
		"key":         "codex",
		"displayName": "Codex",
	}, map[string]string{"Authorization": "Bearer " + env.writeToken})
	if nonDevRec.Code != 403 {
		t.Fatalf("expected 403 for non-device token, got %d %s", nonDevRec.Code, nonDevRec.Body.String())
	}

	// Create profile with device token + verify ResolveProfileActor
	profRec := doReq(t, env.mux, "POST", "/api/v1/runners/profiles", map[string]any{
		"key":         "coder",
		"displayName": "本地助手",
		"avatar":      "🤖",
	}, map[string]string{"Authorization": "Bearer " + env.deviceToken})
	if profRec.Code != 200 && profRec.Code != 201 {
		t.Fatalf("create profile failed: %d %s", profRec.Code, profRec.Body.String())
	}
	var profResp struct {
		Profile struct {
			ID          string `json:"id"`
			Key         string `json:"key"`
			DisplayName string `json:"displayName"`
		} `json:"profile"`
	}
	_ = json.Unmarshal(profRec.Body.Bytes(), &profResp)
	if !strings.HasPrefix(profResp.Profile.ID, "ra_") {
		t.Fatalf("unexpected profile id: %+v", profResp)
	}
	if resolved := env.svc.ResolveProfileActor(env.alice.ID, profResp.Profile.ID, "dev-mac-1"); resolved == nil || resolved.DisplayName != "本地助手" {
		t.Fatalf("ResolveProfileActor failed: %+v", resolved)
	}
	if wrongDev := env.svc.ResolveProfileActor(env.alice.ID, profResp.Profile.ID, "other-device"); wrongDev != nil {
		t.Fatalf("expected nil for mismatched deviceId, got %+v", wrongDev)
	}

	// 2. Connect WS via /api/v1/runner/ws AND verify /api/v1/runners/ws alias works
	aliasConn := dialRunnerWS(t, srv.URL, "/api/v1/runners/ws", env.deviceToken)
	_ = aliasConn.Close(websocket.StatusNormalClosure, "alias verified")

	conn := dialRunnerWS(t, srv.URL, "/api/v1/runner/ws", env.deviceToken)
	writeFrame(t, conn, map[string]any{
		"type":       "hello",
		"deviceId":   "dev-mac-1",
		"deviceName": "Mac Mini",
		"platform":   "darwin/arm64",
		"cliVersion": "0.2.0",
		"agents": []map[string]any{{
			"key":           "coder",
			"adapter":       "claude",
			"name":          "本地助手",
			"avatar":        "🤖",
			"protocol":      "stdio",
			"supportsSteer": true,
			"version":       "1.0.0",
		}},
	})
	welcome := readFrame(t, conn)
	if welcome["type"] != "welcome" {
		t.Fatalf("expected welcome frame, got %v", welcome)
	}

	// GET /api/v1/runners shows online device + agent
	listRec := doReq(t, env.mux, "GET", "/api/v1/runners", nil, map[string]string{"X-Test-Session": "alice"})
	if listRec.Code != 200 || !strings.Contains(listRec.Body.String(), "Mac Mini") {
		t.Fatalf("GET /api/v1/runners failed: %d %s", listRec.Code, listRec.Body.String())
	}

	// Create a page so HandleChatMessage can build page context and post fallback reply
	created, isErr := mcpCall(t, env.mux, env.writeToken, "create_page", map[string]any{
		"title":    "联调页面",
		"markdown": "页面正文内容。",
	})
	if isErr {
		t.Fatalf("create_page failed: %v", created)
	}
	pageID := created["id"].(string)
	personalScope := "user:" + env.alice.ID

	// Persist a real trigger chat message first (matching production chatnet -> runner flow)
	triggerRec := doReq(t, env.mux, "POST", "/api/v1/pages/"+pageID+"/messages", map[string]any{
		"body": "请帮忙总结这个页面",
	}, map[string]string{"X-Test-Session": "alice"})
	if triggerRec.Code != 201 {
		t.Fatalf("post trigger message failed: %d %s", triggerRec.Code, triggerRec.Body.String())
	}
	var triggerMsg chatnet.ChatMessageDTO
	_ = json.Unmarshal(triggerRec.Body.Bytes(), &triggerMsg)
	if triggerMsg.ID == "" {
		t.Fatalf("missing trigger message id: %s", triggerRec.Body.String())
	}

	// 3. Dispatch chat mention -> receives run_start with delegated hnd_ token
	dispatched := env.svc.HandleChatMessage(mcp.RunnerChatDispatchInput{
		CanonicalScope:         personalScope,
		PageID:                 pageID,
		PageTitle:              "联调页面",
		PageKind:               "document",
		Source:                 "workspace",
		SenderUserID:           env.alice.ID,
		MentionedAgentTokenIDs: []string{profResp.Profile.ID},
		Message:                triggerMsg,
	})
	if len(dispatched) != 1 || !strings.HasPrefix(dispatched[0], "run_") {
		t.Fatalf("expected dispatched=[run_...], got %v", dispatched)
	}
	startFrame := readFrame(t, conn)
	if startFrame["type"] != "run_start" {
		t.Fatalf("expected run_start, got %v", startFrame)
	}
	runID, _ := startFrame["runId"].(string)
	delegatedTok, _ := startFrame["delegatedToken"].(string)
	if runID == "" || !strings.HasPrefix(delegatedTok, "hnd_") {
		t.Fatalf("invalid run_start payload: %v", startFrame)
	}

	// Delegated token resolves via ResolveDelegatedToken AND works on /mcp
	delActor := env.svc.ResolveDelegatedToken(delegatedTok)
	if delActor == nil || len(delActor.TokenAllowedScopes) != 1 || delActor.TokenAllowedScopes[0] != "personal" {
		t.Fatalf("unexpected delegated actor: %+v", delActor)
	}
	readRes, isErr := mcpCall(t, env.mux, delegatedTok, "read_page", map[string]any{"pageId": pageID})
	if isErr || !strings.Contains(readRes["markdown"].(string), "页面正文内容") {
		t.Fatalf("delegated token read_page failed: %v", readRes)
	}

	// 4. Stream run_status and verify ListActiveRuns + steer while running
	writeFrame(t, conn, map[string]any{
		"type":      "run_status",
		"runId":     runID,
		"phase":     "thinking",
		"detail":    "正在阅读页面",
		"textDelta": "草稿",
	})
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if runs := env.svc.Runners.ListActiveRuns(personalScope, pageID); len(runs) == 1 && runs[0]["detail"] == "正在阅读页面" {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if runs := env.svc.Runners.ListActiveRuns(personalScope, pageID); len(runs) != 1 || runs[0]["detail"] != "正在阅读页面" {
		t.Fatalf("expected active run status updated, got %+v", runs)
	}

	// Second mention while steerable -> receives run_steer
	env.svc.HandleChatMessage(mcp.RunnerChatDispatchInput{
		CanonicalScope:         personalScope,
		PageID:                 pageID,
		PageTitle:              "联调页面",
		PageKind:               "document",
		Source:                 "workspace",
		SenderUserID:           env.alice.ID,
		MentionedAgentTokenIDs: []string{profResp.Profile.ID},
		Message: chatnet.ChatMessageDTO{
			ID:        "msg-2",
			PageID:    pageID,
			Author:    chatnet.ChatAuthorDTO{UserID: env.alice.ID, Name: "Alice"},
			Body:      "顺便列一下要点",
			PlainText: "顺便列一下要点",
			CreatedAt: "2026-01-01T00:00:05.000Z",
		},
	})
	steerFrame := readFrame(t, conn)
	if steerFrame["type"] != "run_steer" || steerFrame["runId"] != runID {
		t.Fatalf("expected run_steer for active run, got %v", steerFrame)
	}

	// 5. Complete run with finalText -> auto-posts fallback message & revokes delegated token
	writeFrame(t, conn, map[string]any{
		"type":      "run_done",
		"runId":     runID,
		"finalText": "总结完成：这是页面核心要点。",
	})
	deadline = time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if env.svc.ResolveDelegatedToken(delegatedTok) == nil {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if env.svc.ResolveDelegatedToken(delegatedTok) != nil {
		t.Fatalf("delegated token should be revoked after run_done")
	}
	chatList, isErr := mcpCall(t, env.mux, env.writeToken, "list_page_chat", map[string]any{"pageId": pageID})
	if isErr || !strings.Contains(mustJSON(chatList), "总结完成：这是页面核心要点。") {
		t.Fatalf("fallback reply not posted to page chat: %v", chatList)
	}

	// 6. Rescan, update agent, cancel run, and DisconnectByToken
	rescanRec := doReq(t, env.mux, "POST", "/api/v1/runners/devices/dev-mac-1/rescan", nil, map[string]string{"X-Test-Session": "alice"})
	if rescanRec.Code != 200 {
		t.Fatalf("rescan failed: %d %s", rescanRec.Code, rescanRec.Body.String())
	}
	rescanFrame := readFrame(t, conn)
	if rescanFrame["type"] != "rescan" {
		t.Fatalf("expected rescan frame, got %v", rescanFrame)
	}

	patchRec := doReq(t, env.mux, "PATCH", "/api/v1/runners/agents/"+profResp.Profile.ID, map[string]any{
		"displayName": "新名称助手",
	}, map[string]string{"X-Test-Session": "alice"})
	if patchRec.Code != 200 {
		t.Fatalf("patch agent failed: %d %s", patchRec.Code, patchRec.Body.String())
	}
	if resolved := env.svc.ResolveProfileActor(env.alice.ID, profResp.Profile.ID, "dev-mac-1"); resolved == nil || resolved.DisplayName != "新名称助手" {
		t.Fatalf("updated agent name not persisted: %+v", resolved)
	}

	// Start another run and cancel it via HTTP
	env.svc.HandleChatMessage(mcp.RunnerChatDispatchInput{
		CanonicalScope:         personalScope,
		PageID:                 pageID,
		PageTitle:              "联调页面",
		PageKind:               "document",
		Source:                 "workspace",
		SenderUserID:           env.alice.ID,
		MentionedAgentTokenIDs: []string{profResp.Profile.ID},
		Message: chatnet.ChatMessageDTO{
			ID:        "msg-3",
			PageID:    pageID,
			Author:    chatnet.ChatAuthorDTO{UserID: env.alice.ID, Name: "Alice"},
			Body:      "再跑一次",
			PlainText: "再跑一次",
			CreatedAt: "2026-01-01T00:01:00.000Z",
		},
	})
	start2 := readFrame(t, conn)
	run2ID, _ := start2["runId"].(string)
	cancelRec := doReq(t, env.mux, "POST", "/api/v1/runners/runs/"+run2ID+"/cancel", nil, map[string]string{"X-Test-Session": "alice"})
	if cancelRec.Code != 200 {
		t.Fatalf("cancel run failed: %d %s", cancelRec.Code, cancelRec.Body.String())
	}
	cancelFrame := readFrame(t, conn)
	if cancelFrame["type"] != "run_cancel" || cancelFrame["runId"] != run2ID {
		t.Fatalf("expected run_cancel frame, got %v", cancelFrame)
	}

	// DisconnectByToken terminates WS connection
	env.svc.DisconnectRunnerByToken(env.deviceTokenID)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	var dummy map[string]any
	if err := wsjson.Read(ctx, conn, &dummy); err == nil {
		t.Fatalf("expected WS closed after DisconnectRunnerByToken, got frame %v", dummy)
	}
}

func mustJSON(v any) string {
	b, _ := json.Marshal(v)
	return string(b)
}
