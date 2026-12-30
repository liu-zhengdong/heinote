package main

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/liu-zhengdong/heinote/backend"
)

const maxLogBytes = 5 * 1024 * 1024

// Only the web assets and CLI live outside the desktop executable.
func resolveAppDir() (string, error) {
	dirs := []string{strings.TrimSpace(os.Getenv("HEINOTE_APP_DIR"))}
	if exe, err := os.Executable(); err == nil {
		if real, err := filepath.EvalSymlinks(exe); err == nil {
			exe = real
		}
		base := filepath.Dir(exe)
		dirs = append(dirs, filepath.Join(base, "..", "Resources", "app"), filepath.Join(base, "app"))
	}
	if wd, err := os.Getwd(); err == nil {
		dirs = append(dirs, filepath.Join(wd, "app"))
	}
	for _, dir := range dirs {
		if dir != "" && fileExists(filepath.Join(dir, "dist", "index.html")) {
			return dir, nil
		}
	}
	return "", errors.New("未找到桌面前端资源 app/dist/index.html")
}

func openRotatingLog(path string) (*os.File, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return nil, err
	}
	if info, err := os.Stat(path); err == nil && info.Size() >= maxLogBytes {
		_ = os.Remove(path + ".1")
		_ = os.Rename(path, path+".1")
	}
	return os.OpenFile(path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644)
}

// Lifecycle operations are serialized. Status stays available to the tray while
// HTTP handlers drain and SQLite closes.
type ServerManager struct {
	app       *DesktopApp
	lifecycle sync.Mutex
	mu        sync.RWMutex
	server    *backend.Server
	open      func(backend.Config) (*backend.Server, error)
	appDir    string
	lastErr   string
}

func (a *DesktopApp) initServer(bundledDir string) {
	a.bundledAppDir = bundledDir
	a.activeApp = ResolveActiveApp(a.baseDir, bundledDir, Version)
	a.localFiles = NewLocalFilesManager(a.baseDir)
	a.server = &ServerManager{app: a, appDir: a.activeApp.AppDir, open: backend.Start}
}

func (m *ServerManager) Status() (bool, int, string) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	if m.server == nil {
		return false, 0, m.lastErr
	}
	return true, m.server.Port, m.lastErr
}

func (m *ServerManager) AppDir() string {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.appDir
}

func (m *ServerManager) Start(cfg Config) (int, error) {
	return m.startFrom(cfg, "")
}

func (m *ServerManager) startFrom(cfg Config, dir string) (int, error) {
	m.lifecycle.Lock()
	defer m.lifecycle.Unlock()
	if dir == "" {
		dir = m.AppDir()
	}
	return m.start(cfg, dir)
}

func (m *ServerManager) start(cfg Config, dir string) (int, error) {
	if m.app.quitting.Load() {
		return 0, errors.New("桌面端正在退出")
	}
	if running, port, _ := m.Status(); running {
		return port, nil
	}
	srv, err := m.launch(NormalizeConfig(cfg), dir)
	m.mu.Lock()
	defer m.mu.Unlock()
	if err != nil {
		m.lastErr = err.Error()
		m.app.appendUpdateLog("启动失败: %v", err)
		return 0, err
	}
	m.appDir, m.server, m.lastErr = dir, srv, ""
	return srv.Port, nil
}

