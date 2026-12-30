package api

import (
	"net/http"
	"strings"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/chatnet"
	"github.com/liu-zhengdong/heinote/backend/internal/collab"
	"github.com/liu-zhengdong/heinote/backend/internal/federation"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
	v1 "github.com/liu-zhengdong/heinote/backend/internal/v1"
	"github.com/liu-zhengdong/heinote/backend/internal/workspace"
)

type Config struct {
	Store                  *store.Store
	AppName                string
	AppVersion             string
	AppRepository          string
	AppContact             string
	BuildID                string
	StartedAt              time.Time
	PublicURL              string
	Secure                 bool
	TrustProxy             bool
	RegistrationOpen       bool
	WebhookAllowPrivateNet bool
	DesktopMode            bool
	GitHub                 *federation.GitHubConfig
	QRTTL                  time.Duration
	AuthRequestTTL         time.Duration
	ListenPort             func() int
	LanAddresses           []httpx.LanAddress
	UseCustomLan           bool
}

type Services struct {
	Hub        *collab.CollabHub
	V1         *v1.Service
	Workspace  *workspace.Service
	Chatnet    *chatnet.Service
	Federation *federation.Service
}

type Router struct {
	cfg        Config
	mux        *http.ServeMux
	Hub        *collab.CollabHub
	Chatnet    *chatnet.Service
	Federation *federation.Service

	loginHandleLimiter    *httpx.BoundedRateLimiter
	loginIPLimiter        *httpx.BoundedRateLimiter
	registerIPLimiter     *httpx.BoundedRateLimiter
	registerHourlyLimiter *httpx.BoundedRateLimiter
	passwordChangeLimiter *httpx.BoundedRateLimiter
	userSearchLimiter     *httpx.BoundedRateLimiter
	searchLimiter         *httpx.BoundedRateLimiter
}

