package main

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

const (
	storageSafetyMinBytes int64 = 16 * 1024 * 1024  // 16 MiB
	storageSafetyMaxBytes int64 = 256 * 1024 * 1024 // 256 MiB
)

// getVolumeFreeBytes is a package var so unit tests can inject custom disk space values.
var getVolumeFreeBytes = volumeFreeBytes

// DesktopStorageStatus describes the current desktop data directory and any
// active or completed migration state.
type DesktopStorageStatus struct {
	Managed          bool   `json:"managed"`
	Supported        bool   `json:"supported"`
	CurrentDir       string `json:"currentDir"`
	DefaultDir       string `json:"defaultDir"`
	IsCustom         bool   `json:"isCustom"`
	DataBytes        int64  `json:"dataBytes"`
	FreeBytes        int64  `json:"freeBytes"`
	State            string `json:"state"` // idle | migrating | error
	Phase            string `json:"phase,omitempty"`
	TargetDir        string `json:"targetDir,omitempty"`
	CopiedBytes      int64  `json:"copiedBytes,omitempty"`
	TotalBytes       int64  `json:"totalBytes,omitempty"`
	CopiedFiles      int    `json:"copiedFiles,omitempty"`
	TotalFiles       int    `json:"totalFiles,omitempty"`
	Error            string `json:"error,omitempty"`
	Warning          string `json:"warning,omitempty"`
	LastMigratedFrom string `json:"lastMigratedFrom,omitempty"`
}

// DesktopStorageInspectResult is returned by preflight validation before a
// user confirms migrating the data directory.
type DesktopStorageInspectResult struct {
	Valid         bool   `json:"valid"`
	ResolvedDir   string `json:"resolvedDir"`
	SuggestedDir  string `json:"suggestedDir,omitempty"`
	NonEmpty      bool   `json:"nonEmpty,omitempty"`
	Reason        string `json:"reason,omitempty"`
	FreeBytes     int64  `json:"freeBytes"`
	SourceBytes   int64  `json:"sourceBytes"`
	RequiredBytes int64  `json:"requiredBytes"`
}

// DesktopStoragePickResult is returned after invoking the OS folder picker.
type DesktopStoragePickResult struct {
	Cancelled    bool   `json:"cancelled"`
	Path         string `json:"path,omitempty"`
	SuggestedDir string `json:"suggestedDir,omitempty"`
	NonEmpty     bool   `json:"nonEmpty,omitempty"`
	Error        string `json:"error,omitempty"`
}

type copyStats struct {
	Files       int
	Bytes       int64
	HasSQLite   bool
	SQLiteBytes int64
}

func normalizeComparePath(p string) string {
	clean := filepath.Clean(p)
	if runtime.GOOS == "windows" {
		return strings.ToLower(clean)
	}
	return clean
}

// canonicalizePath resolves symlinks along the longest existing ancestor and
// re-attaches any non-existent trailing segments so path comparisons work
// reliably even before target directories exist (e.g. /var -> /private/var on macOS).
func canonicalizePath(p string) string {
	clean := filepath.Clean(p)
	if abs, err := filepath.Abs(clean); err == nil {
		clean = abs
	}
	var tail []string
	cur := clean
	for {
		if resolved, err := filepath.EvalSymlinks(cur); err == nil {
			out := resolved
			for i := len(tail) - 1; i >= 0; i-- {
				out = filepath.Join(out, tail[i])
			}
			return filepath.Clean(out)
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			return clean
		}
		tail = append(tail, filepath.Base(cur))
		cur = parent
	}
}

func samePath(a, b string) bool {
	if strings.TrimSpace(a) == "" || strings.TrimSpace(b) == "" {
		return false
	}
	return normalizeComparePath(canonicalizePath(a)) == normalizeComparePath(canonicalizePath(b))
}

func isSubPath(parent, child string) bool {
	if strings.TrimSpace(parent) == "" || strings.TrimSpace(child) == "" {
		return false
	}
	p := normalizeComparePath(canonicalizePath(parent))
	c := normalizeComparePath(canonicalizePath(child))
	if p == c {
		return false
	}
	rel, err := filepath.Rel(p, c)
	if err != nil {
		return false
	}
	if rel == "." || rel == ".." {
		return false
	}
	return !strings.HasPrefix(rel, ".."+string(os.PathSeparator))
}

func isFilesystemRoot(p string) bool {
	clean := filepath.Clean(p)
	return filepath.Dir(clean) == clean
}

func nearestExistingAncestor(p string) string {
	cur := filepath.Clean(p)
	for {
		if info, err := os.Stat(cur); err == nil {
			if info.IsDir() {
				return cur
			}
			return ""
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			return ""
		}
		cur = parent
	}
}