func (m *ServerManager) launch(cfg Config, dir string) (*backend.Server, error) {
	if !fileExists(filepath.Join(dir, "dist", "index.html")) {
		return nil, errors.New("前端资源缺少 dist/index.html")
	}
	port, err := FindAvailablePort(cfg.Host, cfg.Port)
	if err != nil {
		return nil, err
	}
	origin := cfg.PublicURL
	if origin == "" && cfg.PreferredIP != "" {
		origin = FormatHTTPOrigin(cfg.PreferredIP, port)
	}
	cli := strings.TrimSpace(os.Getenv("CLI_LOCAL_BIN_DIR"))
	if cli == "" {
		cli = filepath.Join(dir, "cli")
	}
	return m.open(backend.Config{
		Host:                cfg.Host,
		Port:                port,
		PublicURL:           origin,
		RegistrationOpen:    cfg.RegistrationOpen,
		RepoRoot:            dir,
		DataDir:             ResolveDataDir(m.app.baseDir, cfg),
		AppVersion:          ReadAppVersionFromDir(dir, Version),
		AppRepository:       DefaultUpdateRepo,
		CLILocalBinDir:      cli,
		UpdateAPIBase:       cfg.UpdateAPIBase,
		DesktopMode:         true,
		DesktopSecret:       rand.Text(),
		DesktopUpdate:       updateBridge{m.app},
		DesktopStorage:      storageBridge{m.app},
		DesktopLocalFiles:   filesBridge{m.app.localFiles},
		DesktopExportRunner: backend.NewDesktopExportRunner(),
	})
}

func (m *ServerManager) Stop() error {
	m.lifecycle.Lock()
	defer m.lifecycle.Unlock()
	return m.stop()
}

func (m *ServerManager) stop() error {
	m.mu.Lock()
	srv := m.server
	m.server = nil
	m.mu.Unlock()
	if srv == nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if err := srv.Close(ctx); err != nil {
		m.mu.Lock()
		m.lastErr = err.Error()
		m.mu.Unlock()
		return err
	}
	return nil
}

func (m *ServerManager) Restart(cfg Config) (int, error) {
	m.lifecycle.Lock()
	defer m.lifecycle.Unlock()
	if err := m.stop(); err != nil {
		return 0, err
	}
	return m.start(cfg, m.AppDir())
}

// A hot update can only switch web resources. Keep the current database and
// resources untouched until the new manifest passes the embedded version gate.
func (m *ServerManager) SwitchAppAndRestart(cfg Config, nextAppDir, targetVersion string) (int, error) {
	m.lifecycle.Lock()
	defer m.lifecycle.Unlock()
	if _, ok := IsStagedAppReady(nextAppDir, targetVersion, Version); !ok {
		return 0, ErrLauncherUpdateRequired
	}
	prev := m.AppDir()
	if err := m.backupSQLite(targetVersion); err != nil {
		m.app.appendUpdateLog("pre-update sqlite backup warning: %v", err)
	}
	if err := m.stop(); err != nil {
		return 0, err
	}
	port, err := m.start(cfg, nextAppDir)
	if err == nil {
		return port, nil
	}
	if _, rollbackErr := m.start(cfg, prev); rollbackErr != nil {
		return 0, fmt.Errorf("新版本启动失败 (%v)，回滚也失败 (%w)", err, rollbackErr)
	}
	return 0, fmt.Errorf("新版本启动失败，已自动回滚到上一版本: %w", err)
}

func BuildDesktopEnterURL(baseURL, ticket string) string {
	trimmed := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if trimmed == "" || strings.TrimSpace(ticket) == "" {
		return trimmed
	}
	return trimmed + "/api/auth/desktop/enter?ticket=" + url.QueryEscape(strings.TrimSpace(ticket))
}

func (m *ServerManager) MintLaunchTicketFor(nextPath string) (string, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	if ticket := m.server.MintDesktopLaunchTicket(nextPath); ticket != "" {
		return ticket, nil
	}
	return "", errors.New("桌面端服务尚未就绪")
}

func (m *ServerManager) NavigateExistingWindow(nextPath string) (int, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	if m.server == nil {
		return 0, errors.New("桌面端服务尚未就绪")
	}
	nextPath = strings.TrimSpace(nextPath)
	if nextPath != "" && (len(nextPath) > 512 || !strings.HasPrefix(nextPath, "/") || strings.HasPrefix(nextPath, "//") || strings.HasPrefix(nextPath, "/\\") || strings.ContainsAny(nextPath, "\r\n")) {
		return 0, errors.New("导航路径无效")
	}
	id := m.server.Site.DesktopAuth.OwnerUserID()
	if id == "" {
		return 0, nil
	}
	return m.server.Hub.NotifyDesktopNavigate(id, nextPath), nil
}
