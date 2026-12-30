package store

import (
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
)

const (
	DefaultMaxAttachmentBytes   int64 = 500 * 1024 * 1024
	DefaultUploadChunkThreshold int64 = 8 * 1024 * 1024
	DefaultUploadPartSize       int64 = 8 * 1024 * 1024
	MinUploadPartSize           int64 = 64 * 1024
	MaxUploadPartSize           int64 = 16 * 1024 * 1024
)

func envInt64(name string, fallback int64) int64 {
	raw := strings.TrimSpace(os.Getenv(name))
	if raw == "" {
		return fallback
	}
	n, err := strconv.ParseInt(raw, 10, 64)
	if err != nil {
		return fallback
	}
	return n
}

func CurrentFileUploadLimits() FileUploadLimits {
	maxBytes := envInt64("MAX_ATTACHMENT_BYTES", DefaultMaxAttachmentBytes)
	if maxBytes < 1024 {
		maxBytes = DefaultMaxAttachmentBytes
	}
	threshold := envInt64("UPLOAD_CHUNK_THRESHOLD_BYTES", DefaultUploadChunkThreshold)
	if threshold < MinUploadPartSize {
		threshold = DefaultUploadChunkThreshold
	}
	partSize := envInt64("UPLOAD_PART_SIZE_BYTES", DefaultUploadPartSize)
	if partSize < MinUploadPartSize || partSize > MaxUploadPartSize {
		partSize = DefaultUploadPartSize
	}
	return FileUploadLimits{
		MaxFileBytes:        maxBytes,
		ChunkThresholdBytes: threshold,
		PartSizeBytes:       partSize,
	}
}

// FileStore owns attachment metadata in SQLite and immutable content-addressed blobs under DATA_DIR/attachments/.
type FileStore struct {
	db         *sql.DB
	Directory  string
	UploadsDir string
}

func NewFileStore(db *sql.DB, dataDir string) (*FileStore, error) {
	dir := filepath.Join(dataDir, "attachments")
	uploads := filepath.Join(dir, ".uploads")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	if err := os.MkdirAll(uploads, 0o700); err != nil {
		return nil, err
	}
	fs := &FileStore{db: db, Directory: dir, UploadsDir: uploads}
	if err := fs.reconcileOrphans(); err != nil {
		return nil, err
	}
	return fs, nil
}

func (f *FileStore) BlobPath(hash string) string {
	return filepath.Join(f.Directory, hash[:2], hash)
}

func (f *FileStore) reconcileOrphans() error {
	entries, err := os.ReadDir(f.Directory)
	if err != nil {
		return err
	}
	var indexed map[string]struct{}
	for _, shard := range entries {
		if !shard.IsDir() || len(shard.Name()) != 2 {
			continue
		}
		folder := filepath.Join(f.Directory, shard.Name())
		files, err := os.ReadDir(folder)
		if err != nil {
			continue
		}
		for _, item := range files {
			if strings.HasPrefix(item.Name(), ".") {
				_ = os.Remove(filepath.Join(folder, item.Name()))
				continue
			}
			if indexed == nil {
				set, err := f.loadIndexedHashes()
				if err != nil {
					return err
				}
				indexed = set
			}
			if _, ok := indexed[item.Name()]; !ok {
				_ = os.Remove(filepath.Join(folder, item.Name()))
			}
		}
	}
	return nil
}

func (f *FileStore) loadIndexedHashes() (map[string]struct{}, error) {
	rows, err := f.db.Query("SELECT DISTINCT hash FROM files")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	indexed := make(map[string]struct{})
	for rows.Next() {
		var h string
		if err := rows.Scan(&h); err != nil {
			return nil, err
		}
		indexed[h] = struct{}{}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return indexed, nil
}

// WriteBlob streams src to a temporary file under attachments/<shard>/, hashes it,
// enforces maxBytes, fsyncs, and renames atomically into its content-addressed path.
func (f *FileStore) WriteBlob(src io.Reader, maxBytes int64) (hash string, size int64, err error) {
	tmp, err := os.CreateTemp(f.UploadsDir, ".blob-*")
	if err != nil {
		return "", 0, err
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = tmp.Close()
			_ = os.Remove(tmpPath)
		}
	}()

	h := sha256.New()
	limited := io.LimitReader(src, maxBytes+1)
	n, err := io.Copy(io.MultiWriter(tmp, h), limited)
	if err != nil {
		return "", 0, err
	}
	if n > maxBytes {
		return "", 0, httpx.Fail(413, "附件超过大小限制。", "too_large")
	}
	if err := tmp.Sync(); err != nil {
		return "", 0, err
	}
	if err := tmp.Close(); err != nil {
		return "", 0, err
	}
	digest := hex.EncodeToString(h.Sum(nil))
	shardDir := filepath.Join(f.Directory, digest[:2])
	if err := os.MkdirAll(shardDir, 0o700); err != nil {
		return "", 0, err
	}
	target := filepath.Join(shardDir, digest)
	if _, statErr := os.Stat(target); statErr == nil {
		_ = os.Remove(tmpPath)
		cleanup = false
		return digest, n, nil
	}
	if err := os.Rename(tmpPath, target); err != nil {
		return "", 0, err
	}
	cleanup = false
	return digest, n, nil
}

func (f *FileStore) Stat(scope, path string) (*FileMeta, error) {
	var m FileMeta
	var created sql.NullString
	err := f.db.QueryRow(
		"SELECT scope, path, type, size, hash, created_at FROM files WHERE scope=? AND path=?",
		scope, path,
	).Scan(&m.Scope, &m.Path, &m.Type, &m.Size, &m.Hash, &created)
	if err == sql.ErrNoRows {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	m.CreatedAt = created.String
	m.Location = f.BlobPath(m.Hash)
	return &m, nil
}

func (f *FileStore) List(scope string) ([]FileMeta, error) {
	rows, err := f.db.Query("SELECT scope, path, type, size, hash, created_at FROM files WHERE scope=? ORDER BY path", scope)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]FileMeta, 0)
	for rows.Next() {
		var m FileMeta
		var created sql.NullString
		if err := rows.Scan(&m.Scope, &m.Path, &m.Type, &m.Size, &m.Hash, &created); err != nil {
			return nil, err
		}
		m.CreatedAt = created.String
		m.Location = f.BlobPath(m.Hash)
		out = append(out, m)
	}
	return out, rows.Err()
}

func (f *FileStore) IndexFile(q querier, scope, path, contentType string, size int64, hash string) error {
	var existingHash string
	err := q.QueryRow("SELECT hash FROM files WHERE scope=? AND path=?", scope, path).Scan(&existingHash)
	if err == nil {
		if existingHash != hash {
			return httpx.Fail(409, "此路径已存在不同内容的文件。", "conflict")
		}
		return nil
	}
	if err != sql.ErrNoRows {
		return err
	}
	_, err = q.Exec(
		"INSERT INTO files(scope,path,type,size,hash,created_at) VALUES(?,?,?,?,?,?)",
		scope, path, contentType, size, hash, httpx.NowISO(),
	)
	return err
}
