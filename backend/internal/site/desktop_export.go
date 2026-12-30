package site

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

const (
	desktopDialogTimeout       = 5 * time.Minute
	desktopRevealTimeout       = 10 * time.Second
	desktopDefaultMaxSaveBytes = 512 * 1024 * 1024
	desktopMaxRevealEntries    = 128
)

var (
	reCtrlChars       = regexp.MustCompile(`[\x00-\x1f\x7f]`)
	reWinInvalidChars = regexp.MustCompile(`[<>:"/\\|?*]`)
	reExportExt       = regexp.MustCompile(`(\.[A-Za-z0-9]{1,16})$`)
	reWinExt          = regexp.MustCompile(`\.([A-Za-z0-9]{1,12})$`)
	reReservedWinName = regexp.MustCompile(`(?i)^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$`)
	reMacCancelCode   = regexp.MustCompile(`\(-128\)\s*$`)
	reMacCancelMsg    = regexp.MustCompile(`user cancell?ed\.?\s*$`)
)

// DesktopSaveDialogResult represents the user's native Save As dialog choice.
type DesktopSaveDialogResult struct {
	Cancelled bool
	Path      string
}

// DesktopExportRunner abstracts native Save-As picker and file-manager reveal
// so desktop/ can inject Wails native dialogs directly in-process.
type DesktopExportRunner interface {
	PickSavePath(ctx context.Context, defaultFileName, initialDir string) (DesktopSaveDialogResult, error)
	RevealPath(ctx context.Context, filePath string) error
}

// DesktopExportSaved matches server/desktop-export.ts DesktopExportSavedDto.
type DesktopExportSaved struct {
	Saved       bool   `json:"saved"`
	Cancelled   bool   `json:"cancelled"`
	Path        string `json:"path"`
	FileName    string `json:"fileName"`
	Bytes       int64  `json:"bytes"`
	RevealToken string `json:"revealToken"`
}

// DesktopExportCancelled matches server/desktop-export.ts DesktopExportCancelledDto.
type DesktopExportCancelled struct {
	Saved     bool `json:"saved"`
	Cancelled bool `json:"cancelled"`
}

// SanitizeExportFileName strips control chars, separators, invalid Windows chars, and reserved device names.
func SanitizeExportFileName(raw, fallback string) string {
	if fallback == "" {
		fallback = "export"
	}
	stripped := reCtrlChars.ReplaceAllString(raw, "")
	parts := strings.FieldsFunc(stripped, func(r rune) bool { return r == '/' || r == '\\' })
	if len(parts) == 0 {
		return fallback
	}
	base := strings.TrimSpace(reWinInvalidChars.ReplaceAllString(parts[len(parts)-1], "-"))
	base = strings.TrimRight(base, ". ")
	if base == "" || base == "." || base == ".." {
		return fallback
	}
	ext := ""
	if m := reExportExt.FindStringSubmatch(base); len(m) == 2 {
		ext = m[1]
	}
	stem := strings.TrimSuffix(base, ext)
	if reReservedWinName.MatchString(stem) {
		stem = "_" + stem
	}
	maxStem := 180 - len(ext)
	if maxStem < 1 {
		maxStem = 1
	}
	if len([]rune(stem)) > maxStem {
		stem = strings.TrimRight(string([]rune(stem)[:maxStem]), ". ")
		if stem == "" {
			stem = "export"
		}
	}
	return stem + ext
}

// IsStrictLocalMachineRequest checks that the request has no proxy forwarding headers
// and originates from the local machine (loopback or own LAN interface, for Wails WebView).
func IsStrictLocalMachineRequest(r *http.Request) bool {
	if r.Header.Get("X-Forwarded-For") != "" || r.Header.Get("Forwarded") != "" || r.Header.Get("X-Real-IP") != "" {
		return false
	}
	return httpx.IsLocalMachineAddress(r.RemoteAddr, requestLocalAddr(r))
}

