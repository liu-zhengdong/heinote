package main

import (
	"errors"
	"fmt"
	"net/http"
	"path/filepath"
	"runtime"
	"sync"
	"time"
)

type desktopUpdateState struct {
	mu              sync.Mutex
	stageMu         sync.Mutex
	pendingUpdate   *UpdateCheckResult
	stagedUpdate    *PendingAppRecord
	checkingUpdate  bool
	preDownloading  bool
	lastUpdateErr   string
	updateNote      string
	updateNoteTime  time.Time
	cliSyncMu       sync.Mutex
	cliSyncInFlight map[string]bool
}

func (a *DesktopApp) setTemporaryUpdateNote(msg string, duration time.Duration) {
	a.upd.mu.Lock()
	a.upd.updateNote = msg
	a.upd.updateNoteTime = time.Now().Add(duration)
	a.upd.mu.Unlock()
	a.refreshUpdateMenuItem()
	go func() {
		time.Sleep(duration)
		a.upd.mu.Lock()
		if time.Now().After(a.upd.updateNoteTime) {
			a.upd.updateNote = ""
		}
		a.upd.mu.Unlock()
		a.refreshUpdateMenuItem()
	}()
}

func (a *DesktopApp) setUpdateMenu(title string, disabled bool) {
	if a.mUpdate == nil {
		return
	}
	a.onUIThread(func() {
		a.mUpdate.SetLabel(title)
		a.mUpdate.SetEnabled(!disabled)
		a.flushTrayMenusUI()
	})
}

func (a *DesktopApp) stagedUpdateDir() string {
	a.upd.mu.Lock()
	defer a.upd.mu.Unlock()
	if a.upd.stagedUpdate == nil {
		return ""
	}
	return a.upd.stagedUpdate.AppDir
}

func (a *DesktopApp) desktopUpdateStatus() DesktopUpdateStatus {
	curVer := a.currentAppVersion()
	updating := a.currentOp() == opUpdating

	a.upd.mu.Lock()
	defer a.upd.mu.Unlock()

	status := DesktopUpdateStatus{
		Managed:         true,
		CurrentVersion:  curVer,
		LauncherVersion: normalizeVersion(Version),
		State:           "idle",
	}

	if a.upd.stagedUpdate != nil && IsNewerVersion(a.upd.stagedUpdate.Version, curVer) {
		status.Available = true
		status.LatestVersion = a.upd.stagedUpdate.Version
		status.Mode = "hot_update"
		status.Staged = true
	} else if a.upd.pendingUpdate != nil && a.upd.pendingUpdate.HasUpdate && IsNewerVersion(a.upd.pendingUpdate.LatestVersion, curVer) {
		status.Available = true
		status.LatestVersion = a.upd.pendingUpdate.LatestVersion
		if a.upd.pendingUpdate.NeedsInstallerOnly {
			status.Mode = "installer"
		} else {
			status.Mode = "hot_update"
		}
	}

	switch {
	case updating:
		status.State = "applying"
	case a.upd.lastUpdateErr != "":
		status.State = "error"
		status.Error = a.upd.lastUpdateErr
	case status.Staged:
		status.State = "ready"
	case status.Available && status.Mode == "installer":
		status.State = "installer_required"
	case a.upd.preDownloading:
		status.State = "downloading"
	case status.Available:
		status.State = "ready"
	case a.upd.checkingUpdate:
		status.State = "checking"
	}
	return status
}

func (a *DesktopApp) triggerCheckFromUI() DesktopUpdateStatus {
	updating := a.currentOp() == opUpdating
	a.upd.mu.Lock()
	busy := updating || a.upd.checkingUpdate || a.upd.preDownloading
	if !busy {
		a.upd.checkingUpdate = true
		a.upd.lastUpdateErr = ""
	}
	a.upd.mu.Unlock()
	if !busy {
		go a.checkUpdateSilent()
	}
	return a.desktopUpdateStatus()
}

