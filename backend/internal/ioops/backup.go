package ioops

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

type backupClock struct {
	Hour   int `json:"hour"`
	Minute int `json:"minute"`
}

type backupConfig struct {
	Enabled    bool        `json:"enabled"`
	WebDAV     davConfig   `json:"webdav"`
	Schedule   backupClock `json:"schedule"`
	Retention  int         `json:"retention"`
	ChunkBytes int64       `json:"chunkBytes"`
}

func (c backupConfig) masked() row {
	return row{"enabled": c.Enabled, "schedule": c.Schedule, "retention": c.Retention, "chunkBytes": c.ChunkBytes,
		"webdav": row{"url": c.WebDAV.URL, "user": c.WebDAV.User, "passwordSet": c.WebDAV.Password != ""}}
}

func (c backupConfig) validate() error {
	if _, err := c.WebDAV.endpoint(); err != nil {
		return err
	}
	if c.WebDAV.User == "" {
		return httpx.Fail(400, "请填写 WebDAV 账号。")
	}
	if c.WebDAV.Password == "" {
		return httpx.Fail(400, "请填写 WebDAV 密码或应用专用密码。")
	}
	if utf8.RuneCountInString(c.WebDAV.URL) > 2048 || utf8.RuneCountInString(c.WebDAV.User) > 512 || utf8.RuneCountInString(c.WebDAV.Password) > 512 {
		return httpx.Fail(400, "WebDAV 配置过长。", "bad_request")
	}
	if c.Schedule.Hour < 0 || c.Schedule.Hour > 23 || c.Schedule.Minute < 0 || c.Schedule.Minute > 59 {
		return httpx.Fail(400, "执行时间必须是 00:00–23:59 之间的时刻。")
	}
	if c.Retention < 1 || c.Retention > 100 {
		return httpx.Fail(400, "保留份数必须是 1–100 的整数。")
	}
	if c.ChunkBytes < 4<<20 || c.ChunkBytes > 512<<20 {
		return httpx.Fail(400, "分片大小必须在 4–512 MiB 之间。")
	}
	return nil
}

type backupPending struct {
	ArchiveID string `json:"archiveId"`
	File      string `json:"file"`
	URL       string `json:"url"`
	User      string `json:"user"`
}

type backupStatus struct {
	Running        bool           `json:"running"`
	RunningSince   *string        `json:"runningSince"`
	LastStartedAt  *string        `json:"lastStartedAt"`
	LastFinishedAt *string        `json:"lastFinishedAt"`
	LastResult     *string        `json:"lastResult"`
	LastError      *string        `json:"lastError"`
	LastArchiveID  *string        `json:"lastArchiveId"`
	RemoteCount    *int           `json:"remoteCount"`
	Pending        *backupPending `json:"pending"`
}

type backupState struct {
	mu                         sync.Mutex
	dir, configFile, stateFile string
	config                     backupConfig
	status                     backupStatus
	stopping                   bool
	interrupt                  context.CancelFunc
	finished                   chan struct{}
}

// Config, backup archives and downloaded assets are published by same-directory
// rename. os.CreateTemp limits file access to the owner (including passwords).
func writeAtomicFile(path string, write func(*os.File) error) error {
	f, err := os.CreateTemp(filepath.Dir(path), "."+filepath.Base(path)+"-*.tmp")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	err = write(f)
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	return os.Rename(f.Name(), path)
}

func writeBackupJSON(path string, value any) error {
	return writeAtomicFile(path, func(f *os.File) error { return json.NewEncoder(f).Encode(value) })
}

func (b *backupState) initialize(dataDir string) {
	b.dir = filepath.Join(dataDir, "backups")
	b.configFile = filepath.Join(dataDir, "backup-config.json")
	b.stateFile = filepath.Join(b.dir, "state.json")
	b.config = backupConfig{Schedule: backupClock{Hour: 3}, Retention: 7, ChunkBytes: 128 << 20}
	if raw, err := os.ReadFile(b.configFile); err == nil {
		config := b.config
		if json.Unmarshal(raw, &config) == nil {
			config.WebDAV.URL = strings.TrimSpace(config.WebDAV.URL)
			config.WebDAV.User = strings.TrimSpace(config.WebDAV.User)
			b.config = config
		}
	}
	_ = os.MkdirAll(b.dir, 0700)
	entries, _ := os.ReadDir(b.dir)
	for _, entry := range entries {
		name := entry.Name()
		if strings.HasPrefix(name, "snapshot-") || strings.HasPrefix(name, ".notes-backup-") ||
			(strings.HasPrefix(name, ".upload-") || strings.HasPrefix(name, ".archive-") || strings.HasPrefix(name, ".state.json-")) && strings.HasSuffix(name, ".tmp") {
			_ = os.RemoveAll(filepath.Join(b.dir, name))
		}
	}
	if raw, err := os.ReadFile(b.stateFile); err == nil {
		var status backupStatus
		if json.Unmarshal(raw, &status) == nil {
			b.status = status
		}
	}
	if b.status.Running {
		b.status.Running, b.status.RunningSince = false, nil
		b.status.LastFinishedAt = new(httpx.NowISO())
		b.status.LastResult = new("interrupted")
		b.status.LastError = new("服务在上次备份完成前重启，该次记录为中断。")
		_ = writeBackupJSON(b.stateFile, b.status)
	}
}

