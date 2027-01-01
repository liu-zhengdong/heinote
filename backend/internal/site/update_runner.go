package site

import (
	"archive/tar"
	"archive/zip"
	"compress/gzip"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"time"

	_ "modernc.org/sqlite"

	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
)

var rePreMigrationFile = regexp.MustCompile(`^notes-pre-migration-\d+-.*\.sqlite$`)

type updateRunner struct {
	dataDir      string
	assetURL     string
	localArchive string
	githubMirror string
	sha256       string
	tag          string
	port         int
	inContainer  bool
	ppid         int
	respawnCWD   string
	testMode     string
	logPath      string
}

// RunUpdateRunnerFromEnv executes the detached pure-Go update workflow (UC-32).
// When preBackup is true, a hot VACUUM INTO backup is taken first (used by SSH deploy).
func RunUpdateRunnerFromEnv(preBackup bool) error {
	dataDir := strings.TrimSpace(os.Getenv("HEINOTE_DATA_DIR"))
	asset := strings.TrimSpace(os.Getenv("HEINOTE_UPDATE_ASSET"))
	local := strings.TrimSpace(os.Getenv("HEINOTE_UPDATE_LOCAL_ARCHIVE"))
	tag := strings.TrimSpace(os.Getenv("HEINOTE_UPDATE_TAG"))
	if dataDir == "" || (asset == "" && local == "") || tag == "" {
		return errors.New("HEINOTE_DATA_DIR, HEINOTE_UPDATE_TAG, and HEINOTE_UPDATE_ASSET (or HEINOTE_UPDATE_LOCAL_ARCHIVE) are required")
	}
	absData, err := filepath.Abs(dataDir)
	if err != nil {
		return err
	}
	if local != "" {
		local, err = filepath.Abs(local)
		if err != nil {
			return err
		}
	}
	port, _ := strconv.Atoi(strings.TrimSpace(os.Getenv("HEINOTE_UPDATE_PORT")))
	ppid, _ := strconv.Atoi(strings.TrimSpace(os.Getenv("HEINOTE_UPDATE_PPID")))
	inContainer := os.Getenv("HEINOTE_UPDATE_IN_CONTAINER") == "1"
	if ppid == 0 && inContainer {
		ppid = findServerPID()
	}

	logDir := UpdateLogDir(absData)
	if err := os.MkdirAll(logDir, 0o700); err != nil {
		return err
	}
	stamp := strings.NewReplacer(":", "-", ".", "-").Replace(time.Now().UTC().Format(time.RFC3339Nano))
	r := &updateRunner{
		dataDir:      absData,
		assetURL:     asset,
		localArchive: local,
		githubMirror: strings.TrimRight(strings.TrimSpace(os.Getenv("HEINOTE_GITHUB_MIRROR")), "/"),
		sha256:       strings.ToLower(strings.TrimSpace(os.Getenv("HEINOTE_UPDATE_SHA256"))),
		tag:          tag,
		port:         port,
		inContainer:  inContainer,
		ppid:         ppid,
		respawnCWD:   strings.TrimSpace(os.Getenv("HEINOTE_RESPAWN_CWD")),
		testMode:     strings.TrimSpace(os.Getenv("HEINOTE_UPDATE_TEST_MODE")),
		logPath:      filepath.Join(logDir, fmt.Sprintf("update-%s-%s.log", tag, stamp)),
	}
	return r.run(preBackup)
}

func (r *updateRunner) log(msg string) {
	line := fmt.Sprintf("%s %s\n", time.Now().UTC().Format(time.RFC3339Nano), msg)
	if f, err := os.OpenFile(r.logPath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600); err == nil {
		_, _ = f.WriteString(line)
		_ = f.Close()
	}
	_, _ = os.Stderr.WriteString(line)
}

func (r *updateRunner) patchState(fn func(*UpdateState)) {
	st := ReadUpdateState(r.dataDir)
	fn(&st)
	_ = WriteUpdateState(r.dataDir, st)
}

func (r *updateRunner) setStep(name string) {
	r.log("step: " + name)
	r.patchState(func(st *UpdateState) { st.Step = name })
}

func (r *updateRunner) fail(stepName string, err error) error {
	msg := err.Error()
	r.log(fmt.Sprintf("failed at %s: %s", stepName, msg))
	r.patchState(func(st *UpdateState) {
		st.Status = "failed"
		st.Step = stepName
		st.Error = msg
		st.FinishedAt = httpx.NowISO()
	})
	return err
}

