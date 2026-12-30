package main

import (
	"fmt"
	"net/http"
	"os"

	"github.com/liu-zhengdong/heinote/backend"
)

func (a *DesktopApp) currentDataDir() string {
	a.mu.Lock()
	cfg := a.cfg
	a.mu.Unlock()
	return ResolveDataDir(a.baseDir, cfg)
}

func (a *DesktopApp) openCurrentDataDir() error {
	dir := a.currentDataDir()
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	return openPathInOS(dir)
}

func (a *DesktopApp) desktopStorageStatus() DesktopStorageStatus {
	a.mu.Lock()
	cfg := a.cfg
	migrating := a.migrating
	phase := a.migrationPhase
	targetDir := a.migrationTarget
	copiedBytes := a.migrationCopiedBytes
	totalBytes := a.migrationTotalBytes
	copiedFiles := a.migrationCopiedFiles
	totalFiles := a.migrationTotalFiles
	lastErr := a.lastMigrationErr
	lastWarn := a.lastMigrationWarn
	lastFrom := a.lastMigratedFrom
	a.mu.Unlock()

	curDir := ResolveDataDir(a.baseDir, cfg)
	defDir := dataDirPath(a.baseDir)
	status := DesktopStorageStatus{
		Managed:          true,
		Supported:        true,
		CurrentDir:       curDir,
		DefaultDir:       defDir,
		IsCustom:         !samePath(curDir, defDir),
		FreeBytes:        -1,
		State:            "idle",
		Warning:          lastWarn,
		LastMigratedFrom: lastFrom,
	}

	if migrating {
		status.State = "migrating"
		status.Phase = phase
		status.TargetDir = targetDir
		status.CopiedBytes = copiedBytes
		status.TotalBytes = totalBytes
		status.CopiedFiles = copiedFiles
		status.TotalFiles = totalFiles
		status.DataBytes = totalBytes
	} else {
		if dataBytes, _, err := ComputeDirSize(curDir); err == nil {
			status.DataBytes = dataBytes
		}
		if lastErr != "" {
			status.State = "error"
			status.Error = lastErr
		}
	}

	probeDir := curDir
	if ancestor := nearestExistingAncestor(curDir); ancestor != "" {
		probeDir = ancestor
	}
	if free, err := getVolumeFreeBytes(probeDir); err == nil {
		status.FreeBytes = free
	}
	return status
}

func (a *DesktopApp) triggerStorageMigrateFromUI(rawTarget string) (DesktopStorageStatus, int, error) {
	a.mu.Lock()
	cfg := a.cfg
	curDir := ResolveDataDir(a.baseDir, cfg)
	a.mu.Unlock()
	inspect := ValidateTargetDataDir(curDir, rawTarget)
	if !inspect.Valid {
		return DesktopStorageStatus{}, 400, backend.DesktopError(400, inspect.Reason, "invalid_storage_target")
	}
	srcBytes, srcFiles, _ := ComputeDirSize(curDir)
	a.mu.Lock()
	if a.updating || a.migrating || a.starting || cfg != a.cfg {
		a.mu.Unlock()
		return DesktopStorageStatus{}, 409, backend.DesktopError(409, "桌面端正在迁移数据或执行更新，请稍后再试。", "conflict")
	}
	a.migrating = true
	a.migrationPhase = "stopping"
	a.migrationTarget = inspect.ResolvedDir
	a.migrationCopiedBytes = 0
	a.migrationTotalBytes = srcBytes
	a.migrationCopiedFiles = 0
	a.migrationTotalFiles = srcFiles
	a.lastMigrationErr = ""
	a.lastMigrationWarn = ""
	a.mu.Unlock()

	status := a.desktopStorageStatus()
	// Server.Close drains the accepting request before copying any data.
	go a.executeStorageMigration(cfg, curDir, inspect.ResolvedDir)
	return status, http.StatusAccepted, nil
}

func (a *DesktopApp) setMigrationPhase(phase string) {
	a.mu.Lock()
	a.migrationPhase = phase
	a.mu.Unlock()
}

