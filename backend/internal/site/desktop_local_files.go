package site

import (
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

type httpDesktopLocalFilesBridge struct {
	ctrl *desktopControlClient
}

// NewHTTPDesktopLocalFilesBridge constructs a loopback HTTP local-files bridge (or disabled stub).
func NewHTTPDesktopLocalFilesBridge(controlURL, secret string, client *http.Client) DesktopLocalFilesBridge {
	return &httpDesktopLocalFilesBridge{ctrl: newControlClient(controlURL, secret, client)}
}

func (b *httpDesktopLocalFilesBridge) Enabled() bool { return b.ctrl != nil }

func localFilesUnavailErr() error {
	return httpx.Fail(409, "当前运行环境不支持本地 Markdown 文件直连。", "desktop_local_files_unavailable")
}

func (b *httpDesktopLocalFilesBridge) List(ctx context.Context) ([]LocalFileSummary, error) {
	if b.ctrl == nil {
		return []LocalFileSummary{}, nil
	}
	resp, err := b.ctrl.do(ctx, http.MethodGet, "/desktop/local-files", 4*time.Second, nil)
	if err != nil {
		return nil, asAPIOrUnreachable(err, "无法连接桌面端本地文件服务，请稍后重试。")
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound {
		return []LocalFileSummary{}, nil
	}
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1024*1024))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, httpx.Fail(502, parseControlError(raw, "读取本地文件列表失败。"), "desktop_control_error")
	}
	var p struct {
		Files []LocalFileSummary `json:"files"`
	}
	_ = json.Unmarshal(raw, &p)
	if p.Files == nil {
		return []LocalFileSummary{}, nil
	}
	return p.Files, nil
}

func (b *httpDesktopLocalFilesBridge) Pick(ctx context.Context) (LocalFilePickResult, error) {
	if b.ctrl == nil {
		return LocalFilePickResult{}, localFilesUnavailErr()
	}
	resp, err := b.ctrl.do(ctx, http.MethodPost, "/desktop/local-files/pick", 310*time.Second, nil)
	if err != nil {
		return LocalFilePickResult{}, asAPIOrUnreachable(err, "无法连接桌面端本地文件服务，请稍后重试。")
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1024*1024))
	if resp.StatusCode == http.StatusNotFound {
		return LocalFilePickResult{}, httpx.Fail(501, "当前桌面端版本较旧，请更新桌面客户端。", "desktop_launcher_upgrade_required")
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return LocalFilePickResult{}, httpx.Fail(502, parseControlError(raw, "打开文件选择器失败。"), "desktop_control_error")
	}
	var out LocalFilePickResult
	_ = json.Unmarshal(raw, &out)
	return out, nil
}

func (b *httpDesktopLocalFilesBridge) Read(ctx context.Context, id string) (LocalFileDocument, error) {
	if b.ctrl == nil {
		return LocalFileDocument{}, localFilesUnavailErr()
	}
	resp, err := b.ctrl.do(ctx, http.MethodGet, "/desktop/local-files/read?id="+url.QueryEscape(id), 8*time.Second, nil)
	if err != nil {
		return LocalFileDocument{}, asAPIOrUnreachable(err, "无法连接桌面端本地文件服务，请稍后重试。")
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 8*1024*1024))
	if resp.StatusCode == http.StatusNotFound {
		return LocalFileDocument{}, httpx.Fail(404, parseControlError(raw, "未找到该本地文件。"), "not_found")
	}
	if resp.StatusCode == http.StatusRequestEntityTooLarge {
		return LocalFileDocument{}, httpx.Fail(413, parseControlError(raw, "本地 Markdown 文件过大。"), "payload_too_large")
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return LocalFileDocument{}, httpx.Fail(502, parseControlError(raw, "读取本地文件失败。"), "desktop_control_error")
	}
	var doc LocalFileDocument
	_ = json.Unmarshal(raw, &doc)
	return doc, nil
}

