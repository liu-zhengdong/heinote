package workspace

import (
	"database/sql"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
)

type MaintenanceSummary struct {
	RemovedRows, RemovedBlobs, PrunedRequests, CompactedTombstones, PrunedCollaborationOps int64
}

func (s *Service) RunMaintenance() (summary MaintenanceSummary, err error) {
	if err = s.cleanupUploads(); err != nil {
		return
	}
	now := time.Now()
	if err = s.pruneMetadata(now); err != nil {
		return
	}
	if err = s.cleanCaches(now); err != nil {
		return
	}
	summary.RemovedRows, summary.RemovedBlobs, err = s.sweepFiles(now.Add(-10 * time.Minute))
	if err != nil {
		return
	}
	res, err := s.Store.DB.Exec(`DELETE FROM requests WHERE rowid IN (
  SELECT rowid FROM requests WHERE created_at<=? LIMIT 500)`, httpx.FormatMillisISO(now.Add(-7*24*time.Hour).UnixMilli()))
	if err != nil {
		return
	}
	if summary.PrunedRequests, err = res.RowsAffected(); err != nil {
		return
	}
	if summary.CompactedTombstones, err = s.compactTombstones(2000); err != nil {
		return
	}
	summary.PrunedCollaborationOps, err = s.Store.Collab.PruneCollaborationOps(nil)
	return
}

func (s *Service) pruneMetadata(now time.Time) error {
	cutoff := func(days int) string { return httpx.FormatMillisISO(now.AddDate(0, 0, -days).UnixMilli()) }
	hourAgo := now.Add(-time.Hour).UnixMilli()
	for _, stmt := range []struct {
		sql  string
		args []any
	}{
		{"DELETE FROM oauth_auth_requests WHERE expires<=?", []any{hourAgo}},
		{"DELETE FROM oauth_codes WHERE expires<=?", []any{hourAgo}},
		{"DELETE FROM share_join_requests WHERE (status!='pending' AND resolved_at<?) OR (status='pending' AND expires<=?)", []any{cutoff(30), now.Add(-7 * 24 * time.Hour).UnixMilli()}},
		{"DELETE FROM webhook_deliveries WHERE status IN ('delivered','failed','cancelled') AND created_at<?", []any{cutoff(7)}},
		{`DELETE FROM webhook_deliveries WHERE rowid IN (SELECT rid FROM
    (SELECT rowid rid,row_number() OVER (PARTITION BY token_id ORDER BY created_at DESC,rowid DESC) n FROM webhook_deliveries) WHERE n>50)`, nil},
		{"DELETE FROM agent_events WHERE created_at<?", []any{cutoff(7)}},
		{"DELETE FROM agent_events WHERE seq IN (SELECT seq FROM agent_events ORDER BY seq DESC LIMIT -1 OFFSET 5000)", nil},
		{"DELETE FROM login_events WHERE created_at<?", []any{cutoff(90)}},
		{"DELETE FROM user_daily_activity WHERE day<?", []any{cutoff(180)[:10]}},
		{"DELETE FROM admin_audit_logs WHERE rowid IN (SELECT rowid FROM admin_audit_logs ORDER BY created_at DESC,rowid DESC LIMIT -1 OFFSET 2000)", nil},
	} {
		if _, err := s.Store.DB.Exec(stmt.sql, stmt.args...); err != nil {
			return err
		}
	}
	return nil
}

func (s *Service) cleanCaches(now time.Time) error {
	// Active workers own their in-memory state; the scheduled pass pauses
	// while imports run. Only expire unfinished sessions recorded on disk.
	rows, err := s.Store.DB.Query(`UPDATE import_jobs SET status='failed',error='上传会话已过期。',updated_at=?
 WHERE status='uploading' AND created<=? RETURNING id`, now.UnixMilli(), now.Add(-24*time.Hour).UnixMilli())
	if err != nil {
		return err
	}
	var ids []string
	for rows.Next() {
		var id string
		if err = rows.Scan(&id); err != nil {
			rows.Close()
			return err
		}
		if filepath.IsLocal(id) && filepath.Base(id) == id && id != "." {
			ids = append(ids, id)
		}
	}
	rows.Close()
	if err = rows.Err(); err != nil {
		return err
	}
	for _, id := range ids {
		if err = os.RemoveAll(filepath.Join(s.Store.DataDir, "imports", id)); err != nil {
			return err
		}
	}
	version := strings.TrimSpace(s.AppVersion)
	if version == "" {
		return nil
	}
	keep := "v" + strings.TrimPrefix(strings.TrimPrefix(version, "v"), "V")
	dir := filepath.Join(s.Store.DataDir, "cli-cache")
	entries, err := os.ReadDir(dir)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	for _, entry := range entries {
		if entry.IsDir() && entry.Name() != keep {
			if err = os.RemoveAll(filepath.Join(dir, entry.Name())); err != nil {
				return err
			}
		}
	}
	return nil
}

