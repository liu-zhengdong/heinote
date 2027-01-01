package api

import (
	"context"
	"database/sql"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/chatnet"
	"github.com/liu-zhengdong/heinote/backend/internal/collab"
	"github.com/liu-zhengdong/heinote/backend/internal/federation"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/ioops"
	"github.com/liu-zhengdong/heinote/backend/internal/mcp"
	"github.com/liu-zhengdong/heinote/backend/internal/site"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
	v1 "github.com/liu-zhengdong/heinote/backend/internal/v1"
	"github.com/liu-zhengdong/heinote/backend/internal/workspace"
)

type Config struct {
	Store                   *store.Store
	AppName                 string
	AppVersion              string
	AppRepository           string
	AppContact              string
	BuildID                 string
	StartedAt               time.Time
	DataDir                 string
	RepoRoot                string
	DistDir                 string
	PublicDir               string
	ServeStatic             *bool
	HTMLTemplate            *string
	PublicURL               string
	Secure                  bool
	TrustProxy              bool
	RegistrationOpen        bool
	WebhookAllowPrivateNet  bool
	WebhookOptions          chatnet.WebhookOptions
	DesktopMode             bool
	DesktopSecret           string
	DesktopControlURL       string
	DesktopUpdate           site.DesktopUpdateBridge
	DesktopStorage          site.DesktopStorageBridge
	DesktopLocalFiles       site.DesktopLocalFilesBridge
	DesktopExportRunner     site.DesktopExportRunner
	DesktopExportMaxBytes   int64
	DesktopExportDefaultDir string
	UpdateAPIBase           string
	UpdateRunnerPath        string
	UpdateConfig            *site.UpdateConfig
	CLIReleaseBaseURL       string
	CLILocalBinDir          string
	AndroidReleaseBaseURL   string
	AndroidLocalDir         string
	AndroidShellFingerprint string
	OnboardingDocs          *site.OnboardingDocs
	ChangelogReleases       []site.ChangelogRelease
	CimdFetcher             mcp.CimdFetcher
	BackupRetryDelays       []time.Duration
	TypstDir                string
	GitHub                  *federation.GitHubConfig
	QRTTL                   time.Duration
	AuthRequestTTL          time.Duration
	ListenPort              func() int
	LanAddresses            []httpx.LanAddress
	UseCustomLan            bool
}

type Services struct {
	Hub        *collab.CollabHub
	V1         *v1.Service
	Workspace  *workspace.Service
	Chatnet    *chatnet.Service
	Federation *federation.Service
	IOOps      *ioops.Service
	MCP        *mcp.Service
	Site       *site.Service
}

type Router struct {
	cfg        Config
	mux        *http.ServeMux
	Hub        *collab.CollabHub
	Chatnet    *chatnet.Service
	Federation *federation.Service
	IOOps      *ioops.Service
	MCP        *mcp.Service
	Site       *site.Service

	loginHandleLimiter    *httpx.BoundedRateLimiter
	loginIPLimiter        *httpx.BoundedRateLimiter
	registerIPLimiter     *httpx.BoundedRateLimiter
	registerHourlyLimiter *httpx.BoundedRateLimiter
	passwordChangeLimiter *httpx.BoundedRateLimiter
	userSearchLimiter     *httpx.BoundedRateLimiter
	searchLimiter         *httpx.BoundedRateLimiter

	distMetaMu               sync.Mutex
	distMetaMtimeNs          int64
	distMetaBuildID          string
	distMetaAndroidShellFP   string
}

var (
	reMetaBuildID      = regexp.MustCompile(`(?i)<meta\s+name="heinote-build"\s+content="([^"]+)"`)
	reMetaAndroidShell = regexp.MustCompile(`(?i)<meta\s+name="heinote-android-shell"\s+content="([^"]+)"`)
)

