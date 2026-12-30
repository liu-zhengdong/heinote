package site

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"

	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

func desktopProgressPayload(st DesktopUpdateStatus, appVersion string) map[string]any {
	if st.State == "error" {
		return map[string]any{"status": "failed", "error": st.Error}
	}
	if st.State != "applying" {
		return map[string]any{"status": "idle", "version": "v" + NormalizeVersion(appVersion)}
	}
	step := "download"
	if st.Staged {
		step = "switch"
	}
	out := map[string]any{"status": "running", "step": step}
	if st.LatestVersion != "" {
		out["version"] = "v" + NormalizeVersion(st.LatestVersion)
	}
	return out
}

func (s *Service) registerUpdateRoutes(mux *http.ServeMux) {
	handleErr(mux, "GET /api/admin/update-check", s.handleUpdateCheck)
	handleErr(mux, "GET /api/admin/desktop-update/status", s.handleDesktopUpdateStatus)
	handleErr(mux, "POST /api/admin/desktop-update/check", s.handleDesktopUpdateCheck)
	handleErr(mux, "POST /api/admin/desktop-update/apply", s.handleDesktopUpdateApply)
	handleErr(mux, "POST /api/admin/update-apply", s.handleUpdateApply)
	handleErr(mux, "POST /api/admin/update-upload", s.handleUpdateUpload)
	handleErr(mux, "GET /api/admin/update-status", s.handleUpdateStatus)
	s.registerDesktopStorageRoutes(mux)
}

func (s *Service) handleUpdateCheck(w http.ResponseWriter, r *http.Request) error {
	if _, err := s.requireAdmin(r); err != nil {
		return err
	}
	info, err := CheckUpdate(r.Context(), s.updates)
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusOK, info)
	return nil
}

func (s *Service) handleDesktopUpdateStatus(w http.ResponseWriter, r *http.Request) error {
	if _, err := s.requireAdmin(r); err != nil {
		return err
	}
	w.Header().Set("Cache-Control", "no-store")
	if s.DesktopUpdate == nil || !s.DesktopUpdate.Enabled() {
		httpx.WriteJSON(w, http.StatusOK, DesktopUpdateStatus{
			Managed: false, CurrentVersion: s.deps.AppVersion, State: "idle",
		})
		return nil
	}
	st := s.DesktopUpdate.GetStatus(r.Context())
	if st == nil {
		httpx.WriteJSON(w, http.StatusOK, DesktopUpdateStatus{
			Managed: true, CurrentVersion: s.deps.AppVersion, State: "error",
			Error: "无法连接桌面启动器控制服务",
		})
		return nil
	}
	httpx.WriteJSON(w, http.StatusOK, st)
	return nil
}

func (s *Service) handleDesktopUpdateCheck(w http.ResponseWriter, r *http.Request) error {
	if _, err := s.requireAdmin(r); err != nil {
		return err
	}
	w.Header().Set("Cache-Control", "no-store")
	st, err := s.DesktopUpdate.TriggerCheck(r.Context())
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusAccepted, st)
	return nil
}

func (s *Service) applyDesktopUpdate(r *http.Request, who store.Actor) (DesktopUpdateStatus, error) {
	st, code, err := s.DesktopUpdate.TriggerApply(r.Context())
	if err != nil {
		return DesktopUpdateStatus{}, err
	}
	if code == http.StatusConflict {
		return DesktopUpdateStatus{}, httpx.Fail(409, "桌面端正在执行更新，请稍候。", "conflict")
	}
	detail := "发起桌面端更新"
	if st.LatestVersion != "" {
		detail = "更新到 v" + NormalizeVersion(st.LatestVersion)
	}
	s.audit(who, "site.update", "site", "update", "桌面端版本更新", detail)
	return st, nil
}