func (b *httpDesktopLocalFilesBridge) Save(ctx context.Context, id, content, expectedHash string, force bool) (LocalFileSaveResult, error) {
	if b.ctrl == nil {
		return LocalFileSaveResult{}, localFilesUnavailErr()
	}
	resp, err := b.ctrl.do(ctx, http.MethodPost, "/desktop/local-files/save", 10*time.Second, map[string]any{
		"id": id, "content": content, "expectedHash": expectedHash, "force": force,
	})
	if err != nil {
		return LocalFileSaveResult{}, asAPIOrUnreachable(err, "无法连接桌面端本地文件服务，请稍后重试。")
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 8*1024*1024))
	if resp.StatusCode == http.StatusConflict {
		var p struct {
			Error string             `json:"error"`
			Disk  *LocalFileDocument `json:"disk"`
		}
		if json.Unmarshal(raw, &p) == nil && p.Disk != nil {
			return LocalFileSaveResult{
				OK: false, Conflict: true, Error: nonEmptyOr(p.Error, "磁盘上的原文件已被外部修改。"), Disk: p.Disk,
			}, nil
		}
		return LocalFileSaveResult{}, httpx.Fail(409, parseControlError(raw, "磁盘上的原文件已被外部修改。"), "conflict")
	}
	if resp.StatusCode == http.StatusNotFound {
		return LocalFileSaveResult{}, httpx.Fail(404, parseControlError(raw, "未找到该本地文件。"), "not_found")
	}
	if resp.StatusCode == http.StatusRequestEntityTooLarge {
		return LocalFileSaveResult{}, httpx.Fail(413, parseControlError(raw, "保存内容超过上限。"), "payload_too_large")
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return LocalFileSaveResult{}, httpx.Fail(502, parseControlError(raw, "保存本地文件失败。"), "desktop_control_error")
	}
	var doc LocalFileDocument
	_ = json.Unmarshal(raw, &doc)
	return LocalFileSaveResult{OK: true, Doc: doc}, nil
}

func (b *httpDesktopLocalFilesBridge) Close(ctx context.Context, id string) (bool, error) {
	if b.ctrl == nil {
		return false, localFilesUnavailErr()
	}
	resp, err := b.ctrl.do(ctx, http.MethodPost, "/desktop/local-files/close", 4*time.Second, map[string]string{"id": id})
	if err != nil {
		return false, asAPIOrUnreachable(err, "无法连接桌面端本地文件服务，请稍后重试。")
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 64*1024))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return false, httpx.Fail(502, parseControlError(raw, "关闭本地文件失败。"), "desktop_control_error")
	}
	var p struct {
		Closed bool `json:"closed"`
	}
	_ = json.Unmarshal(raw, &p)
	return p.Closed, nil
}

func (b *httpDesktopLocalFilesBridge) Reveal(ctx context.Context, id string) error {
	if b.ctrl == nil {
		return localFilesUnavailErr()
	}
	resp, err := b.ctrl.do(ctx, http.MethodPost, "/desktop/local-files/reveal", 4*time.Second, map[string]string{"id": id})
	if err != nil {
		return asAPIOrUnreachable(err, "无法连接桌面端本地文件服务，请稍后重试。")
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 64*1024))
	if resp.StatusCode == http.StatusNotFound {
		return httpx.Fail(404, parseControlError(raw, "未找到该本地文件。"), "not_found")
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return httpx.Fail(502, parseControlError(raw, "定位本地文件失败。"), "desktop_control_error")
	}
	return nil
}

func (b *httpDesktopLocalFilesBridge) ReadAsset(ctx context.Context, id, ref string) ([]byte, string, error) {
	if b.ctrl == nil {
		return nil, "", localFilesUnavailErr()
	}
	q := "id=" + url.QueryEscape(id) + "&ref=" + url.QueryEscape(ref)
	resp, err := b.ctrl.do(ctx, http.MethodGet, "/desktop/local-files/asset?"+q, 10*time.Second, nil)
	if err != nil {
		return nil, "", asAPIOrUnreachable(err, "无法连接桌面端本地文件服务，请稍后重试。")
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 20*1024*1024))
	if err != nil {
		return nil, "", httpx.Fail(502, "读取本地图片失败。", "desktop_control_error")
	}
	if resp.StatusCode == 400 || resp.StatusCode == 403 || resp.StatusCode == 404 || resp.StatusCode == 413 {
		return nil, "", httpx.Fail(resp.StatusCode, parseControlError(raw, "无法读取本地图片。"), "local_asset_error")
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, "", httpx.Fail(502, parseControlError(raw, "读取本地图片失败。"), "desktop_control_error")
	}
	ct := nonEmptyOr(resp.Header.Get("Content-Type"), "application/octet-stream")
	return raw, ct, nil
}

