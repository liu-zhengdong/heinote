package chatnet_test

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"image"
	"image/color"
	"image/png"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/chatnet"
	"github.com/liu-zhengdong/heinote/backend/internal/collab"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

type testHarness struct {
	t   *testing.T
	st  *store.Store
	svc *chatnet.Service
	srv *httptest.Server

	alice    store.User
	bob      store.User
	carol    store.User
	outsider store.User

	aliceSess    string
	bobSess      string
	carolSess    string
	outsiderSess string

	aliceTokID, aliceTokRaw       string
	aliceReadTokID, aliceReadRaw  string
	aliceEmbedID, aliceEmbedRaw   string
	bobTokID, bobTokRaw           string
	spaceID                       string
	sharedPageID, subPageID       string
	privatePageID, archivedPageID string
	memoPageID, dbID, dbRowID     string
}

func newTestHarness(t *testing.T, allowPrivateNet bool, extraOpts ...func(*chatnet.Deps)) *testHarness {
	t.Helper()
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	h := &testHarness{
		t:              t,
		st:             st,
		spaceID:        "space-1",
		sharedPageID:   "p-shared",
		subPageID:      "p-sub",
		privatePageID:  "p-private",
		archivedPageID: "p-archived",
		memoPageID:     "p-memo",
		dbID:           "db-1",
		dbRowID:        "row-1",
	}
	h.seedData()

	mux := http.NewServeMux()
	allowPriv := allowPrivateNet
	deps := chatnet.Deps{
		Store: st,
		Actor: func(r *http.Request) (store.Actor, error) {
			if auth := r.Header.Get("Authorization"); strings.HasPrefix(auth, "Bearer ") {
				a, err := st.ResolveBearerActor(strings.TrimPrefix(auth, "Bearer "))
				if err != nil {
					return store.Actor{}, err
				}
				return *a, nil
			}
			if u := h.resolveSession(r); u != nil {
				return store.Actor{User: *u}, nil
			}
			return store.Actor{}, httpx.Fail(401, "请先登录。", "unauthorized")
		},
		SessionUser: func(r *http.Request) *store.User {
			return h.resolveSession(r)
		},
		WebhookOptions: chatnet.WebhookOptions{
			AllowPrivateNet:        &allowPriv,
			RetryDelays:            []time.Duration{25 * time.Millisecond, 50 * time.Millisecond},
			Timeout:                3 * time.Second,
			MaxConsecutiveFailures: 2,
			SSEHeartbeat:           200 * time.Millisecond,
			MaxAgentHop:            4,
		},
	}
	for _, fn := range extraOpts {
		fn(&deps)
	}
	h.svc = chatnet.Register(mux, deps)
	h.svc.Start()
	t.Cleanup(h.svc.Stop)

	h.srv = httptest.NewServer(mux)
	t.Cleanup(h.srv.Close)
	return h
}

func (h *testHarness) resolveSession(r *http.Request) *store.User {
	c, err := r.Cookie("notes_session")
	if err != nil || c.Value == "" {
		return nil
	}
	u, _ := h.st.ResolveSessionByRawToken(c.Value)
	return u
}

