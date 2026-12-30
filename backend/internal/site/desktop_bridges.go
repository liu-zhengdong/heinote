package site

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
)

// DesktopUpdateStatus mirrors server/desktop-update.ts DesktopUpdateStatus.
type DesktopUpdateStatus struct {
	Managed         bool   `json:"managed"`
	CurrentVersion  string `json:"currentVersion"`
	LauncherVersion string `json:"launcherVersion"`
	State           string `json:"state"`
	Available       bool   `json:"available"`
	LatestVersion   string `json:"latestVersion,omitempty"`
	Mode            string `json:"mode,omitempty"`
	Staged          bool   `json:"staged"`
	Error           string `json:"error,omitempty"`
}

// DesktopUpdateBridge abstracts desktop launcher update controls so desktop/ can
// either bind in-process or talk to the legacy loopback HTTP control server.
type DesktopUpdateBridge interface {
	Enabled() bool
	GetStatus(ctx context.Context) *DesktopUpdateStatus
	GetStagedChangelog(ctx context.Context) []ChangelogRelease
	TriggerCheck(ctx context.Context) (DesktopUpdateStatus, error)
	TriggerApply(ctx context.Context) (DesktopUpdateStatus, int, error)
}

// DesktopStorageStatus mirrors server/desktop-storage.ts DesktopStorageStatus.
type DesktopStorageStatus struct {
	Managed          bool   `json:"managed"`
	Supported        bool   `json:"supported"`
	CurrentDir       string `json:"currentDir"`
	DefaultDir       string `json:"defaultDir"`
	IsCustom         bool   `json:"isCustom"`
	DataBytes        int64  `json:"dataBytes"`
	FreeBytes        int64  `json:"freeBytes"`
	State            string `json:"state"`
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

// DesktopStorageInspectResult mirrors server/desktop-storage.ts DesktopStorageInspectResult.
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

// DesktopStoragePickResult mirrors server/desktop-storage.ts DesktopStoragePickResult.
type DesktopStoragePickResult struct {
	Cancelled    bool   `json:"cancelled"`
	Path         string `json:"path,omitempty"`
	SuggestedDir string `json:"suggestedDir,omitempty"`
	NonEmpty     bool   `json:"nonEmpty,omitempty"`
	Error        string `json:"error,omitempty"`
}

// DesktopStorageBridge abstracts desktop storage directory management.
type DesktopStorageBridge interface {
	Enabled() bool
	GetStatus(ctx context.Context) (DesktopStorageStatus, error)
	Inspect(ctx context.Context, targetDir string) (DesktopStorageInspectResult, error)
	PickFolder(ctx context.Context) (DesktopStoragePickResult, error)
	OpenCurrentDir(ctx context.Context) error
	Migrate(ctx context.Context, targetDir string) (DesktopStorageStatus, int, error)
}

// LocalFileSummary mirrors server/desktop-local-files.ts LocalFileSummaryDto.
type LocalFileSummary struct {
	ID       string `json:"id"`
	Path     string `json:"path"`
	Name     string `json:"name"`
	Dir      string `json:"dir"`
	OpenedAt string `json:"openedAt"`
	Exists   bool   `json:"exists"`
	Size     int64  `json:"size"`
	MtimeMs  int64  `json:"mtimeMs"`
}

// LocalFileDocument mirrors server/desktop-local-files.ts LocalFileDocumentDto.
type LocalFileDocument struct {
	LocalFileSummary
	Content string `json:"content"`
	Hash    string `json:"hash"`
}

// LocalFilePickResult mirrors server/desktop-local-files.ts LocalFilePickDto.
type LocalFilePickResult struct {
	Cancelled bool               `json:"cancelled"`
	Files     []LocalFileSummary `json:"files,omitempty"`
	Error     string             `json:"error,omitempty"`
}

// LocalFileSaveResult holds either a saved document or a 409 disk conflict.
type LocalFileSaveResult struct {
	OK       bool
	Conflict bool
	Error    string
	Doc      LocalFileDocument
	Disk     *LocalFileDocument
}

// DesktopLocalFilesBridge abstracts desktop local Markdown file direct editing.
type DesktopLocalFilesBridge interface {
	Enabled() bool
	List(ctx context.Context) ([]LocalFileSummary, error)
	Pick(ctx context.Context) (LocalFilePickResult, error)
	Read(ctx context.Context, id string) (LocalFileDocument, error)
	Save(ctx context.Context, id, content, expectedHash string, force bool) (LocalFileSaveResult, error)
	Close(ctx context.Context, id string) (bool, error)
	Reveal(ctx context.Context, id string) error
	ReadAsset(ctx context.Context, id, ref string) ([]byte, string, error)
	ImportPayload(ctx context.Context, id string, markdown *string) (DesktopMarkdownImportInput, error)
}

func normalizeControlBase(raw string) string {
	trimmed := strings.TrimRight(strings.TrimSpace(raw), "/")
	if trimmed == "" {
		return ""
	}
	u, err := url.Parse(trimmed)
	if err != nil || u.Scheme != "http" {
		return ""
	}
	h := strings.ToLower(u.Hostname())
	if h != "127.0.0.1" && h != "localhost" && h != "::1" {
		return ""
	}
	return u.Scheme + "://" + u.Host
}

type desktopControlClient struct {
	base   string
	secret string
	client *http.Client
}

func newControlClient(controlURL, secret string, client *http.Client) *desktopControlClient {
	base := normalizeControlBase(controlURL)
	sec := strings.TrimSpace(secret)
	if base == "" || len(sec) < 16 {
		return nil
	}
	if client == nil {
		client = &http.Client{}
	}
	return &desktopControlClient{base: base, secret: sec, client: client}
}

func (c *desktopControlClient) do(ctx context.Context, method, path string, timeout time.Duration, body any) (*http.Response, error) {
	reqCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	var r io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			return nil, err
		}
		r = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(reqCtx, method, c.base+path, r)
	if err != nil {
		return nil, err
	}
	req.Header.Set("X-Desktop-Secret", c.secret)
	req.Header.Set("Accept", "application/json")
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	return c.client.Do(req)
}

