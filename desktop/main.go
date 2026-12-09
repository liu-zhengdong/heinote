package main

import (
	"errors"
	"flag"
	"fmt"
	"os"
	"sync"
	"time"

	"fyne.io/systray"
)

const maxNICMenuSlots = 8

type DesktopApp struct {
	baseDir    string
	layout     ServerLayout
	autoStart  bool
	noOpenFlag bool

	mu             sync.Mutex
	cfg            Config
	activeApp      ActiveApp
	addrs          []LANAddress
	urls           ActiveURLs
	server         *ServerManager
	instance       *SingleInstance
	iconGuardian   *AppWindowIconGuardian
	stopCh         chan struct{}
	stopOnce       sync.Once
	pendingUpdate  *UpdateCheckResult
	updating       bool
	updateNote     string
	updateNoteTime time.Time

	// Menu items
	mOpen      *systray.MenuItem
	mStatus    *systray.MenuItem
	mCopyAgent *systray.MenuItem
	mCopyShare *systray.MenuItem
	mNICAuto   *systray.MenuItem
	mNICSlots  []*systray.MenuItem
	mNICValues []string
	mAutoStart *systray.MenuItem
	mUpdate    *systray.MenuItem
	mRestart   *systray.MenuItem
}

func main() {
	autostartLaunch := flag.Bool("autostart", false, "launched silently at login")
	noOpen := flag.Bool("no-open", false, "do not open browser window on startup")
	printVersion := flag.Bool("version", false, "print desktop launcher version and exit")
	flag.Parse()

	if *printVersion {
		fmt.Println(Version)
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

	app := &DesktopApp{
		baseDir:    baseDir,
		autoStart:  *autostartLaunch,
		noOpenFlag: *noOpen,
		cfg:        cfg,
		stopCh:     make(chan struct{}),
	}

	instance, alreadyRunning, err := AcquireSingleInstance(baseDir, func() {
		app.openWindow()
	})
	if err != nil {
		fmt.Fprintf(os.Stderr, "HeiNote single-instance lock error: %v\n", err)
		os.Exit(1)
	}
	if alreadyRunning {
		return
	}
	app.instance = instance

	layout, err := ResolveServerLayout()
	if err != nil {
		fmt.Fprintf(os.Stderr, "HeiNote layout error: %v\n", err)
		instance.Close()
		os.Exit(1)
	}
	active := ResolveActiveApp(baseDir, layout.AppDir, Version)
	layout.AppDir = active.AppDir
	layout.Entrypoint = active.AppDir + string(os.PathSeparator) + "server" + string(os.PathSeparator) + "index.mjs"
	app.activeApp = active
	app.layout = layout
	app.server = NewServerManager(baseDir, layout, func(_ error) {
		app.refreshMenu()
	})

	systray.Run(app.onReady, app.onExit)
}

func (a *DesktopApp) onReady() {
	systray.SetIcon(platformTrayIcon())
	systray.SetTooltip("小黑笔记 (HeiNote)")

	a.mOpen = systray.AddMenuItem("打开小黑笔记", "以独立应用窗口打开小黑笔记")
	a.mStatus = systray.AddMenuItem("状态：正在启动…", "服务运行状态")
	a.mStatus.Disable()
	a.mCopyAgent = systray.AddMenuItem("复制 Agent 接入地址", "复制供本机 AI Agent（Claude / Codex 等）接入的稳定本地地址")
	a.mCopyAgent.Disable()
	a.mCopyShare = systray.AddMenuItem("复制内网分享地址", "复制可供大内网同事访问的地址")
	a.mCopyShare.Disable()

	mNICRoot := systray.AddMenuItem("对外分享地址", "选择大内网分享使用的本机网卡 IP")
	a.mNICAuto = mNICRoot.AddSubMenuItemCheckbox("自动推荐最佳内网 IP", "自动过滤虚拟网卡并选出默认局域网 IP", a.cfg.PreferredIP == "")
	a.mNICSlots = make([]*systray.MenuItem, maxNICMenuSlots)
	a.mNICValues = make([]string, maxNICMenuSlots)
	for i := 0; i < maxNICMenuSlots; i++ {
		slot := mNICRoot.AddSubMenuItemCheckbox("...", "", false)
		slot.Hide()
		a.mNICSlots[i] = slot
	}

	systray.AddSeparator()
	mOpenData := systray.AddMenuItem("打开数据目录", "打开本地数据库与附件所在目录")
	mOpenLogs := systray.AddMenuItem("查看运行日志", "打开服务日志文件排查问题")
	a.mAutoStart = systray.AddMenuItemCheckbox("开机自启", "登录后自动在后台启动小黑笔记服务", isAutoStartEnabled())
	a.mUpdate = systray.AddMenuItem(fmt.Sprintf("检查更新 (v%s)", a.currentAppVersion()), "检查并热更新小黑笔记业务包（自动使用系统代理）")

	systray.AddSeparator()
	a.mRestart = systray.AddMenuItem("重启服务", "重新启动内置小黑笔记服务")
	mQuit := systray.AddMenuItem("退出小黑笔记", "优雅关闭服务并退出托盘程序")

	// Start server in background so tray icon appears immediately.
	a.iconGuardian = StartAppWindowIconGuardian(browserProfileDirPath(a.baseDir))
	go func() {
		a.startAndSync(!a.autoStart && !a.noOpenFlag && a.cfg.OpenOnStartup)
	}()

	// Silent background update check: 10s after boot, then every 6 hours.
	go func() {
		select {
		case <-a.stopCh:
			return
		case <-time.After(10 * time.Second):
			a.checkUpdateSilent()
		}
		ticker := time.NewTicker(6 * time.Hour)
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

	// NIC sub-menu click handlers
	go func() {
		for {
			select {
			case <-a.stopCh:
				return
			case <-a.mNICAuto.ClickedCh:
				a.selectPreferredIP("")
			}
		}
	}()
	for i := 0; i < maxNICMenuSlots; i++ {
		idx := i
		go func() {
			for {
				select {
				case <-a.stopCh:
					return
				case <-a.mNICSlots[idx].ClickedCh:
					a.mu.Lock()
					ip := a.mNICValues[idx]
					a.mu.Unlock()
					if ip != "" {
						a.selectPreferredIP(ip)
					}
				}
			}
		}()
	}

	// Main menu click loop
	go func() {
		for {
			select {
			case <-a.stopCh:
				return
			case <-a.mOpen.ClickedCh:
				a.openWindow()
			case <-a.mCopyAgent.ClickedCh:
				a.copyAgentURL()
			case <-a.mCopyShare.ClickedCh:
				a.copyShareURL()
			case <-mOpenData.ClickedCh:
				_ = os.MkdirAll(dataDirPath(a.baseDir), 0o755)
				_ = openPathInOS(dataDirPath(a.baseDir))
			case <-mOpenLogs.ClickedCh:
				_ = os.MkdirAll(logDirPath(a.baseDir), 0o755)
				if fileExists(logFilePath(a.baseDir)) {
					_ = openPathInOS(logFilePath(a.baseDir))
				} else {
					_ = openPathInOS(logDirPath(a.baseDir))
				}
			case <-a.mAutoStart.ClickedCh:
				next := !a.mAutoStart.Checked()
				if err := setAutoStartEnabled(next); err == nil {
					if next {
						a.mAutoStart.Check()
					} else {
						a.mAutoStart.Uncheck()
					}
				}
			case <-a.mUpdate.ClickedCh:
				go a.handleUpdateClick()
			case <-a.mRestart.ClickedCh:
				go a.restartServer()
			case <-mQuit.ClickedCh:
				systray.Quit()
				return
			}
		}
	}()
}

func (a *DesktopApp) onExit() {
	a.stopOnce.Do(func() { close(a.stopCh) })
	if a.iconGuardian != nil {
		a.iconGuardian.Stop()
	}
	if a.server != nil {
		a.server.Stop()
	}
	RemoveRuntimeState(a.baseDir)
	if a.instance != nil {
		a.instance.Close()
	}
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

func (a *DesktopApp) setTemporaryUpdateNote(msg string, duration time.Duration) {
	a.mu.Lock()
	a.updateNote = msg
	a.updateNoteTime = time.Now().Add(duration)
	a.mu.Unlock()
	a.refreshUpdateMenuItem()
	go func() {
		time.Sleep(duration)
		a.mu.Lock()
		if time.Now().After(a.updateNoteTime) {
			a.updateNote = ""
		}
		a.mu.Unlock()
		a.refreshUpdateMenuItem()
	}()
}

func (a *DesktopApp) checkUpdateSilent() {
	a.mu.Lock()
	if a.updating {
		a.mu.Unlock()
		return
	}
	cfg := a.cfg
	curVer := a.activeApp.Version
	a.mu.Unlock()

	client := NewUpdateHTTPClient(20*time.Second, cfg.ProxyURL)
	res, err := CheckForUpdate(client, cfg.UpdateAPIBase, DefaultUpdateRepo, curVer)
	if err != nil {
		a.appendUpdateLog("background check failed: %v", err)
		return
	}
	a.mu.Lock()
	if res.HasUpdate {
		a.pendingUpdate = &res
	} else {
		a.pendingUpdate = nil
	}
	a.mu.Unlock()
	a.refreshUpdateMenuItem()
}

func (a *DesktopApp) handleUpdateClick() {
	a.mu.Lock()
	if a.updating {
		a.mu.Unlock()
		return
	}
	pending := a.pendingUpdate
	cfg := a.cfg
	curVer := a.activeApp.Version
	a.updating = true
	a.updateNote = ""
	a.mu.Unlock()

	defer func() {
		a.mu.Lock()
		a.updating = false
		a.mu.Unlock()
		a.refreshMenu()
	}()

	a.mUpdate.SetTitle("正在检查更新…")
	a.mUpdate.Disable()
	client := NewUpdateHTTPClient(30*time.Second, cfg.ProxyURL)
	check, err := RefreshPendingUpdate(client, cfg.UpdateAPIBase, DefaultUpdateRepo, curVer, pending)
	if err != nil {
		if pending == nil || !pending.HasUpdate {
			a.appendUpdateLog("check failed: %v", err)
			a.setTemporaryUpdateNote("检查更新失败（请查看运行日志）", 4*time.Second)
			return
		}
		a.appendUpdateLog("refresh check before update failed (using cached v%s): %v", check.LatestVersion, err)
	} else {
		a.mu.Lock()
		if check.HasUpdate {
			cp := check
			a.pendingUpdate = &cp
		} else {
			a.pendingUpdate = nil
		}
		a.mu.Unlock()
	}
	if !check.HasUpdate {
		a.setTemporaryUpdateNote(fmt.Sprintf("已是最新版本 (v%s)", curVer), 3*time.Second)
		return
	}
	if check.NeedsInstallerOnly {
		a.runLauncherInstallerUpdate(cfg, check)
		return
	}

	// Download & verify hot-update app archive (~8 MB) using system proxy.
	a.mUpdate.SetTitle(fmt.Sprintf("正在下载更新 v%s…", check.LatestVersion))
	a.mUpdate.Disable()
	downloadClient := NewUpdateHTTPClient(3*time.Minute, cfg.ProxyURL)
	nextAppDir, _, err := DownloadAndStageAppUpdate(downloadClient, a.baseDir, check, Version)
	if err != nil {
		if errors.Is(err, ErrLauncherUpdateRequired) {
			check.NeedsInstallerOnly = true
			a.mu.Lock()
			a.pendingUpdate = &check
			a.mu.Unlock()
			a.appendUpdateLog("v%s requires newer launcher; switching to in-app installer update", check.LatestVersion)
			a.runLauncherInstallerUpdate(cfg, check)
			return
		}
		a.appendUpdateLog("stage v%s failed: %v", check.LatestVersion, err)
		a.setTemporaryUpdateNote("更新下载或校验失败（请查看日志）", 5*time.Second)
		return
	}

	// Switch runtime with automatic rollback on health failure.
	a.mUpdate.SetTitle(fmt.Sprintf("正在切换到 v%s…", check.LatestVersion))
	prevDir := a.server.AppDir()
	prevVer := curVer
	if _, err := a.server.SwitchAppAndRestart(cfg, nextAppDir, check.LatestVersion); err != nil {
		a.appendUpdateLog("switch to v%s failed (rolled back): %v", check.LatestVersion, err)
		a.setTemporaryUpdateNote("新版本启动失败，已自动回滚", 5*time.Second)
		return
	}

	rec := ActiveAppRecord{
		Version:         check.LatestVersion,
		AppDir:          nextAppDir,
		PreviousVersion: prevVer,
		PreviousAppDir:  prevDir,
		UpdatedAt:       time.Now().UTC(),
	}
	_ = SaveActiveAppRecord(a.baseDir, rec)
	PruneOldUpdateVersions(a.baseDir, nextAppDir, prevDir)

	a.mu.Lock()
	a.activeApp = ActiveApp{Version: check.LatestVersion, AppDir: nextAppDir, Source: "hot_update"}
	a.pendingUpdate = nil
	a.mu.Unlock()
	a.appendUpdateLog("updated hot app from v%s to v%s", prevVer, check.LatestVersion)
	a.setTemporaryUpdateNote(fmt.Sprintf("已更新到 v%s", check.LatestVersion), 4*time.Second)
}

func (a *DesktopApp) runLauncherInstallerUpdate(cfg Config, check UpdateCheckResult) {
	openFallback := func(note string) {
		target := check.InstallerURL
		if target == "" {
			target = check.ReleasePageURL
		}
		if target != "" {
			_ = OpenExternalURL(target)
		}
		a.setTemporaryUpdateNote(note, 5*time.Second)
	}

	if !check.HasInstallerAsset() {
		a.mUpdate.SetTitle("正在获取新版客户端信息…")
		a.mUpdate.Disable()
		refreshClient := NewUpdateHTTPClient(30*time.Second, cfg.ProxyURL)
		if refreshed, err := RefreshPendingUpdate(refreshClient, cfg.UpdateAPIBase, DefaultUpdateRepo, a.currentAppVersion(), &check); err == nil && refreshed.HasUpdate && refreshed.HasInstallerAsset() {
			check = refreshed
			a.mu.Lock()
			cp := check
			a.pendingUpdate = &cp
			a.mu.Unlock()
		}
	}

	if !check.HasInstallerAsset() {
		a.appendUpdateLog("v%s installer asset or checksum unavailable; falling back to browser download", check.LatestVersion)
		openFallback(fmt.Sprintf("v%s 需安装新版客户端，已打开下载页", check.LatestVersion))
		return
	}

	a.mUpdate.SetTitle(fmt.Sprintf("正在下载新版客户端 v%s…", check.LatestVersion))
	a.mUpdate.Disable()
	downloadClient := NewUpdateHTTPClient(10*time.Minute, cfg.ProxyURL)
	installerPath, err := DownloadInstallerUpdate(downloadClient, a.baseDir, check)
	if err != nil {
		a.appendUpdateLog("download installer v%s failed: %v", check.LatestVersion, err)
		openFallback(fmt.Sprintf("下载新版客户端 v%s 失败，已打开下载页", check.LatestVersion))
		return
	}

	if err := BackupSQLiteBeforeUpdate(a.baseDir, check.LatestVersion); err != nil {
		a.appendUpdateLog("pre-installer sqlite backup warning: %v", err)
	}

	a.mUpdate.SetTitle(fmt.Sprintf("正在启动安装程序 v%s…", check.LatestVersion))
	if err := LaunchSilentInstaller(installerPath); err != nil {
		if errors.Is(err, ErrInstallerCancelled) {
			a.appendUpdateLog("user cancelled launcher installer v%s", check.LatestVersion)
			a.setTemporaryUpdateNote("已取消客户端更新", 4*time.Second)
			return
		}
		a.appendUpdateLog("launch silent installer v%s failed: %v", check.LatestVersion, err)
		if openErr := openPathInOS(installerPath); openErr == nil {
			a.setTemporaryUpdateNote(fmt.Sprintf("已下载 v%s 安装包，请按提示完成安装", check.LatestVersion), 5*time.Second)
			return
		}
		openFallback(fmt.Sprintf("启动 v%s 安装程序失败，已打开下载页", check.LatestVersion))
		return
	}

	a.appendUpdateLog("launched silent installer %s for v%s; exiting for upgrade", installerPath, check.LatestVersion)
	systray.Quit()
}

func (a *DesktopApp) refreshUpdateMenuItem() {
	if a.mUpdate == nil {
		return
	}
	a.mu.Lock()
	updating := a.updating
	note := a.updateNote
	pending := a.pendingUpdate
	curVer := a.activeApp.Version
	a.mu.Unlock()

	if updating {
		return
	}
	a.mUpdate.Enable()
	if note != "" {
		a.mUpdate.SetTitle(note)
		return
	}
	if pending != nil && pending.HasUpdate {
		if pending.NeedsInstallerOnly {
			a.mUpdate.SetTitle(fmt.Sprintf("更新到 v%s（点击安装新版）", pending.LatestVersion))
		} else {
			a.mUpdate.SetTitle(fmt.Sprintf("更新到 v%s（点击立即热更）", pending.LatestVersion))
		}
		return
	}
	a.mUpdate.SetTitle(fmt.Sprintf("检查更新 (v%s)", curVer))
}

func (a *DesktopApp) startAndSync(openAfterStart bool) {
	a.mu.Lock()
	cfg := a.cfg
	a.mu.Unlock()

	_, err := a.server.Start(cfg)
	a.refreshMenu()
	if err != nil {
		return
	}
	if openAfterStart {
		a.openWindow()
	}
}

func (a *DesktopApp) restartServer() {
	a.mStatus.SetTitle("状态：正在重启…")
	a.mCopyShare.Disable()
	a.mu.Lock()
	cfg := a.cfg
	a.mu.Unlock()
	_, _ = a.server.Restart(cfg)
	a.refreshMenu()
}

func (a *DesktopApp) selectPreferredIP(ip string) {
	a.mu.Lock()
	if a.cfg.PreferredIP == ip && a.cfg.PublicURL == "" {
		a.mu.Unlock()
		return
	}
	a.cfg.PreferredIP = ip
	if ip != "" {
		// Pinning a NIC takes precedence over any stale custom PublicURL.
		a.cfg.PublicURL = ""
	}
	cfg := a.cfg
	a.mu.Unlock()

	_ = SaveConfig(a.baseDir, cfg)
	// Restart server so PUBLIC_URL injected into backend immediately matches the pinned NIC.
	go a.restartServer()
}

func (a *DesktopApp) refreshMenu() {
	running, port, lastErr := a.server.Status()
	addrs := DetectLANAddresses()

	a.mu.Lock()
	a.addrs = addrs
	cfg := a.cfg
	curVer := a.activeApp.Version
	var urls ActiveURLs
	if running && port > 0 {
		urls = ResolveActiveURLs(cfg, port, addrs)
	}
	a.urls = urls
	a.mu.Unlock()

	if running && port > 0 {
		_ = WriteRuntimeState(a.baseDir, RuntimeState{
			PID:       os.Getpid(),
			Port:      port,
			LocalURL:  urls.LocalURL,
			ShareURL:  urls.ShareURL,
			OpenURL:   urls.OpenURL,
			DataDir:   dataDirPath(a.baseDir),
			Version:   curVer,
			StartedAt: time.Now().UTC(),
		})
		a.mStatus.SetTitle(fmt.Sprintf("状态：运行中 (v%s · 端口 %d)", curVer, port))
		a.mOpen.Enable()
		if urls.LocalURL != "" {
			a.mCopyAgent.SetTitle(fmt.Sprintf("复制 Agent 地址 (%s)", urls.LocalURL))
			a.mCopyAgent.Enable()
		} else {
			a.mCopyAgent.Disable()
		}
		if urls.ShareURL != "" {
			a.mCopyShare.SetTitle(fmt.Sprintf("复制内网地址 (%s)", urls.ShareURL))
			a.mCopyShare.Enable()
			systray.SetTooltip(fmt.Sprintf("小黑笔记 v%s · %s", curVer, urls.ShareURL))
		} else {
			a.mCopyShare.SetTitle("未检测到局域网 IP（仅本机可达）")
			a.mCopyShare.Disable()
			systray.SetTooltip(fmt.Sprintf("小黑笔记 v%s · %s", curVer, urls.LocalURL))
		}
	} else if lastErr != "" {
		a.mStatus.SetTitle("状态：启动失败（请查看运行日志）")
		a.mCopyAgent.Disable()
		a.mCopyShare.Disable()
		systray.SetTooltip("小黑笔记 · 服务未运行")
	} else {
		a.mStatus.SetTitle("状态：未运行")
		a.mCopyAgent.Disable()
		a.mCopyShare.Disable()
		systray.SetTooltip("小黑笔记")
	}

	a.refreshUpdateMenuItem()

	// Update NIC selection sub-menu
	if cfg.PreferredIP == "" && cfg.PublicURL == "" {
		a.mNICAuto.Check()
	} else {
		a.mNICAuto.Uncheck()
	}
	for i := 0; i < maxNICMenuSlots; i++ {
		if i < len(addrs) {
			entry := addrs[i]
			label := fmt.Sprintf("%s (%s)", entry.Address, entry.Interface)
			if entry.Preferred {
				label += " · 推荐"
			} else if entry.Virtual {
				label += " · 虚拟网卡"
			}
			a.mu.Lock()
			a.mNICValues[i] = entry.Address
			a.mu.Unlock()
			a.mNICSlots[i].SetTitle(label)
			if cfg.PreferredIP == entry.Address {
				a.mNICSlots[i].Check()
			} else {
				a.mNICSlots[i].Uncheck()
			}
			a.mNICSlots[i].Show()
		} else {
			a.mu.Lock()
			a.mNICValues[i] = ""
			a.mu.Unlock()
			a.mNICSlots[i].Uncheck()
			a.mNICSlots[i].Hide()
		}
	}
}

func (a *DesktopApp) openWindow() {
	running, port, _ := a.server.Status()
	if !running || port == 0 {
		a.startAndSync(true)
		return
	}
	a.mu.Lock()
	target := a.urls.OpenURL
	if target == "" {
		target = FormatHTTPOrigin("127.0.0.1", port)
	}
	a.mu.Unlock()
	if ticket, err := a.server.MintLaunchTicket(); err == nil && ticket != "" {
		target = BuildDesktopEnterURL(target, ticket)
	}
	if err := OpenAppWindow(target, browserProfileDirPath(a.baseDir)); err == nil && a.iconGuardian != nil {
		a.iconGuardian.Nudge()
	}
}

func (a *DesktopApp) copyAgentURL() {
	a.mu.Lock()
	localURL := a.urls.LocalURL
	a.mu.Unlock()
	if localURL == "" {
		return
	}
	if err := copyToClipboard(localURL); err == nil {
		a.mCopyAgent.SetTitle(fmt.Sprintf("已复制 Agent 地址：%s", localURL))
		go func() {
			time.Sleep(2 * time.Second)
			a.refreshMenu()
		}()
	}
}

func (a *DesktopApp) copyShareURL() {
	a.mu.Lock()
	shareURL := a.urls.ShareURL
	a.mu.Unlock()
	if shareURL == "" {
		return
	}
	if err := copyToClipboard(shareURL); err == nil {
		a.mCopyShare.SetTitle(fmt.Sprintf("已复制：%s", shareURL))
		go func() {
			time.Sleep(2 * time.Second)
			a.refreshMenu()
		}()
	}
}
