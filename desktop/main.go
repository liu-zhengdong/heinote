package main

import (
	"flag"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"time"

	"github.com/liu-zhengdong/heinote/backend"
	"github.com/wailsapp/wails/v3/pkg/application"
)

const (
	maxNICMenuSlots               = 8
	backgroundUpdateCheckInterval = 10 * time.Minute
)

type desktopOp uint8

const (
	opIdle desktopOp = iota
	opStarting
	opMigrating
	opUpdating
)

type DesktopApp struct {
	baseDir           string
	bundledAppDir     string
	autoStart         bool
	noOpenFlag        bool
	pendingOpenFiles  []string
	pendingOpenURLs   []string
	pendingOpenWindow bool

	mu               sync.Mutex
	op               desktopOp
	cfg              Config
	activeApp        ActiveApp
	addrs            []LANAddress
	urls             ActiveURLs
	server           *ServerManager
	localFiles       *LocalFilesManager
	instance         *SingleInstance
	wailsApp         *application.App
	tray             *application.SystemTray
	trayMenu         *application.Menu
	nicSubmenu       *application.Menu
	readyOnce        sync.Once
	runtimeReadyOnce sync.Once
	quitting         atomic.Bool
	stopCh           chan struct{}
	stopOnce         sync.Once

	win     desktopWindowState
	upd     desktopUpdateState
	storage desktopStorageState

	// Menu items
	mOpen      *application.MenuItem
	mStatus    *application.MenuItem
	mCopyAgent *application.MenuItem
	mCopyShare *application.MenuItem
	mNICAuto   *application.MenuItem
	mNICSlots  []*application.MenuItem
	nicMu      sync.Mutex
	mNICValues []string
	mAutoStart *application.MenuItem
	mUpdate    *application.MenuItem
	mRestart   *application.MenuItem
}

func (a *DesktopApp) initServer(bundledDir string) {
	a.bundledAppDir = bundledDir
	a.activeApp = ResolveActiveApp(a.baseDir, bundledDir, Version)
	a.localFiles = NewLocalFilesManager(a.baseDir)
	a.server = &ServerManager{app: a, appDir: a.activeApp.AppDir, open: backend.Start}
}

func (a *DesktopApp) srv() *ServerManager { return a.server }

func (a *DesktopApp) configSnapshot() Config {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.cfg
}

func (a *DesktopApp) setConfig(cfg Config) {
	a.mu.Lock()
	a.cfg = cfg
	a.mu.Unlock()
}

func (a *DesktopApp) updatePreferredIP(ip string) (Config, bool) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.op != opIdle || (a.cfg.PreferredIP == ip && a.cfg.PublicURL == "") {
		return Config{}, false
	}
	a.cfg.PreferredIP = ip
	if ip != "" {
		// Pinning a NIC takes precedence over any stale custom PublicURL.
		a.cfg.PublicURL = ""
	}
	return a.cfg, true
}

func (a *DesktopApp) activeAppSnapshot() ActiveApp {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.activeApp
}

func (a *DesktopApp) setActiveApp(app ActiveApp) {
	a.mu.Lock()
	a.activeApp = app
	a.mu.Unlock()
}

func (a *DesktopApp) activeURLsSnapshot() ActiveURLs {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.urls
}

func (a *DesktopApp) updateNetworkState(addrs []LANAddress, running bool, port int) (Config, string, ActiveURLs, bool) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.addrs = addrs
	var urls ActiveURLs
	if running && port > 0 {
		urls = ResolveActiveURLs(a.cfg, port, addrs)
	}
	a.urls = urls
	pending := a.pendingOpenWindow || len(a.pendingOpenFiles) > 0 || len(a.pendingOpenURLs) > 0
	return a.cfg, a.activeApp.Version, urls, pending
}

func (a *DesktopApp) currentOp() desktopOp {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.op
}

func (a *DesktopApp) tryBeginOp(next desktopOp, expectCfg *Config) (Config, ActiveApp, bool) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.op != opIdle {
		return Config{}, ActiveApp{}, false
	}
	if expectCfg != nil && a.cfg != *expectCfg {
		return Config{}, ActiveApp{}, false
	}
	a.op = next
	return a.cfg, a.activeApp, true
}