func (s *Service) handleDesktopUpdateApply(w http.ResponseWriter, r *http.Request) error {
	who, err := s.requireAdmin(r)
	if err != nil {
		return err
	}
	w.Header().Set("Cache-Control", "no-store")
	st, err := s.applyDesktopUpdate(r, who)
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusAccepted, st)
	return nil
}

func (s *Service) handleUpdateApply(w http.ResponseWriter, r *http.Request) error {
	who, err := s.requireAdmin(r)
	if err != nil {
		return err
	}
	if s.DesktopUpdate != nil && s.DesktopUpdate.Enabled() {
		st, err := s.applyDesktopUpdate(r, who)
		if err != nil {
			return err
		}
		out := desktopProgressPayload(st, s.deps.AppVersion)
		out["startedAt"] = httpx.NowISO()
		httpx.WriteJSON(w, http.StatusAccepted, out)
		return nil
	}
	res, err := ApplyUpdate(r.Context(), s.deps.Store, s.updates, s.listenPort())
	if err != nil {
		return err
	}
	detail := "发起在线更新"
	if res.Version != "" {
		detail = "更新到 " + res.Version
	}
	s.audit(who, "site.update", "site", "update", "版本更新", detail)
	httpx.WriteJSON(w, http.StatusAccepted, res)
	return nil
}

func (s *Service) handleUpdateStatus(w http.ResponseWriter, r *http.Request) error {
	if _, err := s.requireAdmin(r); err != nil {
		return err
	}
	w.Header().Set("Cache-Control", "no-store")
	if s.DesktopUpdate != nil && s.DesktopUpdate.Enabled() {
		st := s.DesktopUpdate.GetStatus(r.Context())
		if st == nil {
			return httpx.Fail(503, "无法连接桌面启动器控制服务。", "desktop_control_unreachable")
		}
		httpx.WriteJSON(w, http.StatusOK, desktopProgressPayload(*st, s.deps.AppVersion))
		return nil
	}
	httpx.WriteJSON(w, http.StatusOK, UpdateStatus(s.updates))
	return nil
}

func (s *Service) handleUpdateUpload(w http.ResponseWriter, r *http.Request) error {
	who, err := s.requireAdmin(r)
	if err != nil {
		return err
	}
	if s.DesktopUpdate != nil && s.DesktopUpdate.Enabled() {
		return httpx.Fail(409, "桌面版请点击系统托盘或菜单栏中的「检查更新」完成升级。", "desktop_managed_update")
	}
	tag, expectedSha, err := ValidateUploadHeaders(s.updates, r.Header.Get("X-HeiNote-Update-Tag"), r.Header.Get("X-HeiNote-Update-Sha256"))
	if err != nil {
		return err
	}
	vDir := VersionsDir(s.deps.DataDir)
	if err := os.MkdirAll(vDir, 0o755); err != nil {
		return err
	}
	uploadDir, err := os.MkdirTemp(vDir, ".upload-")
	if err != nil {
		return err
	}
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.RemoveAll(uploadDir)
		}
	}()
	archivePath := filepath.Join(uploadDir, "runtime.tar.gz")
	f, err := os.OpenFile(archivePath, os.O_CREATE|os.O_WRONLY|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	const maxBytes = 64 * 1024 * 1024
	hasher := sha256.New()
	n, copyErr := io.Copy(io.MultiWriter(f, hasher), io.LimitReader(r.Body, maxBytes+1))
	closeErr := f.Close()
	if copyErr != nil {
		return httpx.Fail(400, "上传连接已中断。", "bad_request")
	}
	if closeErr != nil {
		return closeErr
	}
	if n > maxBytes {
		return httpx.Fail(413, "更新包超过 64 MiB 上限。", "payload_too_large")
	}
	if n == 0 {
		return httpx.Fail(400, "上传的更新包为空。", "bad_request")
	}
	actualSha := hex.EncodeToString(hasher.Sum(nil))
	if actualSha != expectedSha {
		return httpx.Fail(400, fmt.Sprintf("更新包 SHA-256 校验失败：期望 %s，实际 %s。", expectedSha, actualSha), "bad_request")
	}
	res, err := ApplyUploadedUpdate(s.deps.Store, s.updates, s.listenPort(), tag, archivePath, actualSha)
	if err != nil {
		return err
	}
	cleanup = false
	s.audit(who, "site.update", "site", "update", "直传版本更新", "直传并更新到 "+tag)
	httpx.WriteJSON(w, http.StatusAccepted, res)
	return nil
}