func (a *DesktopApp) triggerApplyFromUI() (DesktopUpdateStatus, int) {
	cfg, active, ok := a.tryBeginOp(opUpdating, nil)
	if !ok {
		return a.desktopUpdateStatus(), http.StatusConflict
	}
	a.upd.mu.Lock()
	pending := a.upd.pendingUpdate
	a.upd.updateNote = ""
	a.upd.lastUpdateErr = ""
	a.upd.mu.Unlock()

	status := a.desktopUpdateStatus()
	go a.executeUpdate(cfg, active.Version, pending)
	return status, http.StatusAccepted
}

func (a *DesktopApp) markInstallerRequired(check UpdateCheckResult, minLauncherVersion string) UpdateCheckResult {
	check.NeedsInstallerOnly = true
	a.upd.mu.Lock()
	cp := check
	a.upd.pendingUpdate = &cp
	a.upd.stagedUpdate = nil
	a.upd.mu.Unlock()
	ClearPendingAppRecord(a.baseDir)
	if minLauncherVersion != "" {
		if err := SaveInstallerRequiredRecord(a.baseDir, InstallerRequiredRecord{
			Version:            check.LatestVersion,
			MinLauncherVersion: minLauncherVersion,
			RecordedAt:         time.Now().UTC(),
		}); err != nil {
			a.appendUpdateLog("save installer-required record v%s warning: %v", check.LatestVersion, err)
		}
	}
	return check
}

func (a *DesktopApp) preDownloadHotUpdate(cfg Config, check UpdateCheckResult) {
	a.upd.stageMu.Lock()
	defer a.upd.stageMu.Unlock()

	curVer := a.activeAppSnapshot().Version
	a.upd.mu.Lock()
	if !IsNewerVersion(check.LatestVersion, curVer) {
		a.upd.mu.Unlock()
		return
	}
	if a.upd.pendingUpdate != nil && a.upd.pendingUpdate.HasUpdate && a.upd.pendingUpdate.NeedsInstallerOnly &&
		CompareSemver(a.upd.pendingUpdate.LatestVersion, check.LatestVersion) == 0 {
		a.upd.mu.Unlock()
		return
	}
	if IsInstallerRequiredForVersion(a.baseDir, check.LatestVersion, Version) {
		a.upd.mu.Unlock()
		return
	}
	if a.upd.stagedUpdate != nil && CompareSemver(a.upd.stagedUpdate.Version, check.LatestVersion) == 0 {
		if _, ok := IsStagedAppReady(a.upd.stagedUpdate.AppDir, check.LatestVersion, Version); ok {
			a.upd.mu.Unlock()
			return
		}
	}
	a.upd.preDownloading = true
	a.upd.mu.Unlock()
	defer func() {
		a.upd.mu.Lock()
		a.upd.preDownloading = false
		a.upd.mu.Unlock()
		a.refreshUpdateMenuItem()
	}()

	downloadClient := NewUpdateHTTPClient(3*time.Minute, cfg.ProxyURL)
	stagedDir, manifest, err := DownloadAndStageAppUpdate(downloadClient, a.baseDir, check, Version)
	if err != nil {
		if errors.Is(err, ErrLauncherUpdateRequired) {
			a.markInstallerRequired(check, manifest.MinLauncherVersion)
			a.appendUpdateLog("background check detected v%s requires newer launcher", check.LatestVersion)
			return
		}
		a.appendUpdateLog("background pre-download v%s failed: %v", check.LatestVersion, err)
		return
	}

	rec := PendingAppRecord{
		Version:    normalizeVersion(check.LatestVersion),
		AppDir:     stagedDir,
		PreparedAt: time.Now().UTC(),
	}
	if err := SavePendingAppRecord(a.baseDir, rec); err != nil {
		a.appendUpdateLog("save pending update record v%s warning: %v", rec.Version, err)
	}
	if _, cliErr := EnsureLocalCLICached(downloadClient, filepath.Join(stagedDir, "cli"), resolveCLIWebBase(cfg.UpdateAPIBase), DefaultUpdateRepo, rec.Version, runtime.GOOS, runtime.GOARCH); cliErr != nil {
		a.appendUpdateLog("pre-download host CLI v%s warning: %v", rec.Version, cliErr)
	} else {
		a.appendUpdateLog("pre-downloaded host CLI v%s into %s", rec.Version, filepath.Join(stagedDir, "cli"))
	}
	a.upd.mu.Lock()
	a.upd.stagedUpdate = &rec
	a.upd.lastUpdateErr = ""
	a.upd.mu.Unlock()
	a.appendUpdateLog("pre-downloaded hot update v%s to %s (ready for one-click or next launch)", rec.Version, stagedDir)
}