// Advance the pull watermark in the same transaction that drops deletions.
// A client behind this watermark must fetch a fresh snapshot.
func (s *Service) compactTombstones(keep int) (int64, error) {
	var total int64
	for {
		var n int64
		err := s.housekeeping(func(tx *sql.Tx) error {
			var scope, collection string
			var excess int
			err := tx.QueryRow(`SELECT scope,collection,count(*)-?1 FROM record_changes WHERE deleted=1
    GROUP BY scope,collection HAVING count(*)>?1 LIMIT 1`, keep).Scan(&scope, &collection, &excess)
			if err == sql.ErrNoRows {
				return nil
			}
			if err != nil {
				return err
			}
			var floor int64
			if err = tx.QueryRow(`SELECT seq FROM record_changes WHERE scope=? AND collection=? AND deleted=1
    ORDER BY seq LIMIT 1 OFFSET ?`, scope, collection, min(excess, 500)-1).Scan(&floor); err != nil {
				return err
			}
			res, err := tx.Exec("DELETE FROM record_changes WHERE scope=? AND collection=? AND deleted=1 AND seq<=?", scope, collection, floor)
			if err != nil {
				return err
			}
			if n, err = res.RowsAffected(); err != nil {
				return err
			}
			_, err = tx.Exec("UPDATE record_seq SET pruned_before=max(pruned_before,?) WHERE scope=? AND collection=?", floor, scope, collection)
			return err
		})
		if err != nil || n == 0 {
			return total, err
		}
		total += n
	}
}

// Capture cross-scope paths and previews, including paths split across
// history chunks. json_tree decodes escaped JSON strings. Invalid history
// aborts collection instead of treating an unreadable snapshot as empty.
const sweepSQL = `WITH bodies(body) AS (
 SELECT value FROM records WHERE collection IN ('pages','blocks')
 UNION ALL SELECT attachments_json FROM page_messages WHERE attachments_json!='[]'
 UNION ALL SELECT group_concat(json_extract(value,'$.payload'),'' ORDER BY json_extract(value,'$.part'))
  FROM records WHERE collection='versions' AND json_type(value,'$.payload')='text'
  GROUP BY scope,json_extract(value,'$.page'),json_extract(value,'$.version'),json_extract(value,'$.generation')
), refs(path) AS (
 SELECT atom FROM bodies,json_tree(bodies.body) j WHERE j.key IN ('path','preview') AND j.type='text'
)
DELETE FROM files WHERE (created_at IS NULL OR created_at<=?) AND CASE WHEN scope GLOB 'avatar:*'
 THEN NOT EXISTS(SELECT 1 FROM avatars a WHERE a.user_id=substr(files.scope,8) AND a.path=files.path)
 ELSE path NOT IN (SELECT path FROM refs) END RETURNING hash`

func (s *Service) sweepFiles(before time.Time) (removed, blobs int64, err error) {
	cutoff := httpx.FormatMillisISO(before.UnixMilli())
	// Hold the same store lock as blob installation up to the final unlink.
	// Rollback leaves both the index and the bytes intact.
	err = s.Store.WithLock(func() error {
		db := s.Store.DB
		var candidate bool
		if err := db.QueryRow("SELECT EXISTS(SELECT 1 FROM files WHERE created_at IS NULL OR created_at<=?)", cutoff).Scan(&candidate); err != nil || !candidate {
			return err
		}
		hashes := map[string]bool{}
		rows, err := db.Query(sweepSQL, cutoff)
		if err != nil {
			return err
		}
		for rows.Next() {
			var hash string
			if err = rows.Scan(&hash); err != nil {
				rows.Close()
				return err
			}
			hashes[hash] = true
			removed++
		}
		if err = rows.Close(); err != nil {
			return err
		}
		if err = rows.Err(); err != nil || removed == 0 {
			return err
		}
		rows, err = db.Query("SELECT DISTINCT hash FROM files")
		if err != nil {
			return err
		}
		for rows.Next() {
			var hash string
			if err = rows.Scan(&hash); err != nil {
				rows.Close()
				return err
			}
			delete(hashes, hash)
		}
		rows.Close()
		if err = rows.Err(); err != nil {
			return err
		}
		for hash := range hashes {
			if len(hash) != 64 {
				continue
			}
			if _, err = hex.DecodeString(hash); err != nil {
				continue
			}
			if err = os.Remove(s.Store.Files.BlobPath(hash)); err == nil {
				blobs++
			} else if !errors.Is(err, os.ErrNotExist) {
				return err
			}
		}
		return nil
	})
	return
}
