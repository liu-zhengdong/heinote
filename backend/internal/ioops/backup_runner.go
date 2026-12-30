package ioops

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
)

// The daily slot uses server-local wall time. Only an interrupted run may
// restart in the same slot; network and auth failures consume it.
func backupDue(now time.Time, c backupConfig, status backupStatus) bool {
	if !c.Enabled || status.Running {
		return false
	}
	year, month, day := now.Date()
	if now.Before(time.Date(year, month, day, c.Schedule.Hour, c.Schedule.Minute, 0, 0, now.Location())) {
		return false
	}
	if status.LastStartedAt == nil || status.LastResult == nil || *status.LastResult == "interrupted" {
		return true
	}
	last, err := time.Parse(time.RFC3339, *status.LastStartedAt)
	return err != nil || last.In(now.Location()).Format(time.DateOnly) != now.Format(time.DateOnly)
}

func (s *Service) BackupRunning() bool {
	_, status := s.backupState.read()
	return status.Running
}

func (s *Service) runBackups(ctx context.Context) {
	b := &s.backupState
	b.mu.Lock()
	b.stopping = false
	b.mu.Unlock()
	timer := time.NewTicker(time.Minute)
	defer timer.Stop()
	for {
		select {
		case <-ctx.Done():
			b.mu.Lock()
			b.stopping = true
			finished := b.finished
			if b.interrupt != nil {
				b.interrupt()
			}
			b.mu.Unlock()
			if finished != nil {
				<-finished
			}
			return
		case <-timer.C:
			_, _ = s.runBackup(ctx, true)
		}
	}
}

type backupResult struct {
	Kind        string `json:"kind"`
	ArchiveID   string `json:"archiveId,omitempty"`
	Message     string `json:"error,omitempty"`
	Resumed     bool   `json:"resumed"`
	RemoteCount *int   `json:"remoteCount"`
}

func (s *Service) runBackup(parent context.Context, scheduled bool) (result backupResult, err error) {
	b := &s.backupState
	b.mu.Lock()
	config := b.config
	if b.stopping || b.status.Running || scheduled && !backupDue(time.Now(), config, b.status) {
		b.mu.Unlock()
		return backupResult{Kind: "skipped", Message: "备份已在进行中。"}, nil
	}
	if config.WebDAV.URL == "" || config.WebDAV.User == "" || config.WebDAV.Password == "" {
		b.mu.Unlock()
		return result, fmt.Errorf("尚未配置 WebDAV 目标。")
	}
	if err := config.validate(); err != nil {
		b.mu.Unlock()
		return result, err
	}
	started := httpx.NowISO()
	next := b.status
	next.Running, next.RunningSince, next.LastStartedAt = true, &started, &started
	if err := writeBackupJSON(b.stateFile, next); err != nil {
		b.mu.Unlock()
		return result, err
	}
	ctx, cancel := context.WithCancel(parent)
	b.interrupt, b.finished, b.status = cancel, make(chan struct{}), next
	b.mu.Unlock()
	defer cancel()
	defer func() {
		b.mu.Lock()
		defer b.mu.Unlock()
		status := &b.status
		status.Running, status.RunningSince, status.LastFinishedAt = false, nil, new(httpx.NowISO())
		if err == nil {
			status.LastResult, status.LastError, status.LastArchiveID, status.Pending = new("ok"), nil, &result.ArchiveID, nil
			if result.RemoteCount != nil {
				status.RemoteCount = result.RemoteCount
			}
		} else if ctx.Err() != nil {
			status.LastResult, status.LastError = new("interrupted"), new("服务在上次备份完成前关闭，该次记录为中断。")
		} else {
			status.LastResult, status.LastError = new(backupFailureKind(err)), new(err.Error())
		}
		if writeErr := writeBackupJSON(b.stateFile, *status); err == nil {
			err = writeErr
		}
		close(b.finished)
		b.interrupt, b.finished = nil, nil
	}()
	return s.executeBackup(ctx, config, next.Pending)
}

func (s *Service) executeBackup(ctx context.Context, cfg backupConfig, pending *backupPending) (backupResult, error) {
	var result backupResult
	dav, err := s.newDAV(cfg.WebDAV)
	if err != nil {
		return result, err
	}
	if err := dav.ensure(ctx); err != nil {
		return result, err
	}
	b := &s.backupState
	if pending != nil && pending.URL == cfg.WebDAV.URL && pending.User == cfg.WebDAV.User && filepath.Base(pending.File) == pending.File {
		file := filepath.Join(b.dir, pending.File)
		if stat, err := os.Lstat(file); err == nil && stat.Mode().IsRegular() {
			return s.uploadBackup(ctx, cfg, dav, *pending, true)
		}
	}
	id := time.Now().UTC().Format("2006-01-02T15-04-05") + "-" + httpx.NewUUID()[:4]
	local := backupPending{ArchiveID: id, File: "archive-" + id + ".zip", URL: cfg.WebDAV.URL, User: cfg.WebDAV.User}
	target := filepath.Join(b.dir, local.File)
	if err := s.buildBackup(ctx, target); err != nil {
		return result, err
	}
	b.mu.Lock()
	b.status.Pending = &local
	err = writeBackupJSON(b.stateFile, b.status)
	b.mu.Unlock()
	if err != nil {
		return result, err
	}
	return s.uploadBackup(ctx, cfg, dav, local, false)
}
