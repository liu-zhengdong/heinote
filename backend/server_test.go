package backend_test

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/cookiejar"
	"testing"
	"time"

	"github.com/liu-zhengdong/heinote/backend"
)

type testClient struct {
	baseURL string
	client  *http.Client
}

func newTestClient(t *testing.T, baseURL string) *testClient {
	t.Helper()
	jar, err := cookiejar.New(nil)
	if err != nil {
		t.Fatal(err)
	}
	return &testClient{
		baseURL: baseURL,
		client:  &http.Client{Jar: jar, Timeout: 10 * time.Second},
	}
}

func (c *testClient) do(t *testing.T, method, path string, body any) (int, map[string]any, string) {
	t.Helper()
	var r io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		r = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, c.baseURL+path, r)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Origin", c.baseURL)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := c.client.Do(req)
	if err != nil {
		t.Fatalf("%s %s: %v", method, path, err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	var m map[string]any
	_ = json.Unmarshal(raw, &m)
	return resp.StatusCode, m, string(raw)
}

func TestPhase0EndToEndFlow(t *testing.T) {
	srv, err := backend.Start(backend.Config{
		DataDir:          t.TempDir(),
		Host:             "127.0.0.1",
		Port:             0,
		AppVersion:       "0.1.155-go",
		RegistrationOpen: true,
	})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_ = srv.Close(ctx)
	}()

	alice := newTestClient(t, srv.URL)
	bob := newTestClient(t, srv.URL)

	// 1. Health & Register (first user = admin, second = user)
	code, m, _ := alice.do(t, "GET", "/api/health", nil)
	if code != 200 || m["status"] != "ok" {
		t.Fatalf("health failed: %d %v", code, m)
	}

	code, m, _ = alice.do(t, "POST", "/api/auth/register", map[string]any{
		"handle":      "alice",
		"displayName": "Alice",
		"password":    "alice-password-1234",
	})
	if code != 201 {
		t.Fatalf("register alice: %d %v", code, m)
	}
	user := m["user"].(map[string]any)
	if user["siteRole"] != "admin" {
		t.Fatalf("first user should be admin, got %v", user["siteRole"])
	}
	aliceID := user["id"].(string)

	code, m, _ = bob.do(t, "POST", "/api/auth/register", map[string]any{
		"handle":      "bob",
		"displayName": "Bob",
		"password":    "bob-password-1234",
	})
	if code != 201 || m["user"].(map[string]any)["siteRole"] != "user" {
		t.Fatalf("register bob: %d %v", code, m)
	}

	// 2. CSRF cross-origin rejection
	badReq, _ := http.NewRequest("POST", srv.URL+"/api/spaces", bytes.NewBufferString(`{"name":"evil"}`))
	badReq.Header.Set("Origin", "https://evil.example")
	badReq.Header.Set("Content-Type", "application/json")
	badResp, err := alice.client.Do(badReq)
	if err != nil {
		t.Fatal(err)
	}
	badResp.Body.Close()
	if badResp.StatusCode != 403 {
		t.Fatalf("expected 403 for cross-origin POST, got %d", badResp.StatusCode)
	}

	// 3. Create page + block + patch + conflict + incremental delta + collab snapshot
	now := time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
	pageRec := map[string]any{
		"id":            "page-1",
		"title_content": []any{map[string]any{"text": "Hello Go"}},
		"icon":          "📝",
		"kind":          "document",
		"created_at":    now,
		"updated_at":    now,
		"created_by":    aliceID,
		"updated_by":    aliceID,
	}
	code, _, raw := alice.do(t, "POST", "/api/records/personal/pages/page-1", map[string]any{
		"action": "put",
		"value":  pageRec,
	})
	if code != 200 {
		t.Fatalf("put page: %d %s", code, raw)
	}

	// Patch with stale base -> 409 conflict
	staleBase := map[string]any{
		"id":            "page-1",
		"title_content": []any{map[string]any{"text": "Stale"}},
		"icon":          "📝",
		"kind":          "document",
		"created_at":    now,
		"updated_at":    now,
		"created_by":    aliceID,
		"updated_by":    aliceID,
	}
	code, m, _ = alice.do(t, "POST", "/api/records/personal/pages/page-1", map[string]any{
		"action": "patch",
		"base":   staleBase,
		"patch":  map[string]any{"title_content": []any{map[string]any{"text": "Updated"}}},
	})
	if code != 409 || m["code"] != "conflict" {
		t.Fatalf("expected 409 conflict, got %d %v", code, m)
	}

	// Valid patch
	code, _, raw = alice.do(t, "POST", "/api/records/personal/pages/page-1", map[string]any{
		"action": "patch",
		"base":   pageRec,
		"patch":  map[string]any{"title_content": []any{map[string]any{"text": "Updated Go"}}},
	})
	if code != 200 {
		t.Fatalf("valid patch: %d %s", code, raw)
	}

	// Cold delta & warm delta
	code, delta, _ := alice.do(t, "GET", "/api/records/personal/pages?after=0", nil)
	if code != 200 || delta["epoch"] == "" {
		t.Fatalf("cold delta failed: %d %v", code, delta)
	}
	latest := int(delta["latest"].(float64))
	if latest < 2 {
		t.Fatalf("expected latest>=2 after insert+update, got %d", latest)
	}

	// Collab snapshot
	code, snap, _ := alice.do(t, "GET", "/api/collaboration/personal/page-1", nil)
	if code != 200 || snap["revision"] == "" || snap["canEdit"] != true {
		t.Fatalf("collab snapshot: %d %v", code, snap)
	}

	// 4. Space + Invitation + Role enforcement (Bob as viewer cannot write)
	code, sp, _ := alice.do(t, "POST", "/api/spaces", map[string]any{"name": "Team"})
	if code != 201 {
		t.Fatalf("create space: %d %v", code, sp)
	}
	spaceID := sp["spaceId"].(string)

	code, invRes, _ := alice.do(t, "POST", "/api/spaces/"+spaceID+"/invitations", map[string]any{
		"handle": "bob",
		"role":   "viewer",
	})
	if code != 200 || invRes["created"] != true {
		t.Fatalf("invite bob: %d %v", code, invRes)
	}

	code, _, invRaw := bob.do(t, "GET", "/api/invitations", nil)
	if code != 200 {
		t.Fatalf("list bob invitations: %d %s", code, invRaw)
	}
	var invList []map[string]any
	_ = json.Unmarshal([]byte(invRaw), &invList)
	if len(invList) != 1 {
		t.Fatalf("expected 1 invitation for bob, got %d", len(invList))
	}
	code, _, _ = bob.do(t, "POST", "/api/invitations/"+invList[0]["id"].(string), map[string]any{"accept": true})
	if code != 200 {
		t.Fatalf("accept invitation: %d", code)
	}

	// Bob tries to write in viewer space -> 403 read_only
	code, m, _ = bob.do(t, "POST", "/api/records/"+spaceID+"/pages/p2", map[string]any{
		"action": "put",
		"value":  map[string]any{"id": "p2", "title_content": []any{map[string]any{"text": "x"}}, "icon": "", "kind": "document", "created_at": now, "updated_at": now, "created_by": "b", "updated_by": "b"},
	})
	if code != 403 || m["code"] != "read_only" {
		t.Fatalf("expected 403 read_only for viewer, got %d %v", code, m)
	}
}