func escapeAppleScriptString(value string) string {
	s := reCtrlChars.ReplaceAllString(value, "")
	s = strings.ReplaceAll(s, `\`, `\\`)
	return strings.ReplaceAll(s, `"`, `\"`)
}

// BuildMacSaveDialogScript builds the osascript Save-As script matching server/desktop-export.ts.
func BuildMacSaveDialogScript(defaultFileName, initialDir string) string {
	safeName := escapeAppleScriptString(SanitizeExportFileName(defaultFileName, "export"))
	parts := []string{
		`choose file name with prompt "另存为"`,
		`default name "` + safeName + `"`,
	}
	dir := strings.TrimSpace(initialDir)
	if dir != "" {
		parts = append(parts, `default location (POSIX file "`+escapeAppleScriptString(dir)+`" as alias)`)
	}
	return "POSIX path of (" + strings.Join(parts, " ") + ")"
}

// IsMacDialogCancelled reports whether an osascript stderr represents user cancellation.
func IsMacDialogCancelled(message string) bool {
	lower := strings.ToLower(message)
	return reMacCancelCode.MatchString(lower) || reMacCancelMsg.MatchString(lower)
}

// BuildWindowsSaveDialogSpec builds the PowerShell SaveFileDialog script and env vars.
func BuildWindowsSaveDialogSpec(defaultFileName, initialDir string) (string, map[string]string) {
	safeName := SanitizeExportFileName(defaultFileName, "export")
	ext := ""
	if m := reWinExt.FindStringSubmatch(safeName); len(m) == 2 {
		ext = strings.ToLower(m[1])
	}
	filter := "所有文件 (*.*)|*.*"
	if ext != "" {
		filter = fmt.Sprintf("%s 文件 (*.%s)|*.%s|所有文件 (*.*)|*.*", strings.ToUpper(ext), ext, ext)
	}
	script := strings.Join([]string{
		`[Console]::OutputEncoding = [System.Text.Encoding]::UTF8`,
		`Add-Type -AssemblyName System.Windows.Forms`,
		`[System.Windows.Forms.Application]::EnableVisualStyles()`,
		`$dlg = New-Object System.Windows.Forms.SaveFileDialog`,
		`$dlg.Title = '另存为'`,
		`$dlg.OverwritePrompt = $true`,
		`$dlg.AddExtension = $true`,
		`if ($env:HEINOTE_EXPORT_NAME) { $dlg.FileName = $env:HEINOTE_EXPORT_NAME }`,
		`if ($env:HEINOTE_EXPORT_EXT) { $dlg.DefaultExt = $env:HEINOTE_EXPORT_EXT }`,
		`if ($env:HEINOTE_EXPORT_FILTER) { $dlg.Filter = $env:HEINOTE_EXPORT_FILTER }`,
		`if ($env:HEINOTE_EXPORT_DIR -and (Test-Path -LiteralPath $env:HEINOTE_EXPORT_DIR)) { $dlg.InitialDirectory = $env:HEINOTE_EXPORT_DIR }`,
		`$owner = New-Object System.Windows.Forms.Form`,
		`$owner.TopMost = $true`,
		`$owner.StartPosition = 'CenterScreen'`,
		`$owner.ShowInTaskbar = $false`,
		`$result = $dlg.ShowDialog($owner)`,
		`$owner.Dispose()`,
		`if ($result -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Write($dlg.FileName) }`,
	}, "; ")
	env := map[string]string{
		"HEINOTE_EXPORT_NAME":   safeName,
		"HEINOTE_EXPORT_EXT":    ext,
		"HEINOTE_EXPORT_FILTER": filter,
	}
	if dir := strings.TrimSpace(initialDir); dir != "" {
		env["HEINOTE_EXPORT_DIR"] = dir
	}
	return script, env
}

type osDesktopExportRunner struct{}

// NewDesktopExportRunner returns the default OS-native save-dialog and reveal runner.
func NewDesktopExportRunner() DesktopExportRunner { return osDesktopExportRunner{} }

func isExistingDir(p string) bool {
	if p == "" {
		return false
	}
	info, err := os.Stat(p)
	return err == nil && info.IsDir()
}

func (osDesktopExportRunner) PickSavePath(ctx context.Context, defaultFileName, initialDir string) (DesktopSaveDialogResult, error) {
	dir := ""
	if isExistingDir(initialDir) {
		dir = initialDir
	}
	runCtx, cancel := context.WithTimeout(ctx, desktopDialogTimeout)
	defer cancel()
	switch runtime.GOOS {
	case "darwin":
		script := BuildMacSaveDialogScript(defaultFileName, dir)
		cmd := exec.CommandContext(runCtx, "osascript", "-e", script)
		var out, stderr bytes.Buffer
		cmd.Stdout, cmd.Stderr = &out, &stderr
		if err := cmd.Run(); err != nil {
			if errors.Is(runCtx.Err(), context.DeadlineExceeded) || IsMacDialogCancelled(stderr.String()) {
				return DesktopSaveDialogResult{Cancelled: true}, nil
			}
			msg := strings.TrimSpace(stderr.String())
			if msg == "" {
				msg = err.Error()
			}
			return DesktopSaveDialogResult{}, httpx.Fail(500, "打开保存对话框失败："+msg, "desktop_dialog_failed")
		}
		chosen := strings.TrimRight(out.String(), "\r\n")
		if chosen == "" {
			return DesktopSaveDialogResult{Cancelled: true}, nil
		}
		return DesktopSaveDialogResult{Cancelled: false, Path: chosen}, nil
	case "windows":
		script, extraEnv := BuildWindowsSaveDialogSpec(defaultFileName, dir)
		cmd := exec.CommandContext(runCtx, "powershell.exe", "-NoProfile", "-NonInteractive", "-STA", "-Command", script)
		cmd.Env = append(os.Environ(), envMapToSlice(extraEnv)...)
		var out, stderr bytes.Buffer
		cmd.Stdout, cmd.Stderr = &out, &stderr
		if err := cmd.Run(); err != nil {
			if errors.Is(runCtx.Err(), context.DeadlineExceeded) {
				return DesktopSaveDialogResult{Cancelled: true}, nil
			}
			msg := strings.TrimSpace(stderr.String())
			if msg == "" {
				msg = err.Error()
			}
			return DesktopSaveDialogResult{}, httpx.Fail(500, "打开保存对话框失败："+msg, "desktop_dialog_failed")
		}
		chosen := strings.TrimRight(out.String(), "\r\n")
		if chosen == "" {
			return DesktopSaveDialogResult{Cancelled: true}, nil
		}
		return DesktopSaveDialogResult{Cancelled: false, Path: chosen}, nil
	default:
		return DesktopSaveDialogResult{}, httpx.Fail(501, "当前桌面平台暂不支持原生保存对话框。", "desktop_dialog_unsupported")
	}
}

func (osDesktopExportRunner) RevealPath(ctx context.Context, filePath string) error {
	runCtx, cancel := context.WithTimeout(ctx, desktopRevealTimeout)
	defer cancel()
	switch runtime.GOOS {
	case "darwin":
		return exec.CommandContext(runCtx, "open", "-R", filePath).Run()
	case "windows":
		err := exec.CommandContext(runCtx, "explorer.exe", "/select,"+filePath).Run()
		if err != nil && errors.Is(err, exec.ErrNotFound) {
			return err
		}
		return nil
	default:
		return httpx.Fail(501, "当前桌面平台暂不支持打开所在文件夹。", "desktop_reveal_unsupported")
	}
}

func envMapToSlice(m map[string]string) []string {
	out := make([]string, 0, len(m))
	for k, v := range m {
		out = append(out, k+"="+v)
	}
	return out
}

type desktopExportHandler struct {
	svc               *Service
	enabled           bool
	runner            DesktopExportRunner
	maxBytes          int64
	defaultDir        string
	mu                sync.Mutex
	lastExportDir     string
	dialogOpen        bool
	accountExportBusy bool
	revealOrder       []string
	revealAllowlist   map[string]string
}

func newDesktopExportHandler(svc *Service) *desktopExportHandler {
	runner := svc.deps.DesktopExportRunner
	if runner == nil {
		runner = osDesktopExportRunner{}
	}
	maxBytes := svc.deps.DesktopExportMaxBytes
	if maxBytes <= 0 {
		maxBytes = desktopDefaultMaxSaveBytes
	}
	return &desktopExportHandler{
		svc:             svc,
		enabled:         svc.deps.DesktopExportEnabled,
		runner:          runner,
		maxBytes:        maxBytes,
		defaultDir:      svc.deps.DesktopExportDefaultDir,
		revealAllowlist: map[string]string{},
	}
}

func (h *desktopExportHandler) requireDesktopOwner(r *http.Request) (store.Actor, error) {
	who, err := h.svc.requireAdmin(r)
	if err != nil {
		return store.Actor{}, err
	}
	if h.svc.sessionUser(r) == nil || who.TokenID != "" {
		return store.Actor{}, httpx.Fail(403, "桌面端原生保存仅限本机登录会话调用。", "forbidden")
	}
	if !h.enabled {
		return store.Actor{}, httpx.Fail(409, "当前运行环境不是受桌面启动器托管的实例。", "desktop_export_unavailable")
	}
	if !IsStrictLocalMachineRequest(r) {
		return store.Actor{}, httpx.Fail(403, "桌面端原生保存仅限本机客户端调用。", "desktop_loopback_required")
	}
	return who, nil
}

func (h *desktopExportHandler) resolveInitialDir() string {
	h.mu.Lock()
	last := h.lastExportDir
	h.mu.Unlock()
	if isExistingDir(last) {
		return last
	}
	if isExistingDir(h.defaultDir) {
		return h.defaultDir
	}
	if home, err := os.UserHomeDir(); err == nil {
		dl := filepath.Join(home, "Downloads")
		if isExistingDir(dl) {
			return dl
		}
		if isExistingDir(home) {
			return home
		}
	}
	return ""
}

func (h *desktopExportHandler) chooseTargetPath(ctx context.Context, defaultFileName string) (string, error) {
	h.mu.Lock()
	if h.dialogOpen {
		h.mu.Unlock()
		return "", httpx.Fail(409, "已有另存为窗口正在等待确认，请先完成或取消。", "desktop_dialog_busy")
	}
	h.dialogOpen = true
	h.mu.Unlock()
	defer func() {
		h.mu.Lock()
		h.dialogOpen = false
		h.mu.Unlock()
	}()
	picked, err := h.runner.PickSavePath(ctx, defaultFileName, h.resolveInitialDir())
	if err != nil {
		return "", err
	}
	if picked.Cancelled || strings.TrimSpace(picked.Path) == "" {
		return "", nil
	}
	return filepath.Abs(strings.TrimSpace(picked.Path))
}

func (h *desktopExportHandler) registerSavedPath(targetPath string) string {
	resolved, err := filepath.Abs(targetPath)
	if err != nil {
		resolved = targetPath
	}
	token := httpx.NewUUID()
	h.mu.Lock()
	defer h.mu.Unlock()
	h.lastExportDir = filepath.Dir(resolved)
	for len(h.revealOrder) >= desktopMaxRevealEntries {
		oldest := h.revealOrder[0]
		h.revealOrder = h.revealOrder[1:]
		delete(h.revealAllowlist, oldest)
	}
	h.revealOrder = append(h.revealOrder, token)
	h.revealAllowlist[token] = resolved
	return token
}

func writeFileAtomically(targetPath string, writer func(w io.Writer) error) (int64, error) {
	dir := filepath.Dir(targetPath)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return 0, err
	}
	tmpPath := filepath.Join(dir, ".heinote-export-"+httpx.NewUUID()+".tmp")
	f, err := os.OpenFile(tmpPath, os.O_CREATE|os.O_WRONLY|os.O_EXCL, 0o644)
	if err != nil {
		return 0, err
	}
	if err := writer(f); err != nil {
		_ = f.Close()
		_ = os.Remove(tmpPath)
		return 0, err
	}
	_ = f.Sync()
	if err := f.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return 0, err
	}
	info, err := os.Stat(tmpPath)
	if err != nil {
		_ = os.Remove(tmpPath)
		return 0, err
	}
	if err := os.Rename(tmpPath, targetPath); err != nil {
		_ = os.Remove(tmpPath)
		return 0, err
	}
	return info.Size(), nil
}