func (a *DesktopApp) endOp(expected desktopOp) {
	a.mu.Lock()
	if a.op == expected {
		a.op = opIdle
	}
	a.mu.Unlock()
}

func main() {
	autostartLaunch := flag.Bool("autostart", false, "launched silently at login")
	noOpen := flag.Bool("no-open", false, "do not open app window on startup")
	printVersion := flag.Bool("version", false, "print desktop launcher version and exit")
	flag.Parse()

	if *printVersion {
		fmt.Println(Version)
		return
	}

	if !ensureWebView2Available() {
		return
	}

	baseDir, err := DefaultBaseDir()
	if err != nil {
		fmt.Fprintf(os.Stderr, "HeiNote desktop error: %v\n", err)
		os.Exit(1)
	}
	cfg, err := LoadConfig(baseDir)
	if err != nil {
		cfg = DefaultConfig()
	}
	_ = SaveConfig(baseDir, cfg)
	// Install the same proxy policy before any backend or tray worker starts.
	http.DefaultTransport = NewUpdateHTTPClient(0, cfg.ProxyURL).Transport

	initialFiles := collectMarkdownArgs(flag.Args())
	initialURLs := collectDeepLinkArgs(flag.Args())

	app := &DesktopApp{
		baseDir:          baseDir,
		autoStart:        *autostartLaunch,
		noOpenFlag:       *noOpen,
		pendingOpenFiles: initialFiles,
		pendingOpenURLs:  initialURLs,
		cfg:              cfg,
		stopCh:           make(chan struct{}),
	}

	// The activation listener can accept a second launch while we resolve
	// the active bundle and build the native window.
	ready := make(chan struct{})
	instance, alreadyRunning, err := AcquireSingleInstanceWithLaunch(baseDir, initialFiles, initialURLs, func(files []string, urls []string) {
		<-ready
		if len(files) > 0 {
			app.openWithFiles(files)
		}
		if len(urls) > 0 {
			app.openWithURLs(urls)
		}
		if len(files) == 0 && len(urls) == 0 {
			app.openWindow()
		}
	})
	if err != nil {
		fmt.Fprintf(os.Stderr, "HeiNote single-instance lock error: %v\n", err)
		os.Exit(1)
	}
	if alreadyRunning {
		return
	}
	app.instance = instance

	bundledAppDir, err := resolveAppDir()
	if err != nil {
		fmt.Fprintf(os.Stderr, "HeiNote layout error: %v\n", err)
		instance.Close()
		os.Exit(1)
	}
	app.initServer(bundledAppDir)

	wailsApp := application.New(application.Options{
		Name:        "小黑笔记",
		Description: "小黑笔记 (HeiNote)",
		Icon:        platformAppIcon(),
		FileAssociations: []string{
			".md",
			".markdown",
		},
		Mac: application.MacOptions{
			ApplicationShouldTerminateAfterLastWindowClosed: false,
		},
		Windows: application.WindowsOptions{
			DisableQuitOnLastWindowClosed: true,
			WebviewUserDataPath:           webviewDataDirPath(baseDir),
		},
		RawMessageHandler: app.handleWebviewRawMessage,
		ShouldQuit: func() bool {
			app.quitting.Store(true)
			return true
		},
		OnShutdown: app.onExit,
	})
	app.wailsApp = wailsApp

	app.setupWindowAndMenus()
	close(ready)

	if err := wailsApp.Run(); err != nil {
		fmt.Fprintf(os.Stderr, "HeiNote desktop runtime error: %v\n", err)
		app.onExit()
		os.Exit(1)
	}
}

func (a *DesktopApp) onUIThread(fn func()) {
	if a.wailsApp == nil || fn == nil {
		return
	}
	application.InvokeAsync(fn)
}

func (a *DesktopApp) flushTrayMenusUI() {
	if a.nicSubmenu != nil {
		a.nicSubmenu.Update()
	}
	if a.trayMenu != nil {
		a.trayMenu.Update()
	}
}

func (a *DesktopApp) requestQuit() {
	a.quitting.Store(true)
	if a.wailsApp != nil {
		a.wailsApp.Quit()
	}
}