func (a *DesktopApp) ensureHostCLICached(cfg Config, appDir, version string) {
	ver := normalizeVersion(version)
	if ver == "" || CLIAssetName(ver, runtime.GOOS, runtime.GOARCH) == "" {
		return
	}
	dataDir := ResolveDataDir(a.baseDir, cfg)
	appCLIDir := filepath.Join(appDir, "cli")
	cacheDir := filepath.Join(dataDir, "cli-cache", "v"+ver)
	if HasLocalCLIBinary(appCLIDir, ver, runtime.GOOS, runtime.GOARCH) || HasLocalCLIBinary(cacheDir, ver, runtime.GOOS, runtime.GOARCH) {
		return
	}

	targetDir := ResolveHostCLITargetDir(a.baseDir, appDir, dataDir, ver)
	key := ver + "|" + targetDir
	a.upd.cliSyncMu.Lock()
	if a.upd.cliSyncInFlight == nil {
		a.upd.cliSyncInFlight = make(map[string]bool)
	}
	if a.upd.cliSyncInFlight[key] {
		a.upd.cliSyncMu.Unlock()
		return
	}
	a.upd.cliSyncInFlight[key] = true
	a.upd.cliSyncMu.Unlock()
	defer func() {
		a.upd.cliSyncMu.Lock()
		delete(a.upd.cliSyncInFlight, key)
		a.upd.cliSyncMu.Unlock()
	}()

	client := NewUpdateHTTPClient(90*time.Second, cfg.ProxyURL)
	if binPath, err := EnsureLocalCLICached(client, targetDir, resolveCLIWebBase(cfg.UpdateAPIBase), DefaultUpdateRepo, ver, runtime.GOOS, runtime.GOARCH); err != nil {
		a.appendUpdateLog("sync host CLI v%s warning: %v", ver, err)
	} else {
		a.appendUpdateLog("cached host CLI v%s at %s", ver, binPath)
	}
}

func (a *DesktopApp) checkUpdateSilent() {
	if a.currentOp() == opUpdating {
		a.upd.mu.Lock()
		a.upd.checkingUpdate = false
		a.upd.mu.Unlock()
		return
	}
	cfg := a.configSnapshot()
	curVer := a.activeAppSnapshot().Version
	a.upd.mu.Lock()
	a.upd.checkingUpdate = true
	var cachedPending *UpdateCheckResult
	if a.upd.pendingUpdate != nil {
		cp := *a.upd.pendingUpdate
		cachedPending = &cp
	}
	a.upd.mu.Unlock()

	defer func() {
		a.upd.mu.Lock()
		a.upd.checkingUpdate = false
		a.upd.mu.Unlock()
		a.refreshUpdateMenuItem()
	}()

	client := NewUpdateHTTPClient(20*time.Second, cfg.ProxyURL)
	res, err := CheckForUpdate(client, cfg.UpdateAPIBase, DefaultUpdateRepo, curVer)
	if err != nil {
		a.appendUpdateLog("background check failed: %v", err)
		return
	}
	syncInstallerRequirement(a.baseDir, Version, &res, cachedPending)
	a.upd.mu.Lock()
	if res.HasUpdate {
		cp := res
		a.upd.pendingUpdate = &cp
		if a.upd.stagedUpdate != nil && CompareSemver(a.upd.stagedUpdate.Version, res.LatestVersion) != 0 {
			a.upd.stagedUpdate = nil
		}
	} else {
		a.upd.pendingUpdate = nil
		a.upd.stagedUpdate = nil
		ClearPendingAppRecord(a.baseDir)
	}
	a.upd.lastUpdateErr = ""
	a.upd.mu.Unlock()
	a.refreshUpdateMenuItem()

	if res.HasUpdate && !res.NeedsInstallerOnly {
		a.preDownloadHotUpdate(cfg, res)
	}
}

