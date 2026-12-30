package federation

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/collab"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
	"github.com/liu-zhengdong/heinote/backend/internal/v1"
	"github.com/liu-zhengdong/heinote/backend/internal/workspace"
)

type fixture struct {
	*Service
	Mux *http.ServeMux
}

func check(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func newFixture(t *testing.T, opts ...func(*Deps)) *fixture {
	t.Helper()
	db, err := store.Open(t.TempDir())
	check(t, err)
	t.Cleanup(func() { check(t, db.Close()) })
	f := &fixture{Mux: http.NewServeMux()}
	session := func(r *http.Request) *store.User {
		if id := r.Header.Get("X-User"); id != "" && !db.IsUserDisabled(id) {
			u, _ := db.UserByID(id)
			return u
		}
		if c, err := r.Cookie("notes_session"); err == nil {
			u, _ := db.ResolveSessionByRawToken(c.Value)
			return u
		}
		return nil
	}
	d := Deps{Store: db, SessionUser: session, IsRegistrationOpen: func() bool { return true },
		Actor: func(r *http.Request) (store.Actor, error) {
			if a, err := f.ResolveMountActor(r); err != nil {
				return store.Actor{}, err
			} else if a != nil {
				return *a, nil
			}
			if h := r.Header.Get("Authorization"); h != "" {
				a, err := db.ResolveBearerActor(strings.TrimPrefix(h, "Bearer "))
				if err != nil {
					return store.Actor{}, err
				}
				return *a, nil
			}
			if u := session(r); u != nil {
				return store.Actor{User: *u}, nil
			}
			return store.Actor{}, httpx.Fail(401, "请登录。", "unauthorized")
		},
		Login: func(w http.ResponseWriter, r *http.Request, id, method string) error {
			token := httpx.RandomSecret()
			_, err := db.DB.Exec("INSERT INTO sessions(hash,user_id,expires) VALUES(?,?,?)", httpx.SHA256Hex(token), id, time.Now().Add(time.Hour).UnixMilli())
			if err == nil {
				db.RecordLogin(id, method, "", r.UserAgent())
				http.SetCookie(w, &http.Cookie{Name: "notes_session", Value: token, Path: "/", HttpOnly: true})
			}
			return err
		}}
	for _, opt := range opts {
		opt(&d)
	}
	d.Hub = collab.NewHub(db.Collab, collab.HubConfig{PublicURL: d.PublicURL, ConsumeMountTicket: func(v string) (string, string, bool) { return f.ConsumeMountTicket(v) }})
	t.Cleanup(d.Hub.Close)
	f.Mux.Handle("GET /api/collaboration", d.Hub)
	d.V1 = v1.Register(f.Mux, v1.Deps{Store: db, Actor: d.Actor, Hub: d.Hub})
	d.Workspace = workspace.Register(f.Mux, workspace.Deps{Store: db, Actor: d.Actor, SessionUser: d.SessionUser, Hub: d.Hub, AdminDeps: workspace.AdminDeps{IsRegistrationOpen: d.IsRegistrationOpen}})
	f.Service = Register(f.Mux, d)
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

func (f *fixture) exec(t *testing.T, query string, args ...any) {
	t.Helper()
	_, err := f.Store.DB.Exec(query, args...)
	check(t, err)
}

func (f *fixture) request(t *testing.T, user, method, url string, body any, want int) row {
	t.Helper()
	var b bytes.Buffer
	if body != nil {
		check(t, json.NewEncoder(&b).Encode(body))
	}
	req := httptest.NewRequest(method, url, &b)
	req.Header.Set("Content-Type", "application/json")
	if user != "" {
		req.Header.Set("X-User", user)
	}
	rec := httptest.NewRecorder()
	f.Mux.ServeHTTP(rec, req)
	if rec.Code != want {
		t.Fatalf("%s %s: expected %d, got %d: %s", method, url, want, rec.Code, rec.Body.String())
	}
	var result row
	if rec.Body.Len() > 0 {
		check(t, json.Unmarshal(rec.Body.Bytes(), &result))
	}
	return result
}
