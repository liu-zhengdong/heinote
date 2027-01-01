package backend

import (
	"context"
	"fmt"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/api"
	"github.com/liu-zhengdong/heinote/backend/internal/chatnet"
	"github.com/liu-zhengdong/heinote/backend/internal/collab"
	"github.com/liu-zhengdong/heinote/backend/internal/federation"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/ioops"
	"github.com/liu-zhengdong/heinote/backend/internal/mcp"
	"github.com/liu-zhengdong/heinote/backend/internal/site"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
	"github.com/liu-zhengdong/heinote/backend/internal/workspace"
)

// Exported type aliases so desktop/ and cmd/heinote-server can configure bridges cleanly.
type (
	GitHubConfig            = federation.GitHubConfig
	LanAddress              = httpx.LanAddress
	WebhookOptions          = chatnet.WebhookOptions
	OnboardingDocs          = site.OnboardingDocs
	ChangelogRelease        = site.ChangelogRelease
	ChangelogItem           = site.ChangelogItem
	UpdateConfig            = site.UpdateConfig
	DesktopUpdateBridge     = site.DesktopUpdateBridge
	DesktopUpdateStatus     = site.DesktopUpdateStatus
	DesktopStorageBridge    = site.DesktopStorageBridge
	DesktopStorageStatus    = site.DesktopStorageStatus
	DesktopStorageInspect   = site.DesktopStorageInspectResult
	DesktopStoragePick      = site.DesktopStoragePickResult
	DesktopLocalFilesBridge = site.DesktopLocalFilesBridge
	LocalFileSummary        = site.LocalFileSummary
	LocalFileDocument       = site.LocalFileDocument
	LocalFilePickResult     = site.LocalFilePickResult
	LocalFileSaveResult     = site.LocalFileSaveResult
	DesktopMarkdownInput    = site.DesktopMarkdownImportInput
	DesktopMarkdownAttach   = site.DesktopMarkdownAttachment
	DesktopMarkdownResult   = site.DesktopMarkdownImportResult
	DesktopExportRunner     = site.DesktopExportRunner
	DesktopSaveDialogResult = site.DesktopSaveDialogResult
	CimdFetcher             = mcp.CimdFetcher
)

// NewDesktopExportRunner returns the default OS-native Save-As / Reveal runner.
func NewDesktopExportRunner() DesktopExportRunner { return site.NewDesktopExportRunner() }

// DesktopError constructs a typed HTTP API error for in-process desktop bridges.
func DesktopError(status int, message, code string) error { return httpx.Fail(status, message, code) }

// LoadChangelogFromFile reads and sanitizes a changelog.json file for staged desktop updates.
func LoadChangelogFromFile(path string) []ChangelogRelease { return site.LoadChangelogFromFile(path) }

// DetectLanAddresses returns active non-loopback IPv4 LAN interfaces ranked by
// outbound route and interface priority so desktop tray and /api/session agree.
func DetectLanAddresses() []LanAddress { return httpx.DetectLanAddresses() }

// Config configures an in-process or standalone HeiNote Go backend server.
// Designed to be imported directly by both cmd/heinote-server and desktop/.
type Config struct {
	DataDir                 string
	RepoRoot                string
	DistDir                 string
	PublicDir               string
	ServeStatic             *bool
	HTMLTemplate            *string
	Host                    string
	Port                    int
	PublicURL               string
	AppVersion              string
	AppRepository           string
	AppContact              string
	BuildID                 string
	RegistrationOpen        bool
	WebhookAllowPrivateNet  bool
	WebhookOptions          WebhookOptions
	TrustProxy              bool
	DesktopMode             bool
	DesktopSecret           string
	DesktopControlURL       string
	DesktopUpdate           DesktopUpdateBridge
	DesktopStorage          DesktopStorageBridge
	DesktopLocalFiles       DesktopLocalFilesBridge
	DesktopExportRunner     DesktopExportRunner
	DesktopExportMaxBytes   int64
	DesktopExportDefaultDir string
	UpdateAPIBase           string
	UpdateRunnerPath        string
	UpdateConfig            *UpdateConfig
	CLIReleaseBaseURL       string
	CLILocalBinDir          string
	AndroidReleaseBaseURL   string
	AndroidLocalDir         string
	AndroidShellFingerprint string
	OnboardingDocs          *OnboardingDocs
	ChangelogReleases       []ChangelogRelease
	CimdFetcher             CimdFetcher
	BackupRetryDelays       []time.Duration
	TypstDir                string
	GitHub                  *GitHubConfig
	QRTTL                   time.Duration
	AuthRequestTTL          time.Duration
	LanAddresses            []LanAddress
	UseCustomLan            bool
}

