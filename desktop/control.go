package main

import (
	"context"
	"net/http"
	"path/filepath"

	"github.com/liu-zhengdong/heinote/backend"
)

// The public HTTP handlers authenticate requests. These adapters only run the
// host operations and map host errors to the existing wire contract.
type (
	DesktopUpdateStatus          = backend.DesktopUpdateStatus
	DesktopStorageStatus         = backend.DesktopStorageStatus
	DesktopStorageInspectResult  = backend.DesktopStorageInspect
	DesktopStoragePickResult     = backend.DesktopStoragePick
	LocalFileSummary             = backend.LocalFileSummary
	LocalFileDocument            = backend.LocalFileDocument
	desktopMarkdownAttachment    = backend.DesktopMarkdownAttach
	desktopMarkdownImportPayload = backend.DesktopMarkdownInput
)

type updateBridge struct{ app *DesktopApp }

func (b updateBridge) Enabled() bool { return true }
func (b updateBridge) GetStatus(context.Context) *DesktopUpdateStatus {
	st := b.app.desktopUpdateStatus()
	return &st
}
func (b updateBridge) GetStagedChangelog(context.Context) []backend.ChangelogRelease {
	if dir := b.app.stagedUpdateDir(); dir != "" {
		return backend.LoadChangelogFromFile(filepath.Join(dir, "changelog.json"))
	}
	return nil
}
func (b updateBridge) TriggerCheck(context.Context) (DesktopUpdateStatus, error) {
	return b.app.triggerCheckFromUI(), nil
}
func (b updateBridge) TriggerApply(context.Context) (DesktopUpdateStatus, int, error) {
	st, code := b.app.triggerApplyFromUI()
	return st, code, nil
}

type storageBridge struct{ app *DesktopApp }

func (b storageBridge) Enabled() bool { return true }
func (b storageBridge) GetStatus(context.Context) (DesktopStorageStatus, error) {
	return b.app.desktopStorageStatus(), nil
}
func (b storageBridge) Inspect(_ context.Context, target string) (DesktopStorageInspectResult, error) {
	return ValidateTargetDataDir(b.app.currentDataDir(), target), nil
}
func (b storageBridge) PickFolder(context.Context) (DesktopStoragePickResult, error) {
	return pickFolderDialog(filepath.Dir(b.app.currentDataDir())), nil
}
func (b storageBridge) OpenCurrentDir(context.Context) error {
	if err := b.app.openCurrentDataDir(); err != nil {
		return backend.DesktopError(502, err.Error(), "desktop_control_error")
	}
	return nil
}
func (b storageBridge) Migrate(_ context.Context, target string) (DesktopStorageStatus, int, error) {
	return b.app.triggerStorageMigrateFromUI(target)
}

type filesBridge struct{ mgr *LocalFilesManager }

func localFileError(code int, err error) error {
	if err == nil {
		return nil
	}
	switch code {
	case http.StatusNotFound:
		return backend.DesktopError(code, err.Error(), "not_found")
	case http.StatusRequestEntityTooLarge:
		return backend.DesktopError(code, err.Error(), "payload_too_large")
	default:
		return backend.DesktopError(502, err.Error(), "desktop_control_error")
	}
}
func (b filesBridge) Enabled() bool                                    { return b.mgr != nil }
func (b filesBridge) List(context.Context) ([]LocalFileSummary, error) { return b.mgr.List(), nil }
func (b filesBridge) Pick(context.Context) (backend.LocalFilePickResult, error) {
	paths, cancelled, err := pickMarkdownFilesDialog()
	if err != nil {
		return backend.LocalFilePickResult{Error: err.Error()}, nil
	}
	if cancelled || len(paths) == 0 {
		return backend.LocalFilePickResult{Cancelled: true}, nil
	}
	return backend.LocalFilePickResult{Files: b.mgr.Register(paths)}, nil
}
func (b filesBridge) Read(_ context.Context, id string) (LocalFileDocument, error) {
	doc, code, err := b.mgr.Read(id)
	return doc, localFileError(code, err)
}
func (b filesBridge) Save(_ context.Context, id, content, expectedHash string, force bool) (backend.LocalFileSaveResult, error) {
	doc, code, err := b.mgr.Save(id, content, expectedHash, force)
	if code == http.StatusConflict {
		return backend.LocalFileSaveResult{Conflict: true, Error: err.Error(), Disk: &doc}, nil
	}
	return backend.LocalFileSaveResult{OK: err == nil, Doc: doc}, localFileError(code, err)
}
func (b filesBridge) Close(_ context.Context, id string) (bool, error) { return b.mgr.Close(id), nil }
func (b filesBridge) Reveal(_ context.Context, id string) error {
	return localFileError(b.mgr.Reveal(id))
}
func (b filesBridge) ReadAsset(_ context.Context, id, ref string) ([]byte, string, error) {
	data, mime, code, err := b.mgr.ReadAsset(id, ref)
	if err != nil {
		if code >= 500 {
			return nil, "", localFileError(code, err)
		}
		return nil, "", backend.DesktopError(code, err.Error(), "local_asset_error")
	}
	return data, mime, nil
}
func (b filesBridge) ImportPayload(_ context.Context, id string, markdown *string) (backend.DesktopMarkdownInput, error) {
	var content string
	if markdown != nil {
		content = *markdown
	}
	payload, code, err := b.mgr.BuildImportPayload(id, content, markdown != nil)
	return payload, localFileError(code, err)
}