func isDirNonEmpty(dir string) (bool, error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return false, nil
		}
		return false, err
	}
	return len(entries) > 0, nil
}

func suggestSubdir(parentDir string) string {
	base := filepath.Join(parentDir, "HeiNoteData")
	if _, err := os.Stat(base); errors.Is(err, os.ErrNotExist) {
		return base
	}
	if nonEmpty, err := isDirNonEmpty(base); err == nil && !nonEmpty {
		return base
	}
	for i := 2; i <= 99; i++ {
		candidate := filepath.Join(parentDir, fmt.Sprintf("HeiNoteData-%d", i))
		if _, err := os.Stat(candidate); errors.Is(err, os.ErrNotExist) {
			return candidate
		}
		if nonEmpty, err := isDirNonEmpty(candidate); err == nil && !nonEmpty {
			return candidate
		}
	}
	return base
}

func checkDirWritable(dir string) error {
	var buf [8]byte
	_, _ = rand.Read(buf[:])
	probe := filepath.Join(dir, ".heinote-write-probe-"+hex.EncodeToString(buf[:]))
	f, err := os.OpenFile(probe, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	_ = f.Close()
	_ = os.Remove(probe)
	return nil
}

// ComputeDirSize returns the total regular file bytes and file count inside dir.
func ComputeDirSize(dir string) (int64, int, error) {
	info, err := os.Stat(dir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return 0, 0, nil
		}
		return 0, 0, err
	}
	if !info.IsDir() {
		return info.Size(), 1, nil
	}
	var totalBytes int64
	var totalFiles int
	walkErr := filepath.WalkDir(dir, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			return nil
		}
		if strings.HasPrefix(d.Name(), ".heinote-write-probe-") {
			return nil
		}
		if d.Type()&os.ModeSymlink != 0 {
			totalFiles++
			return nil
		}
		fi, err := d.Info()
		if err != nil {
			return err
		}
		if fi.Mode().IsRegular() {
			totalBytes += fi.Size()
			totalFiles++
		}
		return nil
	})
	return totalBytes, totalFiles, walkErr
}

func migrationRequiredBytes(sourceBytes int64) int64 {
	margin := sourceBytes / 20
	if margin < storageSafetyMinBytes {
		margin = storageSafetyMinBytes
	}
	if margin > storageSafetyMaxBytes {
		margin = storageSafetyMaxBytes
	}
	return sourceBytes + margin
}

func formatBytesHuman(n int64) string {
	if n < 0 {
		return "未知"
	}
	const (
		kb = 1024
		mb = 1024 * kb
		gb = 1024 * mb
	)
	switch {
	case n >= gb:
		return fmt.Sprintf("%.2f GB", float64(n)/float64(gb))
	case n >= mb:
		return fmt.Sprintf("%.1f MB", float64(n)/float64(mb))
	case n >= kb:
		return fmt.Sprintf("%.1f KB", float64(n)/float64(kb))
	default:
		return fmt.Sprintf("%d B", n)
	}
}