func (rt *Router) readDistMeta() (string, string) {
	distDir := rt.cfg.DistDir
	if distDir == "" && rt.cfg.RepoRoot != "" {
		distDir = filepath.Join(rt.cfg.RepoRoot, "dist")
	}
	if distDir == "" {
		distDir = "dist"
	}
	indexPath := filepath.Join(distDir, "index.html")
	info, err := os.Stat(indexPath)
	if err != nil || info.IsDir() {
		return rt.cfg.AppVersion, ""
	}
	mtime := info.ModTime().UnixNano()
	rt.distMetaMu.Lock()
	defer rt.distMetaMu.Unlock()
	if rt.distMetaMtimeNs == mtime && rt.distMetaBuildID != "" {
		return rt.distMetaBuildID, rt.distMetaAndroidShellFP
	}
	raw, err := os.ReadFile(indexPath)
	if err != nil {
		return rt.cfg.AppVersion, ""
	}
	buildID := rt.cfg.AppVersion
	if m := reMetaBuildID.FindSubmatch(raw); len(m) == 2 {
		if trimmed := strings.TrimSpace(string(m[1])); trimmed != "" {
			buildID = trimmed
		}
	}
	shellFP := ""
	if m := reMetaAndroidShell.FindSubmatch(raw); len(m) == 2 {
		shellFP = strings.TrimSpace(string(m[1]))
	}
	rt.distMetaMtimeNs = mtime
	rt.distMetaBuildID = buildID
	rt.distMetaAndroidShellFP = shellFP
	return buildID, shellFP
}

func (rt *Router) resolveBuildID() string {
	if rt.cfg.BuildID != "" {
		return rt.cfg.BuildID
	}
	buildID, _ := rt.readDistMeta()
	return buildID
}

func (rt *Router) resolveAndroidShellFingerprint() string {
	if trimmed := strings.TrimSpace(rt.cfg.AndroidShellFingerprint); trimmed != "" {
		return trimmed
	}
	_, shellFP := rt.readDistMeta()
	return shellFP
}

func newRouter(cfg Config) *Router {
	if cfg.AppName == "" {
		cfg.AppName = "heinote"
	}
	if cfg.StartedAt.IsZero() {
		cfg.StartedAt = time.Now().UTC()
	}

	regLimit := 15
	if raw := strings.TrimSpace(os.Getenv("REGISTER_RATE_LIMIT_PER_10MIN")); raw != "" {
		if n, err := strconv.Atoi(raw); err == nil && n >= 1 {
			regLimit = n
		}
	}
	regHourly := max(regLimit*2, 30)

	r := &Router{
		cfg:                   cfg,
		mux:                   http.NewServeMux(),
		loginHandleLimiter:    httpx.NewBoundedRateLimiter(10*time.Minute, 15),
		loginIPLimiter:        httpx.NewBoundedRateLimiter(10*time.Minute, 60),
		registerIPLimiter:     httpx.NewBoundedRateLimiter(10*time.Minute, regLimit),
		registerHourlyLimiter: httpx.NewBoundedRateLimiter(60*time.Minute, regHourly),
		passwordChangeLimiter: httpx.NewBoundedRateLimiter(10*time.Minute, 10),
		userSearchLimiter:     httpx.NewBoundedRateLimiter(1*time.Minute, 60),
		searchLimiter:         httpx.NewBoundedRateLimiter(1*time.Minute, 120),
	}
	r.Hub = collab.NewHub(cfg.Store.Collab, collab.HubConfig{
		Version:     cfg.AppVersion,
		BuildID:     r.resolveBuildID(),
		PublicURL:   cfg.PublicURL,
		Secure:      cfg.Secure,
		TrustProxy:  cfg.TrustProxy,
		DesktopMode: cfg.DesktopMode,
		ShareOrigin: r.shareOriginForRequest,
		ConsumeMountTicket: func(ticket string) (string, string, bool) {
			if r.Federation == nil {
				return "", "", false
			}
			return r.Federation.ConsumeMountTicket(ticket)
		},
	})
	return r
}

func (r *Router) isWebhookPrivateNet() bool {
	return r.cfg.Store.GetBoolSetting("webhookAllowPrivateNet", r.cfg.WebhookAllowPrivateNet)
}