func parseControlError(body []byte, fallback string) string {
	var p struct {
		Error string `json:"error"`
	}
	if json.Unmarshal(body, &p) == nil && strings.TrimSpace(p.Error) != "" {
		return strings.TrimSpace(p.Error)
	}
	return fallback
}

func asAPIOrUnreachable(err error, msg string) error {
	var apiErr *httpx.APIError
	if errors.As(err, &apiErr) {
		return apiErr
	}
	return httpx.Fail(503, msg, "desktop_control_unreachable")
}

// --- HTTP DesktopUpdateBridge ---

type httpDesktopUpdateBridge struct {
	ctrl *desktopControlClient
}

// NewHTTPDesktopUpdateBridge constructs a loopback HTTP bridge (or disabled stub if unconfigured).
func NewHTTPDesktopUpdateBridge(controlURL, secret string, client *http.Client) DesktopUpdateBridge {
	return &httpDesktopUpdateBridge{ctrl: newControlClient(controlURL, secret, client)}
}

func (b *httpDesktopUpdateBridge) Enabled() bool { return b.ctrl != nil }

func (b *httpDesktopUpdateBridge) GetStatus(ctx context.Context) *DesktopUpdateStatus {
	if b.ctrl == nil {
		return nil
	}
	resp, err := b.ctrl.do(ctx, http.MethodGet, "/desktop/update/status", 1500*time.Millisecond, nil)
	if err != nil {
		return nil
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil
	}
	var st DesktopUpdateStatus
	if json.NewDecoder(io.LimitReader(resp.Body, 256*1024)).Decode(&st) != nil {
		return nil
	}
	return &st
}

func (b *httpDesktopUpdateBridge) GetStagedChangelog(ctx context.Context) []ChangelogRelease {
	if b.ctrl == nil {
		return nil
	}
	resp, err := b.ctrl.do(ctx, http.MethodGet, "/desktop/update/changelog", 1500*time.Millisecond, nil)
	if err != nil {
		return nil
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 1024*1024))
	if err != nil {
		return nil
	}
	return SanitizeChangelogReleases(raw)
}

func (b *httpDesktopUpdateBridge) TriggerCheck(ctx context.Context) (DesktopUpdateStatus, error) {
	if b.ctrl == nil {
		return DesktopUpdateStatus{}, httpx.Fail(409, "当前运行环境不是受桌面启动器托管的实例。", "desktop_update_unavailable")
	}
	resp, err := b.ctrl.do(ctx, http.MethodPost, "/desktop/update/check", 5*time.Second, nil)
	if err != nil {
		return DesktopUpdateStatus{}, asAPIOrUnreachable(err, "无法连接桌面启动器控制服务，请稍后重试。")
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return DesktopUpdateStatus{}, httpx.Fail(502, fmt.Sprintf("桌面启动器返回 HTTP %d。", resp.StatusCode), "desktop_control_error")
	}
	var st DesktopUpdateStatus
	if err := json.NewDecoder(io.LimitReader(resp.Body, 256*1024)).Decode(&st); err != nil {
		return DesktopUpdateStatus{}, httpx.Fail(502, "桌面启动器返回格式无效。", "desktop_control_error")
	}
	return st, nil
}