func (a *DesktopApp) handleUpdateClick() {
	cfg, active, ok := a.tryBeginOp(opUpdating, nil)
	if !ok {
		return
	}
	a.upd.mu.Lock()
	pending := a.upd.pendingUpdate
	a.upd.updateNote = ""
	a.upd.lastUpdateErr = ""
	a.upd.mu.Unlock()

	a.executeUpdate(cfg, active.Version, pending)
}

func (a *DesktopApp) executeUpdate(cfg Config, curVer string, pending *UpdateCheckResult) {
	defer func() {
		a.endOp(opUpdating)
		a.refreshMenu()
	}()

	a.setUpdateMenu("正在检查更新…", true)
	client := NewUpdateHTTPClient(30*time.Second, cfg.ProxyURL)
	check, err := RefreshPendingUpdate(client, cfg.UpdateAPIBase, DefaultUpdateRepo, curVer, pending)
	if err != nil {
		if pending == nil || !pending.HasUpdate {
			a.upd.mu.Lock()
			a.upd.lastUpdateErr = err.Error()
			a.upd.mu.Unlock()
			a.appendUpdateLog("check failed: %v", err)
			a.setTemporaryUpdateNote("检查更新失败（请查看运行日志）", 4*time.Second)
			return
		}
		a.appendUpdateLog("refresh check before update failed (using cached v%s): %v", check.LatestVersion, err)
	} else {
		syncInstallerRequirement(a.baseDir, Version, &check, pending)
		a.upd.mu.Lock()
		if check.HasUpdate {
			cp := check
			a.upd.pendingUpdate = &cp
		} else {
			a.upd.pendingUpdate = nil
			a.upd.stagedUpdate = nil
			ClearPendingAppRecord(a.baseDir)
		}
		a.upd.mu.Unlock()
	}
	if !check.HasUpdate {
		a.setTemporaryUpdateNote(fmt.Sprintf("已是最新版本 (v%s)", curVer), 3*time.Second)
		return
	}
	if check.NeedsInstallerOnly {
		a.runLauncherInstallerUpdate(cfg, check)
		return
	}

	// Reuse an already pre-downloaded & verified hot update when available;
	// otherwise download & stage under stageMu to avoid colliding with background pre-download.
	a.setUpdateMenu(fmt.Sprintf("正在下载更新 v%s…", check.LatestVersion), true)
	a.upd.stageMu.Lock()
	nextAppDir := ""
	a.upd.mu.Lock()
	if a.upd.stagedUpdate != nil && CompareSemver(a.upd.stagedUpdate.Version, check.LatestVersion) == 0 {
		if _, ok := IsStagedAppReady(a.upd.stagedUpdate.AppDir, check.LatestVersion, Version); ok {
			nextAppDir = a.upd.stagedUpdate.AppDir
		}
	}
	a.upd.mu.Unlock()

	var stagedManifest DesktopAppManifest
	if nextAppDir == "" {
		downloadClient := NewUpdateHTTPClient(3*time.Minute, cfg.ProxyURL)
		var stageErr error
		nextAppDir, stagedManifest, stageErr = DownloadAndStageAppUpdate(downloadClient, a.baseDir, check, Version)
		err = stageErr
	} else {
		err = nil
	}
	a.upd.stageMu.Unlock()

	if err != nil {
		if errors.Is(err, ErrLauncherUpdateRequired) {
			check = a.markInstallerRequired(check, stagedManifest.MinLauncherVersion)
			a.appendUpdateLog("v%s requires newer launcher; switching to in-app installer update", check.LatestVersion)
			a.runLauncherInstallerUpdate(cfg, check)
			return
		}
		a.upd.mu.Lock()
		a.upd.lastUpdateErr = err.Error()
		a.upd.mu.Unlock()
		a.appendUpdateLog("stage v%s failed: %v", check.LatestVersion, err)
		a.setTemporaryUpdateNote("更新下载或校验失败（请查看日志）", 5*time.Second)
		return
	}

	// Switch runtime with automatic rollback on health failure.
	a.setUpdateMenu(fmt.Sprintf("正在切换到 v%s…", check.LatestVersion), true)
	srv := a.srv()
	prevDir := srv.AppDir()
	prevVer := curVer
	if _, err := srv.SwitchAppAndRestart(cfg, nextAppDir, check.LatestVersion); err != nil {
		a.upd.mu.Lock()
		a.upd.lastUpdateErr = err.Error()
		a.upd.stagedUpdate = nil
		a.upd.mu.Unlock()
		ClearPendingAppRecord(a.baseDir)
		a.appendUpdateLog("switch to v%s failed: %v", check.LatestVersion, err)
		a.setTemporaryUpdateNote(err.Error(), 5*time.Second)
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
	ClearPendingAppRecord(a.baseDir)
	PruneOldUpdateVersions(a.baseDir, nextAppDir, prevDir)

	a.setActiveApp(ActiveApp{Version: check.LatestVersion, AppDir: nextAppDir, Source: "hot_update"})
	a.upd.mu.Lock()
	a.upd.pendingUpdate = nil
	a.upd.stagedUpdate = nil
	a.upd.lastUpdateErr = ""
	a.upd.mu.Unlock()
	go a.ensureHostCLICached(cfg, nextAppDir, check.LatestVersion)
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
		a.setUpdateMenu("正在获取新版客户端信息…", true)
		refreshClient := NewUpdateHTTPClient(30*time.Second, cfg.ProxyURL)
		if refreshed, err := RefreshPendingUpdate(refreshClient, cfg.UpdateAPIBase, DefaultUpdateRepo, a.currentAppVersion(), &check); err == nil && refreshed.HasUpdate && refreshed.HasInstallerAsset() {
			check = refreshed
			a.upd.mu.Lock()
			cp := check
			a.upd.pendingUpdate = &cp
			a.upd.mu.Unlock()
		}
	}

	if !check.HasInstallerAsset() {
		a.appendUpdateLog("v%s installer asset or checksum unavailable; falling back to browser download", check.LatestVersion)
		openFallback(fmt.Sprintf("v%s 需安装新版客户端，已打开下载页", check.LatestVersion))
		return
	}

	a.setUpdateMenu(fmt.Sprintf("正在下载新版客户端 v%s…", check.LatestVersion), true)
	downloadClient := NewUpdateHTTPClient(10*time.Minute, cfg.ProxyURL)
	installerPath, err := DownloadInstallerUpdate(downloadClient, a.baseDir, check)
	if err != nil {
		a.upd.mu.Lock()
		a.upd.lastUpdateErr = err.Error()
		a.upd.mu.Unlock()
		a.appendUpdateLog("download installer v%s failed: %v", check.LatestVersion, err)
		openFallback(fmt.Sprintf("下载新版客户端 v%s 失败，已打开下载页", check.LatestVersion))
		return
	}

	if err := a.srv().backupSQLite(check.LatestVersion); err != nil {
		a.appendUpdateLog("pre-installer sqlite backup warning: %v", err)
	}

	a.setUpdateMenu(fmt.Sprintf("正在启动安装程序 v%s…", check.LatestVersion), true)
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
	a.requestQuit()
}

func (a *DesktopApp) refreshUpdateMenuItem() {
	if a.mUpdate == nil {
		return
	}
	if a.currentOp() == opUpdating {
		return
	}
	curVer := a.activeAppSnapshot().Version
	a.upd.mu.Lock()
	note := a.upd.updateNote
	pending := a.upd.pendingUpdate
	staged := a.upd.stagedUpdate
	a.upd.mu.Unlock()

	var label string
	switch {
	case note != "":
		label = note
	case staged != nil && IsNewerVersion(staged.Version, curVer):
		label = fmt.Sprintf("更新到 v%s（已就绪，点击重启生效）", staged.Version)
	case pending != nil && pending.HasUpdate:
		if pending.NeedsInstallerOnly {
			label = fmt.Sprintf("更新到 v%s（点击安装新版）", pending.LatestVersion)
		} else {
			label = fmt.Sprintf("更新到 v%s（点击立即热更）", pending.LatestVersion)
		}
	default:
		label = fmt.Sprintf("检查更新 (v%s)", curVer)
	}
	a.onUIThread(func() {
		a.mUpdate.SetEnabled(true)
		a.mUpdate.SetLabel(label)
		a.flushTrayMenusUI()
	})
}