func (r *Router) isImportActive() bool {
	return r.IOOps != nil && r.IOOps.ImportActive()
}

func (r *Router) isImportCommitting() bool {
	return r.IOOps != nil && r.IOOps.ImportCommitting()
}

func (r *Router) onPageMutation(actor store.Actor, scope, pageID string, previous, next store.Row) {
	if r.Chatnet != nil {
		r.Chatnet.OnPageMutation(chatnet.PageMutationEvent{
			Actor:    actor,
			Scope:    scope,
			PageID:   pageID,
			Previous: previous,
			Next:     next,
		})
	}
}

func (r *Router) registerSiteService(ws *workspace.Service, ioSvc *ioops.Service) *site.Service {
	cfg := r.cfg
	desktopSecret := strings.TrimSpace(cfg.DesktopSecret)
	desktopExportEnabled := cfg.DesktopMode || len(desktopSecret) >= 16 || cfg.DesktopExportRunner != nil
	return site.Register(r.mux, site.Deps{
		Store:       cfg.Store,
		Actor:       r.actor,
		SessionUser: r.sessionUser,
		EstablishSession: func(w http.ResponseWriter, req *http.Request, userID, method string) {
			_ = r.establishSession(w, req, userID, method)
		},
		Audit: func(who store.Actor, action, targetType, targetID, targetLabel, detail string) {
			_ = cfg.Store.Transaction(func(tx *sql.Tx) error {
				_, err := tx.Exec(
					`INSERT INTO admin_audit_logs(id,actor_id,actor_handle,action,target_type,target_id,target_label,detail,created_at) VALUES(?,?,?,?,?,?,?,?,?)`,
					httpx.NewUUID(), who.User.ID, who.User.Handle, action, targetType, targetID, targetLabel, detail, httpx.NowISO(),
				)
				return err
			})
		},
		IsEmbed:              func(req *http.Request) bool { return r.Chatnet.Resolve(req) != nil },
		ShareOrigin:          r.shareOriginForRequest,
		ListenPort:           cfg.ListenPort,
		NavigateLocalClients: r.Hub.NotifyDesktopNavigate,
		ImportActive:         r.isImportActive,
		BackupRunning:        func() bool { return r.IOOps != nil && r.IOOps.BackupRunning() },
		WriteAccountExport: func(w io.Writer, actor store.Actor, onlyScope string) error {
			return ioSvc.WriteAccountExport(context.Background(), w, actor, onlyScope)
		},
		BuildPublicBootstrap: func(shareKey string) (any, error) {
			return ws.PublicDocument(context.Background(), shareKey, nil)
		},
		AppVersion:              cfg.AppVersion,
		Repository:              cfg.AppRepository,
		DataDir:                 cfg.DataDir,
		PublicURL:               cfg.PublicURL,
		TrustProxy:              cfg.TrustProxy,
		Secure:                  cfg.Secure,
		DesktopMode:             cfg.DesktopMode,
		RepoRoot:                cfg.RepoRoot,
		DistDir:                 cfg.DistDir,
		PublicDir:               cfg.PublicDir,
		ServeStatic:             cfg.ServeStatic,
		HTMLTemplate:            cfg.HTMLTemplate,
		OnboardingDocs:          cfg.OnboardingDocs,
		ChangelogReleases:       cfg.ChangelogReleases,
		CLIReleaseBaseURL:       cfg.CLIReleaseBaseURL,
		CLILocalBinDir:          cfg.CLILocalBinDir,
		AndroidReleaseBaseURL:   cfg.AndroidReleaseBaseURL,
		AndroidLocalDir:         cfg.AndroidLocalDir,
		AndroidShellFingerprint: r.resolveAndroidShellFingerprint,
		UpdateAPIBase:           cfg.UpdateAPIBase,
		UpdateRunnerPath:        cfg.UpdateRunnerPath,
		UpdateConfig:            cfg.UpdateConfig,
		DesktopSecret:           desktopSecret,
		DesktopControlURL:       cfg.DesktopControlURL,
		DesktopUpdate:           cfg.DesktopUpdate,
		DesktopStorage:          cfg.DesktopStorage,
		DesktopLocalFiles:       cfg.DesktopLocalFiles,
		DesktopExportEnabled:    desktopExportEnabled,
		DesktopExportRunner:     cfg.DesktopExportRunner,
		DesktopExportMaxBytes:   cfg.DesktopExportMaxBytes,
		DesktopExportDefaultDir: cfg.DesktopExportDefaultDir,
	})
}

