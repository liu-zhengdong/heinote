package workspace

import (
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
)

func (s *Service) ensureDiskSpace(size int64) error {
	if free, ok := freeDiskBytes(s.Store.Files.UploadsDir); ok && free-(32<<20) < size {
		return httpx.Fail(507, "磁盘可用空间不足，无法完成上传。", "insufficient_storage")
	}
	return nil
}

// Stage outside SQLite. No transaction or session mutex is held while a client
// is streaming. Only a complete, fsynced file may be atomically published.
func stageUpload(dir string, write func(io.Writer) error) (string, error) {
	f, err := os.CreateTemp(dir, ".upload-*")
	if err != nil {
		return "", err
	}
	err = write(f)
	if err == nil {
		err = f.Sync()
	}
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		os.Remove(f.Name())
		return "", err
	}
	return f.Name(), nil
}

type preparedFile struct {
	temp, hash string
	size       int64
}

func stageBlob(dir string, copyBody func(io.Writer) (int64, error)) (preparedFile, error) {
	var b preparedFile
	digest := sha256.New()
	temp, err := stageUpload(dir, func(out io.Writer) error {
		n, err := copyBody(io.MultiWriter(out, digest))
		b.size = n
		return err
	})
	b.temp = temp
	b.hash = hex.EncodeToString(digest.Sum(nil))
	return b, err
}

func stageFile(dir string, src io.Reader, limit int64) (preparedFile, error) {
	return stageBlob(dir, func(out io.Writer) (int64, error) {
		n, err := io.Copy(out, io.LimitReader(src, limit+1))
		if n > limit {
			return 0, fileTooLarge(limit)
		}
		return n, err
	})
}

func syncBlobDir(dir string) error {
	if runtime.GOOS == "windows" {
		return nil
	}
	f, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer f.Close()
	return f.Sync()
}

func (s *Service) commitFile(r *http.Request, m uploadMeta, blob preparedFile) (row, error) {
	// Re-resolve after long requests, then check membership in the same
	// transaction that indexes the bytes and enforces the final quota.
	who, err := s.Actor(r)
	if err != nil {
		return nil, err
	}
	if who.User.ID != m.UserID {
		return nil, httpx.Fail(401, "账号已变化，请重新登录。", "unauthorized")
	}
	fs := s.Store.Files
	dest := fs.BlobPath(blob.hash)
	installed := false
	err = s.Store.Transaction(func(tx *sql.Tx) error {
		scope, err := s.Store.ScopeQ(tx, who, m.ExternalScope, true)
		if err != nil {
			return err
		}
		if scope != m.Scope {
			return httpx.Fail(403, "无权写入此空间。", "forbidden")
		}
		if err = fs.IndexFile(tx, scope, m.Path, m.Type, m.Size, blob.hash); err != nil {
			return err
		}
		if isAgentFile(r) && who.TokenID != "" && !strings.HasPrefix(who.TokenID, "ra_") {
			_, err = tx.Exec("INSERT INTO token_events(id,token_id,action,page_id,page_title,created_at) VALUES(?,?,'upload',?,?,?)", httpx.NewUUID(), who.TokenID, m.Path, m.Name, httpx.NowISO())
			if err != nil {
				return err
			}
		}
		// An identical retry also repairs a lost blob with a surviving index row.
		if _, err = os.Stat(dest); !errors.Is(err, os.ErrNotExist) {
			return err
		}
		dir := filepath.Dir(dest)
		if err = os.MkdirAll(dir, 0700); err != nil {
			return err
		}
		if err = os.Rename(blob.temp, dest); err != nil {
			return err
		}
		installed = true
		if err = syncBlobDir(dir); err != nil {
			return err
		}
		return syncBlobDir(fs.Directory)
	})
	if err != nil {
		if installed {
			// After rollback, another writer may already have committed this hash.
			_ = s.Store.WithLock(func() error {
				var found int
				if err := s.Store.DB.QueryRow("SELECT 1 FROM files WHERE hash=? LIMIT 1", blob.hash).Scan(&found); errors.Is(err, sql.ErrNoRows) {
					return os.Remove(dest)
				}
				return nil
			})
		}
		return nil, err
	}
	out := row{"owner": who.User.ID, "name": m.Name, "type": m.Type, "path": m.Path, "size": m.Size}
	if !strings.HasPrefix(m.Scope, "user:") {
		out["space"] = m.Scope
	}
	return out, nil
}