// Server wraps a running HeiNote Go HTTP server and SQLite Store.
type Server struct {
	URL         string
	Port        int
	ShareOrigin string
	LanOrigins  []string
	Store       *store.Store
	Hub         *collab.CollabHub
	Workspace   *workspace.Service
	Chatnet     *chatnet.Service
	Federation  *federation.Service
	IOOps       *ioops.Service
	MCP         *mcp.Service
	Site        *site.Service

	httpServer *http.Server
	listener   net.Listener
	closeOnce  sync.Once
}

// Start opens the SQLite store, runs migrations, binds the TCP listener, and starts serving.
func Start(cfg Config) (*Server, error) {
	if cfg.DataDir == "" {
		cfg.DataDir = "data"
	}
	if cfg.Host == "" {
		cfg.Host = "0.0.0.0"
	}
	st, err := store.Open(cfg.DataDir)
	if err != nil {
		return nil, err
	}

	ln, err := net.Listen("tcp", fmt.Sprintf("%s:%d", cfg.Host, cfg.Port))
	if err != nil {
		_ = st.Close()
		return nil, err
	}
	tcpAddr := ln.Addr().(*net.TCPAddr)
	listenPort := tcpAddr.Port

	publicURL := cfg.PublicURL
	if publicURL == "" && cfg.GitHub != nil && cfg.GitHub.PublicURL != "" {
		publicURL = cfg.GitHub.PublicURL
	}
	secure := strings.HasPrefix(strings.ToLower(publicURL), "https://")
	boundLoopbackOnly := cfg.Host != "0.0.0.0" && cfg.Host != "::" && httpx.IsLoopbackHost(cfg.Host)
	lanAddrs := cfg.LanAddresses
	useCustomLan := cfg.UseCustomLan
	if !useCustomLan && boundLoopbackOnly {
		lanAddrs = []httpx.LanAddress{}
		useCustomLan = true
	}

	handler, svcs := api.NewHandler(api.Config{
		Store:                   st,
		AppName:                 "heinote",
		AppVersion:              cfg.AppVersion,
		AppRepository:           cfg.AppRepository,
		AppContact:              cfg.AppContact,
		BuildID:                 cfg.BuildID,
		StartedAt:               time.Now().UTC(),
		DataDir:                 cfg.DataDir,
		RepoRoot:                cfg.RepoRoot,
		DistDir:                 cfg.DistDir,
		PublicDir:               cfg.PublicDir,
		ServeStatic:             cfg.ServeStatic,
		HTMLTemplate:            cfg.HTMLTemplate,
		PublicURL:               publicURL,
		Secure:                  secure,
		TrustProxy:              cfg.TrustProxy,
		RegistrationOpen:        cfg.RegistrationOpen,
		WebhookAllowPrivateNet:  cfg.WebhookAllowPrivateNet,
		WebhookOptions:          cfg.WebhookOptions,
		DesktopMode:             cfg.DesktopMode,
		DesktopSecret:           cfg.DesktopSecret,
		DesktopControlURL:       cfg.DesktopControlURL,
		DesktopUpdate:           cfg.DesktopUpdate,
		DesktopStorage:          cfg.DesktopStorage,
		DesktopLocalFiles:       cfg.DesktopLocalFiles,
		DesktopExportRunner:     cfg.DesktopExportRunner,
		DesktopExportMaxBytes:   cfg.DesktopExportMaxBytes,
		DesktopExportDefaultDir: cfg.DesktopExportDefaultDir,
		UpdateAPIBase:           cfg.UpdateAPIBase,
		UpdateRunnerPath:        cfg.UpdateRunnerPath,
		UpdateConfig:            cfg.UpdateConfig,
		CLIReleaseBaseURL:       cfg.CLIReleaseBaseURL,
		CLILocalBinDir:          cfg.CLILocalBinDir,
		AndroidReleaseBaseURL:   cfg.AndroidReleaseBaseURL,
		AndroidLocalDir:         cfg.AndroidLocalDir,
		AndroidShellFingerprint: cfg.AndroidShellFingerprint,
		OnboardingDocs:          cfg.OnboardingDocs,
		ChangelogReleases:       cfg.ChangelogReleases,
		CimdFetcher:             cfg.CimdFetcher,
		BackupRetryDelays:       cfg.BackupRetryDelays,
		TypstDir:                cfg.TypstDir,
		GitHub:                  cfg.GitHub,
		QRTTL:                   cfg.QRTTL,
		AuthRequestTTL:          cfg.AuthRequestTTL,
		ListenPort:              func() int { return listenPort },
		LanAddresses:            lanAddrs,
		UseCustomLan:            useCustomLan,
	})

	site.ReconcileUpdateOnBoot(site.UpdateConfig{
		Repository: cfg.AppRepository,
		Version:    cfg.AppVersion,
		DataDir:    cfg.DataDir,
		APIBase:    cfg.UpdateAPIBase,
		RunnerPath: cfg.UpdateRunnerPath,
	})

	svcs.Workspace.Start()
	svcs.Chatnet.Start()
	svcs.Federation.Start()
	svcs.IOOps.Start()
	svcs.MCP.Start()

	httpSrv := &http.Server{
		Handler:           handler,
		ReadHeaderTimeout: 15 * time.Second,
		IdleTimeout:       65 * time.Second,
		ReadTimeout:       0, // streaming uploads/exports/SSE manage per-request limits
		WriteTimeout:      0,
	}

	displayHost := cfg.Host
	if displayHost == "0.0.0.0" || displayHost == "::" || displayHost == "" {
		displayHost = "127.0.0.1"
	}
	urlStr := fmt.Sprintf("http://%s:%d", displayHost, listenPort)
	share := httpx.ResolveShareOrigin(publicURL, "", "http", listenPort, lanAddrs, useCustomLan)
	shareOrigin := urlStr
	if share.ShareOrigin != nil {
		shareOrigin = *share.ShareOrigin
	}

	srv := &Server{
		URL:         urlStr,
		Port:        listenPort,
		ShareOrigin: shareOrigin,
		LanOrigins:  share.LanOrigins,
		Store:       st,
		Hub:         svcs.Hub,
		Workspace:   svcs.Workspace,
		Chatnet:     svcs.Chatnet,
		Federation:  svcs.Federation,
		IOOps:       svcs.IOOps,
		MCP:         svcs.MCP,
		Site:        svcs.Site,
		httpServer:  httpSrv,
		listener:    ln,
	}

	go func() {
		_ = httpSrv.Serve(ln)
	}()

	return srv, nil
}

// MintDesktopLaunchTicket issues a one-time desktop launch/setup ticket in-process.
func (s *Server) MintDesktopLaunchTicket(nextPath string) string {
	if s == nil || s.Site == nil || s.Site.DesktopAuth == nil {
		return ""
	}
	return s.Site.DesktopAuth.MintLaunchTicket(nextPath)
}

// Close gracefully shuts down HTTP listeners, background workers, WebSockets, and SQLite.
func (s *Server) Close(ctx context.Context) error {
	var err error
	s.closeOnce.Do(func() {
		if s.MCP != nil {
			s.MCP.Stop()
		}
		if s.Hub != nil {
			s.Hub.Close()
		}
		if s.Chatnet != nil {
			s.Chatnet.Stop()
		}
		if s.Federation != nil {
			s.Federation.Stop()
		}
		if s.IOOps != nil {
			s.IOOps.Stop()
		}
		if s.Workspace != nil {
			s.Workspace.Stop()
		}
		shutdownErr := s.httpServer.Shutdown(ctx)
		closeErr := s.Store.Close()
		if shutdownErr != nil {
			err = shutdownErr
		} else {
			err = closeErr
		}
	})
	return err
}
