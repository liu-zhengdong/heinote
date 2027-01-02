package main

import (
	"fmt"
	"net/http"
	"os"
	"sync"

	"github.com/liu-zhengdong/heinote/backend"
)

type desktopStorageState struct {
	mu               sync.Mutex
	phase            string
	target           string
	copiedBytes      int64
	totalBytes       int64
	copiedFiles      int
	totalFiles       int
	lastErr          string
	lastWarn         string
	lastMigratedFrom string
}

func (a *DesktopApp) currentDataDir() string {
	return ResolveDataDir(a.baseDir, a.configSnapshot())
}

func (a *DesktopApp) openCurrentDataDir() error {
	dir := a.currentDataDir()
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	return openPathInOS(dir)
}

func (a *DesktopApp) desktopStorageStatus() DesktopStorageStatus {
	cfg := a.configSnapshot()
	migrating := a.currentOp() == opMigrating
	a.storage.mu.Lock()
	phase := a.storage.phase
	targetDir := a.storage.target
	copiedBytes := a.storage.copiedBytes
	totalBytes := a.storage.totalBytes
	copiedFiles := a.storage.copiedFiles
	totalFiles := a.storage.totalFiles
	lastErr := a.storage.lastErr
	lastWarn := a.storage.lastWarn
	lastFrom := a.storage.lastMigratedFrom
	a.storage.mu.Unlock()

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
	cfg := a.configSnapshot()
	curDir := ResolveDataDir(a.baseDir, cfg)
	inspect := ValidateTargetDataDir(curDir, rawTarget)
	if !inspect.Valid {
		return DesktopStorageStatus{}, 400, backend.DesktopError(400, inspect.Reason, "invalid_storage_target")
	}
	srcBytes, srcFiles, _ := ComputeDirSize(curDir)
	if _, _, ok := a.tryBeginOp(opMigrating, &cfg); !ok {
		return DesktopStorageStatus{}, 409, backend.DesktopError(409, "桌面端正在迁移数据或执行更新，请稍后再试。", "conflict")
	}
	a.storage.mu.Lock()
	a.storage.phase = "stopping"
	a.storage.target = inspect.ResolvedDir
	a.storage.copiedBytes = 0
	a.storage.totalBytes = srcBytes
	a.storage.copiedFiles = 0
	a.storage.totalFiles = srcFiles
	a.storage.lastErr = ""
	a.storage.lastWarn = ""
	a.storage.mu.Unlock()

	status := a.desktopStorageStatus()
	// Server.Close drains the accepting request before copying any data.
	go a.executeStorageMigration(cfg, curDir, inspect.ResolvedDir)
	return status, http.StatusAccepted, nil
}

func (a *DesktopApp) setMigrationPhase(phase string) {
	a.storage.mu.Lock()
	a.storage.phase = phase
	a.storage.mu.Unlock()
}

func (a *DesktopApp) executeStorageMigration(prevCfg Config, oldDir, targetDir string) {
	srv := a.srv()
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
		a.storage.mu.Lock()
		a.storage.phase = ""
		a.storage.target = ""
		a.storage.lastErr = errMsg
		a.storage.mu.Unlock()
		a.endOp(opMigrating)
		a.refreshMenu()
	}

	setTrayStatus("状态：正在迁移数据目录…")
	a.setMigrationPhase("stopping")
	if err := srv.Stop(); err != nil {
		finishErr(fmt.Sprintf("关闭数据库失败: %v", err))
		return
	}

	// Re-measure quiescent source directory after clean SQLite shutdown.
	srcBytes, srcFiles, _ := ComputeDirSize(oldDir)
	a.storage.mu.Lock()
	a.storage.totalBytes = srcBytes
	a.storage.totalFiles = srcFiles
	a.storage.copiedBytes = 0
	a.storage.copiedFiles = 0
	a.storage.mu.Unlock()

	a.setMigrationPhase("copying")
	stats, createdRoot, copyErr := CopyDataDir(oldDir, targetDir, func(copiedBytes int64, copiedFiles int) {
		a.storage.mu.Lock()
		a.storage.copiedBytes = copiedBytes
		a.storage.copiedFiles = copiedFiles
		a.storage.mu.Unlock()
	})
	if copyErr != nil {
		cleanupFailedTarget(targetDir, createdRoot)
		_, _ = srv.Start(prevCfg)
		finishErr(copyErr.Error())
		return
	}

	a.setMigrationPhase("verifying")
	if verifyErr := VerifyCopiedDataDir(oldDir, targetDir, stats); verifyErr != nil {
		cleanupFailedTarget(targetDir, createdRoot)
		_, _ = srv.Start(prevCfg)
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
		_, _ = srv.Start(prevCfg)
		finishErr(fmt.Sprintf("写入桌面配置失败: %v", saveErr))
		return
	}

	if _, startErr := srv.Start(nextCfg); startErr != nil {
		// Automatic rollback: restore old config, drop partial target, restart old server.
		_ = SaveConfig(a.baseDir, prevCfg)
		cleanupFailedTarget(targetDir, createdRoot)
		if _, rbErr := srv.Start(prevCfg); rbErr != nil {
			finishErr(fmt.Sprintf("新目录启动失败 (%v)，回滚启动也失败 (%v)", startErr, rbErr))
			return
		}
		finishErr(fmt.Sprintf("新目录健康检查失败，已自动回滚到原目录: %v", startErr))
		return
	}

	// New data directory is live and healthy! Persist in memory before cleanup.
	a.setConfig(nextCfg)

	a.setMigrationPhase("cleaning")
	warnMsg := ""
	if !samePath(oldDir, targetDir) {
		if cleanErr := CleanupOldDataDir(oldDir); cleanErr != nil {
			warnMsg = fmt.Sprintf("新目录已启用，但原目录清理未完全完成（可手动删除 %s）：%v", oldDir, cleanErr)
			a.appendUpdateLog("storage migration cleanup warning: %s", warnMsg)
		}
	}

	a.appendUpdateLog("migrated data directory from %s to %s (%d files, %d bytes)", oldDir, targetDir, stats.Files, stats.Bytes)
	a.storage.mu.Lock()
	a.storage.phase = ""
	a.storage.target = ""
	a.storage.lastErr = ""
	a.storage.lastWarn = warnMsg
	a.storage.lastMigratedFrom = oldDir
	a.storage.mu.Unlock()
	a.endOp(opMigrating)
	a.refreshMenu()
}