func (b *httpDesktopUpdateBridge) TriggerApply(ctx context.Context) (DesktopUpdateStatus, int, error) {
	if b.ctrl == nil {
		return DesktopUpdateStatus{}, 0, httpx.Fail(409, "当前运行环境不是受桌面启动器托管的实例。", "desktop_update_unavailable")
	}
	resp, err := b.ctrl.do(ctx, http.MethodPost, "/desktop/update/apply", 5*time.Second, nil)
	if err != nil {
		return DesktopUpdateStatus{}, 0, asAPIOrUnreachable(err, "无法连接桌面启动器控制服务，请稍后重试。")
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 256*1024))
	if resp.StatusCode == http.StatusConflict {
		var st DesktopUpdateStatus
		if json.Unmarshal(raw, &st) != nil {
			st = DesktopUpdateStatus{Managed: true, State: "applying", Available: true}
		}
		return st, http.StatusConflict, nil
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return DesktopUpdateStatus{}, resp.StatusCode, httpx.Fail(502, fmt.Sprintf("桌面启动器返回 HTTP %d。", resp.StatusCode), "desktop_control_error")
	}
	var st DesktopUpdateStatus
	_ = json.Unmarshal(raw, &st)
	return st, resp.StatusCode, nil
}

// --- HTTP DesktopStorageBridge ---

type httpDesktopStorageBridge struct {
	ctrl        *desktopControlClient
	fallbackDir string
}

// NewHTTPDesktopStorageBridge constructs a loopback HTTP storage bridge (or disabled stub).
func NewHTTPDesktopStorageBridge(controlURL, secret, dataDir string, client *http.Client) DesktopStorageBridge {
	return &httpDesktopStorageBridge{ctrl: newControlClient(controlURL, secret, client), fallbackDir: dataDir}
}

func (b *httpDesktopStorageBridge) Enabled() bool { return b.ctrl != nil }

func storageUpgradeErr() error {
	return httpx.Fail(501, "当前桌面端启动器版本较旧，请安装新版桌面安装包以支持应用内更改存储位置。", "desktop_launcher_upgrade_required")
}

func (b *httpDesktopStorageBridge) GetStatus(ctx context.Context) (DesktopStorageStatus, error) {
	if b.ctrl == nil {
		return DesktopStorageStatus{Managed: false, Supported: false, FreeBytes: -1, State: "idle"}, nil
	}
	resp, err := b.ctrl.do(ctx, http.MethodGet, "/desktop/storage/status", 4*time.Second, nil)
	if err != nil {
		return DesktopStorageStatus{
			Managed: true, Supported: true, CurrentDir: b.fallbackDir, DefaultDir: b.fallbackDir,
			FreeBytes: -1, State: "error", Error: "无法连接桌面启动器控制服务",
		}, nil
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound {
		return DesktopStorageStatus{
			Managed: true, Supported: false, CurrentDir: b.fallbackDir, DefaultDir: b.fallbackDir,
			FreeBytes: -1, State: "idle",
		}, nil
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return DesktopStorageStatus{
			Managed: true, Supported: true, CurrentDir: b.fallbackDir, DefaultDir: b.fallbackDir,
			FreeBytes: -1, State: "error", Error: fmt.Sprintf("无法读取桌面存储状态（HTTP %d）", resp.StatusCode),
		}, nil
	}
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 256*1024))
	var st DesktopStorageStatus
	_ = json.Unmarshal(raw, &st)
	var rawMap map[string]any
	_ = json.Unmarshal(raw, &rawMap)
	st.Managed = true
	if _, has := rawMap["supported"]; !has {
		st.Supported = true
	}
	return st, nil
}

