package workspace

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/liu-zhengdong/heinote/backend/internal/collab"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

type workspaceFixture struct {
	*Service
	Mux *http.ServeMux
}

func workspaceCheck(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}
func setupWorkspace(t *testing.T, options ...func(*Deps)) *workspaceFixture {
	t.Helper()
	db, err := store.Open(t.TempDir())
	workspaceCheck(t, err)
	t.Cleanup(func() { workspaceCheck(t, db.Close()) })
	mux := http.NewServeMux()
	hub := collab.NewHub(db.Collab, collab.HubConfig{})
	t.Cleanup(hub.Close)
	mux.Handle("GET /api/collaboration", hub)
	session := func(r *http.Request) *store.User {
		id := r.Header.Get("X-User")
		if id == "" || db.IsUserDisabled(id) {
			return nil
		}
		u, _ := db.UserByID(id)
		return u
	}
	d := Deps{Store: db, Hub: hub, SessionUser: session, Actor: func(r *http.Request) (store.Actor, error) {
		if auth := r.Header.Get("Authorization"); auth != "" {
			if !strings.HasPrefix(r.URL.Path, "/api/v1/") {
				return store.Actor{}, httpx.Fail(403, "token")
			}
			a, err := db.ResolveBearerActor(strings.TrimPrefix(auth, "Bearer "))
			if err != nil {
				return store.Actor{}, err
			}
			return *a, nil
		}
		if u := session(r); u != nil {
			return store.Actor{User: *u}, nil
		}
		return store.Actor{}, httpx.Fail(401, "请登录。", "unauthorized")
	}}
	for _, opt := range options {
		opt(&d)
	}
	f := &workspaceFixture{Register(mux, d), mux}
	t.Cleanup(f.Stop)
	for _, id := range []string{"a", "b", "c"} {
		role := "user"
		if id == "a" {
			role = "admin"
		}
		f.exec(t, "INSERT INTO users(id,handle,display_name,password,site_role,created_at) VALUES(?,?,?,'',?,?)", id, id, strings.ToUpper(id), role, httpx.NowISO())
	}
	return f
}
func (f *workspaceFixture) exec(t *testing.T, query string, args ...any) {
	t.Helper()
	_, err := f.Store.DB.Exec(query, args...)
	workspaceCheck(t, err)
}
func (f *workspaceFixture) request(t *testing.T, user, method, path string, body any, want int) row {
	t.Helper()
	var buf bytes.Buffer
	if body != nil {
		workspaceCheck(t, json.NewEncoder(&buf).Encode(body))
	}
	r := httptest.NewRequest(method, path, &buf)
	r.Header.Set("X-User", user)
	r.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	f.Mux.ServeHTTP(w, r)
	if w.Code != want {
		t.Fatalf("%s %s: expected %d, got %d: %.500s", method, path, want, w.Code, w.Body.String())
	}
	var out row
	if w.Body.Len() > 0 {
		workspaceCheck(t, json.Unmarshal(w.Body.Bytes(), &out))
	}
	return out
}