// ValidateTargetDataDir runs full preflight safety checks before migrating dataDir.
func ValidateTargetDataDir(currentDir, rawTarget string) DesktopStorageInspectResult {
	sourceBytes, _, _ := ComputeDirSize(currentDir)
	requiredBytes := migrationRequiredBytes(sourceBytes)
	res := DesktopStorageInspectResult{
		FreeBytes:     -1,
		SourceBytes:   sourceBytes,
		RequiredBytes: requiredBytes,
	}

	trimmed := strings.TrimSpace(rawTarget)
	if trimmed == "" {
		res.Reason = "请输入目标文件夹路径。"
		return res
	}
	if !filepath.IsAbs(trimmed) {
		if runtime.GOOS == "windows" {
			res.Reason = `请输入完整的绝对路径（例如 D:\HeiNoteData）。`
		} else {
			res.Reason = "请输入完整的绝对路径（例如 /Volumes/Data/HeiNoteData）。"
		}
		return res
	}

	cleanTarget := filepath.Clean(trimmed)
	res.ResolvedDir = cleanTarget

	if isFilesystemRoot(cleanTarget) {
		suggested := suggestSubdir(cleanTarget)
		res.SuggestedDir = suggested
		res.NonEmpty = true
		if free, err := getVolumeFreeBytes(cleanTarget); err == nil {
			res.FreeBytes = free
		}
		res.Reason = fmt.Sprintf("不能直接使用磁盘根目录，建议新建子目录（例如 %s）。", suggested)
		return res
	}

	if samePath(currentDir, cleanTarget) {
		if free, err := getVolumeFreeBytes(currentDir); err == nil {
			res.FreeBytes = free
		}
		res.Reason = "目标目录与当前数据目录相同。"
		return res
	}
	if isSubPath(currentDir, cleanTarget) || isSubPath(cleanTarget, currentDir) {
		res.Reason = "目标目录不能位于当前数据目录内部，也不能包含当前数据目录。"
		return res
	}

	if info, err := os.Stat(cleanTarget); err == nil {
		if !info.IsDir() {
			res.Reason = "目标路径已存在且是文件，请选择文件夹。"
			return res
		}
		if free, fErr := getVolumeFreeBytes(cleanTarget); fErr == nil {
			res.FreeBytes = free
		}
		nonEmpty, rErr := isDirNonEmpty(cleanTarget)
		if rErr != nil {
			res.Reason = fmt.Sprintf("无法读取目标目录：%v", rErr)
			return res
		}
		if nonEmpty {
			suggested := suggestSubdir(cleanTarget)
			res.NonEmpty = true
			res.SuggestedDir = suggested
			res.Reason = fmt.Sprintf("目标目录不为空，请选择空文件夹或使用子目录 %s。", suggested)
			return res
		}
		if wErr := checkDirWritable(cleanTarget); wErr != nil {
			res.Reason = fmt.Sprintf("目标目录不可写入：%v", wErr)
			return res
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		res.Reason = fmt.Sprintf("无法访问目标目录：%v", err)
		return res
	} else {
		ancestor := nearestExistingAncestor(cleanTarget)
		if ancestor == "" {
			res.Reason = "目标磁盘或上级目录不存在，请检查路径。"
			return res
		}
		if free, fErr := getVolumeFreeBytes(ancestor); fErr == nil {
			res.FreeBytes = free
		}
		if wErr := checkDirWritable(ancestor); wErr != nil {
			res.Reason = fmt.Sprintf("目标上级目录不可写入：%v", wErr)
			return res
		}
	}

	if res.FreeBytes >= 0 && res.FreeBytes < requiredBytes {
		res.Reason = fmt.Sprintf("目标磁盘空间不足：迁移至少需要 %s，当前剩余 %s。", formatBytesHuman(requiredBytes), formatBytesHuman(res.FreeBytes))
		return res
	}

	res.Valid = true
	return res
}

// CopyDataDir copies all files and subdirectories from srcDir into dstDir and
// reports progress. It returns whether dstDir itself was newly created so the
// caller can cleanly roll back on error.
func CopyDataDir(srcDir, dstDir string, onProgress func(copiedBytes int64, copiedFiles int)) (copyStats, bool, error) {
	var stats copyStats
	existed := false
	if info, err := os.Stat(dstDir); err == nil && info.IsDir() {
		existed = true
	}
	if err := os.MkdirAll(dstDir, 0o755); err != nil {
		return stats, !existed, fmt.Errorf("创建目标目录失败: %w", err)
	}
	createdRoot := !existed

	if _, err := os.Stat(srcDir); errors.Is(err, os.ErrNotExist) {
		return stats, createdRoot, nil
	}

	buf := make([]byte, 1024*1024)
	walkErr := filepath.WalkDir(srcDir, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(srcDir, path)
		if err != nil {
			return err
		}
		if rel == "." {
			return nil
		}
		if strings.HasPrefix(d.Name(), ".heinote-write-probe-") {
			return nil
		}
		target := filepath.Join(dstDir, rel)

		if d.IsDir() {
			perm := fs.FileMode(0o755)
			if fi, infoErr := d.Info(); infoErr == nil {
				if p := fi.Mode().Perm(); p != 0 {
					perm = p
				}
			}
			return os.MkdirAll(target, perm)
		}

		if d.Type()&os.ModeSymlink != 0 {
			linkTarget, lErr := os.Readlink(path)
			if lErr != nil {
				return lErr
			}
			if err := os.Symlink(linkTarget, target); err != nil {
				return err
			}
			stats.Files++
			if onProgress != nil {
				onProgress(stats.Bytes, stats.Files)
			}
			return nil
		}

		fi, err := d.Info()
		if err != nil {
			return err
		}
		if !fi.Mode().IsRegular() {
			return nil
		}
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			return err
		}
		written, err := copySingleFile(path, target, fi.Mode().Perm(), buf, rel == "notes.sqlite", func(delta int64) {
			stats.Bytes += delta
			if onProgress != nil {
				onProgress(stats.Bytes, stats.Files)
			}
		})
		if err != nil {
			return err
		}
		stats.Files++
		if rel == "notes.sqlite" {
			stats.HasSQLite = true
			stats.SQLiteBytes = written
		}
		if onProgress != nil {
			onProgress(stats.Bytes, stats.Files)
		}
		return nil
	})
	if walkErr != nil {
		return stats, createdRoot, fmt.Errorf("复制数据文件失败: %w", walkErr)
	}
	return stats, createdRoot, nil
}