func (s *Service) registerBackups(mux *http.ServeMux) {
	s.backupState.initialize(s.Store.DataDir)
	if s.BackupRetryDelays == nil {
		s.BackupRetryDelays = []time.Duration{5 * time.Second, 20 * time.Second, time.Minute}
	}
	for _, pattern := range []string{"GET /api/admin/backups", "PUT /api/admin/backups/settings", "POST /api/admin/backups/test", "POST /api/admin/backups/run"} {
		handle(mux, pattern, s.backupRequest)
	}
}

func (s *Service) backupRequest(w http.ResponseWriter, r *http.Request) error {
	var who *store.User
	if s.Admin != nil {
		user, err := s.Admin(r)
		if err != nil {
			return err
		}
		who = user
	} else if s.SessionUser != nil {
		who = s.SessionUser(r)
	}
	if who == nil {
		return httpx.Fail(401, "请先登录。", "unauthorized")
	}
	if who.SiteRole != "admin" || r.Header.Get("Authorization") != "" {
		return httpx.Fail(403, "需要站点管理员权限。", "forbidden")
	}
	b := &s.backupState
	switch r.URL.Path {
	case "/api/admin/backups/settings":
		config, detail, err := b.update(r, true)
		if err != nil {
			return err
		}
		if err = s.auditBackup(r, who, "backup.settings", detail); err != nil {
			return err
		}
		httpx.WriteJSON(w, 200, row{"config": config.masked()})
	case "/api/admin/backups/test":
		cfg, _, err := b.update(r, false)
		if err != nil {
			return err
		}
		httpx.WriteJSON(w, 200, s.testBackup(r.Context(), cfg.WebDAV))
	case "/api/admin/backups/run":
		if err := s.auditBackup(r, who, "backup.run", "手动触发备份"); err != nil {
			return err
		}
		result, err := s.runBackup(context.Background(), false)
		if err != nil {
			return httpx.Fail(502, err.Error(), backupFailureKind(err))
		}
		_, status := b.read()
		httpx.WriteJSON(w, 200, row{"result": result, "state": status})
	default:
		config, status := b.read()
		httpx.WriteJSON(w, 200, row{"config": config.masked(), "state": status})
	}
	return nil
}

func (s *Service) auditBackup(r *http.Request, who *store.User, action, detail string) error {
	if s.Audit != nil {
		s.Audit(r, action, row{"detail": detail, "targetType": "backup", "targetId": "webdav", "targetLabel": "WebDAV 备份"})
		return nil
	}
	_, err := s.Store.DB.Exec(`INSERT INTO admin_audit_logs(id,actor_id,actor_handle,action,target_type,target_id,target_label,detail,created_at)
 VALUES(?,?,?,?,'backup','webdav','WebDAV 备份',?,?)`, httpx.NewUUID(), who.ID, who.Handle, action, detail, httpx.NowISO())
	return err
}

func (b *backupState) read() (backupConfig, backupStatus) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.config, b.status
}

func (b *backupState) update(r *http.Request, save bool) (backupConfig, string, error) {
	var input map[string]json.RawMessage
	if err := httpx.ReadJSONOptional(r, 64<<10, &input); err != nil {
		return backupConfig{}, "", err
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	cfg := b.config
	cfg.WebDAV.Password = ""
	body, _ := json.Marshal(input)
	if err := json.Unmarshal(body, &cfg); err != nil {
		return cfg, "", httpx.Fail(400, "备份配置格式无效。", "bad_request")
	}
	cfg.WebDAV.URL = strings.TrimSpace(cfg.WebDAV.URL)
	cfg.WebDAV.User = strings.TrimSpace(cfg.WebDAV.User)
	if prev := b.config.WebDAV; cfg.WebDAV.Password == "" && prev.Password != "" {
		// A test request can override the URL as well as a saved setting.
		// Never forward retained credentials when the destination changes.
		from, oldErr := prev.endpoint()
		to, newErr := cfg.WebDAV.endpoint()
		if oldErr != nil || newErr != nil || from.Scheme != to.Scheme || !strings.EqualFold(from.Host, to.Host) {
			return cfg, "", httpx.Fail(400, "WebDAV 目标站点已更改，请重新填写密码。", "bad_request")
		}
		cfg.WebDAV.Password = prev.Password
	}
	if !save {
		return cfg, "", nil
	}
	if err := cfg.validate(); err != nil {
		return cfg, "", err
	}
	if err := writeBackupJSON(b.configFile, cfg); err != nil {
		return cfg, "", err
	}
	b.config = cfg
	detail := "更新备份配置"
	if _, ok := input["enabled"]; ok {
		detail = "自动备份=关闭"
		if cfg.Enabled {
			detail = "自动备份=开启"
		}
	}
	return cfg, detail, nil
}

func backupFailureKind(err error) string {
	var apiErr *httpx.APIError
	if errors.As(err, &apiErr) && (apiErr.Code == "auth" || apiErr.Code == "network") {
		return apiErr.Code
	}
	return "other"
}

func (s *Service) testBackup(ctx context.Context, cfg davConfig) row {
	if cfg.URL == "" {
		return row{"ok": false, "kind": "other", "error": "请先填写 WebDAV 地址。"}
	}
	result := row{"ok": true}
	if strings.HasPrefix(strings.ToLower(cfg.URL), "http://") {
		result["warning"] = "目标使用 http 明文传输凭据，建议改用 https。"
	}
	dav, err := s.newDAV(cfg)
	if err == nil {
		err = dav.ensure(ctx)
	}
	if err == nil {
		_, err = dav.list(ctx)
	}
	if err != nil {
		result["ok"], result["kind"], result["error"] = false, backupFailureKind(err), err.Error()
	}
	return result
}
