package main

import (
	"database/sql"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	_ "modernc.org/sqlite"

	"github.com/liu-zhengdong/heinote/backend/internal/site"
)

func runSubcommand(args []string) (bool, int) {
	if len(args) == 0 {
		return false, 0
	}
	switch args[0] {
	case "--healthcheck":
		return true, runHealthcheck()
	case "--version":
		fmt.Println(Version)
		return true, 0
	case "--backup":
		dest := ""
		if len(args) >= 2 {
			dest = args[1]
		}
		if err := runBackup(dest); err != nil {
			fmt.Fprintf(os.Stderr, "HeiNote backup error: %v\n", err)
			return true, 1
		}
		return true, 0
	case "--apply-update":
		preBackup := false
		for _, a := range args[1:] {
			if a == "--pre-backup" {
				preBackup = true
			}
		}
		if err := site.RunUpdateRunnerFromEnv(preBackup); err != nil {
			fmt.Fprintf(os.Stderr, "HeiNote update error: %v\n", err)
			return true, 1
		}
		return true, 0
	default:
		return false, 0
	}
}

func runHealthcheck() int {
	port := envOr("PORT", "3000")
	client := &http.Client{Timeout: 5 * time.Second}
	resp, err := client.Get("http://127.0.0.1:" + port + "/api/health")
	if err != nil {
		return 1
	}
	_ = resp.Body.Close()
	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		return 0
	}
	return 1
}

func runBackup(destArg string) error {
	source, err := filepath.EvalSymlinks(envOr("DATA_DIR", "data"))
	if err != nil {
		return fmt.Errorf("resolve DATA_DIR: %w", err)
	}
	source, err = filepath.Abs(source)
	if err != nil {
		return err
	}
	dbPath := filepath.Join(source, "notes.sqlite")
	if _, err := os.Stat(dbPath); err != nil {
		return fmt.Errorf("database does not exist: %s", dbPath)
	}
	attachments, err := filepath.EvalSymlinks(filepath.Join(source, "attachments"))
	if err != nil {
		return fmt.Errorf("resolve attachments directory: %w", err)
	}
	attInfo, err := os.Stat(attachments)
	if err != nil || !attInfo.IsDir() {
		return fmt.Errorf("attachments directory unavailable: %s", attachments)
	}

	dest, err := resolveBackupDest(destArg, attachments)
	if err != nil {
		return err
	}
	staging, err := os.MkdirTemp(filepath.Dir(dest), ".backup-*")
	if err != nil {
		return err
	}
	defer func() { _ = os.RemoveAll(staging) }()

	outDB := filepath.Join(staging, "notes.sqlite")
	if err := snapshotSQLiteDB(dbPath, outDB); err != nil {
		return err
	}
	outAtt := filepath.Join(staging, "attachments")
	if err := copyAttachmentsDir(attachments, outAtt); err != nil {
		return err
	}
	if err := verifyBackedUpBlobs(outDB, outAtt); err != nil {
		return err
	}
	if err := checkBackupDest(dest, attachments); err != nil {
		return err
	}
	if err := os.Rename(staging, dest); err != nil {
		return err
	}
	fmt.Printf("Backup: %s\n", dest)
	return nil
}

func checkBackupDest(dst, attachments string) error {
	if _, err := os.Stat(dst); err == nil {
		return fmt.Errorf("backup already exists: %s", dst)
	}
	if dst == attachments || strings.HasPrefix(dst, attachments+string(filepath.Separator)) {
		return fmt.Errorf("backup cannot be inside the attachment directory")
	}
	return nil
}

func resolveBackupDest(destArg, attachments string) (string, error) {
	requested := destArg
	if requested == "" {
		stamp := strings.NewReplacer(":", "-", ".", "-").Replace(time.Now().UTC().Format(time.RFC3339Nano))
		requested = filepath.Join("backups", "notes-"+stamp)
	}
	requested, err := filepath.Abs(requested)
	if err != nil {
		return "", err
	}
	if err := checkBackupDest(requested, attachments); err != nil {
		return "", err
	}
	if err := os.MkdirAll(filepath.Dir(requested), 0o700); err != nil {
		return "", err
	}
	parentReal, err := filepath.EvalSymlinks(filepath.Dir(requested))
	if err != nil {
		return "", err
	}
	dest := filepath.Join(parentReal, filepath.Base(requested))
	if err := checkBackupDest(dest, attachments); err != nil {
		return "", err
	}
	return dest, nil
}

func snapshotSQLiteDB(dbPath, outDB string) error {
	sqlDB, err := sql.Open("sqlite", dbPath+"?_pragma=busy_timeout(5000)")
	if err != nil {
		return err
	}
	defer sqlDB.Close()
	escaped := strings.ReplaceAll(outDB, "'", "''")
	if _, err := sqlDB.Exec("VACUUM INTO '" + escaped + "'"); err != nil {
		return fmt.Errorf("sqlite snapshot failed: %w", err)
	}
	return nil
}

func copyAttachmentsDir(srcDir, dstDir string) error {
	if err := os.MkdirAll(dstDir, 0o755); err != nil {
		return err
	}
	return filepath.WalkDir(srcDir, func(p string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		rel, err := filepath.Rel(srcDir, p)
		if err != nil || rel == "." {
			return err
		}
		if strings.HasSuffix(d.Name(), ".tmp") {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		dstPath := filepath.Join(dstDir, rel)
		if d.IsDir() {
			return os.MkdirAll(dstPath, 0o755)
		}
		in, err := os.Open(p)
		if err != nil {
			return err
		}
		defer in.Close()
		out, err := os.OpenFile(dstPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
		if err != nil {
			return err
		}
		_, copyErr := io.Copy(out, in)
		closeErr := out.Close()
		if copyErr != nil {
			return copyErr
		}
		return closeErr
	})
}

func verifyBackedUpBlobs(snapshotDB, outAtt string) error {
	sqlDB, err := sql.Open("sqlite", snapshotDB+"?mode=ro")
	if err != nil {
		return err
	}
	defer sqlDB.Close()
	var hasFiles int
	if err := sqlDB.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='files'`).Scan(&hasFiles); err != nil {
		return err
	}
	if hasFiles == 0 {
		return nil
	}
	rows, err := sqlDB.Query(`SELECT DISTINCT hash FROM files`)
	if err != nil {
		return fmt.Errorf("verify attachment index: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var h string
		if err := rows.Scan(&h); err != nil {
			return err
		}
		if len(h) < 2 {
			continue
		}
		blob := filepath.Join(outAtt, h[:2], h)
		if info, err := os.Stat(blob); err != nil || info.IsDir() {
			return fmt.Errorf("backup missing indexed attachment blob: %s", h)
		}
	}
	return rows.Err()
}