func copySingleFile(src, dst string, perm fs.FileMode, buf []byte, syncFile bool, onChunk func(int64)) (int64, error) {
	if perm == 0 {
		perm = 0o644
	}
	in, err := os.Open(src)
	if err != nil {
		return 0, err
	}
	defer in.Close()

	out, err := os.OpenFile(dst, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, perm)
	if err != nil {
		return 0, err
	}
	var total int64
	for {
		n, readErr := in.Read(buf)
		if n > 0 {
			wn, writeErr := out.Write(buf[:n])
			if writeErr != nil {
				_ = out.Close()
				return total, writeErr
			}
			if wn != n {
				_ = out.Close()
				return total, io.ErrShortWrite
			}
			total += int64(wn)
			if onChunk != nil {
				onChunk(int64(wn))
			}
		}
		if readErr == io.EOF {
			break
		}
		if readErr != nil {
			_ = out.Close()
			return total, readErr
		}
	}
	if syncFile {
		if err := out.Sync(); err != nil {
			_ = out.Close()
			return total, err
		}
	}
	if err := out.Close(); err != nil {
		return total, err
	}
	return total, nil
}

// VerifyCopiedDataDir ensures the copied destination matches the quiescent source
// in file count, total bytes, and SQLite database byte length.
func VerifyCopiedDataDir(srcDir, dstDir string, stats copyStats) error {
	srcBytes, srcFiles, err := ComputeDirSize(srcDir)
	if err != nil {
		return fmt.Errorf("校验源目录失败: %w", err)
	}
	dstBytes, dstFiles, err := ComputeDirSize(dstDir)
	if err != nil {
		return fmt.Errorf("校验目标目录失败: %w", err)
	}
	if dstFiles != srcFiles || dstBytes != srcBytes {
		return fmt.Errorf("数据校验不一致（源 %d 个文件 / %d 字节，目标 %d 个文件 / %d 字节）", srcFiles, srcBytes, dstFiles, dstBytes)
	}
	if stats.HasSQLite {
		fi, err := os.Stat(filepath.Join(dstDir, "notes.sqlite"))
		if err != nil {
			return fmt.Errorf("目标目录缺少 notes.sqlite: %w", err)
		}
		if fi.Size() != stats.SQLiteBytes {
			return fmt.Errorf("notes.sqlite 大小校验失败（期望 %d，实际 %d）", stats.SQLiteBytes, fi.Size())
		}
	}
	return nil
}

// cleanupFailedTarget removes partial files copied into dstDir after a failed migration.
func cleanupFailedTarget(dstDir string, createdRoot bool) {
	if createdRoot {
		_ = os.RemoveAll(dstDir)
		return
	}
	entries, err := os.ReadDir(dstDir)
	if err != nil {
		return
	}
	for _, entry := range entries {
		_ = os.RemoveAll(filepath.Join(dstDir, entry.Name()))
	}
}

// CleanupOldDataDir removes the old data directory after the server has cleanly
// restarted on the new directory. Retries briefly to tolerate transient Windows
// antivirus/indexer locks.
func CleanupOldDataDir(oldDir string) error {
	if strings.TrimSpace(oldDir) == "" {
		return nil
	}
	var lastErr error
	for attempt := 0; attempt < 5; attempt++ {
		if err := os.RemoveAll(oldDir); err == nil {
			return nil
		} else {
			lastErr = err
		}
		if _, err := os.Stat(oldDir); errors.Is(err, os.ErrNotExist) {
			return nil
		}
		time.Sleep(300 * time.Millisecond)
	}
	return lastErr
}

// BuildPickResult enriches a raw picked folder path with non-empty detection
// and a suggested child directory so picking e.g. D:\ works in one click.
func BuildPickResult(pickedPath string) DesktopStoragePickResult {
	trimmed := strings.TrimSpace(pickedPath)
	if trimmed == "" {
		return DesktopStoragePickResult{Cancelled: true}
	}
	clean := filepath.Clean(trimmed)
	res := DesktopStoragePickResult{
		Cancelled: false,
		Path:      clean,
	}
	if isFilesystemRoot(clean) {
		res.NonEmpty = true
		res.SuggestedDir = suggestSubdir(clean)
		return res
	}
	if nonEmpty, err := isDirNonEmpty(clean); err == nil && nonEmpty {
		res.NonEmpty = true
		res.SuggestedDir = suggestSubdir(clean)
	}
	return res
}
