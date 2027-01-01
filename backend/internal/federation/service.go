// Package federation owns external login, cross-instance mounts and application
// connections. The embedding server owns the store, hub and browser sessions.
package federation

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"sync"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/collab"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
	"github.com/liu-zhengdong/heinote/backend/internal/v1"
	"github.com/liu-zhengdong/heinote/backend/internal/workspace"
)

type row = map[string]any

type Deps struct {
	Store              *store.Store
	Hub                *collab.CollabHub
	V1                 *v1.Service
	Workspace          *workspace.Service
	Actor              func(*http.Request) (store.Actor, error)
	SessionUser        func(*http.Request) *store.User
	Login              func(w http.ResponseWriter, r *http.Request, userID, method string) error
	IsRegistrationOpen func() bool
	IsEmbed            func(*http.Request) bool
	PublicURL          string
	Secure, TrustProxy bool
	ShareOrigin        func(*http.Request) httpx.ShareOriginResolution
	GitHub             *GitHubConfig
	QRTTL              time.Duration
	Now                func() time.Time
	AppConfig          AppConfig
}

type Service struct {
	Deps
	appState
	loginState
	peerState
	mountState
	lifecycle sync.Mutex
	cancel    context.CancelFunc
	done      chan struct{}
}

func Register(mux *http.ServeMux, d Deps) *Service {
	if d.Now == nil {
		d.Now = time.Now
	}
	if d.IsRegistrationOpen == nil {
		d.IsRegistrationOpen = func() bool { return d.Store.GetBoolSetting("registrationOpen", false) }
	}
	if d.IsEmbed == nil {
		d.IsEmbed = func(r *http.Request) bool { c, e := r.Cookie("notes_embed"); return e == nil && c.Value != "" }
	}
	if d.V1 == nil {
		d.V1 = v1.NewService(v1.Deps{Store: d.Store, Actor: d.Actor, Hub: d.Hub})
	}
	if d.Workspace == nil {
		d.Workspace = workspace.Register(http.NewServeMux(), workspace.Deps{Store: d.Store, Actor: d.Actor, SessionUser: d.SessionUser, Hub: d.Hub,
			AdminDeps: workspace.AdminDeps{IsRegistrationOpen: d.IsRegistrationOpen}})
	}
	s := &Service{Deps: d}
	s.registerLogin(mux)
	s.registerPeer(mux)
	s.registerMounts(mux)
	s.registerApps(mux)
	return s
}

func (s *Service) Start() {
	s.lifecycle.Lock()
	defer s.lifecycle.Unlock()
	if s.cancel != nil {
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	s.cancel = cancel
	done := make(chan struct{})
	s.done = done
	go func() { defer close(done); s.runApps(ctx) }()
}

// Stop shuts down event streams and waits for scheduled work before DB close.
func (s *Service) Stop() {
	s.lifecycle.Lock()
	defer s.lifecycle.Unlock()
	if s.cancel != nil {
		s.cancel()
	}
	s.stopApps()
	if s.cancel != nil {
		<-s.done
		s.cancel = nil
	}
}

func (s *Service) origin(r *http.Request) string {
	if s.PublicURL != "" {
		origin, _ := ParseHTTPOrigin(s.PublicURL, "本站地址")
		return origin
	}
	return httpx.RequestProto(r, s.Secure, s.TrustProxy) + "://" + httpx.RequestHost(r, s.TrustProxy)
}

func (s *Service) shareableOrigin(r *http.Request) string {
	if s.ShareOrigin != nil {
		if res := s.ShareOrigin(r); res.ShareOrigin != nil && *res.ShareOrigin != "" {
			return *res.ShareOrigin
		}
	}
	return s.origin(r)
}

func handle(mux *http.ServeMux, pattern string, fn func(http.ResponseWriter, *http.Request) error) {
	mux.HandleFunc(pattern, func(w http.ResponseWriter, r *http.Request) {
		if err := fn(w, r); err != nil {
			httpx.WriteError(w, err)
		}
	})
}

func badInput() error { return httpx.Fail(400, "请求参数无效。", "bad_request") }

func strictJSON(r *http.Request, dst any) error {
	var raw json.RawMessage
	if err := httpx.ReadJSON(r, 4<<20, &raw); err != nil {
		return err
	}
	if len(raw) == 0 || raw[0] != '{' {
		return badInput()
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		return badInput()
	}
	return nil
}
