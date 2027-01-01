package site

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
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

	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

const PreUpdateBackupsKept = 3

var (
	reUpdateRepoSlug = regexp.MustCompile(`github\.com[:/]([\w.-]+/[\w.-]+?)(?:\.git)?$`)
	reReleaseLocTag  = regexp.MustCompile(`/releases/tag/([^/?#]+)`)
	reRuntimeAsset   = regexp.MustCompile(`runtime(-[\w.]+)?\.(zip|tar\.gz)$`)
	reValidUpdateTag = regexp.MustCompile(`^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$`)
	reHex64          = regexp.MustCompile(`^[a-f0-9]{64}$`)
	rePreUpdateFile  = regexp.MustCompile(`^notes-pre-update-.*\.sqlite$`)
)

// UpdateConfig configures online and uploaded runtime updates.
type UpdateConfig struct {
	Repository  string
	Version     string
	DataDir     string
	RepoRoot    string
	APIBase     string
	RunnerPath  string
	HTTPClient  *http.Client
	SpawnRunner func(cfg UpdateConfig, state UpdateState, localArchive string) (int, error)
}

// UpdateState matches server/update-core.ts UpdateState persisted in update-log/state.json.
type UpdateState struct {
	Status      string `json:"status"`
	Step        string `json:"step,omitempty"`
	Version     string `json:"version,omitempty"`
	Error       string `json:"error,omitempty"`
	StartedAt   string `json:"startedAt,omitempty"`
	FinishedAt  string `json:"finishedAt,omitempty"`
	PID         int    `json:"pid,omitempty"`
	AssetURL    string `json:"assetUrl,omitempty"`
	AssetSHA256 string `json:"assetSha256,omitempty"`
	Port        int    `json:"port,omitempty"`
}

// ReleaseInfo matches server/update.ts ReleaseInfo.
type ReleaseInfo struct {
	Tag         string  `json:"tag"`
	Name        string  `json:"name"`
	Notes       string  `json:"notes"`
	Asset       *string `json:"asset"`
	AssetSHA256 *string `json:"assetSha256"`
	Newer       bool    `json:"newer"`
}

// RuntimeManifest matches server/update-core.ts RuntimeManifest.
type RuntimeManifest struct {
	Name    string   `json:"name"`
	Version string   `json:"version"`
	Arch    string   `json:"arch,omitempty"`
	Files   []string `json:"files"`
}

func UpdateLogDir(dataDir string) string { return filepath.Join(dataDir, "update-log") }
func VersionsDir(dataDir string) string  { return filepath.Join(dataDir, "versions") }
func StateFile(dataDir string) string    { return filepath.Join(UpdateLogDir(dataDir), "state.json") }

// ReadUpdateState reads update-log/state.json, returning idle on absence or parse error.
func ReadUpdateState(dataDir string) UpdateState {
	b, err := os.ReadFile(StateFile(dataDir))
	if err != nil {
		return UpdateState{Status: "idle"}
	}
	var st UpdateState
	if err := json.Unmarshal(b, &st); err != nil || st.Status == "" {
		return UpdateState{Status: "idle"}
	}
	return st
}

// WriteUpdateState atomically persists state.json via temp-file rename.
func WriteUpdateState(dataDir string, st UpdateState) error {
	dir := UpdateLogDir(dataDir)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	b, err := json.Marshal(st)
	if err != nil {
		return err
	}
	tmp := filepath.Join(dir, fmt.Sprintf(".state-%d", os.Getpid()))
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, StateFile(dataDir))
}

