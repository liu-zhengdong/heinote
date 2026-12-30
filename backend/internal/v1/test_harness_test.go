package v1_test

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"

	"github.com/liu-zhengdong/heinote/backend/internal/collab"
	"github.com/liu-zhengdong/heinote/backend/internal/core"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
	v1 "github.com/liu-zhengdong/heinote/backend/internal/v1"
)

type testEnv struct {
	t        *testing.T
	store    *store.Store
	svc      *v1.Service
	mux      *http.ServeMux
	alice    store.Actor
	bob      store.Actor
	sharedID string
	kbID     string
	kbHomeID string

	mu      sync.Mutex
	commits []collab.CommitNotification
}

func newTestEnv(t *testing.T) *testEnv {
	t.Helper()
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	now := httpx.NowISO()
	seedUser := func(id, handle, name, role string) store.Actor {
		_, err := st.DB.Exec(
			"INSERT INTO users(id, handle, display_name, password, site_role, created_at) VALUES(?,?,?,?,?,?)",
			id, handle, name, "hash", role, now,
		)
		if err != nil {
			t.Fatalf("insert user %s: %v", id, err)
		}
		return store.Actor{
			User: store.User{
				ID: id, Handle: handle, DisplayName: name, SiteRole: role, CreatedAt: &now,
			},
			TokenAccess: "write",
		}
	}

	alice := seedUser("u-alice", "alice", "Alice", "admin")
	bob := seedUser("u-bob", "bob", "Bob", "member")

	// Seed shared space (alice=owner, bob=editor).
	sharedID := "space-shared"
	if _, err := st.DB.Exec("INSERT INTO spaces(id, name, owner_id) VALUES(?,?,?)", sharedID, "共享空间", alice.User.ID); err != nil {
		t.Fatalf("insert shared space: %v", err)
	}
	if _, err := st.DB.Exec("INSERT INTO members(space_id, user_id, role) VALUES(?,?,?),(?,?,?)",
		sharedID, alice.User.ID, "owner", sharedID, bob.User.ID, "editor"); err != nil {
		t.Fatalf("insert shared members: %v", err)
	}

	// Seed knowledge base space (alice=owner, bob=editor) with home page.
	kbID := "space-kb"
	kbHomeID := "kb-home-1"
	if _, err := st.DB.Exec("INSERT INTO spaces(id, name, owner_id) VALUES(?,?,?)", kbID, "研发知识库", alice.User.ID); err != nil {
		t.Fatalf("insert kb space: %v", err)
	}
	if _, err := st.DB.Exec("INSERT INTO members(space_id, user_id, role) VALUES(?,?,?),(?,?,?)",
		kbID, alice.User.ID, "owner", kbID, bob.User.ID, "editor"); err != nil {
		t.Fatalf("insert kb members: %v", err)
	}
	if _, err := st.DB.Exec(
		"INSERT INTO knowledge_bases(space_id, home_page_id, description, archived, sort, revision, created_at) VALUES(?,?,?,?,?,?,?)",
		kbID, kbHomeID, "团队文档", 0, "manual", 1, now,
	); err != nil {
		t.Fatalf("insert knowledge_base: %v", err)
	}
	homeRow := core.PageRecordOf(core.NotePage{
		ID: kbHomeID, Title: "知识库首页", Kind: "document", ShareSpaceID: kbID,
		CreatedAt: now, UpdatedAt: now, CreatedBy: alice.User.ID, UpdatedBy: alice.User.ID,
	})
	homeBlk := core.StoredBlockRecord(*core.CreateBlock("kb-home-blk", "text", core.CreateBlockOptions{}))
	homeBlk["page"] = kbHomeID
	if err := st.PutQ(st.DB, kbID, "pages", kbHomeID, homeRow); err != nil {
		t.Fatalf("put kb home page: %v", err)
	}
	if err := st.PutQ(st.DB, kbID, "blocks", store.BlockRecordID(kbHomeID, "kb-home-blk"), homeBlk); err != nil {
		t.Fatalf("put kb home block: %v", err)
	}

	env := &testEnv{
		t:        t,
		store:    st,
		mux:      http.NewServeMux(),
		alice:    alice,
		bob:      bob,
		sharedID: sharedID,
		kbID:     kbID,
		kbHomeID: kbHomeID,
	}

	stop := st.Collab.OnCommit(func(n collab.CommitNotification) {
		env.mu.Lock()
		env.commits = append(env.commits, n)
		env.mu.Unlock()
	})
	t.Cleanup(stop)

	env.svc = v1.Register(env.mux, v1.Deps{
		Store: st,
		Actor: func(r *http.Request) (store.Actor, error) {
			switch r.Header.Get("X-Test-User") {
			case "bob":
				return bob, nil
			case "alice-readonly":
				ro := alice
				ro.TokenAccess = "read"
				return ro, nil
			default:
				return alice, nil
			}
		},
	})
	return env
}

