// Package site implements HeiNote's public onboarding docs, changelog API,
// CLI binary proxy distribution, public share site SSR/PWA/static serving,
// self-update endpoints, and desktop host bridges.
package site

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

// Deps supplies dependencies and optional desktop host bridges to site.Register.
type Deps struct {
	Store                *store.Store
	Actor                func(r *http.Request) (store.Actor, error)
	Admin                func(r *http.Request) (store.Actor, error)
	SessionUser          func(r *http.Request) *store.User
	EstablishSession     func(w http.ResponseWriter, r *http.Request, userID, method string)
	Audit                func(actor store.Actor, action, targetType, targetID, targetLabel, detail string)
	IsEmbed              func(r *http.Request) bool
	ShareOrigin          func(r *http.Request) httpx.ShareOriginResolution
	ListenPort           func() int
	NavigateLocalClients func(userID, path string) int
	ImportActive         func() bool
	BackupRunning        func() bool
	WriteAccountExport   func(w io.Writer, actor store.Actor, onlyScope string) error
	BuildPublicBootstrap func(shareKey string) (any, error)

	AppVersion string
	Repository string
	DataDir    string
	PublicURL  string
	TrustProxy bool
	Secure     bool

	RepoRoot     string
	DistDir      string
	PublicDir    string
	ServeStatic  *bool
	HTMLTemplate *string

	OnboardingDocs    *OnboardingDocs
	ChangelogReleases []ChangelogRelease
	CLIReleaseBaseURL string
	CLILocalBinDir    string
	HTTPClient        *http.Client

	UpdateAPIBase    string
	UpdateRunnerPath string
	UpdateConfig     *UpdateConfig

	DesktopSecret           string
	DesktopControlURL       string
	DesktopUpdate           DesktopUpdateBridge
	DesktopStorage          DesktopStorageBridge
	DesktopLocalFiles       DesktopLocalFilesBridge
	DesktopExportEnabled    bool
	DesktopExportRunner     DesktopExportRunner
	DesktopExportMaxBytes   int64
	DesktopExportDefaultDir string

	Now func() time.Time
}

// Service owns onboarding, changelog, CLI distribution, public site SSR/PWA,
// updates, and all desktop bridges.
type Service struct {
	deps              Deps
	onboarding        *onboardingHandler
	cli               *cliDistributor
	updates           UpdateConfig
	DesktopAuth       *DesktopAuthController
	DesktopUpdate     DesktopUpdateBridge
	DesktopStorage    DesktopStorageBridge
	DesktopLocalFiles DesktopLocalFilesBridge
	desktopExport     *desktopExportHandler
	publicSite        *publicSiteHandler
}

// NewService initializes a site Service without registering routes yet.
func NewService(deps Deps) *Service {
	if deps.Now == nil {
		deps.Now = time.Now
	}
	if deps.AppVersion == "" {
		deps.AppVersion = "0.0.0"
	}
	if deps.HTTPClient == nil {
		deps.HTTPClient = &http.Client{Timeout: 30 * time.Second}
	}
	if deps.DataDir == "" && deps.Store != nil {
		deps.DataDir = deps.Store.DataDir
	}
	if deps.DistDir == "" && deps.RepoRoot != "" {
		deps.DistDir = filepath.Join(deps.RepoRoot, "dist")
	}
	if deps.PublicDir == "" && deps.RepoRoot != "" {
		deps.PublicDir = filepath.Join(deps.RepoRoot, "public")
	}

	svc := &Service{deps: deps}
	svc.onboarding = newOnboardingHandler(deps.OnboardingDocs, deps.RepoRoot)
	svc.cli = newCLIDistributor(deps)

	if deps.UpdateConfig != nil {
		svc.updates = *deps.UpdateConfig
	} else {
		svc.updates = UpdateConfig{
			Repository: deps.Repository,
			Version:    deps.AppVersion,
			DataDir:    deps.DataDir,
			RepoRoot:   deps.RepoRoot,
			APIBase:    deps.UpdateAPIBase,
			RunnerPath: deps.UpdateRunnerPath,
			HTTPClient: deps.HTTPClient,
		}
	}

	if deps.DesktopUpdate != nil {
		svc.DesktopUpdate = deps.DesktopUpdate
	} else {
		svc.DesktopUpdate = NewHTTPDesktopUpdateBridge(deps.DesktopControlURL, deps.DesktopSecret, deps.HTTPClient)
	}
	if deps.DesktopStorage != nil {
		svc.DesktopStorage = deps.DesktopStorage
	} else {
		svc.DesktopStorage = NewHTTPDesktopStorageBridge(deps.DesktopControlURL, deps.DesktopSecret, deps.DataDir, deps.HTTPClient)
	}
	if deps.DesktopLocalFiles != nil {
		svc.DesktopLocalFiles = deps.DesktopLocalFiles
	} else {
		svc.DesktopLocalFiles = NewHTTPDesktopLocalFilesBridge(deps.DesktopControlURL, deps.DesktopSecret, deps.HTTPClient)
	}

	svc.DesktopAuth = newDesktopAuthController(svc)
	svc.desktopExport = newDesktopExportHandler(svc)
	svc.publicSite = newPublicSiteHandler(svc)
	return svc
}