func (r *updateRunner) acquireLock() (func(), error) {
	lockPath := filepath.Join(UpdateLogDir(r.dataDir), "update.lock")
	self := strconv.Itoa(os.Getpid())
	for attempt := 0; attempt < 2; attempt++ {
		f, err := os.OpenFile(lockPath, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
		if err == nil {
			_, _ = f.WriteString(self)
			_ = f.Close()
			return func() {
				if raw, err := os.ReadFile(lockPath); err == nil && strings.TrimSpace(string(raw)) == self {
					_ = os.Remove(lockPath)
				}
			}, nil
		}
		if !os.IsExist(err) {
			return nil, err
		}
		raw, _ := os.ReadFile(lockPath)
		if pid, _ := strconv.Atoi(strings.TrimSpace(string(raw))); pid > 0 && pidAlive(pid) {
			return nil, fmt.Errorf("another update (pid %d) holds the lock", pid)
		}
		_ = os.Remove(lockPath)
	}
	return nil, errors.New("could not acquire update lock")
}

func backupStandaloneDB(dataDir string) error {
	dbPath := filepath.Join(dataDir, "notes.sqlite")
	if _, err := os.Stat(dbPath); err != nil {
		return nil
	}
	dir := UpdateLogDir(dataDir)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	stamp := strings.NewReplacer(":", "-", ".", "-").Replace(time.Now().UTC().Format(time.RFC3339Nano))
	dst := filepath.Join(dir, "notes-pre-update-"+stamp+".sqlite")
	sqlDB, err := sql.Open("sqlite", dbPath+"?_pragma=busy_timeout(5000)")
	if err != nil {
		return err
	}
	_, vacErr := sqlDB.Exec("VACUUM INTO ?", dst)
	_ = sqlDB.Close()
	if vacErr != nil {
		return vacErr
	}
	PrunePreUpdateBackups(dataDir, PreUpdateBackupsKept)
	return nil
}

func (r *updateRunner) run(preBackup bool) error {
	unlock, err := r.acquireLock()
	if err != nil {
		return err
	}
	defer unlock()

	r.patchState(func(st *UpdateState) {
		st.Status = "running"
		st.Version = r.tag
		st.PID = os.Getpid()
		st.Error = ""
		st.FinishedAt = ""
		if st.StartedAt == "" {
			st.StartedAt = httpx.NowISO()
		}
	})

	versionsDir := VersionsDir(r.dataDir)
	if err := os.MkdirAll(versionsDir, 0o700); err != nil {
		return r.fail("download", err)
	}
	staging, err := os.MkdirTemp(versionsDir, ".stage-")
	if err != nil {
		return r.fail("download", err)
	}
	cleanupTemp := func() {
		_ = os.RemoveAll(staging)
		if r.localArchive != "" {
			parent := filepath.Dir(r.localArchive)
			if strings.HasPrefix(parent, versionsDir+string(filepath.Separator)) && parent != versionsDir {
				_ = os.RemoveAll(parent)
			}
		}
	}
	defer cleanupTemp()

	if preBackup {
		if err := backupStandaloneDB(r.dataDir); err != nil {
			return r.fail("verify", fmt.Errorf("更新前备份数据库失败：%w", err))
		}
	}

	archive, stepErr, stepName := r.prepareArchive(staging)
	if stepErr != nil {
		return r.fail(stepName, stepErr)
	}

	r.setStep("unpack")
	unpacked := filepath.Join(staging, "unpacked")
	if err := extractArchive(archive, unpacked); err != nil {
		return r.fail("unpack", err)
	}
	manifest, err := ReadRuntimeManifest(unpacked)
	if err != nil {
		return r.fail("unpack", err)
	}
	if NormalizeVersion(manifest.Version) != NormalizeVersion(r.tag) {
		return r.fail("unpack", fmt.Errorf("产物版本 %s 与发布标签 %s 不一致。", manifest.Version, r.tag))
	}
	hostArch := runtime.GOOS + "-" + runtime.GOARCH
	if manifest.Arch != "" && manifest.Arch != hostArch {
		return r.fail("unpack", fmt.Errorf("产物架构 %s 与当前运行环境 %s 不兼容，已取消更新。", manifest.Arch, hostArch))
	}
	if bin := filepath.Join(unpacked, "heinote-server"); fileExists(bin) {
		if err := os.Chmod(bin, 0o755); err != nil {
			return r.fail("unpack", fmt.Errorf("设置新二进制可执行权限失败：%w", err))
		}
		if err := probeBinaryExecutable(bin); err != nil {
			return r.fail("unpack", fmt.Errorf("新二进制无法在当前平台（%s）执行，已取消更新：%w", hostArch, err))
		}
	}

	r.setStep("switch")
	versionDir := filepath.Join(versionsDir, r.tag)
	_ = os.RemoveAll(versionDir)
	if err := os.Rename(unpacked, versionDir); err != nil {
		return r.fail("switch", err)
	}
	cleanupTemp()
	prevLink, err := SwitchCurrent(r.dataDir, r.tag)
	if err != nil {
		return r.fail("switch", err)
	}
	r.log("current -> " + versionDir)

	if r.testMode == "no-restart" {
		r.patchState(func(st *UpdateState) {
			st.Status = "applied"
			st.Step = "switch"
			st.Version = r.tag
			st.FinishedAt = httpx.NowISO()
		})
		r.log("test mode: applied without restart")
		return nil
	}

	return r.restartAndVerify(versionDir, prevLink, versionsDir)
}

func (r *updateRunner) prepareArchive(staging string) (string, error, string) {
	var archive string
	if r.localArchive != "" {
		if !fileExists(r.localArchive) {
			return "", fmt.Errorf("直传更新包不存在：%s", r.localArchive), "verify"
		}
		archive = r.localArchive
		r.log("using locally uploaded archive " + archive)
	} else {
		r.setStep("download")
		ext := ".tar.gz"
		if strings.HasSuffix(strings.ToLower(r.assetURL), ".zip") {
			ext = ".zip"
		}
		archive = filepath.Join(staging, "runtime"+ext)
		if err := r.downloadAsset(archive); err != nil {
			return "", err, "download"
		}
		r.log("downloaded " + archive)
	}

	r.setStep("verify")
	if r.sha256 != "" {
		actual, err := SHA256File(archive)
		if err != nil {
			return "", err, "verify"
		}
		if actual != r.sha256 {
			return "", fmt.Errorf("SHA-256 校验失败：期望 %s，实际 %s", r.sha256, actual), "verify"
		}
		r.log("sha256 verified")
	}
	return archive, nil, ""
}

func (r *updateRunner) downloadAsset(target string) error {
	if r.githubMirror != "" && strings.HasPrefix(r.assetURL, "https://github.com/") {
		mirrored := r.githubMirror + "/" + r.assetURL
		r.log("downloading via mirror: " + r.githubMirror)
		if err := downloadURLToFile(mirrored, target, 45*time.Second); err == nil {
			return nil
		} else {
			r.log("mirror download failed (" + err.Error() + "); falling back to direct GitHub URL")
			_ = os.Remove(target)
		}
	}
	return downloadURLToFile(r.assetURL, target, 120*time.Second)
}

func downloadURLToFile(rawURL, target string, timeout time.Duration) error {
	client := &http.Client{Timeout: timeout}
	req, err := http.NewRequest(http.MethodGet, rawURL, nil)
	if err != nil {
		return err
	}
	req.Header.Set("User-Agent", "heinote-updater")
	req.Header.Set("Accept", "application/octet-stream")
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("下载失败：HTTP %d", resp.StatusCode)
	}
	out, err := os.OpenFile(target, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	_, copyErr := io.Copy(out, resp.Body)
	closeErr := out.Close()
	if copyErr != nil {
		return copyErr
	}
	return closeErr
}

func (r *updateRunner) restartAndVerify(versionDir, prevLink, versionsDir string) error {
	r.setStep("restart")
	priorSnap := newestMigrationSnapshot(r.dataDir)
	if err := stopProcess(r.ppid, 30*time.Second); err != nil {
		return r.fail("restart", err)
	}
	childPID := r.respawn(versionDir)

	r.setStep("check")
	healthy := true
	if r.port > 0 {
		healthy = waitForServerHealth(r.port, 5*time.Minute, childPID, r.tag)
	}
	if !healthy {
		r.log("health or version check failed; rolling back")
		_ = stopProcess(childPID, 15*time.Second)
		r.rollback(prevLink, priorSnap)
		restoredPID := r.respawn(r.respawnCWD)
		recovered := r.port == 0 || waitForServerHealth(r.port, 2*time.Minute, restoredPID, "")
		statusText := "状态未知"
		if recovered {
			statusText = "成功"
		}
		return r.fail("check", fmt.Errorf("新版本启动失败，已回滚。旧版本恢复%s。", statusText))
	}
	if prevLink != "" && strings.HasPrefix(prevLink, versionsDir+string(filepath.Separator)) {
		_ = os.RemoveAll(prevLink)
	}
	r.patchState(func(st *UpdateState) {
		st.Status = "applied"
		st.Step = "check"
		st.Version = r.tag
		st.FinishedAt = httpx.NowISO()
	})
	r.log("updated to " + r.tag)
	return nil
}

func (r *updateRunner) respawn(cwd string) int {
	if r.inContainer || cwd == "" {
		return 0
	}
	bin := filepath.Join(cwd, "heinote-server")
	if !fileExists(bin) {
		if exe, err := os.Executable(); err == nil {
			bin = exe
		}
	}
	cmd := exec.Command(bin)
	cmd.Dir = cwd
	cmd.Env = append(os.Environ(), "DATA_DIR="+r.dataDir, "PORT="+strconv.Itoa(r.port))
	detachCmd(cmd)
	if err := cmd.Start(); err != nil {
		r.log("respawn failed: " + err.Error())
		return 0
	}
	pid := cmd.Process.Pid
	_ = cmd.Process.Release()
	r.log(fmt.Sprintf("respawned: %s (pid %d)", cwd, pid))
	return pid
}

func (r *updateRunner) rollback(prevLink, priorSnap string) {
	link := filepath.Join(r.dataDir, "current")
	_ = os.Remove(link)
	if prevLink != "" && fileExists(prevLink) {
		if err := os.Symlink(prevLink, link); err != nil {
			r.log("rollback of current failed: " + err.Error())
		} else {
			r.log("current rolled back to " + prevLink)
		}
	} else {
		r.log("current rolled back to built-in")
	}
	if snap := newestMigrationSnapshot(r.dataDir); snap != "" && snap != priorSnap {
		dbPath := filepath.Join(r.dataDir, "notes.sqlite")
		if err := copyFileExact(snap, dbPath, 0o600); err != nil {
			r.log("database snapshot restore failed: " + err.Error())
			return
		}
		_ = os.Remove(dbPath + "-wal")
		_ = os.Remove(dbPath + "-shm")
		r.log("database restored from " + snap)
	}
}

func stopProcess(pid int, timeout time.Duration) error {
	if pid <= 0 || !pidAlive(pid) {
		return nil
	}
	_ = terminatePID(pid)
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if !pidAlive(pid) {
			return nil
		}
		time.Sleep(250 * time.Millisecond)
	}
	return errors.New("等待服务退出超时")
}