func (b *httpDesktopLocalFilesBridge) ImportPayload(ctx context.Context, id string, markdown *string) (DesktopMarkdownImportInput, error) {
	if b.ctrl == nil {
		return DesktopMarkdownImportInput{}, localFilesUnavailErr()
	}
	reqBody := map[string]any{"id": id}
	if markdown != nil {
		reqBody["markdown"] = *markdown
	}
	resp, err := b.ctrl.do(ctx, http.MethodPost, "/desktop/local-files/import-payload", 15*time.Second, reqBody)
	if err != nil {
		return DesktopMarkdownImportInput{}, asAPIOrUnreachable(err, "无法连接桌面端本地文件服务，请稍后重试。")
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 24*1024*1024))
	if resp.StatusCode == http.StatusNotFound {
		return DesktopMarkdownImportInput{}, httpx.Fail(404, parseControlError(raw, "未找到该本地文件。"), "not_found")
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return DesktopMarkdownImportInput{}, httpx.Fail(502, parseControlError(raw, "读取导入内容失败。"), "desktop_control_error")
	}
	var out DesktopMarkdownImportInput
	if err := json.Unmarshal(raw, &out); err != nil {
		return DesktopMarkdownImportInput{}, httpx.Fail(502, "导入数据格式无效。", "desktop_control_error")
	}
	return out, nil
}

var reLocalFileID = regexp.MustCompile(`^lf_[a-f0-9]{8,32}$`)

const maxLocalMDChars = 4_000_000

func assertValidLocalFileID(raw string) (string, error) {
	v := strings.TrimSpace(raw)
	if !reLocalFileID.MatchString(v) {
		return "", httpx.Fail(400, "无效的本地文件标识。", "invalid_local_file_id")
	}
	return v, nil
}

func requestLocalAddr(r *http.Request) string {
	if addr, ok := r.Context().Value(http.LocalAddrContextKey).(net.Addr); ok && addr != nil {
		return addr.String()
	}
	return ""
}

func (s *Service) isLocalDesktopOwner(r *http.Request) *store.User {
	if s.DesktopLocalFiles == nil || !s.DesktopLocalFiles.Enabled() {
		return nil
	}
	if !httpx.IsLocalMachineAddress(r.RemoteAddr, requestLocalAddr(r)) {
		return nil
	}
	u := s.sessionUser(r)
	ownerID := ""
	if s.DesktopAuth != nil {
		ownerID = s.DesktopAuth.OwnerUserID()
	}
	if u == nil || ownerID == "" || u.ID != ownerID {
		return nil
	}
	return u
}

func (s *Service) requireLocalDesktopOwner(r *http.Request) (*store.User, error) {
	u := s.isLocalDesktopOwner(r)
	if u == nil {
		return nil, httpx.Fail(403, "仅本机桌面端主账号可访问本地文件。", "desktop_local_files_forbidden")
	}
	return u, nil
}

func (s *Service) registerDesktopLocalFileRoutes(mux *http.ServeMux) {
	handleErr(mux, "GET /api/desktop/local-files", s.handleLocalFilesList)
	handleErr(mux, "POST /api/desktop/local-files/pick", s.handleLocalFilesPick)
	handleErr(mux, "GET /api/desktop/local-files/{id}", s.handleLocalFileRead)
	handleErr(mux, "PUT /api/desktop/local-files/{id}", s.handleLocalFileSave)
	handleErr(mux, "DELETE /api/desktop/local-files/{id}", s.handleLocalFileClose)
	handleErr(mux, "POST /api/desktop/local-files/{id}/reveal", s.handleLocalFileReveal)
	handleErr(mux, "GET /api/desktop/local-files/{id}/asset", s.handleLocalFileAsset)
	handleErr(mux, "POST /api/desktop/local-files/{id}/import", s.handleLocalFileImport)
}

func (s *Service) handleLocalFilesList(w http.ResponseWriter, r *http.Request) error {
	w.Header().Set("Cache-Control", "no-store")
	if s.isLocalDesktopOwner(r) == nil {
		httpx.WriteJSON(w, http.StatusOK, map[string]any{"managed": false, "files": []LocalFileSummary{}})
		return nil
	}
	files, err := s.DesktopLocalFiles.List(r.Context())
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"managed": true, "files": files})
	return nil
}

