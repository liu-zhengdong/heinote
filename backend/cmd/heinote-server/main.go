package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/liu-zhengdong/heinote/backend"
	"github.com/liu-zhengdong/heinote/backend/internal/federation"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
)

var (
	Version                 = "dev"
	Repository              = "https://github.com/liu-zhengdong/heinote"
	AndroidShellFingerprint = ""
)

func envOr(key, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return fallback
}

func parseEnvBool(key string, fallback bool) bool {
	v := strings.TrimSpace(os.Getenv(key))
	if v == "" {
		return fallback
	}
	switch strings.ToLower(v) {
	case "1", "true", "yes":
		return true
	case "0", "false", "no":
		return false
	}
	return fallback
}

func parseDurationListMs(raw string) []time.Duration {
	if strings.TrimSpace(raw) == "" {
		return nil
	}
	var ms []int64
	if err := json.Unmarshal([]byte(raw), &ms); err != nil {
		return nil
	}
	out := make([]time.Duration, 0, len(ms))
	for _, v := range ms {
		if v >= 0 {
			out = append(out, time.Duration(v)*time.Millisecond)
		}
	}
	return out
}

func main() {
	if handled, code := runSubcommand(os.Args[1:]); handled {
		os.Exit(code)
	}

	port := 3000
	if rawPort := strings.TrimSpace(os.Getenv("PORT")); rawPort != "" {
		if p, err := strconv.Atoi(rawPort); err == nil && p >= 0 && p <= 65535 {
			port = p
		}
	}
	regOpen := !strings.EqualFold(strings.TrimSpace(os.Getenv("REGISTRATION_OPEN")), "false")
	trustProxy := strings.TrimSpace(os.Getenv("TRUST_PROXY")) != "" && os.Getenv("TRUST_PROXY") != "false" && os.Getenv("TRUST_PROXY") != "0"
	webhookPrivate := parseEnvBool("WEBHOOK_ALLOW_PRIVATE_NET", false)

	var lanAddresses []httpx.LanAddress
	useCustomLan := false
	if rawLan := strings.TrimSpace(os.Getenv("HEINOTE_LAN_ADDRESSES")); rawLan != "" {
		if err := json.Unmarshal([]byte(rawLan), &lanAddresses); err == nil {
			useCustomLan = true
		}
	}

	var ghCfg *backend.GitHubConfig
	if rawGH := strings.TrimSpace(os.Getenv("HEINOTE_GITHUB_CONFIG")); rawGH != "" {
		if rawGH != "null" {
			var parsed backend.GitHubConfig
			if err := json.Unmarshal([]byte(rawGH), &parsed); err == nil {
				ghCfg = &parsed
			}
		}
	} else {
		var err error
		ghCfg, err = federation.GitHubConfigFromEnvironment()
		if err != nil {
			fmt.Fprintf(os.Stderr, "HeiNote GitHub config error: %v\n", err)
			os.Exit(1)
		}
	}

	var qrTTL time.Duration
	if ms, err := strconv.ParseInt(strings.TrimSpace(os.Getenv("HEINOTE_QR_TTL_MS")), 10, 64); err == nil && ms > 0 {
		qrTTL = time.Duration(ms) * time.Millisecond
	}
	var authReqTTL time.Duration
	if ms, err := strconv.ParseInt(strings.TrimSpace(os.Getenv("HEINOTE_AUTH_REQUEST_TTL_MS")), 10, 64); err == nil && ms > 0 {
		authReqTTL = time.Duration(ms) * time.Millisecond
	}

	var serveStatic *bool
	if raw := strings.TrimSpace(os.Getenv("HEINOTE_SERVE_STATIC")); raw != "" {
		b := parseEnvBool("HEINOTE_SERVE_STATIC", true)
		serveStatic = &b
	}
	var htmlTemplate *string
	if raw, ok := os.LookupEnv("HEINOTE_HTML_TEMPLATE"); ok {
		htmlTemplate = &raw
	}

	repoRoot := strings.TrimSpace(os.Getenv("HEINOTE_REPO_ROOT"))
	distDir := strings.TrimSpace(os.Getenv("HEINOTE_DIST_DIR"))
	publicDir := strings.TrimSpace(os.Getenv("HEINOTE_PUBLIC_DIR"))
	if distDir == "" && repoRoot == "" {
		if wd, err := os.Getwd(); err == nil {
			if _, err := os.Stat(filepath.Join(wd, "dist")); err == nil {
				distDir = filepath.Join(wd, "dist")
			}
			if publicDir == "" {
				if _, err := os.Stat(filepath.Join(wd, "public")); err == nil {
					publicDir = filepath.Join(wd, "public")
				}
			}
		}
	}

	var whOpts backend.WebhookOptions
	if delays := parseDurationListMs(os.Getenv("HEINOTE_WEBHOOK_RETRY_DELAYS")); delays != nil {
		whOpts.RetryDelays = delays
	}
	if ms, err := strconv.ParseInt(strings.TrimSpace(os.Getenv("HEINOTE_WEBHOOK_TIMEOUT_MS")), 10, 64); err == nil && ms > 0 {
		whOpts.Timeout = time.Duration(ms) * time.Millisecond
	}
	if n, err := strconv.Atoi(strings.TrimSpace(os.Getenv("HEINOTE_WEBHOOK_MAX_FAILURES"))); err == nil && n > 0 {
		whOpts.MaxConsecutiveFailures = n
	}
	if n, err := strconv.Atoi(strings.TrimSpace(os.Getenv("HEINOTE_WEBHOOK_RATE_LIMIT"))); err == nil && n > 0 {
		whOpts.RateLimitPerMinute = n
	}
	if ms, err := strconv.ParseInt(strings.TrimSpace(os.Getenv("HEINOTE_WEBHOOK_SSE_HEARTBEAT_MS")), 10, 64); err == nil && ms > 0 {
		whOpts.SSEHeartbeat = time.Duration(ms) * time.Millisecond
	}
	if rawHosts := strings.TrimSpace(os.Getenv("HEINOTE_WEBHOOK_ALLOWED_HOSTS")); rawHosts != "" {
		var hosts []string
		if json.Unmarshal([]byte(rawHosts), &hosts) == nil {
			whOpts.AllowedHosts = hosts
		}
	}

	var exportMaxBytes int64
	if v, err := strconv.ParseInt(strings.TrimSpace(os.Getenv("HEINOTE_DESKTOP_EXPORT_MAX_BYTES")), 10, 64); err == nil && v > 0 {
		exportMaxBytes = v
	}

	desktopSecret := strings.TrimSpace(os.Getenv("HEINOTE_DESKTOP_SECRET"))

	appRepo := Repository
	if rawRepo, ok := os.LookupEnv("APP_REPOSITORY"); ok {
		appRepo = strings.TrimSpace(rawRepo)
	}

	srv, err := backend.Start(backend.Config{
		DataDir:                 envOr("DATA_DIR", "data"),
		RepoRoot:                repoRoot,
		DistDir:                 distDir,
		PublicDir:               publicDir,
		ServeStatic:             serveStatic,
		HTMLTemplate:            htmlTemplate,
		Host:                    envOr("HOST", "0.0.0.0"),
		Port:                    port,
		PublicURL:               strings.TrimSpace(os.Getenv("PUBLIC_URL")),
		AppVersion:              envOr("APP_VERSION", Version),
		AppRepository:           appRepo,
		AppContact:              strings.TrimSpace(os.Getenv("APP_CONTACT")),
		BuildID:                 strings.TrimSpace(os.Getenv("BUILD_ID")),
		RegistrationOpen:        regOpen,
		WebhookAllowPrivateNet:  webhookPrivate,
		WebhookOptions:          whOpts,
		TrustProxy:              trustProxy,
		DesktopMode:             desktopSecret != "" || os.Getenv("HEINOTE_DESKTOP_MODE") == "1",
		DesktopSecret:           desktopSecret,
		DesktopControlURL:       strings.TrimSpace(os.Getenv("HEINOTE_DESKTOP_CONTROL_URL")),
		DesktopExportMaxBytes:   exportMaxBytes,
		DesktopExportDefaultDir: strings.TrimSpace(os.Getenv("HEINOTE_DESKTOP_EXPORT_DEFAULT_DIR")),
		UpdateAPIBase:           strings.TrimSpace(os.Getenv("HEINOTE_UPDATE_API_BASE")),
		UpdateRunnerPath:        strings.TrimSpace(os.Getenv("HEINOTE_UPDATE_RUNNER_PATH")),
		CLIReleaseBaseURL:       strings.TrimSpace(os.Getenv("HEINOTE_CLI_RELEASE_BASE_URL")),
		CLILocalBinDir:          strings.TrimSpace(os.Getenv("HEINOTE_CLI_LOCAL_BIN_DIR")),
		AndroidReleaseBaseURL:   strings.TrimSpace(os.Getenv("HEINOTE_ANDROID_RELEASE_BASE_URL")),
		AndroidLocalDir:         strings.TrimSpace(os.Getenv("HEINOTE_ANDROID_LOCAL_DIR")),
		AndroidShellFingerprint: envOr("HEINOTE_ANDROID_SHELL_FINGERPRINT", AndroidShellFingerprint),
		BackupRetryDelays:       parseDurationListMs(os.Getenv("HEINOTE_BACKUP_RETRY_DELAYS")),
		TypstDir:                strings.TrimSpace(os.Getenv("HEINOTE_TYPST_ASSETS_DIR")),
		GitHub:                  ghCfg,
		QRTTL:                   qrTTL,
		AuthRequestTTL:          authReqTTL,
		LanAddresses:            lanAddresses,
		UseCustomLan:            useCustomLan,
	})
	if err != nil {
		fmt.Fprintf(os.Stderr, "HeiNote startup failed: %v\n", err)
		os.Exit(1)
	}

	fmt.Printf("HeiNote: %s\n", srv.URL)
	if srv.ShareOrigin != "" && srv.ShareOrigin != srv.URL {
		fmt.Printf("HeiNote LAN: %s\n", srv.ShareOrigin)
	}

	stopCh := make(chan struct{}, 1)
	sigCh := make(chan os.Signal, 2)
	signal.Notify(sigCh, syscall.SIGTERM, syscall.SIGINT)
	go func() {
		<-sigCh
		select {
		case stopCh <- struct{}{}:
		default:
		}
	}()
	if os.Getenv("HEINOTE_EXIT_ON_STDIN_EOF") == "1" {
		go func() {
			_, _ = io.Copy(io.Discard, os.Stdin)
			select {
			case stopCh <- struct{}{}:
			default:
			}
		}()
	}

	<-stopCh
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := srv.Close(ctx); err != nil {
		fmt.Fprintf(os.Stderr, "HeiNote shutdown error: %v\n", err)
		os.Exit(1)
	}
}