func (h *testHarness) seedData() {
	t := h.t
	now := httpx.NowISO()
	exp := time.Now().Add(24 * time.Hour).UnixMilli()

	insertUser := func(id, handle, name, role string) (store.User, string) {
		_, err := h.st.DB.Exec(
			"INSERT INTO users(id, handle, display_name, password, site_role, created_at) VALUES(?,?,?,'hash',?,?)",
			id, handle, name, role, now,
		)
		if err != nil {
			t.Fatalf("insert user %s: %v", id, err)
		}
		sess := httpx.RandomSecret()
		_, err = h.st.DB.Exec("INSERT INTO sessions(hash, user_id, expires) VALUES(?,?,?)", httpx.SHA256Hex(sess), id, exp)
		if err != nil {
			t.Fatalf("insert session %s: %v", id, err)
		}
		return store.User{ID: id, Handle: handle, DisplayName: name, SiteRole: role}, sess
	}

	h.alice, h.aliceSess = insertUser("u-alice", "alice", "Alice", "admin")
	h.bob, h.bobSess = insertUser("u-bob", "bob", "Bob", "user")
	h.carol, h.carolSess = insertUser("u-carol", "carol", "Carol", "user")
	h.outsider, h.outsiderSess = insertUser("u-out", "outsider", "Outsider", "user")

	exec := func(q string, args ...any) {
		if _, err := h.st.DB.Exec(q, args...); err != nil {
			t.Fatalf("seed exec %q: %v", q, err)
		}
	}
	exec("INSERT INTO spaces(id, name, owner_id) VALUES(?,?,?)", h.spaceID, "Team Space", h.alice.ID)
	exec("INSERT INTO members(space_id, user_id, role) VALUES(?,?,?)", h.spaceID, h.alice.ID, "owner")
	exec("INSERT INTO members(space_id, user_id, role) VALUES(?,?,?)", h.spaceID, h.bob.ID, "editor")
	exec("INSERT INTO members(space_id, user_id, role) VALUES(?,?,?)", h.spaceID, h.carol.ID, "viewer")

	insertToken := func(id, userID, name, access string, embed int) string {
		raw := "notes_" + httpx.RandomSecret()
		exec(`INSERT INTO tokens(id, hash, user_id, name, display_name, avatar, access, created_at, embed, webhook_shared_trigger)
		      VALUES(?,?,?,?,?,'initial',?,?,?,1)`,
			id, httpx.SHA256Hex(raw), userID, name, name, access, now, embed)
		return raw
	}
	h.aliceTokID = "tok-alice"
	h.aliceTokRaw = insertToken(h.aliceTokID, h.alice.ID, "AliceBot", "write", 0)
	h.aliceReadTokID = "tok-alice-ro"
	h.aliceReadRaw = insertToken(h.aliceReadTokID, h.alice.ID, "AliceRO", "read", 0)
	h.aliceEmbedID = "tok-alice-embed"
	h.aliceEmbedRaw = insertToken(h.aliceEmbedID, h.alice.ID, "AliceEmbed", "write", 1)
	h.bobTokID = "tok-bob"
	h.bobTokRaw = insertToken(h.bobTokID, h.bob.ID, "BobBot", "write", 0)

	putPage := func(scope, id string, val store.Row) {
		raw, _ := json.Marshal(val)
		exec("INSERT INTO records(scope, collection, id, value) VALUES(?, 'pages', ?, ?)", scope, id, string(raw))
	}
	putPage(h.spaceID, h.sharedPageID, store.Row{
		"kind": "document", "title_content": []any{map[string]any{"text": "Shared Doc"}},
		"share_space_id": h.spaceID, "created_at": now, "updated_at": now,
	})
	putPage(h.spaceID, h.subPageID, store.Row{
		"kind": "document", "title_content": []any{map[string]any{"text": "Sub Doc"}},
		"parent_id": h.sharedPageID, "created_at": now, "updated_at": now,
	})
	putPage("user:"+h.alice.ID, h.privatePageID, store.Row{
		"kind": "document", "title_content": []any{map[string]any{"text": "Secret Private Page"}},
		"created_at": now, "updated_at": now,
	})
	putPage(h.spaceID, h.archivedPageID, store.Row{
		"kind": "document", "title_content": []any{map[string]any{"text": "Archived Doc"}},
		"archived": true, "created_at": now, "updated_at": now,
	})
	putPage("user:"+h.alice.ID, h.memoPageID, store.Row{
		"kind": "memo", "title_content": []any{map[string]any{"text": "Quick Memo"}},
		"tags": []any{"work/urgent"}, "created_at": now, "updated_at": now,
	})
	putPage(h.spaceID, h.dbID, store.Row{
		"kind": "database", "title_content": []any{map[string]any{"text": "Tasks DB"}},
		"database": map[string]any{
			"properties": []any{
				map[string]any{
					"id": "status", "name": "状态", "type": "status",
					"status_options": []any{
						map[string]any{"id": "todo", "name": "待办", "group": "todo"},
						map[string]any{"id": "done", "name": "已完成", "group": "complete"},
					},
				},
			},
			"views": []any{map[string]any{"id": "v1", "name": "Table", "kind": "table"}},
		},
		"created_at": now, "updated_at": now,
	})

	exec("INSERT INTO shares(id, token, user_id, scope, page_id, created_at, chat_mode) VALUES(?,?,?,?,?,?,?)",
		"sh-open", "tok-open", h.alice.ID, h.spaceID, h.sharedPageID, now, "open")
	exec("INSERT INTO shares(id, token, user_id, scope, page_id, created_at, chat_mode) VALUES(?,?,?,?,?,?,?)",
		"sh-ro", "tok-readonly", h.alice.ID, h.spaceID, h.sharedPageID, now, "readonly")
	exec("INSERT INTO shares(id, token, user_id, scope, page_id, created_at, chat_mode) VALUES(?,?,?,?,?,?,?)",
		"sh-hid", "tok-hidden", h.alice.ID, h.spaceID, h.sharedPageID, now, "hidden")

	_ = collab.PermissionChangeFilter{}
}

func (h *testHarness) doReq(method, path string, body any, headers map[string]string, sessionCookie string) (*http.Response, []byte) {
	h.t.Helper()
	var bodyReader io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			h.t.Fatalf("marshal body: %v", err)
		}
		bodyReader = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, h.srv.URL+path, bodyReader)
	if err != nil {
		h.t.Fatalf("NewRequest: %v", err)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if sessionCookie != "" {
		req.AddCookie(&http.Cookie{Name: "notes_session", Value: sessionCookie})
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	client := &http.Client{
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	resp, err := client.Do(req)
	if err != nil {
		h.t.Fatalf("%s %s: %v", method, path, err)
	}
	defer resp.Body.Close()
	data, _ := io.ReadAll(resp.Body)
	return resp, data
}

func decodeMap(t *testing.T, raw []byte) map[string]any {
	t.Helper()
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatalf("json unmarshal %q: %v", string(raw), err)
	}
	return out
}

func makeTinyPNGDataURL(t *testing.T) string {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, 8, 8))
	for y := 0; y < 8; y++ {
		for x := 0; x < 8; x++ {
			img.Set(x, y, color.RGBA{R: 40, G: 120, B: 220, A: 255})
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatalf("png encode: %v", err)
	}
	return "data:image/png;base64," + base64.StdEncoding.EncodeToString(buf.Bytes())
}
