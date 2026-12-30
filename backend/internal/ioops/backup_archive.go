package ioops

import (
	"archive/zip"
	"context"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"strings"
)

func backupDatabase(path string) (*sql.DB, error) {
	path = filepath.ToSlash(path)
	if !strings.HasPrefix(path, "/") {
		path = "/" + path
	}
	u := url.URL{Scheme: "file", Path: path, RawQuery: "mode=ro&_pragma=busy_timeout(5000)"}
	return sql.Open("sqlite", u.String())
}

// Use a separate WAL reader. A large VACUUM INTO should not monopolize
// Store.DB's single connection while writers continue to serve requests.
func (s *Service) buildBackup(ctx context.Context, target string) error {
	dir := s.backupState.dir
	source := filepath.Join(s.Store.DataDir, "notes.sqlite")
	live, err := backupDatabase(source)
	if err != nil {
		return err
	}
	defer live.Close()
	if free, ok := freeDiskBytes(dir); ok {
		var attachments, dbBytes int64
		if err := live.QueryRowContext(ctx, `SELECT COALESCE(sum(size),0) FROM (SELECT DISTINCT hash,size FROM files)`).Scan(&attachments); err != nil {
			return err
		}
		for _, suffix := range []string{"", "-wal", "-shm"} {
			if stat, err := os.Stat(source + suffix); err == nil {
				dbBytes += stat.Size()
			}
		}
		needed := 2*dbBytes + attachments + 64<<20
		if free < needed {
			return fmt.Errorf("磁盘空间不足：预计需要 %d GB，可用 %d GB。", (needed+999999999)/1e9, free/1e9)
		}
	}
	staging, err := os.MkdirTemp(dir, ".notes-backup-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(staging)
	snapshot := filepath.Join(staging, "notes.sqlite")
	if _, err = live.ExecContext(ctx, "VACUUM INTO ?", snapshot); err != nil {
		return err
	}
	return writeAtomicFile(target, func(f *os.File) error {
		zw := zip.NewWriter(f)
		if err := addBackupEntry(ctx, zw, snapshot, "notes.sqlite"); err != nil {
			return err
		}
		if err := s.backupAttachments(ctx, zw, snapshot); err != nil {
			return err
		}
		return zw.Close()
	})
}

// Backup restore tools expect STORE entries. Stream with a bounded buffer
// instead of reading either the database or an entire attachment into RAM.
func addBackupEntry(ctx context.Context, zw *zip.Writer, path, name string) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	writer, err := zw.CreateHeader(&zip.FileHeader{Name: name, Method: zip.Store})
	if err != nil {
		return err
	}
	_, err = io.Copy(writer, backupReader{ctx, f})
	return err
}

type backupReader struct {
	ctx context.Context
	io.Reader
}

func (r backupReader) Read(p []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.Reader.Read(p)
}

func (s *Service) backupAttachments(ctx context.Context, zw *zip.Writer, snapshot string) error {
	db, err := backupDatabase(snapshot)
	if err != nil {
		return err
	}
	defer db.Close()
	rows, err := db.QueryContext(ctx, "SELECT DISTINCT hash,size FROM files ORDER BY hash")
	if err != nil {
		return err
	}
	defer rows.Close()
	var missing []row
	for rows.Next() {
		var hash string
		var size int64
		if err := rows.Scan(&hash, &size); err != nil {
			return err
		}
		if len(hash) == 64 {
			if _, err := hex.DecodeString(hash); err == nil {
				path := s.Store.Files.BlobPath(hash)
				if info, err := os.Lstat(path); err == nil && info.Mode().IsRegular() && info.Size() == size {
					if err := addBackupEntry(ctx, zw, path, "attachments/"+hash[:2]+"/"+hash); err != nil {
						return err
					}
					continue
				}
			}
		}
		missing = append(missing, row{"hash": hash, "size": size})
	}
	if err := rows.Err(); err != nil {
		return err
	}
	if len(missing) > 0 {
		writer, err := zw.CreateHeader(&zip.FileHeader{Name: "missing.json", Method: zip.Store})
		if err != nil {
			return err
		}
		return json.NewEncoder(writer).Encode(row{"missing": missing})
	}
	return nil
}
