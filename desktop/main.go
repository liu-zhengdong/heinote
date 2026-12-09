package main

import (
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

	mu        sync.Mutex
	cfg       Config
	addrs     []LANAddress
	urls      ActiveURLs
	server    *ServerManager
	instance  *SingleInstance
	stopCh    chan struct{}
	stopOnce  sync.Once

	// Menu items
	mOpen      *systray.MenuItem
	mStatus    *systray.MenuItem
	mCopyShare *systray.MenuItem
	mNICAuto   *systray.MenuItem
	mNICSlots  []*systray.MenuItem
	mNICValues []string
	mAutoStart *systray.MenuItem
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

	systray.AddSeparator()
	a.mRestart = systray.AddMenuItem("重启服务", "重新启动内置小黑笔记服务")
	mQuit := systray.AddMenuItem("退出小黑笔记", "优雅关闭服务并退出托盘程序")

	// Start server in background so tray icon appears immediately.
	go func() {
		a.startAndSync(!a.autoStart && !a.noOpenFlag && a.cfg.OpenOnStartup)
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
	if a.server != nil {
		a.server.Stop()
	}
	RemoveRuntimeState(a.baseDir)
	if a.instance != nil {
		a.instance.Close()
	}
}

func (a *DesktopApp) startAndSync(openAfterStart bool) {
	a.mu.Lock()
	cfg := a.cfg
	a.mu.Unlock()

	port, err := a.server.Start(cfg)
	a.refreshMenu()
	if err != nil {
		return
	}
	if port != cfg.Port && cfg.Port == DefaultPort {
		// Keep configured port preference intact; actual active port is written to runtime.json.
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
			Version:   Version,
			StartedAt: time.Now().UTC(),
		})
		a.mStatus.SetTitle(fmt.Sprintf("状态：运行中 (端口 %d)", port))
		a.mOpen.Enable()
		if urls.ShareURL != "" {
			a.mCopyShare.SetTitle(fmt.Sprintf("复制内网地址 (%s)", urls.ShareURL))
			a.mCopyShare.Enable()
			systray.SetTooltip(fmt.Sprintf("小黑笔记 · %s", urls.ShareURL))
		} else {
			a.mCopyShare.SetTitle("未检测到局域网 IP（仅本机可达）")
			a.mCopyShare.Disable()
			systray.SetTooltip(fmt.Sprintf("小黑笔记 · %s", urls.LocalURL))
		}
	} else if lastErr != "" {
		a.mStatus.SetTitle("状态：启动失败（请查看运行日志）")
		a.mCopyShare.Disable()
		systray.SetTooltip("小黑笔记 · 服务未运行")
	} else {
		a.mStatus.SetTitle("状态：未运行")
		a.mCopyShare.Disable()
		systray.SetTooltip("小黑笔记")
	}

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
	_ = OpenAppWindow(target, browserProfileDirPath(a.baseDir))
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
