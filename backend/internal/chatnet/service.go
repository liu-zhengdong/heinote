// Package chatnet implements HeiNote's Page Chat, Webhooks + SSE Event Stream,
// Agent Auth Requests, and Workbench Iframe Embed Sessions.
package chatnet

import (
	"net/http"
	"strings"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/collab"
	"github.com/liu-zhengdong/heinote/backend/internal/core"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

// PublicShareTree represents a resolved public share link and its published page tree.
type PublicShareTree struct {
	ShareID  string
	UserID   string
	Scope    string
	PageID   string
	ChatMode string
	Pages    []*core.NotePage
}

// RunnerBridge is an optional hook supplied by agent-runners (Wave 5).
type RunnerBridge interface {
	ListMentionableForScope(actor store.Actor, canonicalScope string) []ChatAgentCandidate
	ResolveAgentMeta(agentID string) *ChatResolvedAgent
	ListActiveRuns(scope, pageID string) []map[string]any
	MarkTokenReplied(tokenID, pageID string)
}

// PageMutationEvent mirrors server/store.ts PageMutationEvent for webhook/SSE triggers.
type PageMutationEvent struct {
	Actor    store.Actor
	Scope    string
	PageID   string
	Previous store.Row
	Next     store.Row
}

// WebhookOptions configures WebhookManager timing, SSRF policy, and test hooks.
type WebhookOptions struct {
	SiteURL                string
	RetryDelays            []time.Duration
	Timeout                time.Duration
	MaxConsecutiveFailures int
	RateLimitPerMinute     int
	AllowPrivateNet        *bool
	AllowedHosts           []string
	SSEHeartbeat           time.Duration
	MaxAgentHop            int
	HTTPClient             *http.Client
	LookupIP               func(host string) ([]string, error)
}

// Deps supplies dependencies for registering all chatnet endpoints.
type Deps struct {
	Store              *store.Store
	Actor              func(r *http.Request) (store.Actor, error)
	SessionUser        func(r *http.Request) *store.User
	Hub                *collab.CollabHub
	PublicURL          string
	TrustProxy         bool
	Secure             bool
	GetDesktopOwnerID  func() string
	GetAllowPrivateNet func() bool
	IsImportActive     func() bool
	AuthRequestTTL     time.Duration
	WebhookOptions     WebhookOptions
	Runners            RunnerBridge
	OnChatWebhookEvent func(ChatWebhookEventInput)
	ResolvePublicShare func(token string) (*PublicShareTree, error)
	Now                func() time.Time
}

// Service owns Embed, AuthRequests, Webhooks/SSE, and Page Chat subsystems.
type Service struct {
	deps     Deps
	Embed    *EmbedManager
	Webhooks *WebhookManager
	auth     *authRequestHandler
	chat     *chatHandler
}

// NewService creates a chatnet Service without registering HTTP routes yet.
func NewService(deps Deps) *Service {
	if deps.Now == nil {
		deps.Now = time.Now
	}
	if deps.AuthRequestTTL <= 0 {
		deps.AuthRequestTTL = defaultAuthRequestTTL
	}
	if deps.PublicURL != "" && deps.WebhookOptions.SiteURL == "" {
		deps.WebhookOptions.SiteURL = deps.PublicURL
	}
	svc := &Service{deps: deps}
	svc.Embed = NewEmbedManager(deps.Store, deps.Now)
	svc.Webhooks = NewWebhookManager(deps.Store, deps.WebhookOptions, deps.GetAllowPrivateNet, deps.IsImportActive)
	svc.auth = newAuthRequestHandler(svc)
	svc.chat = newChatHandler(svc)
	return svc
}

// Register attaches all Page Chat, Webhooks/SSE, Agent Auth Request, and Embed
// endpoints to mux and returns the running-ready Service.
func Register(mux *http.ServeMux, deps Deps) *Service {
	svc := NewService(deps)

	handle := func(pattern string, fn func(w http.ResponseWriter, r *http.Request) error) {
		mux.HandleFunc(pattern, func(w http.ResponseWriter, r *http.Request) {
			if err := fn(w, r); err != nil {
				httpx.WriteError(w, err)
			}
		})
	}

	// Embed sessions
	handle("POST /api/v1/embed/tickets", svc.Embed.handleMintTicket(svc.actor))
	handle("GET /api/v1/embed/session", svc.Embed.handleRedeemSession)

	// Agent Auth Requests
	handle("POST /api/v1/auth/requests", svc.auth.handleCreate)
	handle("GET /api/v1/auth/requests/{id}", svc.auth.handlePoll)
	handle("GET /api/auth/requests", svc.auth.handleListPending)
	handle("POST /api/auth/requests/{id}/claim", svc.auth.handleClaim)
	handle("POST /api/auth/requests/{id}/approve", svc.auth.handleApprove)
	handle("POST /api/auth/requests/{id}/deny", svc.auth.handleDeny)

	// Webhooks & SSE Events
	handle("GET /api/v1/webhook", svc.Webhooks.handleGetWebhook(svc.actor))
	handle("PUT /api/v1/webhook", svc.Webhooks.handlePutWebhook(svc.actor))
	handle("DELETE /api/v1/webhook", svc.Webhooks.handleDeleteWebhook(svc.actor))
	handle("POST /api/v1/webhook/test", svc.Webhooks.handleTestWebhook(svc.actor, svc.requestSiteURL))
	handle("GET /api/v1/webhook/deliveries", svc.Webhooks.handleListDeliveries(svc.actor))
	handle("GET /api/v1/events", svc.Webhooks.handleEventStream(svc.actor, svc.requestSiteURL))
	handle("POST /api/tokens/{id}/webhook/test", svc.Webhooks.handleTokenWebhookTest(svc.actor, svc.requestSiteURL))
	handle("GET /api/tokens/{id}/webhook/deliveries", svc.Webhooks.handleTokenWebhookDeliveries(svc.actor))
	handle("POST /api/tokens/{id}/webhook/deliveries/{deliveryId}/retry", svc.Webhooks.handleTokenWebhookRetry(svc.actor))

	handlePage := func(pattern string, fn func(w http.ResponseWriter, r *http.Request) error) {
		handle(pattern, func(w http.ResponseWriter, r *http.Request) error {
			who, err := svc.actor(r)
			if err != nil {
				return err
			}
			if raw := r.PathValue("id"); raw != "" {
				resolved, _, _, err := svc.deps.Store.ResolvePageID(who, raw)
				if err != nil {
					return err
				}
				if resolved != "" && resolved != raw {
					r.SetPathValue("id", resolved)
				}
			}
			return fn(w, r)
		})
	}

	// Page Chat (Workspace / Agent)
	handle("GET /api/v1/agents", svc.chat.handleListAgents)
	handle("GET /api/v1/chat/unread", svc.chat.handleUnread)
	handlePage("GET /api/v1/pages/{id}/chat/quotes", svc.chat.handleListQuotes)
	handlePage("POST /api/v1/pages/{id}/chat/read", svc.chat.handleMarkRead)
	handlePage("GET /api/v1/pages/{id}/messages", svc.chat.handleListMessages)
	handlePage("POST /api/v1/pages/{id}/messages", svc.chat.handlePostMessage)
	handlePage("PATCH /api/v1/pages/{id}/messages/{messageId}", svc.chat.handleUpdateMessage)
	handlePage("DELETE /api/v1/pages/{id}/messages/{messageId}", svc.chat.handleDeleteMessage)
	handlePage("POST /api/v1/pages/{id}/messages/{messageId}/reactions", svc.chat.handleToggleReaction)

	// Page Chat (Public Share)
	handle("GET /api/public/{token}/messages/search", svc.chat.handlePublicSearch)
	handle("GET /api/public/{token}/chat/quotes", svc.chat.handlePublicQuotes)
	handle("GET /api/public/{token}/messages", svc.chat.handlePublicList)
	handle("POST /api/public/{token}/messages", svc.chat.handlePublicPost)
	handle("DELETE /api/public/{token}/messages/{messageId}", svc.chat.handlePublicDelete)
	handle("POST /api/public/{token}/messages/{messageId}/reactions", svc.chat.handlePublicReaction)

	return svc
}

// Start begins background webhook delivery processing.
func (s *Service) Start() { s.Webhooks.Start() }

// Stop stops background workers, aborts in-flight webhook requests, and closes SSE streams.
func (s *Service) Stop() { s.Webhooks.Stop() }

// Embed convenience forwarders for router reuse.
func (s *Service) Resolve(r *http.Request) *EmbedSession          { return s.Embed.Resolve(r) }
func (s *Service) ActorFor(r *http.Request) (*store.Actor, error) { return s.Embed.ActorFor(r) }
func (s *Service) FrameOrigin(r *http.Request) string             { return s.Embed.FrameOrigin(r) }
func (s *Service) Denied(path, method string) bool                { return s.Embed.Denied(path, method) }
func (s *Service) OnPageMutation(change PageMutationEvent) {
	s.Webhooks.EnqueuePageMutationEvent(change)
}
func (s *Service) DisconnectTokenStreams(tokenID string) { s.Webhooks.DisconnectTokenStreams(tokenID) }
func (s *Service) SetRunners(runners RunnerBridge, onChatEvent func(ChatWebhookEventInput)) {
	s.deps.Runners = runners
	s.deps.OnChatWebhookEvent = onChatEvent
}
func (s *Service) PendingAuthRequests(userID string, unclaimed bool) []map[string]any {
	return s.auth.pendingRequests(userID, unclaimed)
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

func (s *Service) requestSiteURL(r *http.Request) string {
	if s.deps.PublicURL != "" {
		return strings.TrimRight(s.deps.PublicURL, "/")
	}
	host := httpx.RequestHost(r, s.deps.TrustProxy)
	if host == "" {
		return ""
	}
	proto := httpx.RequestProto(r, s.deps.Secure, s.deps.TrustProxy)
	return proto + "://" + host
}

func externalScope(scope string) string { return store.ExternalScope(scope) }

func badReq(msg string) error { return httpx.BadRequest(msg) }

func decodeStrictJSON(r *http.Request, maxBytes int64, dst any) error {
	return httpx.DecodeStrictJSON(r, maxBytes, dst)
}

func decodeOptionalStrictJSON(r *http.Request, maxBytes int64, dst any) (bool, error) {
	return httpx.DecodeOptionalStrictJSON(r, maxBytes, dst)
}