func (e *testEnv) clearCommits() {
	e.mu.Lock()
	e.commits = nil
	e.mu.Unlock()
}

func (e *testEnv) popCommits() []collab.CommitNotification {
	e.mu.Lock()
	defer e.mu.Unlock()
	out := append([]collab.CommitNotification(nil), e.commits...)
	e.commits = nil
	return out
}

func (e *testEnv) doRaw(user, method, path string, body any) *httptest.ResponseRecorder {
	e.t.Helper()
	var r io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			e.t.Fatalf("marshal body: %v", err)
		}
		r = bytes.NewReader(b)
	}
	req := httptest.NewRequest(method, path, r)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if user != "" {
		req.Header.Set("X-Test-User", user)
	}
	rec := httptest.NewRecorder()
	e.mux.ServeHTTP(rec, req)
	return rec
}

func (e *testEnv) doJSON(user, method, path string, body any) (int, map[string]any) {
	e.t.Helper()
	rec := e.doRaw(user, method, path, body)
	var m map[string]any
	if rec.Body.Len() > 0 {
		if err := json.Unmarshal(rec.Body.Bytes(), &m); err != nil {
			e.t.Fatalf("%s %s status=%d non-JSON body: %s", method, path, rec.Code, rec.Body.String())
		}
	}
	return rec.Code, m
}

func (e *testEnv) doJSONSlice(user, method, path string, body any) (int, []any) {
	e.t.Helper()
	rec := e.doRaw(user, method, path, body)
	var s []any
	if rec.Body.Len() > 0 {
		if err := json.Unmarshal(rec.Body.Bytes(), &s); err != nil {
			e.t.Fatalf("%s %s status=%d non-JSON array body: %s", method, path, rec.Code, rec.Body.String())
		}
	}
	return rec.Code, s
}

func (e *testEnv) seedFile(scope, path, mime string, data []byte) {
	e.t.Helper()
	hash, size, err := e.store.Files.WriteBlob(bytes.NewReader(data), 10<<20)
	if err != nil {
		e.t.Fatalf("write blob: %v", err)
	}
	_, err = e.store.DB.Exec(
		"INSERT INTO files(scope, path, type, size, hash, created_at) VALUES(?,?,?,?,?,?)",
		scope, path, mime, size, hash, httpx.NowISO(),
	)
	if err != nil {
		e.t.Fatalf("insert file meta: %v", err)
	}
}

func mustStatus(t *testing.T, got, want int, body any) {
	t.Helper()
	if got != want {
		b, _ := json.Marshal(body)
		t.Fatalf("expected status %d, got %d; body=%s", want, got, string(b))
	}
}

func strField(m map[string]any, key string) string {
	s, _ := m[key].(string)
	return s
}

func mapField(m map[string]any, key string) map[string]any {
	v, _ := m[key].(map[string]any)
	return v
}

func sliceField(m map[string]any, key string) []any {
	v, _ := m[key].([]any)
	return v
}