func NewHandler(cfg Config) (http.Handler, *Services) {
	if cfg.AppName == "" {
		cfg.AppName = "heinote"
	}
	if cfg.StartedAt.IsZero() {
		cfg.StartedAt = time.Now().UTC()
	}
	buildID := cfg.BuildID
	if buildID == "" {
		buildID = cfg.AppVersion
	}

	r := &Router{
		cfg:                   cfg,
		mux:                   http.NewServeMux(),
		loginHandleLimiter:    httpx.NewBoundedRateLimiter(10*time.Minute, 15),
		loginIPLimiter:        httpx.NewBoundedRateLimiter(10*time.Minute, 60),
		registerIPLimiter:     httpx.NewBoundedRateLimiter(10*time.Minute, 15),
		registerHourlyLimiter: httpx.NewBoundedRateLimiter(60*time.Minute, 30),
		passwordChangeLimiter: httpx.NewBoundedRateLimiter(10*time.Minute, 10),
		userSearchLimiter:     httpx.NewBoundedRateLimiter(1*time.Minute, 60),
		searchLimiter:         httpx.NewBoundedRateLimiter(1*time.Minute, 120),
	}

	hub := collab.NewHub(cfg.Store.Collab, collab.HubConfig{
		Version:    cfg.AppVersion,
		BuildID:    buildID,
		PublicURL:  cfg.PublicURL,
		Secure:     cfg.Secure,
		TrustProxy: cfg.TrustProxy,
		ConsumeMountTicket: func(ticket string) (string, string, bool) {
			if r.Federation == nil {
				return "", "", false
			}
			return r.Federation.ConsumeMountTicket(ticket)
		},
	})
	r.Hub = hub

	isWebhookPrivateNet := func() bool {
		return cfg.Store.GetBoolSetting("webhookAllowPrivateNet", cfg.WebhookAllowPrivateNet)
	}

	r.registerAuthRoutes()
	r.registerSpaceRoutes()
	r.registerRecordRoutes()
	r.registerAvatarRoutes()
	r.registerTokenRoutes()
	r.registerSearchRoutes()

	v1Svc := v1.Register(r.mux, v1.Deps{
		Store: cfg.Store,
		Actor: r.actor,
		Hub:   hub,
		OnPageMutation: func(actor store.Actor, scope, pageID string, previous, next store.Row) {
			if r.Chatnet != nil {
				r.Chatnet.OnPageMutation(chatnet.PageMutationEvent{
					Actor:    actor,
					Scope:    scope,
					PageID:   pageID,
					Previous: previous,
					Next:     next,
				})
			}
		},
	})

	ws := workspace.Register(r.mux, workspace.Deps{
		Store:       cfg.Store,
		Actor:       r.actor,
		SessionUser: r.sessionUser,
		Hub:         hub,
		ShareOrigin: r.shareOriginForRequest,
		TrustProxy:  cfg.TrustProxy,
		AdminDeps: workspace.AdminDeps{
			AppName:                    cfg.AppName,
			AppVersion:                 cfg.AppVersion,
			Repository:                 cfg.AppRepository,
			Contact:                    cfg.AppContact,
			StartedAt:                  cfg.StartedAt,
			OnPasswordReset:            r.clearLoginThrottle,
			IsRegistrationOpen:         r.isRegistrationOpen,
			IsGitHubEnabled:            func() bool { return r.Federation != nil && r.Federation.GitHubEnabled() },
			IsWebhookPrivateNetAllowed: isWebhookPrivateNet,
		},
	})

	chat := chatnet.Register(r.mux, chatnet.Deps{
		Store:              cfg.Store,
		Actor:              r.actor,
		SessionUser:        r.sessionUser,
		Hub:                hub,
		PublicURL:          cfg.PublicURL,
		TrustProxy:         cfg.TrustProxy,
		Secure:             cfg.Secure,
		GetAllowPrivateNet: isWebhookPrivateNet,
		AuthRequestTTL:     cfg.AuthRequestTTL,
	})
	r.Chatnet = chat

	fed := federation.Register(r.mux, federation.Deps{
		Store:              cfg.Store,
		Hub:                hub,
		V1:                 v1Svc,
		Workspace:          ws,
		Actor:              r.actor,
		SessionUser:        r.sessionUser,
		Login:              r.establishSession,
		IsRegistrationOpen: r.isRegistrationOpen,
		IsEmbed:            func(req *http.Request) bool { return chat.Resolve(req) != nil },
		PublicURL:          cfg.PublicURL,
		Secure:             cfg.Secure,
		TrustProxy:         cfg.TrustProxy,
		GitHub:             cfg.GitHub,
		QRTTL:              cfg.QRTTL,
		AppConfig: federation.AppConfig{
			IsPrivateNetAllowed: isWebhookPrivateNet,
		},
	})
	r.Federation = fed

	// Fallback 404 for unknown /api/ paths.
	r.mux.HandleFunc("/api/", func(w http.ResponseWriter, req *http.Request) {
		httpx.WriteError(w, httpx.Fail(404, "接口不存在。", "not_found"))
	})

	handler := httpx.WithSecurity(httpx.SecurityConfig{
		Secure:     cfg.Secure,
		PublicURL:  cfg.PublicURL,
		AppVersion: cfg.AppVersion,
		TrustProxy: cfg.TrustProxy,
		MountCORS: func(w http.ResponseWriter, req *http.Request) (bool, bool) {
			return fed.MountCORS(w, req)
		},
		EmbedFrameOrigin: func(req *http.Request) string {
			return chat.FrameOrigin(req)
		},
		EmbedDenied: func(req *http.Request) bool {
			return chat.Resolve(req) != nil && chat.Denied(req.URL.Path, req.Method)
		},
	}, r.mux)
	return handler, &Services{
		Hub:        hub,
		V1:         v1Svc,
		Workspace:  ws,
		Chatnet:    chat,
		Federation: fed,
	}
}

func (rt *Router) handle(pattern string, fn func(w http.ResponseWriter, r *http.Request) error) {
	rt.mux.HandleFunc(pattern, func(w http.ResponseWriter, r *http.Request) {
		if err := fn(w, r); err != nil {
			httpx.WriteError(w, err)
		}
	})
}