func (a *DesktopApp) onReady() {
	// Start server in background so tray icon appears immediately.
	ensureProtocolRegistered()
	a.mu.Lock()
	open := !a.autoStart && !a.noOpenFlag && a.cfg.OpenOnStartup
	a.mu.Unlock()
	go a.startAndSync(open)

	// Silent background update check: 10s after boot, then every 10 minutes.
	go func() {
		select {
		case <-a.stopCh:
			return
		case <-time.After(10 * time.Second):
			a.checkUpdateSilent()
		}
		ticker := time.NewTicker(backgroundUpdateCheckInterval)
		defer ticker.Stop()
		for {
			select {
			case <-a.stopCh:
				return
			case <-ticker.C:
				a.checkUpdateSilent()
			}
		}
	}()

	// Periodic LAN address refresh so DHCP/Wi-Fi changes are reflected automatically.
	go func() {
		ticker := time.NewTicker(15 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-a.stopCh:
				return
			case <-ticker.C:
				a.refreshMenu()
			}
		}
	}()
}

func (a *DesktopApp) onExit() {
	a.stopOnce.Do(func() {
		a.quitting.Store(true)
		close(a.stopCh)
		if a.server != nil {
			if err := a.server.Stop(); err != nil {
				a.appendUpdateLog("关闭服务失败: %v", err)
			}
		}
		RemoveRuntimeState(a.baseDir)
		if a.instance != nil {
			a.instance.Close()
		}
	})
}

func (a *DesktopApp) currentAppVersion() string {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.activeApp.Version != "" {
		return a.activeApp.Version
	}
	return normalizeVersion(Version)
}

func (a *DesktopApp) appendUpdateLog(format string, args ...any) {
	f, err := openRotatingLog(logFilePath(a.baseDir))
	if err != nil {
		return
	}
	defer f.Close()
	_, _ = fmt.Fprintf(f, "[updater %s] %s\n", time.Now().Format(time.RFC3339), fmt.Sprintf(format, args...))
}

func (a *DesktopApp) startAndSync(openAfterStart bool) {
	a.mu.Lock()
	if openAfterStart {
		a.pendingOpenWindow = true
	}
	if a.op != opIdle {
		a.mu.Unlock()
		return
	}
	a.op = opStarting
	cfg := a.cfg
	active := a.activeApp
	bundledDir := a.bundledAppDir
	a.mu.Unlock()

	defer a.endOp(opStarting)

	_, err := a.server.Start(cfg)
	if err != nil && active.Source == "hot_update" {
		fallbackDir := bundledDir
		fallbackVer := ReadAppVersionFromDir(bundledDir, Version)
		fallbackSource := "bundled"
		if rec, recErr := LoadActiveAppRecord(a.baseDir); recErr == nil && rec != nil && rec.PreviousAppDir != "" &&
			filepath.Clean(rec.PreviousAppDir) != filepath.Clean(active.AppDir) &&
			compatiblePreviousApp(rec, Version) {
			fallbackDir = rec.PreviousAppDir
			fallbackVer = ReadAppVersionFromDir(fallbackDir, rec.PreviousVersion)
			if filepath.Clean(fallbackDir) != filepath.Clean(bundledDir) {
				fallbackSource = "hot_update"
			}
		}
		if fallbackDir != "" && filepath.Clean(fallbackDir) != filepath.Clean(active.AppDir) {
			a.appendUpdateLog("startup with hot update v%s failed (%v); rolling back to v%s", active.Version, err, fallbackVer)

			if fallbackSource == "bundled" {
				_ = os.Remove(activeAppRecordPath(a.baseDir))
			} else {
				_ = SaveActiveAppRecord(a.baseDir, ActiveAppRecord{
					Version:   fallbackVer,
					AppDir:    fallbackDir,
					UpdatedAt: time.Now().UTC(),
				})
			}
			a.mu.Lock()
			a.activeApp = ActiveApp{Version: fallbackVer, AppDir: fallbackDir, Source: fallbackSource}
			a.mu.Unlock()
			_, err = a.server.startFrom(cfg, fallbackDir)
		}
	}
	a.refreshMenu()
	if err != nil {
		return
	}
	a.mu.Lock()
	startedApp := a.activeApp
	a.mu.Unlock()
	go a.ensureHostCLICached(cfg, startedApp.AppDir, startedApp.Version)
}