func (a *DesktopApp) executeStorageMigration(prevCfg Config, oldDir, targetDir string) {
	setTrayStatus := func(title string) {
		if a.mStatus != nil {
			a.onUIThread(func() {
				a.mStatus.SetLabel(title)
				a.flushTrayMenusUI()
			})
		}
	}
	finishErr := func(errMsg string) {
		a.appendUpdateLog("storage migration %s -> %s failed: %s", oldDir, targetDir, errMsg)
		a.mu.Lock()
		a.migrating = false
		a.migrationPhase = ""
		a.migrationTarget = ""
		a.lastMigrationErr = errMsg
		a.mu.Unlock()
		a.refreshMenu()
	}

	setTrayStatus("状态：正在迁移数据目录…")
	a.setMigrationPhase("stopping")
	if err := a.server.Stop(); err != nil {
		finishErr(fmt.Sprintf("关闭数据库失败: %v", err))
		return
	}

	// Re-measure quiescent source directory after clean SQLite shutdown.
	srcBytes, srcFiles, _ := ComputeDirSize(oldDir)
	a.mu.Lock()
	a.migrationTotalBytes = srcBytes
	a.migrationTotalFiles = srcFiles
	a.migrationCopiedBytes = 0
	a.migrationCopiedFiles = 0
	a.mu.Unlock()

	a.setMigrationPhase("copying")
	stats, createdRoot, copyErr := CopyDataDir(oldDir, targetDir, func(copiedBytes int64, copiedFiles int) {
		a.mu.Lock()
		a.migrationCopiedBytes = copiedBytes
		a.migrationCopiedFiles = copiedFiles
		a.mu.Unlock()
	})
	if copyErr != nil {
		cleanupFailedTarget(targetDir, createdRoot)
		_, _ = a.server.Start(prevCfg)
		finishErr(copyErr.Error())
		return
	}

	a.setMigrationPhase("verifying")
	if verifyErr := VerifyCopiedDataDir(oldDir, targetDir, stats); verifyErr != nil {
		cleanupFailedTarget(targetDir, createdRoot)
		_, _ = a.server.Start(prevCfg)
		finishErr(verifyErr.Error())
		return
	}

	a.setMigrationPhase("restarting")
	nextCfg := prevCfg
	if samePath(targetDir, dataDirPath(a.baseDir)) {
		nextCfg.DataDir = ""
	} else {
		nextCfg.DataDir = targetDir
	}
	if saveErr := SaveConfig(a.baseDir, nextCfg); saveErr != nil {
		cleanupFailedTarget(targetDir, createdRoot)
		_, _ = a.server.Start(prevCfg)
		finishErr(fmt.Sprintf("写入桌面配置失败: %v", saveErr))
		return
	}

	if _, startErr := a.server.Start(nextCfg); startErr != nil {
		// Automatic rollback: restore old config, drop partial target, restart old server.
		_ = SaveConfig(a.baseDir, prevCfg)
		cleanupFailedTarget(targetDir, createdRoot)
		if _, rbErr := a.server.Start(prevCfg); rbErr != nil {
			finishErr(fmt.Sprintf("新目录启动失败 (%v)，回滚启动也失败 (%v)", startErr, rbErr))
			return
		}
		finishErr(fmt.Sprintf("新目录健康检查失败，已自动回滚到原目录: %v", startErr))
		return
	}

	// New data directory is live and healthy! Persist in memory before cleanup.
	a.mu.Lock()
	a.cfg = nextCfg
	a.mu.Unlock()

	a.setMigrationPhase("cleaning")
	warnMsg := ""
	if !samePath(oldDir, targetDir) {
		if cleanErr := CleanupOldDataDir(oldDir); cleanErr != nil {
			warnMsg = fmt.Sprintf("新目录已启用，但原目录清理未完全完成（可手动删除 %s）：%v", oldDir, cleanErr)
			a.appendUpdateLog("storage migration cleanup warning: %s", warnMsg)
		}
	}

	a.appendUpdateLog("migrated data directory from %s to %s (%d files, %d bytes)", oldDir, targetDir, stats.Files, stats.Bytes)
	a.mu.Lock()
	a.migrating = false
	a.migrationPhase = ""
	a.migrationTarget = ""
	a.lastMigrationErr = ""
	a.lastMigrationWarn = warnMsg
	a.lastMigratedFrom = oldDir
	a.mu.Unlock()
	a.refreshMenu()
}