// SHA256File computes the lowercase hex SHA-256 of a file.
func SHA256File(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

// ReadRuntimeManifest validates runtime-manifest.json and listed files in dir.
func ReadRuntimeManifest(dir string) (RuntimeManifest, error) {
	p := filepath.Join(dir, "runtime-manifest.json")
	b, err := os.ReadFile(p)
	if err != nil {
		return RuntimeManifest{}, fmt.Errorf("产物归档缺少 runtime-manifest.json。")
	}
	var m RuntimeManifest
	if err := json.Unmarshal(b, &m); err != nil || m.Version == "" || m.Files == nil {
		return RuntimeManifest{}, fmt.Errorf("runtime-manifest.json 格式无效。")
	}
	for _, f := range m.Files {
		if f == "" {
			return RuntimeManifest{}, fmt.Errorf("产物归档缺少文件：%s", f)
		}
		if _, err := os.Stat(filepath.Join(dir, filepath.FromSlash(f))); err != nil {
			return RuntimeManifest{}, fmt.Errorf("产物归档缺少文件：%s", f)
		}
	}
	return m, nil
}

// SwitchCurrent atomically updates dataDir/current symlink to versions/<tag>.
func SwitchCurrent(dataDir, tag string) (string, error) {
	dir, err := filepath.Abs(dataDir)
	if err != nil {
		return "", err
	}
	target := filepath.Join(VersionsDir(dir), tag)
	link := filepath.Join(dir, "current")
	prev, _ := os.Readlink(link)
	staged := filepath.Join(dir, fmt.Sprintf(".current-%d", os.Getpid()))
	_ = os.Remove(staged)
	if err := os.Symlink(target, staged); err != nil {
		return prev, err
	}
	if runtime.GOOS == "windows" {
		_ = os.Remove(link)
	}
	if err := os.Rename(staged, link); err != nil {
		_ = os.Remove(staged)
		return prev, err
	}
	return prev, nil
}

// DropVersion removes dataDir/versions/<tag>.
func DropVersion(dataDir, tag string) {
	vDir, err := filepath.Abs(VersionsDir(dataDir))
	if err != nil {
		return
	}
	target, err := filepath.Abs(filepath.Join(vDir, tag))
	if err != nil || !strings.HasPrefix(target, vDir+string(filepath.Separator)) {
		return
	}
	_ = os.RemoveAll(target)
}

// CleanStaging removes stale .current-*, .stage-*, and .upload-* leftovers.
func CleanStaging(dataDir, keepPath string) {
	keep := ""
	if keepPath != "" {
		keep, _ = filepath.Abs(keepPath)
	}
	for _, dir := range []string{dataDir, VersionsDir(dataDir)} {
		entries, err := os.ReadDir(dir)
		if err != nil {
			continue
		}
		for _, ent := range entries {
			name := ent.Name()
			if !strings.HasPrefix(name, ".current-") && !strings.HasPrefix(name, ".stage-") && !strings.HasPrefix(name, ".upload-") {
				continue
			}
			full, err := filepath.Abs(filepath.Join(dir, name))
			if err != nil {
				continue
			}
			if keep != "" && (keep == full || strings.HasPrefix(keep, full+string(filepath.Separator))) {
				continue
			}
			_ = os.RemoveAll(full)
		}
	}
}

// PrunePreUpdateBackups retains the newest keep pre-update SQLite backups.
func PrunePreUpdateBackups(dataDir string, keep int) int {
	dir := UpdateLogDir(dataDir)
	entries, err := os.ReadDir(dir)
	if err != nil {
		return 0
	}
	var names []string
	for _, ent := range entries {
		if rePreUpdateFile.MatchString(ent.Name()) {
			names = append(names, ent.Name())
		}
	}
	sort.Strings(names)
	if keep < 0 {
		keep = 0
	}
	if len(names) <= keep {
		return 0
	}
	removed := 0
	for _, stale := range names[:len(names)-keep] {
		if os.Remove(filepath.Join(dir, stale)) == nil {
			removed++
		}
	}
	return removed
}

// PruneOldVersions drops inactive versions/<tag> directories once no update is running.
func PruneOldVersions(dataDir string) int {
	if ReadUpdateState(dataDir).Status == "running" {
		return 0
	}
	vDir := VersionsDir(dataDir)
	entries, err := os.ReadDir(vDir)
	if err != nil {
		return 0
	}
	keep := map[string]bool{}
	absData, _ := filepath.Abs(dataDir)
	link := filepath.Join(absData, "current")
	if rawTarget, err := os.Readlink(link); err == nil {
		active := rawTarget
		if !filepath.IsAbs(active) {
			active = filepath.Join(filepath.Dir(link), rawTarget)
		}
		if abs, err := filepath.Abs(active); err == nil {
			keep[abs] = true
			if real, err := filepath.EvalSymlinks(abs); err == nil {
				keep[real] = true
			}
		}
	}
	if cwd, err := os.Getwd(); err == nil {
		keep[cwd] = true
		if real, err := filepath.EvalSymlinks(cwd); err == nil {
			keep[real] = true
		}
	}
	removed := 0
	for _, ent := range entries {
		if strings.HasPrefix(ent.Name(), ".") {
			continue
		}
		cand, err := filepath.Abs(filepath.Join(vDir, ent.Name()))
		if err != nil || keep[cand] {
			continue
		}
		if real, err := filepath.EvalSymlinks(cand); err == nil && keep[real] {
			continue
		}
		if os.RemoveAll(cand) == nil {
			removed++
		}
	}
	return removed
}

// NewerVersion matches server/update.ts newerVersion.
func NewerVersion(candidate, current string) bool {
	parse := func(v string) ([]int, string, bool) {
		clean := strings.TrimPrefix(strings.TrimPrefix(strings.TrimSpace(v), "v"), "V")
		corePart, pre, hasPre := strings.Cut(clean, "-")
		segs := strings.Split(corePart, ".")
		nums := make([]int, len(segs))
		for i, s := range segs {
			n, _ := strconv.Atoi(s)
			nums[i] = n
		}
		return nums, pre, hasPre
	}
	aNums, aPre, aHasPre := parse(candidate)
	bNums, bPre, bHasPre := parse(current)
	maxLen := len(aNums)
	if len(bNums) > maxLen {
		maxLen = len(bNums)
	}
	for i := 0; i < maxLen; i++ {
		av, bv := 0, 0
		if i < len(aNums) {
			av = aNums[i]
		}
		if i < len(bNums) {
			bv = bNums[i]
		}
		if av != bv {
			return av > bv
		}
	}
	if aHasPre == bHasPre && aPre == bPre {
		return false
	}
	if !aHasPre {
		return true
	}
	if !bHasPre {
		return false
	}
	return aPre > bPre
}

func updateRepoSlug(repository string) (string, error) {
	m := reUpdateRepoSlug.FindStringSubmatch(repository)
	if len(m) < 2 {
		return "", httpx.Fail(400, "package.json 的 repository 无法解析为 GitHub 仓库。", "bad_request")
	}
	return m[1], nil
}

func checkUpdateViaWebRedirect(ctx context.Context, client *http.Client, slug, currentVersion string) *ReleaseInfo {
	noRedirect := *client
	noRedirect.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	req, err := http.NewRequestWithContext(ctx, http.MethodHead, "https://github.com/"+slug+"/releases/latest", nil)
	if err != nil {
		return nil
	}
	req.Header.Set("User-Agent", "heinote-updater")
	resp, err := noRedirect.Do(req)
	if err != nil {
		return nil
	}
	resp.Body.Close()
	if resp.StatusCode < 300 || resp.StatusCode >= 400 {
		return nil
	}
	m := reReleaseLocTag.FindStringSubmatch(resp.Header.Get("Location"))
	if len(m) < 2 {
		return nil
	}
	tag := m[1]
	assetURL := fmt.Sprintf("https://github.com/%s/releases/download/%s/heinote-runtime-%s.tar.gz", slug, tag, tag)
	shaReq, err := http.NewRequestWithContext(ctx, http.MethodGet, assetURL+".sha256", nil)
	if err != nil {
		return nil
	}
	shaReq.Header.Set("User-Agent", "heinote-updater")
	shaResp, err := client.Do(shaReq)
	if err != nil {
		return nil
	}
	defer shaResp.Body.Close()
	if shaResp.StatusCode != http.StatusOK {
		return nil
	}
	raw, _ := io.ReadAll(io.LimitReader(shaResp.Body, 4096))
	fields := strings.Fields(string(raw))
	if len(fields) == 0 || !reHex64.MatchString(strings.ToLower(fields[0])) {
		return nil
	}
	digest := strings.ToLower(fields[0])
	return &ReleaseInfo{
		Tag: tag, Name: tag, Notes: "", Asset: &assetURL, AssetSHA256: &digest,
		Newer: NewerVersion(tag, currentVersion),
	}
}

// CheckUpdate queries the latest GitHub release and runtime archive asset.
func CheckUpdate(ctx context.Context, cfg UpdateConfig) (ReleaseInfo, error) {
	slug, err := updateRepoSlug(cfg.Repository)
	if err != nil {
		return ReleaseInfo{}, err
	}
	client := cfg.HTTPClient
	if client == nil {
		client = &http.Client{Timeout: 15 * time.Second}
	}
	if cfg.APIBase == "" {
		if viaWeb := checkUpdateViaWebRedirect(ctx, client, slug, cfg.Version); viaWeb != nil {
			return *viaWeb, nil
		}
	}
	apiBase := strings.TrimRight(nonEmptyOr(cfg.APIBase, "https://api.github.com"), "/")
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, apiBase+"/repos/"+slug+"/releases/latest", nil)
	if err != nil {
		return ReleaseInfo{}, httpx.Fail(502, "检查更新失败："+err.Error(), "upstream_error")
	}
	req.Header.Set("User-Agent", "heinote-updater")
	req.Header.Set("Accept", "application/vnd.github+json")
	resp, err := client.Do(req)
	if err != nil {
		return ReleaseInfo{}, httpx.Fail(502, fmt.Sprintf("检查更新失败：无法访问 GitHub（%v）。", err), "upstream_error")
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound {
		return ReleaseInfo{}, httpx.Fail(404, "仓库尚无已发布的 Release。", "not_found")
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return ReleaseInfo{}, httpx.Fail(502, fmt.Sprintf("检查更新失败：GitHub 返回 %d。", resp.StatusCode), "upstream_error")
	}
	var rel struct {
		TagName string `json:"tag_name"`
		Name    string `json:"name"`
		Body    string `json:"body"`
		Assets  []struct {
			Name               string `json:"name"`
			BrowserDownloadURL string `json:"browser_download_url"`
			Digest             string `json:"digest"`
		} `json:"assets"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 2*1024*1024)).Decode(&rel); err != nil {
		return ReleaseInfo{}, httpx.Fail(502, "检查更新失败：上游响应无效。", "upstream_error")
	}
	var assetURL, assetSHA *string
	for _, a := range rel.Assets {
		if reRuntimeAsset.MatchString(a.Name) {
			u := a.BrowserDownloadURL
			assetURL = &u
			if a.Digest != "" {
				d := strings.TrimPrefix(strings.TrimPrefix(a.Digest, "sha256:"), "SHA256:")
				assetSHA = &d
			}
			break
		}
	}
	return ReleaseInfo{
		Tag:         rel.TagName,
		Name:        nonEmptyOr(rel.Name, rel.TagName),
		Notes:       rel.Body,
		Asset:       assetURL,
		AssetSHA256: assetSHA,
		Newer:       NewerVersion(rel.TagName, cfg.Version),
	}, nil
}

// ValidateUploadHeaders validates direct runtime upload tag & sha256 headers.
func ValidateUploadHeaders(cfg UpdateConfig, tag, sha string) (string, string, error) {
	if os.Getenv("HEINOTE_DESKTOP_MODE") == "1" {
		return "", "", httpx.Fail(409, "桌面版请点击系统托盘或菜单栏中的「检查更新」完成升级。", "desktop_managed_update")
	}
	cleanTag := strings.TrimSpace(tag)
	cleanSha := strings.ToLower(strings.TrimSpace(sha))
	if !reValidUpdateTag.MatchString(cleanTag) {
		return "", "", httpx.Fail(400, "X-HeiNote-Update-Tag 格式无效（需形如 v1.2.3）。", "bad_request")
	}
	if !reHex64.MatchString(cleanSha) {
		return "", "", httpx.Fail(400, "X-HeiNote-Update-Sha256 必须为 64 位十六进制摘要。", "bad_request")
	}
	if UpdateStatus(cfg).Status == "running" {
		return "", "", httpx.Fail(409, "已有更新任务进行中。", "conflict")
	}
	if !NewerVersion(cleanTag, cfg.Version) {
		return "", "", httpx.Fail(409, "当前已是最新版本。", "conflict")
	}
	return cleanTag, cleanSha, nil
}

// BackupPreUpdateDB creates a hot SQLite snapshot under update-log/ using VACUUM INTO.
func BackupPreUpdateDB(st *store.Store, dataDir string) error {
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
	if st != nil {
		if err := st.WithLock(func() error {
			_, err := st.DB.Exec("VACUUM INTO ?", dst)
			return err
		}); err != nil {
			return err
		}
	}
	PrunePreUpdateBackups(dataDir, PreUpdateBackupsKept)
	return nil
}

func resolveUpdateRunnerPath(cfg UpdateConfig) (runner string, respawnCWD string) {
	if p := strings.TrimSpace(cfg.RunnerPath); p != "" {
		return p, nonEmptyOr(cfg.RepoRoot, filepath.Dir(filepath.Dir(p)))
	}
	if p := strings.TrimSpace(os.Getenv("HEINOTE_UPDATE_RUNNER_PATH")); p != "" {
		return p, nonEmptyOr(cfg.RepoRoot, filepath.Dir(filepath.Dir(p)))
	}
	if exe, err := os.Executable(); err == nil && exe != "" {
		cwd, _ := os.Getwd()
		return exe, nonEmptyOr(cfg.RepoRoot, nonEmptyOr(cwd, filepath.Dir(exe)))
	}
	return "", cfg.RepoRoot
}

func defaultSpawnRunner(cfg UpdateConfig, st UpdateState, localArchive string) (int, error) {
	runner, respawnCWD := resolveUpdateRunnerPath(cfg)
	if runner == "" {
		return 0, httpx.Fail(501, "未配置自动更新执行器，请手动升级。", "update_runner_unavailable")
	}
	inContainer := ""
	if _, err := os.Stat("/.dockerenv"); err == nil || os.Getenv("KUBERNETES_SERVICE_HOST") != "" || os.Getenv("HEINOTE_UPDATE_IN_CONTAINER") != "" {
		inContainer = "1"
	}
	var cmd *exec.Cmd
	if strings.HasSuffix(runner, ".mjs") || strings.HasSuffix(runner, ".js") {
		cmd = exec.Command("node", runner)
	} else if exe, err := os.Executable(); err == nil && runner == exe {
		cmd = exec.Command(runner, "--apply-update")
	} else {
		cmd = exec.Command(runner)
	}
	detachCmd(cmd)
	cmd.Env = append(os.Environ(),
		"HEINOTE_DATA_DIR="+cfg.DataDir,
		"HEINOTE_UPDATE_ASSET="+st.AssetURL,
		"HEINOTE_UPDATE_LOCAL_ARCHIVE="+localArchive,
		"HEINOTE_UPDATE_SHA256="+st.AssetSHA256,
		"HEINOTE_UPDATE_TAG="+st.Version,
		"HEINOTE_UPDATE_PORT="+strconv.Itoa(st.Port),
		"HEINOTE_UPDATE_IN_CONTAINER="+inContainer,
		"HEINOTE_UPDATE_PPID="+strconv.Itoa(os.Getpid()),
		"HEINOTE_RESPAWN_CWD="+respawnCWD,
		"HEINOTE_UPDATE_TEST_MODE="+os.Getenv("HEINOTE_UPDATE_TEST_MODE"),
		"HEINOTE_UPDATE_SKIP_NPM="+os.Getenv("HEINOTE_UPDATE_SKIP_NPM"),
	)
	if err := cmd.Start(); err != nil {
		return 0, err
	}
	pid := cmd.Process.Pid
	_ = cmd.Process.Release()
	return pid, nil
}

func startUpdateRunner(cfg UpdateConfig, next UpdateState, localArchive string) (UpdateState, error) {
	_ = WriteUpdateState(cfg.DataDir, next)
	spawner := cfg.SpawnRunner
	if spawner == nil {
		spawner = defaultSpawnRunner
	}
	pid, err := spawner(cfg, next, localArchive)
	if err != nil {
		next.Status = "failed"
		next.Error = fmt.Sprintf("启动更新进程失败：%v", err)
		next.FinishedAt = httpx.NowISO()
		_ = WriteUpdateState(cfg.DataDir, next)
		return next, err
	}
	next.PID = pid
	_ = WriteUpdateState(cfg.DataDir, next)
	return next, nil
}

// ApplyUploadedUpdate triggers an update from an already-verified local archive.
func ApplyUploadedUpdate(st *store.Store, cfg UpdateConfig, port int, tag, archivePath, sha string) (UpdateState, error) {
	cleanTag, cleanSha, err := ValidateUploadHeaders(cfg, tag, sha)
	if err != nil {
		return UpdateState{}, err
	}
	CleanStaging(cfg.DataDir, archivePath)
	if err := BackupPreUpdateDB(st, cfg.DataDir); err != nil {
		return UpdateState{}, err
	}
	next := UpdateState{
		Status: "running", Step: "verify", Version: cleanTag,
		StartedAt: httpx.NowISO(), AssetSHA256: cleanSha, Port: port,
	}
	return startUpdateRunner(cfg, next, archivePath)
}

// ApplyUpdate checks for a newer GitHub release and launches the update runner.
func ApplyUpdate(ctx context.Context, st *store.Store, cfg UpdateConfig, port int) (UpdateState, error) {
	if os.Getenv("HEINOTE_DESKTOP_MODE") == "1" {
		return UpdateState{}, httpx.Fail(409, "桌面版请点击系统托盘或菜单栏中的「检查更新」完成升级。", "desktop_managed_update")
	}
	if UpdateStatus(cfg).Status == "running" {
		return UpdateState{}, httpx.Fail(409, "已有更新任务进行中。", "conflict")
	}
	rel, err := CheckUpdate(ctx, cfg)
	if err != nil {
		return UpdateState{}, err
	}
	if !rel.Newer {
		return UpdateState{}, httpx.Fail(409, "当前已是最新版本。", "conflict")
	}
	if rel.Asset == nil || *rel.Asset == "" {
		return UpdateState{}, httpx.Fail(409, fmt.Sprintf("版本 %s 未提供自动更新产物，请手动升级。", rel.Tag), "conflict")
	}
	CleanStaging(cfg.DataDir, "")
	if err := BackupPreUpdateDB(st, cfg.DataDir); err != nil {
		return UpdateState{}, err
	}
	sha := ""
	if rel.AssetSHA256 != nil {
		sha = *rel.AssetSHA256
	}
	next := UpdateState{
		Status: "running", Step: "download", Version: rel.Tag,
		StartedAt: httpx.NowISO(), AssetURL: *rel.Asset, AssetSHA256: sha, Port: port,
	}
	return startUpdateRunner(cfg, next, "")
}

// UpdateStatus returns current update status, reconciling container restart hand-offs.
func UpdateStatus(cfg UpdateConfig) UpdateState {
	st := ReadUpdateState(cfg.DataDir)
	if st.Status == "running" && (st.Step == "restart" || st.Step == "check") &&
		NormalizeVersion(st.Version) == NormalizeVersion(cfg.Version) {
		st.Status = "applied"
		st.Step = "check"
		st.FinishedAt = httpx.NowISO()
		_ = WriteUpdateState(cfg.DataDir, st)
		PruneOldVersions(cfg.DataDir)
		PrunePreUpdateBackups(cfg.DataDir, PreUpdateBackupsKept)
	}
	return st
}

// ReconcileUpdateOnBoot finishes any pending restart hand-off and cleans stale artifacts.
func ReconcileUpdateOnBoot(cfg UpdateConfig) UpdateState {
	st := UpdateStatus(cfg)
	if st.Status != "running" {
		PruneOldVersions(cfg.DataDir)
		PrunePreUpdateBackups(cfg.DataDir, PreUpdateBackupsKept)
		PruneOldCLICache(cfg.DataDir, cfg.Version)
		PruneOldAndroidCache(cfg.DataDir, cfg.Version)
	}
	return st
}