// Register attaches all site, onboarding, changelog, CLI distribution, update,
// desktop bridge, and public site routes onto mux.
func Register(mux *http.ServeMux, deps Deps) *Service {
	svc := NewService(deps)
	svc.onboarding.registerDocs(mux)
	svc.registerChangelog(mux)
	svc.cli.register(mux)
	svc.registerUpdateRoutes(mux)
	svc.DesktopAuth.register(mux)
	svc.desktopExport.register(mux)
	svc.registerDesktopLocalFileRoutes(mux)
	svc.publicSite.register(mux)
	return svc
}

func (s *Service) requireAdmin(r *http.Request) (store.Actor, error) {
	if s.deps.Admin != nil {
		return s.deps.Admin(r)
	}
	if s.deps.Actor == nil {
		return store.Actor{}, httpx.Fail(401, "请先登录。", "unauthorized")
	}
	who, err := s.deps.Actor(r)
	if err != nil {
		return store.Actor{}, err
	}
	if who.TokenID != "" || who.User.SiteRole != "admin" {
		return store.Actor{}, httpx.Fail(403, "需要站点管理员权限。", "forbidden")
	}
	return who, nil
}

func (s *Service) sessionUser(r *http.Request) *store.User {
	if s.deps.SessionUser == nil {
		return nil
	}
	return s.deps.SessionUser(r)
}

func (s *Service) audit(who store.Actor, action, targetType, targetID, targetLabel, detail string) {
	if s.deps.Audit != nil {
		s.deps.Audit(who, action, targetType, targetID, targetLabel, detail)
	}
}

func (s *Service) listenPort() int {
	if s.deps.ListenPort != nil {
		return s.deps.ListenPort()
	}
	return 3000
}

func (s *Service) requestOrigin(r *http.Request) string {
	if s.deps.PublicURL != "" {
		return strings.TrimRight(s.deps.PublicURL, "/")
	}
	if s.deps.ShareOrigin != nil {
		res := s.deps.ShareOrigin(r)
		if res.ShareOrigin != nil && *res.ShareOrigin != "" {
			return strings.TrimRight(*res.ShareOrigin, "/")
		}
	}
	host := httpx.RequestHost(r, s.deps.TrustProxy)
	if host == "" {
		host = r.Host
	}
	if host == "" {
		host = "127.0.0.1:3000"
	}
	proto := httpx.RequestProto(r, s.deps.Secure, s.deps.TrustProxy)
	return proto + "://" + host
}

func handleErr(mux *http.ServeMux, pattern string, fn func(w http.ResponseWriter, r *http.Request) error) {
	mux.HandleFunc(pattern, func(w http.ResponseWriter, r *http.Request) {
		if err := fn(w, r); err != nil {
			httpx.WriteError(w, err)
		}
	})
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

func readFileText(path string) string {
	b, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	return string(b)
}

func nonEmptyOr(v, fallback string) string {
	if v != "" {
		return v
	}
	return fallback
}