func moveTempFileToTarget(srcPath, targetPath string) error {
	dir := filepath.Dir(targetPath)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	if err := os.Rename(srcPath, targetPath); err == nil {
		if runtime.GOOS != "windows" {
			_ = os.Chmod(targetPath, 0o644)
		}
		return nil
	}
	// Cross-device fallback: copy into sibling temp file then rename.
	src, err := os.Open(srcPath)
	if err != nil {
		return err
	}
	defer src.Close()
	if _, err := writeFileAtomically(targetPath, func(w io.Writer) error {
		_, err := io.Copy(w, src)
		return err
	}); err != nil {
		return err
	}
	_ = os.Remove(srcPath)
	return nil
}

func isValidExportStoredPath(p string) bool {
	if p == "" || len(p) > 320 {
		return false
	}
	if !strings.HasPrefix(p, "files/") && !strings.HasPrefix(p, "chat/") {
		return false
	}
	if strings.Contains(p, "..") || strings.Contains(p, `\`) {
		return false
	}
	segs := strings.Split(p, "/")
	for _, s := range segs {
		if s == "" || s == "." || s == ".." {
			return false
		}
	}
	return true
}

func (h *desktopExportHandler) register(mux *http.ServeMux) {
	handleErr(mux, "POST /api/admin/desktop-export/save", h.handleSaveUpload)
	handleErr(mux, "POST /api/admin/desktop-export/account", h.handleSaveAccount)
	handleErr(mux, "POST /api/admin/desktop-export/file", h.handleSaveStoredFile)
	handleErr(mux, "POST /api/admin/desktop-export/reveal", h.handleReveal)
}

func (h *desktopExportHandler) handleSaveUpload(w http.ResponseWriter, r *http.Request) error {
	if _, err := h.requireDesktopOwner(r); err != nil {
		return err
	}
	name := r.URL.Query().Get("name")
	if name == "" {
		rawHdr := r.Header.Get("X-File-Name")
		if dec, err := url.PathUnescape(rawHdr); err == nil {
			name = dec
		} else {
			name = rawHdr
		}
	}
	defaultName := SanitizeExportFileName(name, "export.bin")
	tmpPath := filepath.Join(os.TempDir(), "heinote-export-"+httpx.NewUUID()+".tmp")
	f, err := os.OpenFile(tmpPath, os.O_CREATE|os.O_WRONLY|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()
	n, copyErr := io.Copy(f, io.LimitReader(r.Body, h.maxBytes+1))
	_ = f.Sync()
	closeErr := f.Close()
	if copyErr != nil {
		return httpx.Fail(400, "导出传输已中断。", "bad_request")
	}
	if closeErr != nil {
		return closeErr
	}
	if n > h.maxBytes {
		return httpx.Fail(413, "导出文件超出大小上限。", "too_large")
	}
	targetPath, err := h.chooseTargetPath(r.Context(), defaultName)
	if err != nil {
		return err
	}
	if targetPath == "" {
		httpx.WriteJSON(w, http.StatusOK, DesktopExportCancelled{Saved: false, Cancelled: true})
		return nil
	}
	if err := moveTempFileToTarget(tmpPath, targetPath); err != nil {
		return err
	}
	cleanup = false
	token := h.registerSavedPath(targetPath)
	httpx.WriteJSON(w, http.StatusOK, DesktopExportSaved{
		Saved: true, Cancelled: false, Path: targetPath, FileName: filepath.Base(targetPath),
		Bytes: n, RevealToken: token,
	})
	return nil
}

func (h *desktopExportHandler) handleSaveAccount(w http.ResponseWriter, r *http.Request) error {
	who, err := h.requireDesktopOwner(r)
	if err != nil {
		return err
	}
	var body struct {
		Space *string `json:"space"`
	}
	if err := decodeStrictJSON(r, 16*1024, &body); err != nil {
		return err
	}
	onlyScope := ""
	if body.Space != nil {
		sp := strings.TrimSpace(*body.Space)
		if sp == "" || len(sp) > 256 {
			return badReq("空间参数无效。")
		}
		if err := h.svc.deps.Store.WithLock(func() error {
			var scopeErr error
			onlyScope, scopeErr = h.svc.deps.Store.ScopeQ(h.svc.deps.Store.DB, who, sp, false)
			return scopeErr
		}); err != nil {
			return err
		}
	}
	if h.svc.deps.WriteAccountExport == nil {
		return httpx.Fail(501, "未配置账号导出模块。", "export_unavailable")
	}
	h.mu.Lock()
	busy := h.accountExportBusy
	h.mu.Unlock()
	if busy {
		return httpx.Fail(429, "你已有一个导出任务正在进行，请等待完成后重试。", "export_busy")
	}
	defaultName := fmt.Sprintf("notes-export-%s.zip", h.svc.deps.Now().UTC().Format("2006-01-02"))
	targetPath, err := h.chooseTargetPath(r.Context(), defaultName)
	if err != nil {
		return err
	}
	if targetPath == "" {
		httpx.WriteJSON(w, http.StatusOK, DesktopExportCancelled{Saved: false, Cancelled: true})
		return nil
	}
	h.mu.Lock()
	if h.accountExportBusy {
		h.mu.Unlock()
		return httpx.Fail(429, "你已有一个导出任务正在进行，请等待完成后重试。", "export_busy")
	}
	h.accountExportBusy = true
	h.mu.Unlock()
	defer func() {
		h.mu.Lock()
		h.accountExportBusy = false
		h.mu.Unlock()
	}()
	bytesWritten, err := writeFileAtomically(targetPath, func(out io.Writer) error {
		return h.svc.deps.WriteAccountExport(out, who, onlyScope)
	})
	if err != nil {
		return err
	}
	token := h.registerSavedPath(targetPath)
	httpx.WriteJSON(w, http.StatusOK, DesktopExportSaved{
		Saved: true, Cancelled: false, Path: targetPath, FileName: filepath.Base(targetPath),
		Bytes: bytesWritten, RevealToken: token,
	})
	return nil
}

func (h *desktopExportHandler) handleSaveStoredFile(w http.ResponseWriter, r *http.Request) error {
	who, err := h.requireDesktopOwner(r)
	if err != nil {
		return err
	}
	var body struct {
		Scope string `json:"scope"`
		Path  string `json:"path"`
		Name  string `json:"name"`
	}
	if err := decodeStrictJSON(r, 32*1024, &body); err != nil {
		return err
	}
	if body.Scope == "" {
		body.Scope = "personal"
	}
	if !isValidExportStoredPath(body.Path) || len(body.Name) > 255 {
		return badReq("附件路径无效。")
	}
	var scope string
	if err := h.svc.deps.Store.WithLock(func() error {
		var scopeErr error
		scope, scopeErr = h.svc.deps.Store.ScopeQ(h.svc.deps.Store.DB, who, body.Scope, false)
		return scopeErr
	}); err != nil {
		return err
	}
	meta, err := h.svc.deps.Store.Files.Stat(scope, body.Path)
	if err != nil {
		return err
	}
	if meta == nil {
		return httpx.Fail(404, "附件不存在。", "not_found")
	}
	suggested := SanitizeExportFileName(nonEmptyOr(body.Name, filepath.Base(body.Path)), "attachment")
	targetPath, err := h.chooseTargetPath(r.Context(), suggested)
	if err != nil {
		return err
	}
	if targetPath == "" {
		httpx.WriteJSON(w, http.StatusOK, DesktopExportCancelled{Saved: false, Cancelled: true})
		return nil
	}
	src, err := os.Open(meta.Location)
	if err != nil {
		return httpx.Fail(404, "附件不存在。", "not_found")
	}
	defer src.Close()
	bytesWritten, err := writeFileAtomically(targetPath, func(out io.Writer) error {
		_, err := io.Copy(out, src)
		return err
	})
	if err != nil {
		return err
	}
	token := h.registerSavedPath(targetPath)
	httpx.WriteJSON(w, http.StatusOK, DesktopExportSaved{
		Saved: true, Cancelled: false, Path: targetPath, FileName: filepath.Base(targetPath),
		Bytes: bytesWritten, RevealToken: token,
	})
	return nil
}

func (h *desktopExportHandler) handleReveal(w http.ResponseWriter, r *http.Request) error {
	if _, err := h.requireDesktopOwner(r); err != nil {
		return err
	}
	var body struct {
		Token string `json:"token"`
		Path  string `json:"path"`
	}
	if err := decodeStrictJSON(r, 16*1024, &body); err != nil {
		return err
	}
	tok := strings.TrimSpace(body.Token)
	rawPath := strings.TrimSpace(body.Path)
	if tok == "" && rawPath == "" {
		return badReq("需要提供文件定位凭证。")
	}
	targetPath := ""
	h.mu.Lock()
	if tok != "" {
		targetPath = h.revealAllowlist[tok]
	} else if cand, err := filepath.Abs(rawPath); err == nil {
		for _, allowed := range h.revealAllowlist {
			if allowed == cand {
				targetPath = allowed
				break
			}
		}
	}
	h.mu.Unlock()
	if targetPath == "" {
		return httpx.Fail(403, "仅允许定位本次会话通过小黑笔记导出的文件。", "reveal_not_allowed")
	}
	if _, err := os.Stat(targetPath); err != nil {
		return httpx.Fail(404, "导出的文件已被移动或删除。", "not_found")
	}
	if err := h.runner.RevealPath(r.Context(), targetPath); err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"ok": true, "path": targetPath})
	return nil
}
