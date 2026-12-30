package ioops

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
)

type backupPart struct {
	Name string `json:"name"`
	Size int64  `json:"size"`
}

func (s *Service) uploadBackup(ctx context.Context, cfg backupConfig, dav *webDAV, local backupPending, resumed bool) (backupResult, error) {
	var result backupResult
	path := filepath.Join(s.backupState.dir, local.File)
	file, err := os.Open(path)
	if err != nil {
		return result, err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return result, err
	}
	remote, err := dav.list(ctx)
	if err != nil {
		return result, err
	}
	prefix := "heinote-backup-" + local.ArchiveID
	var parts []backupPart
	skip := resumed
	for offset := int64(0); offset < info.Size(); offset += cfg.ChunkBytes {
		part := backupPart{Name: fmt.Sprintf("%s.part-%d", prefix, len(parts)+1), Size: min(cfg.ChunkBytes, info.Size()-offset)}
		parts = append(parts, part)
		// If the chunk size changed, no later offset may be assumed equal.
		if skip && remote[part.Name].size == part.Size {
			continue
		}
		skip = false
		if err := s.putBackupPart(ctx, dav, file, offset, part); err != nil {
			return result, err
		}
	}
	sum := sha256.New()
	if _, err := io.Copy(sum, backupReader{ctx, file}); err != nil {
		return result, err
	}
	if err := file.Close(); err != nil {
		return result, err
	}
	manifest, err := json.Marshal(row{
		"version": 1, "app": "heinote", "archiveId": local.ArchiveID, "createdAt": httpx.NowISO(),
		"bytes": info.Size(), "sha256": hex.EncodeToString(sum.Sum(nil)), "chunkBytes": cfg.ChunkBytes, "parts": parts,
	})
	if err != nil {
		return result, err
	}
	// The manifest is the only commit marker. Until its PUT succeeds the
	// pending archive and remote parts remain available for a later resume.
	if err := dav.put(ctx, prefix+".manifest.json", "application/json", bytes.NewReader(manifest), int64(len(manifest))); err != nil {
		return result, err
	}
	count := retainBackups(ctx, dav, cfg.Retention, local.ArchiveID)
	_ = os.Remove(path)
	return backupResult{Kind: "ok", ArchiveID: local.ArchiveID, Resumed: resumed, RemoteCount: count}, nil
}

func (s *Service) putBackupPart(ctx context.Context, dav *webDAV, file *os.File, offset int64, part backupPart) error {
	for attempt := 0; ; attempt++ {
		section := io.NewSectionReader(file, offset, part.Size)
		err := dav.put(ctx, part.Name, "application/octet-stream", section, part.Size)
		if err == nil || backupFailureKind(err) == "auth" || attempt >= len(s.BackupRetryDelays) {
			return err
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(s.BackupRetryDelays[attempt]):
		}
	}
}

var backupObject = regexp.MustCompile(`^heinote-backup-(.+)\.(manifest\.json|part-[0-9]+)$`)

// Cleanup is best-effort. Never discard the archive just committed (even
// when two backups have the same timestamp), nor an unfinished recent group.
func retainBackups(ctx context.Context, dav *webDAV, keep int, current string) *int {
	entries, err := dav.list(ctx)
	if err != nil {
		return nil
	}
	type group struct {
		names    []string
		complete bool
		modified time.Time
	}
	groups := map[string]*group{}
	var complete []string
	for name, entry := range entries {
		match := backupObject.FindStringSubmatch(name)
		if match == nil {
			continue
		}
		id := match[1]
		g := groups[id]
		if g == nil {
			g = &group{}
			groups[id] = g
		}
		g.names = append(g.names, name)
		if match[2] == "manifest.json" {
			g.complete = true
			if id != current {
				complete = append(complete, id)
			}
		}
		if entry.modified.After(g.modified) {
			g.modified = entry.modified
		}
	}
	slices.Sort(complete)
	remove := complete[:max(0, len(complete)-keep+1)]
	threshold := time.Now().Add(-24 * time.Hour)
	for id, g := range groups {
		if id != current && !g.complete && !g.modified.IsZero() && g.modified.Before(threshold) {
			remove = append(remove, id)
		}
	}
	count := len(groups)
	for _, id := range remove {
		names := groups[id].names
		slices.Sort(names) // remove manifest before parts
		deleted := true
		for _, name := range names {
			if err := dav.remove(ctx, name); err != nil {
				deleted = false
				break
			}
		}
		if deleted {
			count--
		}
	}
	return &count
}