func (s *Service) registerDesktopStorageRoutes(mux *http.ServeMux) {
	handleErr(mux, "GET /api/admin/desktop-storage/status", s.handleStorageStatus)
	handleErr(mux, "POST /api/admin/desktop-storage/inspect", s.handleStorageInspect)
	handleErr(mux, "POST /api/admin/desktop-storage/pick", s.handleStoragePick)
	handleErr(mux, "POST /api/admin/desktop-storage/open", s.handleStorageOpen)
	handleErr(mux, "POST /api/admin/desktop-storage/migrate", s.handleStorageMigrate)
}

func (s *Service) handleStorageStatus(w http.ResponseWriter, r *http.Request) error {
	if _, err := s.requireAdmin(r); err != nil {
		return err
	}
	w.Header().Set("Cache-Control", "no-store")
	st, err := s.DesktopStorage.GetStatus(r.Context())
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusOK, st)
	return nil
}

func (s *Service) handleStorageInspect(w http.ResponseWriter, r *http.Request) error {
	if _, err := s.requireAdmin(r); err != nil {
		return err
	}
	w.Header().Set("Cache-Control", "no-store")
	var body struct {
		TargetDir string `json:"targetDir"`
	}
	_ = httpx.ReadJSONOptional(r, 64*1024, &body)
	res, err := s.DesktopStorage.Inspect(r.Context(), body.TargetDir)
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusOK, res)
	return nil
}

func (s *Service) handleStoragePick(w http.ResponseWriter, r *http.Request) error {
	if _, err := s.requireAdmin(r); err != nil {
		return err
	}
	w.Header().Set("Cache-Control", "no-store")
	res, err := s.DesktopStorage.PickFolder(r.Context())
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusOK, res)
	return nil
}

func (s *Service) handleStorageOpen(w http.ResponseWriter, r *http.Request) error {
	if _, err := s.requireAdmin(r); err != nil {
		return err
	}
	w.Header().Set("Cache-Control", "no-store")
	if err := s.DesktopStorage.OpenCurrentDir(r.Context()); err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"ok": true})
	return nil
}

func (s *Service) handleStorageMigrate(w http.ResponseWriter, r *http.Request) error {
	who, err := s.requireAdmin(r)
	if err != nil {
		return err
	}
	w.Header().Set("Cache-Control", "no-store")
	if s.deps.ImportActive != nil && s.deps.ImportActive() {
		return httpx.Fail(409, "当前有导入任务正在运行，请等待完成后再更改存储位置。", "import_running")
	}
	if s.deps.BackupRunning != nil && s.deps.BackupRunning() {
		return httpx.Fail(409, "当前有云端备份任务正在运行，请等待完成后再更改存储位置。", "backup_running")
	}
	var body struct {
		TargetDir string `json:"targetDir"`
	}
	_ = httpx.ReadJSONOptional(r, 64*1024, &body)
	st, code, err := s.DesktopStorage.Migrate(r.Context(), body.TargetDir)
	if err != nil {
		return err
	}
	target := nonEmptyOr(st.TargetDir, body.TargetDir)
	s.audit(who, "site.storage", "site", "storage", "迁移桌面端数据目录", s.deps.DataDir+" -> "+target)
	statusCode := http.StatusOK
	if code == http.StatusAccepted {
		statusCode = http.StatusAccepted
	}
	httpx.WriteJSON(w, statusCode, st)
	return nil
}
