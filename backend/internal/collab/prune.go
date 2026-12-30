package collab

import (
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
)

type PruneOptions struct {
	MaxOpsPerPage, HardMaxOpsPerPage int64
	MinRetention                     time.Duration
	BatchSize                        int
}

// PruneCollaborationOps uses the normal one-hour / 500 / 5000 window when
// opts is nil. An explicit zero soft limit or retention is useful for cleanup.
func (s *CollaborationStore) PruneCollaborationOps(opts *PruneOptions) (int64, error) {
	cfg := PruneOptions{MaxOpsPerPage: 500, HardMaxOpsPerPage: 5000, MinRetention: time.Hour}
	if opts != nil {
		cfg = *opts
	}
	cfg.MaxOpsPerPage = max(0, cfg.MaxOpsPerPage)
	if cfg.HardMaxOpsPerPage == 0 {
		cfg.HardMaxOpsPerPage = 5000
	}
	cfg.HardMaxOpsPerPage = max(cfg.MaxOpsPerPage, cfg.HardMaxOpsPerPage)
	if cfg.BatchSize <= 0 {
		cfg.BatchSize = 500
	}
	cutoff := httpx.FormatMillisISO(time.Now().Add(-max(0, cfg.MinRetention)).UnixMilli())
	rows, err := s.db.Query("SELECT scope,page_id FROM collaboration_pages WHERE seq-pruned_before>?", cfg.MaxOpsPerPage)
	if err != nil {
		return 0, err
	}
	var pages []documentKey
	for rows.Next() {
		var k documentKey
		if err = rows.Scan(&k.scope, &k.pageID); err != nil {
			rows.Close()
			return 0, err
		}
		pages = append(pages, k)
	}
	rows.Close()
	if err = rows.Err(); err != nil {
		return 0, err
	}
	var total int64
	for _, k := range pages {
		for {
			n, err := s.pruneChunk(k, cfg, cutoff)
			if err != nil {
				return total, err
			}
			total += n
			if n < int64(cfg.BatchSize) {
				break
			}
		}
	}
	return total, nil
}

// Re-read the cursor under the transaction. A concurrent reset must never
// carry a pruning watermark from an old epoch into the new one.
func (s *CollaborationStore) pruneChunk(k documentKey, cfg PruneOptions, cutoff string) (int64, error) {
	tx, err := s.db.Begin()
	if err != nil {
		return 0, err
	}
	defer tx.Rollback()
	meta, err := PageCursor(tx, k.scope, k.pageID)
	if err != nil || meta.Seq-meta.PrunedBefore <= cfg.MaxOpsPerPage {
		return 0, err
	}
	var floor int64
	err = tx.QueryRow(`SELECT COALESCE(MAX(seq),0) FROM (
   SELECT seq FROM collaboration_ops WHERE scope=? AND page_id=? AND seq<=?
   AND (seq<=? OR created_at<=?) ORDER BY seq LIMIT ?)`, k.scope, k.pageID,
		meta.Seq-cfg.MaxOpsPerPage, meta.Seq-cfg.HardMaxOpsPerPage, cutoff, cfg.BatchSize).Scan(&floor)
	if err != nil || floor <= meta.PrunedBefore {
		return 0, err
	}
	res, err := tx.Exec("DELETE FROM collaboration_ops WHERE scope=? AND page_id=? AND seq<=?", k.scope, k.pageID, floor)
	if err != nil {
		return 0, err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return 0, err
	}
	if _, err = tx.Exec("UPDATE collaboration_pages SET pruned_before=? WHERE scope=? AND page_id=?", floor, k.scope, k.pageID); err != nil {
		return 0, err
	}
	return n, tx.Commit()
}
