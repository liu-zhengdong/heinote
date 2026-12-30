// Package mcp implements HeiNote's MCP JSON-RPC endpoint, OAuth 2.1 authorization
// server (RFC 9728 / RFC 8414 / PKCE / DCR / CIMD), and local Agent Runners WS hub.
package mcp

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/chatnet"
	"github.com/liu-zhengdong/heinote/backend/internal/collab"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
	v1 "github.com/liu-zhengdong/heinote/backend/internal/v1"
)

// ProfileActor describes a persisted device Agent Profile (`ra_...`).
type ProfileActor struct {
	ID          string `json:"id"`
	DeviceID    string `json:"deviceId"`
	Key         string `json:"key"`
	DisplayName string `json:"displayName"`
	Avatar      string `json:"avatar"`
}

// Deps supplies all dependencies needed by MCP, OAuth 2.1, and Agent Runners.
type Deps struct {
	Store            *store.Store
	Hub              *collab.CollabHub
	Chatnet          *chatnet.Service
	Actor            func(r *http.Request) (store.Actor, error)
	SessionUser      func(r *http.Request) *store.User
	OnPageMutation   func(actor store.Actor, scope, pageID string, previous, next store.Row)
	OnAgentActivity  func(userID string)
	ImportCommitting func() bool
	CimdFetcher      CimdFetcher
	PublicURL        string
	TrustProxy       bool
	Secure           bool
	AppName          string
	AppVersion       string
	MaxAgentHop      int
	Heartbeat        time.Duration
	Now              func() time.Time
}

// Service owns OAuth, MCP JSON-RPC dispatch, and the AgentRunnerHub.
type Service struct {
	deps    Deps
	OAuth   *OAuthManager
	Runners *AgentRunnerHub

	toolMux *http.ServeMux
	v1Svc   *v1.Service
}

type actorCtxKey struct{}

// NewService constructs a Service with an in-process v1 + chatnet tool mux
// sharing the live Store, CollabHub, and Chatnet Webhooks.
func NewService(deps Deps) *Service {
	if deps.Now == nil {
		deps.Now = time.Now
	}
	if deps.AppName == "" {
		deps.AppName = "heinote"
	}
	if deps.AppVersion == "" {
		deps.AppVersion = "0.0.0"
	}
	svc := &Service{
		deps:    deps,
		toolMux: http.NewServeMux(),
	}

	ctxActor := func(r *http.Request) (store.Actor, error) {
		if a, ok := r.Context().Value(actorCtxKey{}).(store.Actor); ok {
			return a, nil
		}
		return store.Actor{}, httpx.Fail(401, "请先登录。", "unauthorized")
	}

	svc.Runners = newAgentRunnerHub(svc)
	svc.v1Svc = v1.Register(svc.toolMux, v1.Deps{
		Store:          deps.Store,
		Actor:          ctxActor,
		Hub:            deps.Hub,
		OnPageMutation: deps.OnPageMutation,
	})
	chatSvc := chatnet.Register(svc.toolMux, chatnet.Deps{
		Store:      deps.Store,
		Actor:      ctxActor,
		Hub:        deps.Hub,
		PublicURL:  deps.PublicURL,
		TrustProxy: deps.TrustProxy,
		Secure:     deps.Secure,
		Runners:    svc.Runners,
	})
	if deps.Chatnet != nil && deps.Chatnet.Webhooks != nil {
		chatSvc.Webhooks = deps.Chatnet.Webhooks
	}

	svc.OAuth = newOAuthManager(svc)
	return svc
}

// Register attaches all OAuth 2.1, MCP JSON-RPC, and Agent Runner HTTP/WS routes.
func Register(mux *http.ServeMux, deps Deps) *Service {
	svc := NewService(deps)
	svc.OAuth.registerRoutes(mux)
	svc.registerMCPRoutes(mux)
	svc.registerRunnerRoutes(mux)
	return svc
}

// Start begins background heartbeat and expiry loops for Agent Runners.
func (s *Service) Start() { s.Runners.Start() }

// Stop closes all runner WebSocket connections and stops background loops cleanly.
func (s *Service) Stop() { s.Runners.Stop() }

