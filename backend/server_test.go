package backend_test

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/cookiejar"
	"regexp"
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
	t.Parallel()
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

func TestShortPageIDAndLegacyPrefixEndToEnd(t *testing.T) {
	t.Parallel()
	srv, err := backend.Start(backend.Config{
		DataDir:          t.TempDir(),
		Host:             "127.0.0.1",
		Port:             0,
		AppVersion:       "0.1.158-go",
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
	code, m, _ := alice.do(t, "POST", "/api/auth/register", map[string]any{
		"handle": "alice", "displayName": "Alice", "password": "alice-password-1234",
	})
	if code != 201 {
		t.Fatalf("register: %d %v", code, m)
	}

	// 1. Creating a page via /api/v1/pages returns an 8-char lowercase Base36 ID.
	shortRe := regexp.MustCompile(`^[0-9a-z]{8}$`)
	code, created, raw := alice.do(t, "POST", "/api/v1/pages", map[string]any{
		"title": "短 ID 新页", "text": "hello",
	})
	if code != 201 {
		t.Fatalf("create page: %d %s", code, raw)
	}
	newID, _ := created["id"].(string)
	if !shortRe.MatchString(newID) {
		t.Fatalf("expected 8-char lowercase base36 page id, got %q", newID)
	}

	// 2. Seed a legacy 36-char UUID page and two colliding-prefix UUID pages.
	now := time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
	legacyID := "217b669f-4b9b-4c3a-8eaf-13958a502815"
	for _, pid := range []string{
		legacyID,
		"abcd1234-1111-4444-8888-000000000001",
		"abcd1234-2222-4444-8888-000000000002",
	} {
		code, m, _ = alice.do(t, "POST", "/api/records/personal/pages/"+pid, map[string]any{
			"action": "put",
			"value": map[string]any{
				"id": pid, "title_content": []any{map[string]any{"text": "Legacy " + pid[:8]}},
				"icon": "", "kind": "document", "created_at": now, "updated_at": now,
				"created_by": "alice", "updated_by": "alice",
			},
		})
		if code != 200 {
			t.Fatalf("seed legacy page %s: %d %v", pid, code, m)
		}
	}

	// 3. /api/records/locate resolves 8-char prefix and returns canonical pageId.
	code, loc, raw := alice.do(t, "GET", "/api/records/locate?page=217b669f", nil)
	if code != 200 || loc["pageId"] != legacyID || loc["scope"] != "personal" {
		t.Fatalf("locate legacy prefix: %d %s", code, raw)
	}

	// 4. /api/v1/pages/{prefix} GET, PATCH, child creation (parentId=prefix), and page chat all resolve to canonical UUID.
	code, got, raw := alice.do(t, "GET", "/api/v1/pages/217b669f", nil)
	if code != 200 || got["id"] != legacyID {
		t.Fatalf("GET page by prefix: %d %s", code, raw)
	}
	code, patched, raw := alice.do(t, "PATCH", "/api/v1/pages/217b669f", map[string]any{
		"title": "Updated Legacy", "baseRevision": got["revision"],
	})
	if code != 200 || patched["id"] != legacyID || patched["title"] != "Updated Legacy" {
		t.Fatalf("PATCH page by prefix: %d %s", code, raw)
	}

	code, child, raw := alice.do(t, "POST", "/api/v1/pages", map[string]any{
		"title": "子页面", "parentId": "217b669f", "text": "child",
	})
	if code != 201 {
		t.Fatalf("create child under prefix parent: %d %s", code, raw)
	}
	childPage, _ := child["page"].(map[string]any)
	if childPage["parent_id"] != legacyID {
		t.Fatalf("expected canonical parent_id %q, got %v", legacyID, childPage["parent_id"])
	}

	code, msg, raw := alice.do(t, "POST", "/api/v1/pages/217b669f/messages", map[string]any{
		"body": "hello via short prefix",
	})
	if code != 201 || msg["pageId"] != legacyID {
		t.Fatalf("POST chat by prefix: %d %s", code, raw)
	}
	code, list, raw := alice.do(t, "GET", "/api/v1/pages/217b669f/messages", nil)
	if code != 200 || list["pageId"] != legacyID {
		t.Fatalf("GET chat by prefix: %d %s", code, raw)
	}

	// 5. Ambiguous 8-char prefix returns 409 ambiguous_page_id on both locate and v1 endpoints.
	code, errBody, _ := alice.do(t, "GET", "/api/records/locate?page=abcd1234", nil)
	if code != 409 || errBody["code"] != "ambiguous_page_id" {
		t.Fatalf("locate ambiguous expected 409, got %d %v", code, errBody)
	}
	code, errBody, _ = alice.do(t, "GET", "/api/v1/pages/abcd1234", nil)
	if code != 409 || errBody["code"] != "ambiguous_page_id" {
		t.Fatalf("v1 ambiguous expected 409, got %d %v", code, errBody)
	}
}
