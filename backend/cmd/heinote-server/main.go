package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	_ "modernc.org/sqlite"

	"github.com/liu-zhengdong/heinote/backend"
	"github.com/liu-zhengdong/heinote/backend/internal/federation"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
)

var Version = "dev"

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

func runHealthcheck() int {
	port := envOr("PORT", "3000")
	client := &http.Client{Timeout: 5 * time.Second}
	resp, err := client.Get("http://127.0.0.1:" + port + "/api/health")
	if err != nil {
		return 1
	}
	_ = resp.Body.Close()
	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		return 0
	}
	return 1
}

func runBackup(destArg string) error {
	source, err := filepath.EvalSymlinks(envOr("DATA_DIR", "data"))
	if err != nil {
		return fmt.Errorf("resolve DATA_DIR: %w", err)
	}
	source, err = filepath.Abs(source)
	if err != nil {
		return err
	}
	dbPath := filepath.Join(source, "notes.sqlite")
	if _, err := os.Stat(dbPath); err != nil {
		return fmt.Errorf("database does not exist: %s", dbPath)
	}
	attachments := filepath.Join(source, "attachments")
	if realAtt, err := filepath.EvalSymlinks(attachments); err == nil {
		attachments = realAtt
	}
	requested := destArg
	if requested == "" {
		stamp := strings.NewReplacer(":", "-", ".", "-").Replace(time.Now().UTC().Format(time.RFC3339Nano))
		requested = filepath.Join("backups", "notes-"+stamp)
	}
	requested, err = filepath.Abs(requested)
	if err != nil {
		return err
	}
	checkDest := func(dst string) error {
		if _, err := os.Stat(dst); err == nil {
			return fmt.Errorf("backup already exists: %s", dst)
		}
		if dst == attachments || strings.HasPrefix(dst, attachments+string(filepath.Separator)) {
			return fmt.Errorf("backup cannot be inside the attachment directory")
		}
		return nil
	}
	if err := checkDest(requested); err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(requested), 0o700); err != nil {
		return err
	}
	parentReal, err := filepath.EvalSymlinks(filepath.Dir(requested))
	if err != nil {
		return err
	}
	dest := filepath.Join(parentReal, filepath.Base(requested))
	if err := checkDest(dest); err != nil {
		return err
	}
	staging, err := os.MkdirTemp(parentReal, ".backup-*")
	if err != nil {
		return err
	}
	defer func() { _ = os.RemoveAll(staging) }()

	sqlDB, err := sql.Open("sqlite", dbPath+"?_pragma=busy_timeout(5000)")
	if err != nil {
		return err
	}
	outDB := filepath.Join(staging, "notes.sqlite")
	escaped := strings.ReplaceAll(outDB, "'", "''")
	_, vacErr := sqlDB.Exec("VACUUM INTO '" + escaped + "'")
	_ = sqlDB.Close()
	if vacErr != nil {
		return fmt.Errorf("sqlite snapshot failed: %w", vacErr)
	}

	outAtt := filepath.Join(staging, "attachments")
	if err := os.MkdirAll(outAtt, 0o755); err != nil {
		return err
	}
	if info, err := os.Stat(attachments); err == nil && info.IsDir() {
		err = filepath.WalkDir(attachments, func(p string, d fs.DirEntry, walkErr error) error {
			if walkErr != nil {
				return walkErr
			}
			rel, err := filepath.Rel(attachments, p)
			if err != nil || rel == "." {
				return err
			}
			if strings.HasSuffix(d.Name(), ".tmp") {
				if d.IsDir() {
					return filepath.SkipDir
				}
				return nil
			}
			dstPath := filepath.Join(outAtt, rel)
			if d.IsDir() {
				return os.MkdirAll(dstPath, 0o755)
			}
			in, err := os.Open(p)
			if err != nil {
				return err
			}
			defer in.Close()
			out, err := os.OpenFile(dstPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
			if err != nil {
				return err
			}
			_, copyErr := io.Copy(out, in)
			closeErr := out.Close()
			if copyErr != nil {
				return copyErr
			}
			return closeErr
		})
		if err != nil {
			return err
		}
	}
	if err := checkDest(dest); err != nil {
		return err
	}
	if err := os.Rename(staging, dest); err != nil {
		return err
	}
	fmt.Printf("Backup: %s\n", dest)
	return nil
}

func main() {
	if len(os.Args) >= 2 {
		switch os.Args[1] {
		case "--healthcheck":
			os.Exit(runHealthcheck())
		case "--version":
			fmt.Println(Version)
			return
		case "--backup":
			dest := ""
			if len(os.Args) >= 3 {
				dest = os.Args[2]
			}
			if err := runBackup(dest); err != nil {
				fmt.Fprintf(os.Stderr, "HeiNote backup error: %v\n", err)
				os.Exit(1)
			}
			return
		}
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
		AppRepository:           strings.TrimSpace(os.Getenv("APP_REPOSITORY")),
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