func sessionCookieValue(r *http.Request) string {
	c, err := r.Cookie("notes_session")
	if err != nil {
		return ""
	}
	return c.Value
}

func (rt *Router) sessionUser(r *http.Request) *store.User {
	raw := sessionCookieValue(r)
	if raw == "" {
		return nil
	}
	u, _ := rt.cfg.Store.ResolveSessionByRawToken(raw)
	return u
}

func (rt *Router) actor(r *http.Request) (store.Actor, error) {
	if rt.Federation != nil {
		if mounted, err := rt.Federation.ResolveMountActor(r); err != nil || mounted != nil {
			if err != nil {
				return store.Actor{}, err
			}
			return *mounted, nil
		}
	}
	if authz := r.Header.Get("Authorization"); authz != "" {
		if !strings.HasPrefix(r.URL.Path, "/api/v1/") {
			return store.Actor{}, httpx.Fail(403, "Agent 令牌仅可调用内容 API。")
		}
		if !strings.HasPrefix(authz, "Bearer ") {
			return store.Actor{}, httpx.Fail(401, "令牌无效或已撤销。", "unauthorized")
		}
		act, err := rt.cfg.Store.ResolveBearerActor(strings.TrimPrefix(authz, "Bearer "))
		if err != nil {
			return store.Actor{}, err
		}
		return *act, nil
	}
	if rt.Chatnet != nil {
		if embedded, err := rt.Chatnet.ActorFor(r); err != nil || embedded != nil {
			if err != nil {
				return store.Actor{}, err
			}
			return *embedded, nil
		}
	}
	u := rt.sessionUser(r)
	if u == nil {
		return store.Actor{}, httpx.Fail(401, "请先登录。", "unauthorized")
	}
	return store.Actor{User: *u}, nil
}

func (rt *Router) shareOriginForRequest(r *http.Request) httpx.ShareOriginResolution {
	proto := httpx.RequestProto(r, rt.cfg.Secure, rt.cfg.TrustProxy)
	host := httpx.RequestHost(r, rt.cfg.TrustProxy)
	port := 0
	if rt.cfg.ListenPort != nil {
		port = rt.cfg.ListenPort()
	}
	return httpx.ResolveShareOrigin(rt.cfg.PublicURL, host, proto, port, rt.cfg.LanAddresses, rt.cfg.UseCustomLan)
}

func (rt *Router) establishSession(w http.ResponseWriter, r *http.Request, userID, method string) error {
	if prev := sessionCookieValue(r); prev != "" {
		prevHash := httpx.SHA256Hex(prev)
		_ = rt.cfg.Store.WithLock(func() error {
			_, err := rt.cfg.Store.DB.Exec("DELETE FROM sessions WHERE hash=?", prevHash)
			return err
		})
		rt.cfg.Store.Collab.NotifyPermissionChange(collab.PermissionChangeFilter{SessionHash: prevHash})
	}
	token := httpx.RandomSecret()
	tokenHash := httpx.SHA256Hex(token)
	nowISO := httpx.NowISO()
	expires := time.Now().Add(30 * 24 * time.Hour).UnixMilli()
	ua := r.UserAgent()
	if len(ua) > 300 {
		ua = ua[:300]
	}
	err := rt.cfg.Store.WithLock(func() error {
		_, err := rt.cfg.Store.DB.Exec(
			"INSERT INTO sessions(hash,user_id,expires,created_at,last_seen_at,user_agent) VALUES(?,?,?,?,?,?)",
			tokenHash, userID, expires, nowISO, nowISO, ua,
		)
		return err
	})
	if err != nil {
		return err
	}
	rt.cfg.Store.RecordLogin(userID, method, httpx.ClientIPFromRequest(r, rt.cfg.TrustProxy), ua)
	http.SetCookie(w, &http.Cookie{
		Name:     "notes_session",
		Value:    token,
		Path:     "/",
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
		Secure:   rt.cfg.Secure,
		MaxAge:   30 * 86400,
	})
	return nil
}