func waitForServerHealth(port int, timeout time.Duration, childPID int, expectedTag string) bool {
	deadline := time.Now().Add(timeout)
	client := &http.Client{Timeout: 2 * time.Second}
	base := fmt.Sprintf("http://127.0.0.1:%d/api", port)
	want := NormalizeVersion(expectedTag)
	for time.Now().Before(deadline) {
		if childPID > 0 && !pidAlive(childPID) {
			return false
		}
		resp, err := client.Get(base + "/health")
		if err == nil {
			ok := resp.StatusCode >= 200 && resp.StatusCode < 300
			_ = resp.Body.Close()
			if ok {
				if want == "" {
					return true
				}
				vResp, vErr := client.Get(base + "/version")
				if vErr == nil {
					var info struct {
						Version string `json:"version"`
					}
					decErr := json.NewDecoder(io.LimitReader(vResp.Body, 4096)).Decode(&info)
					_ = vResp.Body.Close()
					if decErr == nil && NormalizeVersion(info.Version) == want {
						return true
					}
				}
			}
		}
		time.Sleep(500 * time.Millisecond)
	}
	return false
}

func newestMigrationSnapshot(dataDir string) string {
	dir := UpdateLogDir(dataDir)
	entries, err := os.ReadDir(dir)
	if err != nil {
		return ""
	}
	var names []string
	for _, ent := range entries {
		if rePreMigrationFile.MatchString(ent.Name()) {
			names = append(names, ent.Name())
		}
	}
	if len(names) == 0 {
		return ""
	}
	sort.Strings(names)
	return filepath.Join(dir, names[len(names)-1])
}