func (s *Service) handleLocalFilesPick(w http.ResponseWriter, r *http.Request) error {
	if _, err := s.requireLocalDesktopOwner(r); err != nil {
		return err
	}
	w.Header().Set("Cache-Control", "no-store")
	res, err := s.DesktopLocalFiles.Pick(r.Context())
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusOK, res)
	return nil
}

func (s *Service) handleLocalFileRead(w http.ResponseWriter, r *http.Request) error {
	if _, err := s.requireLocalDesktopOwner(r); err != nil {
		return err
	}
	id, err := assertValidLocalFileID(r.PathValue("id"))
	if err != nil {
		return err
	}
	w.Header().Set("Cache-Control", "no-store")
	doc, err := s.DesktopLocalFiles.Read(r.Context(), id)
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusOK, doc)
	return nil
}

func (s *Service) handleLocalFileSave(w http.ResponseWriter, r *http.Request) error {
	if _, err := s.requireLocalDesktopOwner(r); err != nil {
		return err
	}
	id, err := assertValidLocalFileID(r.PathValue("id"))
	if err != nil {
		return err
	}
	var body struct {
		Content      *string `json:"content"`
		ExpectedHash string  `json:"expectedHash"`
		Force        bool    `json:"force"`
	}
	if err := decodeStrictJSON(r, 8*1024*1024, &body); err != nil {
		return err
	}
	if body.Content == nil || len(*body.Content) > maxLocalMDChars || len(body.ExpectedHash) > 128 {
		return badReq("保存内容无效或超过上限。")
	}
	w.Header().Set("Cache-Control", "no-store")
	res, err := s.DesktopLocalFiles.Save(r.Context(), id, *body.Content, body.ExpectedHash, body.Force)
	if err != nil {
		return err
	}
	if !res.OK {
		httpx.WriteJSON(w, http.StatusConflict, map[string]any{
			"code": "conflict", "error": res.Error, "conflict": true, "disk": res.Disk,
		})
		return nil
	}
	httpx.WriteJSON(w, http.StatusOK, res.Doc)
	return nil
}

func (s *Service) handleLocalFileClose(w http.ResponseWriter, r *http.Request) error {
	if _, err := s.requireLocalDesktopOwner(r); err != nil {
		return err
	}
	id, err := assertValidLocalFileID(r.PathValue("id"))
	if err != nil {
		return err
	}
	w.Header().Set("Cache-Control", "no-store")
	closed, err := s.DesktopLocalFiles.Close(r.Context(), id)
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"ok": true, "closed": closed})
	return nil
}

func (s *Service) handleLocalFileReveal(w http.ResponseWriter, r *http.Request) error {
	if _, err := s.requireLocalDesktopOwner(r); err != nil {
		return err
	}
	id, err := assertValidLocalFileID(r.PathValue("id"))
	if err != nil {
		return err
	}
	w.Header().Set("Cache-Control", "no-store")
	if err := s.DesktopLocalFiles.Reveal(r.Context(), id); err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"ok": true})
	return nil
}

func (s *Service) handleLocalFileAsset(w http.ResponseWriter, r *http.Request) error {
	if _, err := s.requireLocalDesktopOwner(r); err != nil {
		return err
	}
	id, err := assertValidLocalFileID(r.PathValue("id"))
	if err != nil {
		return err
	}
	ref := r.URL.Query().Get("ref")
	raw, ct, err := s.DesktopLocalFiles.ReadAsset(r.Context(), id, ref)
	if err != nil {
		return err
	}
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Type", ct)
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(raw)
	return nil
}

func (s *Service) handleLocalFileImport(w http.ResponseWriter, r *http.Request) error {
	owner, err := s.requireLocalDesktopOwner(r)
	if err != nil {
		return err
	}
	id, err := assertValidLocalFileID(r.PathValue("id"))
	if err != nil {
		return err
	}
	var body struct {
		Markdown *string `json:"markdown"`
	}
	if err := decodeStrictJSON(r, 8*1024*1024, &body); err != nil {
		return err
	}
	if body.Markdown != nil && len(*body.Markdown) > maxLocalMDChars {
		return badReq("Markdown 内容过长。")
	}
	payload, err := s.DesktopLocalFiles.ImportPayload(r.Context(), id, body.Markdown)
	if err != nil {
		return err
	}
	created, err := ImportDesktopMarkdownToPersonal(s.deps.Store, *owner, payload)
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusCreated, created)
	return nil
}