func (b *httpDesktopStorageBridge) Inspect(ctx context.Context, targetDir string) (DesktopStorageInspectResult, error) {
	if b.ctrl == nil {
		return DesktopStorageInspectResult{}, httpx.Fail(409, "当前运行环境不是受桌面启动器托管的实例。", "desktop_storage_unavailable")
	}
	resp, err := b.ctrl.do(ctx, http.MethodPost, "/desktop/storage/inspect", 6*time.Second, map[string]string{"targetDir": targetDir})
	if err != nil {
		return DesktopStorageInspectResult{}, asAPIOrUnreachable(err, "无法连接桌面启动器控制服务，请稍后重试。")
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound {
		return DesktopStorageInspectResult{}, storageUpgradeErr()
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return DesktopStorageInspectResult{}, httpx.Fail(502, fmt.Sprintf("桌面启动器返回 HTTP %d。", resp.StatusCode), "desktop_control_error")
	}
	var out DesktopStorageInspectResult
	_ = json.NewDecoder(io.LimitReader(resp.Body, 256*1024)).Decode(&out)
	return out, nil
}

func (b *httpDesktopStorageBridge) PickFolder(ctx context.Context) (DesktopStoragePickResult, error) {
	if b.ctrl == nil {
		return DesktopStoragePickResult{}, httpx.Fail(409, "当前运行环境不是受桌面启动器托管的实例。", "desktop_storage_unavailable")
	}
	resp, err := b.ctrl.do(ctx, http.MethodPost, "/desktop/storage/pick", 310*time.Second, nil)
	if err != nil {
		return DesktopStoragePickResult{}, asAPIOrUnreachable(err, "无法连接桌面启动器控制服务，请稍后重试。")
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound {
		return DesktopStoragePickResult{}, storageUpgradeErr()
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return DesktopStoragePickResult{}, httpx.Fail(502, fmt.Sprintf("桌面启动器返回 HTTP %d。", resp.StatusCode), "desktop_control_error")
	}
	var out DesktopStoragePickResult
	_ = json.NewDecoder(io.LimitReader(resp.Body, 256*1024)).Decode(&out)
	return out, nil
}

func (b *httpDesktopStorageBridge) OpenCurrentDir(ctx context.Context) error {
	if b.ctrl == nil {
		return httpx.Fail(409, "当前运行环境不是受桌面启动器托管的实例。", "desktop_storage_unavailable")
	}
	resp, err := b.ctrl.do(ctx, http.MethodPost, "/desktop/storage/open", 4*time.Second, nil)
	if err != nil {
		return asAPIOrUnreachable(err, "无法连接桌面启动器控制服务，请稍后重试。")
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound {
		return storageUpgradeErr()
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		raw, _ := io.ReadAll(io.LimitReader(resp.Body, 64*1024))
		return httpx.Fail(502, parseControlError(raw, fmt.Sprintf("打开数据目录失败（HTTP %d）。", resp.StatusCode)), "desktop_control_error")
	}
	return nil
}

func (b *httpDesktopStorageBridge) Migrate(ctx context.Context, targetDir string) (DesktopStorageStatus, int, error) {
	if b.ctrl == nil {
		return DesktopStorageStatus{}, 0, httpx.Fail(409, "当前运行环境不是受桌面启动器托管的实例。", "desktop_storage_unavailable")
	}
	resp, err := b.ctrl.do(ctx, http.MethodPost, "/desktop/storage/migrate", 10*time.Second, map[string]string{"targetDir": targetDir})
	if err != nil {
		return DesktopStorageStatus{}, 0, asAPIOrUnreachable(err, "无法连接桌面启动器控制服务，请稍后重试。")
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 256*1024))
	if resp.StatusCode == http.StatusNotFound {
		return DesktopStorageStatus{}, resp.StatusCode, storageUpgradeErr()
	}
	if resp.StatusCode == http.StatusBadRequest {
		return DesktopStorageStatus{}, resp.StatusCode, httpx.Fail(400, parseControlError(raw, "目标目录不符合迁移要求。"), "invalid_storage_target")
	}
	if resp.StatusCode == http.StatusConflict {
		return DesktopStorageStatus{}, resp.StatusCode, httpx.Fail(409, parseControlError(raw, "桌面端正在迁移数据或执行更新，请稍后再试。"), "conflict")
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return DesktopStorageStatus{}, resp.StatusCode, httpx.Fail(502, fmt.Sprintf("桌面启动器返回 HTTP %d。", resp.StatusCode), "desktop_control_error")
	}
	var st DesktopStorageStatus
	_ = json.Unmarshal(raw, &st)
	return st, resp.StatusCode, nil
}