func extractArchive(archivePath, dstDir string) error {
	if err := os.MkdirAll(dstDir, 0o755); err != nil {
		return err
	}
	if strings.HasSuffix(strings.ToLower(archivePath), ".zip") {
		return extractZipArchive(archivePath, dstDir)
	}
	return extractTarGzArchive(archivePath, dstDir)
}

func cleanExtractPath(root, entry string) (string, error) {
	cleaned := filepath.Clean(filepath.FromSlash(strings.TrimPrefix(entry, "/")))
	if cleaned == "." || cleaned == "" {
		return root, nil
	}
	if strings.HasPrefix(cleaned, "..") || filepath.IsAbs(cleaned) {
		return "", fmt.Errorf("归档包含非法路径：%s", entry)
	}
	target := filepath.Join(root, cleaned)
	absRoot, err := filepath.Abs(root)
	if err != nil {
		return "", err
	}
	absTarget, err := filepath.Abs(target)
	if err != nil {
		return "", err
	}
	if absTarget != absRoot && !strings.HasPrefix(absTarget, absRoot+string(filepath.Separator)) {
		return "", fmt.Errorf("归档路径越界：%s", entry)
	}
	return absTarget, nil
}

func extractTarGzArchive(archivePath, dstDir string) error {
	f, err := os.Open(archivePath)
	if err != nil {
		return err
	}
	defer f.Close()
	gz, err := gzip.NewReader(f)
	if err != nil {
		return fmt.Errorf("解压 gzip 失败：%w", err)
	}
	defer gz.Close()
	tr := tar.NewReader(gz)
	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return fmt.Errorf("读取 tar 归档失败：%w", err)
		}
		target, err := cleanExtractPath(dstDir, hdr.Name)
		if err != nil {
			return err
		}
		switch hdr.Typeflag {
		case tar.TypeDir:
			if err := os.MkdirAll(target, 0o755); err != nil {
				return err
			}
		case tar.TypeReg:
			mode := os.FileMode(hdr.Mode) & 0o777
			if mode == 0 {
				mode = 0o644
			}
			if err := writeExtractedFile(target, tr, mode); err != nil {
				return err
			}
		}
	}
}