// File associations and deep links may arrive while SQLite is closed during
// migration, a restart or an update. Dispatch them once the new URL is known.
func (a *DesktopApp) openPending() {
	a.mu.Lock()
	initialFiles := a.pendingOpenFiles
	a.pendingOpenFiles = nil
	initialURLs := a.pendingOpenURLs
	a.pendingOpenURLs = nil
	shouldOpen := a.pendingOpenWindow
	a.pendingOpenWindow = false
	a.mu.Unlock()
	if len(initialFiles) > 0 {
		a.openWithFiles(initialFiles)
	}
	if len(initialURLs) > 0 {
		a.openWithURLs(initialURLs)
	}
	if len(initialFiles) == 0 && len(initialURLs) == 0 && shouldOpen {
		a.openWindow()
	}
}

func (a *DesktopApp) restartServer() {
	cfg, _, ok := a.tryBeginOp(opStarting, nil)
	if !ok {
		return
	}
	defer a.endOp(opStarting)
	a.onUIThread(func() {
		if a.mStatus != nil {
			a.mStatus.SetLabel("状态：正在重启…")
		}
		if a.mCopyShare != nil {
			a.mCopyShare.SetEnabled(false)
		}
		a.flushTrayMenusUI()
	})
	win, wasLoaded, prevOrigin := a.windowLoadSnapshot()
	_, err := a.server.Restart(cfg)
	a.refreshMenu()
	if err != nil || !wasLoaded {
		return
	}
	nextOrigin := a.activeURLsSnapshot().OpenURL
	if nextOrigin != "" && nextOrigin != prevOrigin {
		if win != nil && win.IsVisible() {
			a.openWindowPath("")
		} else {
			a.resetWindowLoaded()
		}
	}
}

func (a *DesktopApp) openWithFiles(files []string) {
	mdFiles := collectMarkdownArgs(files)
	if len(mdFiles) == 0 {
		a.openWindow()
		return
	}
	running, port, _ := a.server.Status()
	if !running || port == 0 {
		a.mu.Lock()
		a.pendingOpenFiles = append(a.pendingOpenFiles, mdFiles...)
		a.mu.Unlock()
		a.startAndSync(false)
		return
	}
	registered := a.localFiles.Register(mdFiles)
	if len(registered) == 0 {
		a.openWindow()
		return
	}
	lastID := registered[len(registered)-1].ID
	a.openWindowPath("/?localFile=" + url.QueryEscape(lastID))
}

func (a *DesktopApp) openWithURLs(urls []string) {
	var lastRoute string
	hasValid := false
	for _, raw := range urls {
		route, ok := ParseDeepLinkRoute(raw)
		if !ok {
			a.appendUpdateLog("ignored invalid heinote url: %s", raw)
			continue
		}
		lastRoute = route
		hasValid = true
	}
	if !hasValid {
		return
	}
	running, port, _ := a.server.Status()
	if !running || port == 0 {
		a.mu.Lock()
		a.pendingOpenURLs = append(a.pendingOpenURLs, urls...)
		a.mu.Unlock()
		a.startAndSync(false)
		return
	}
	a.openWindowPath(lastRoute)
}

func (a *DesktopApp) openWindow() {
	a.openWindowPath("")
}

func (a *DesktopApp) openWindowPath(nextPath string) {
	running, port, _ := a.server.Status()
	if !running || port == 0 {
		a.startAndSync(true)
		return
	}

	origin := a.activeURLsSnapshot().OpenURL
	if origin == "" {
		origin = FormatHTTPOrigin("127.0.0.1", port)
	}
	_, loaded, loadedOrigin := a.windowLoadSnapshot()

	if loaded && loadedOrigin == origin {
		if nextPath == "" {
			a.showAndFocusWindow()
			return
		}
		if delivered, err := a.server.NavigateExistingWindow(nextPath); err == nil && delivered > 0 {
			a.showAndFocusWindow()
			return
		}
	}

	target := origin
	if ticket, err := a.server.MintLaunchTicketFor(nextPath); err == nil && ticket != "" {
		target = BuildDesktopEnterURL(origin, ticket)
	} else if nextPath != "" {
		target = origin + nextPath
	}
	a.navigateMainWindow(target, origin)
}