// ResolveDelegatedToken resolves an ephemeral in-memory runner delegated token (`hnd_...`).
func (s *Service) ResolveDelegatedToken(rawToken string) *store.Actor {
	return s.Runners.ResolveDelegatedToken(rawToken)
}

// ResolveProfileActor resolves a persisted device Agent Profile (`ra_...`).
func (s *Service) ResolveProfileActor(userID, profileID, requiredDeviceID string) *ProfileActor {
	return s.Runners.ResolveProfileActor(userID, profileID, requiredDeviceID)
}

// HandleRunnerUpgrade handles a WebSocket upgrade request for `/api/v1/runner/ws` (or `/api/v1/runners/ws`).
func (s *Service) HandleRunnerUpgrade(w http.ResponseWriter, r *http.Request) bool {
	return s.Runners.HandleUpgrade(w, r)
}

// HandleChatMessage dispatches `@agent` mentions or replies targeting online local runner agents.
func (s *Service) HandleChatMessage(input RunnerChatDispatchInput) []string {
	return s.Runners.HandleChatMessage(input)
}

// DisconnectRunnerByToken disconnects all active runner WebSockets authenticated by tokenID.
func (s *Service) DisconnectRunnerByToken(tokenID string) int {
	return s.Runners.DisconnectByToken(tokenID)
}

// IsOAuthToken reports whether tokenID was issued via MCP OAuth 2.1.
func (s *Service) IsOAuthToken(tokenID string) bool {
	return s.OAuth.IsOAuthToken(tokenID)
}

// AuthenticateMcp authenticates an incoming `/mcp` request (supporting delegated, API, and OAuth tokens).
func (s *Service) AuthenticateMcp(w http.ResponseWriter, r *http.Request) *store.Actor {
	return s.OAuth.AuthenticateMcp(w, r)
}

func (s *Service) actor(r *http.Request) (store.Actor, error) {
	if s.deps.Actor == nil {
		return store.Actor{}, httpx.Fail(401, "请先登录。", "unauthorized")
	}
	return s.deps.Actor(r)
}

func (s *Service) sessionUser(r *http.Request) *store.User {
	if s.deps.SessionUser == nil {
		return nil
	}
	return s.deps.SessionUser(r)
}

func (s *Service) publicOrigin(r *http.Request) string {
	if s.deps.PublicURL != "" {
		if norm := httpx.NormalizeOrigin(s.deps.PublicURL); norm != "" {
			return norm
		}
		return strings.TrimRight(s.deps.PublicURL, "/")
	}
	host := httpx.RequestHost(r, s.deps.TrustProxy)
	if host == "" {
		host = r.Host
	}
	proto := httpx.RequestProto(r, s.deps.Secure, s.deps.TrustProxy)
	return proto + "://" + host
}

func (s *Service) withActor(ctx context.Context, a store.Actor) context.Context {
	return context.WithValue(ctx, actorCtxKey{}, a)
}

func externalScope(scope string) string {
	if strings.HasPrefix(scope, "user:") {
		return "personal"
	}
	return scope
}

func badReq(msg string) error {
	return httpx.Fail(400, msg, "bad_request")
}

func decodeStrictJSON(r *http.Request, maxBytes int64, dst any) error {
	if r.Body == nil {
		return badReq("请求体无效。")
	}
	raw, err := io.ReadAll(io.LimitReader(r.Body, maxBytes+1))
	if err != nil {
		return badReq("请求体读取失败。")
	}
	if int64(len(raw)) > maxBytes {
		return httpx.Fail(413, "请求体过大。", "too_large")
	}
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		trimmed = []byte("{}")
	}
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		return badReq("请求参数无效：" + err.Error())
	}
	var extra any
	if err := dec.Decode(&extra); err != nil && !errors.Is(err, io.EOF) {
		return badReq("请求体包含多余数据。")
	}
	return nil
}

func nonEmptyOr(v, fallback string) string {
	if v != "" {
		return v
	}
	return fallback
}

func strVal(v any) string {
	s, _ := v.(string)
	return s
}