func extractZipArchive(archivePath, dstDir string) error {
	zr, err := zip.OpenReader(archivePath)
	if err != nil {
		return fmt.Errorf("读取 zip 归档失败：%w", err)
	}
	defer zr.Close()
	for _, zf := range zr.File {
		target, err := cleanExtractPath(dstDir, zf.Name)
		if err != nil {
			return err
		}
		if zf.FileInfo().IsDir() {
			if err := os.MkdirAll(target, 0o755); err != nil {
				return err
			}
			continue
		}
		if zf.Mode()&os.ModeSymlink != 0 {
			continue
		}
		rc, err := zf.Open()
		if err != nil {
			return err
		}
		mode := zf.Mode() & 0o777
		if mode == 0 {
			mode = 0o644
		}
		wErr := writeExtractedFile(target, rc, mode)
		_ = rc.Close()
		if wErr != nil {
			return wErr
		}
	}
	return nil
}

func writeExtractedFile(target string, r io.Reader, mode os.FileMode) error {
	if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
		return err
	}
	out, err := os.OpenFile(target, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, mode)
	if err != nil {
		return err
	}
	_, copyErr := io.Copy(out, r)
	closeErr := out.Close()
	if copyErr != nil {
		return copyErr
	}
	return closeErr
}

func copyFileExact(src, dst string, mode os.FileMode) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	return writeExtractedFile(dst, in, mode)
}

func probeBinaryExecutable(binPath string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, binPath, "--version")
	out, err := cmd.CombinedOutput()
	if err != nil {
		detail := strings.TrimSpace(string(out))
		if detail != "" {
			return fmt.Errorf("%w (%s)", err, detail)
		}
		return err
	}
	return nil
}

func fileExists(path string) bool {
	_, err := os.Stat(path)
	return err == nil
}