func NewHandler(cfg Config) (http.Handler, *Services) {
	r := newRouter(cfg)
	cfg = r.cfg
	hub := r.Hub

	r.registerAuthRoutes()
	r.registerSpaceRoutes()
	r.registerRecordRoutes()
	r.registerAvatarRoutes()
	r.registerTokenRoutes()
	r.registerSearchRoutes()

	v1Svc := v1.Register(r.mux, v1.Deps{
		Store:          cfg.Store,
		Actor:          r.actor,
		Hub:            hub,
		OnPageMutation: r.onPageMutation,
	})

	ws := workspace.Register(r.mux, workspace.Deps{
		Store:        cfg.Store,
		Actor:        r.actor,
		SessionUser:  r.sessionUser,
		Hub:          hub,
		ShareOrigin:  r.shareOriginForRequest,
		TrustProxy:   cfg.TrustProxy,
		ImportActive: r.isImportActive,
		AdminDeps: workspace.AdminDeps{
			AppName:                    cfg.AppName,
			AppVersion:                 cfg.AppVersion,
			Repository:                 cfg.AppRepository,
			Contact:                    cfg.AppContact,
			StartedAt:                  cfg.StartedAt,
			OnPasswordReset:            r.clearLoginThrottle,
			IsRegistrationOpen:         r.isRegistrationOpen,
			IsGitHubEnabled:            func() bool { return r.Federation != nil && r.Federation.GitHubEnabled() },
			IsWebhookPrivateNetAllowed: r.isWebhookPrivateNet,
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
		GetAllowPrivateNet: r.isWebhookPrivateNet,
		IsImportActive:     r.isImportActive,
		GetDesktopOwnerID: func() string {
			if r.Site != nil && r.Site.DesktopAuth != nil {
				return r.Site.DesktopAuth.OwnerUserID()
			}
			return ""
		},
		AuthRequestTTL: cfg.AuthRequestTTL,
		WebhookOptions: cfg.WebhookOptions,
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
		ShareOrigin:        r.shareOriginForRequest,
		GitHub:             cfg.GitHub,
		QRTTL:              cfg.QRTTL,
		AppConfig:          federation.AppConfig{IsPrivateNetAllowed: r.isWebhookPrivateNet},
	})
	r.Federation = fed

	ioSvc := ioops.Register(r.mux, ioops.Deps{
		Store:             cfg.Store,
		Actor:             r.actor,
		SessionUser:       r.sessionUser,
		Hub:               hub,
		AppVersion:        cfg.AppVersion,
		TypstDir:          cfg.TypstDir,
		BackupRetryDelays: cfg.BackupRetryDelays,
	})
	r.IOOps = ioSvc

	mcpSvc := mcp.Register(r.mux, mcp.Deps{
		Store:            cfg.Store,
		Hub:              hub,
		Chatnet:          chat,
		Actor:            r.actor,
		SessionUser:      r.sessionUser,
		OnPageMutation:   r.onPageMutation,
		OnAgentActivity:  func(userID string) { cfg.Store.TouchActivity(userID, "agent") },
		ImportCommitting: r.isImportCommitting,
		CimdFetcher:      cfg.CimdFetcher,
		PublicURL:        cfg.PublicURL,
		TrustProxy:       cfg.TrustProxy,
		Secure:           cfg.Secure,
		AppName:          cfg.AppName,
		AppVersion:       cfg.AppVersion,
	})
	r.MCP = mcpSvc

	wireChatRunners(chat, mcpSvc)

	siteSvc := r.registerSiteService(ws, ioSvc)
	r.Site = siteSvc

	// Fallback 404 for unknown /api/ paths.
	r.mux.HandleFunc("/api/", func(w http.ResponseWriter, req *http.Request) {
		httpx.WriteError(w, httpx.Fail(404, "接口不存在。", "not_found"))
	})

	handler := httpx.WithSecurity(httpx.SecurityConfig{
		Secure:           cfg.Secure,
		PublicURL:        cfg.PublicURL,
		AppVersion:       cfg.AppVersion,
		TrustProxy:       cfg.TrustProxy,
		DesktopMode:      cfg.DesktopMode,
		MountCORS:        func(w http.ResponseWriter, req *http.Request) (bool, bool) { return fed.MountCORS(w, req) },
		EmbedFrameOrigin: func(req *http.Request) string { return chat.FrameOrigin(req) },
		EmbedDenied:      func(req *http.Request) bool { return chat.Resolve(req) != nil && chat.Denied(req.URL.Path, req.Method) },
		ImportCommitting: r.isImportCommitting,
	}, r.mux)
	return handler, &Services{
		Hub:        hub,
		V1:         v1Svc,
		Workspace:  ws,
		Chatnet:    chat,
		Federation: fed,
		IOOps:      ioSvc,
		MCP:        mcpSvc,
		Site:       siteSvc,
	}
}

func wireChatRunners(chat *chatnet.Service, mcpSvc *mcp.Service) {
	chat.SetRunners(mcpSvc.Runners, func(evt chatnet.ChatWebhookEventInput) {
		mcpSvc.HandleChatMessage(mcp.RunnerChatDispatchInput{
			CanonicalScope:         evt.CanonicalScope,
			PageID:                 evt.PageID,
			PageTitle:              evt.PageTitle,
			PageKind:               evt.PageKind,
			Message:                evt.Message,
			Source:                 evt.Source,
			SenderUserID:           evt.SenderUserID,
			SenderTokenID:          evt.SenderTokenID,
			MentionedAgentTokenIDs: evt.MentionedAgentTokenIDs,
			ReplyToTokenID:         evt.ReplyToTokenID,
			AgentHop:               evt.AgentHop,
			SiteURLOverride:        evt.SiteURLOverride,
		})
	})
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
		rawToken := strings.TrimPrefix(authz, "Bearer ")
		if rt.MCP != nil {
			if delegated := rt.MCP.ResolveDelegatedToken(rawToken); delegated != nil {
				rt.cfg.Store.TouchActivity(delegated.User.ID, "agent")
				return *delegated, nil
			}
		}
		act, err := rt.cfg.Store.ResolveBearerActor(rawToken)
		if err != nil {
			return store.Actor{}, err
		}
		if profileID := strings.TrimSpace(r.Header.Get("X-HeiNote-Profile")); profileID != "" {
			if act.TokenDeviceID == "" {
				return store.Actor{}, httpx.Fail(403, "仅已授权的设备令牌可切换持久 Agent Profile，普通 API 令牌不可指定其他身份。", "device_token_required")
			}
			if rt.MCP == nil {
				return store.Actor{}, httpx.Fail(400, "指定的 Agent Profile 不存在或不属于当前已授权设备。", "invalid_profile")
			}
			profile := rt.MCP.ResolveProfileActor(act.User.ID, profileID, act.TokenDeviceID)
			if profile == nil {
				return store.Actor{}, httpx.Fail(400, "指定的 Agent Profile 不存在或不属于当前已授权设备。", "invalid_profile")
			}
			act.AgentProfileID = profile.ID
			act.DisplayName = profile.DisplayName
			act.Avatar = profile.Avatar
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
	if runes := []rune(ua); len(runes) > 300 {
		ua = string(runes[:300])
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
		Secure: httpx.IsSecureRequest(r, httpx.RequestSecurityPolicy{
			Secure:      rt.cfg.Secure,
			TrustProxy:  rt.cfg.TrustProxy,
			DesktopMode: rt.cfg.DesktopMode,
		}),
		MaxAge:   30 * 86400,
	})
	return nil
}
