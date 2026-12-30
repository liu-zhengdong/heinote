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
	"github.com/liu-zhengdong/heinote/backend/internal/store"
	"github.com/liu-zhengdong/heinote/backend/internal/workspace"
)

// GitHubConfig aliases federation.GitHubConfig for callers configuring OAuth.
type GitHubConfig = federation.GitHubConfig

// Config configures an in-process or standalone HeiNote Go backend server.
// Designed to be imported directly by both cmd/heinote-server and desktop/.
type Config struct {
	DataDir                string
	Host                   string
	Port                   int
	PublicURL              string
	AppVersion             string
	AppRepository          string
	AppContact             string
	BuildID                string
	RegistrationOpen       bool
	WebhookAllowPrivateNet bool
	TrustProxy             bool
	DesktopMode            bool
	GitHub                 *GitHubConfig
	QRTTL                  time.Duration
	AuthRequestTTL         time.Duration
	LanAddresses           []httpx.LanAddress
	UseCustomLan           bool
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
		Store:                  st,
		AppName:                "heinote",
		AppVersion:             cfg.AppVersion,
		AppRepository:          cfg.AppRepository,
		AppContact:             cfg.AppContact,
		BuildID:                cfg.BuildID,
		StartedAt:              time.Now().UTC(),
		PublicURL:              publicURL,
		Secure:                 secure,
		TrustProxy:             cfg.TrustProxy,
		RegistrationOpen:       cfg.RegistrationOpen,
		WebhookAllowPrivateNet: cfg.WebhookAllowPrivateNet,
		DesktopMode:            cfg.DesktopMode,
		GitHub:                 cfg.GitHub,
		QRTTL:                  cfg.QRTTL,
		AuthRequestTTL:         cfg.AuthRequestTTL,
		ListenPort:             func() int { return listenPort },
		LanAddresses:           lanAddrs,
		UseCustomLan:           useCustomLan,
	})
	svcs.Workspace.Start()
	svcs.Chatnet.Start()
	svcs.Federation.Start()

	httpSrv := &http.Server{
		Handler:           handler,
		ReadHeaderTimeout: 15 * time.Second,
		IdleTimeout:       65 * time.Second,
		ReadTimeout:       120 * time.Second,
		WriteTimeout:      120 * time.Second,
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
		httpServer:  httpSrv,
		listener:    ln,
	}

	go func() {
		_ = httpSrv.Serve(ln)
	}()

	return srv, nil
}

// Close gracefully shuts down HTTP listeners, background workers, WebSockets, and SQLite.
func (s *Server) Close(ctx context.Context) error {
	var err error
	s.closeOnce.Do(func() {
		if s.Hub != nil {
			s.Hub.Close()
		}
		if s.Chatnet != nil {
			s.Chatnet.Stop()
		}
		if s.Federation != nil {
			s.Federation.Stop()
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
