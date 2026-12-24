package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"testing"
)

func TestLocalFilesManagerLifecycleAndConflictGuard(t *testing.T) {
	baseDir := t.TempDir()
	workDir := t.TempDir()
	assetsDir := filepath.Join(workDir, "assets")
	if err := os.MkdirAll(assetsDir, 0o755); err != nil {
		t.Fatal(err)
	}
	imgBytes := []byte{0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A}
	if err := os.WriteFile(filepath.Join(assetsDir, "arch.png"), imgBytes, 0o644); err != nil {
		t.Fatal(err)
	}
	outsidePNG := filepath.Join(filepath.Dir(workDir), "escape.png")
	_ = os.WriteFile(outsidePNG, imgBytes, 0o644)
	defer os.Remove(outsidePNG)

	mdPath := filepath.Join(workDir, "设计说明.md")
	initialText := "---\ntitle: demo\n---\n\n# 设计说明\n\n第一段\n"
	if err := os.WriteFile(mdPath, []byte(initialText), 0o644); err != nil {
		t.Fatal(err)
	}

	mgr := NewLocalFilesManager(baseDir)
	added1 := mgr.Register([]string{mdPath, filepath.Join(workDir, "not-md.txt")})
	if len(added1) != 1 {
		t.Fatalf("expected 1 registered md file, got %d", len(added1))
	}
	fileID := added1[0].ID
	if added1[0].Path != mdPath || !added1[0].Exists {
		t.Fatalf("unexpected registered summary: %+v", added1[0])
	}

	// Re-registering the exact same file path must deduplicate and keep the same ID.
	added2 := mgr.Register([]string{mdPath})
	if len(added2) != 1 || added2[0].ID != fileID {
		t.Fatalf("expected deduplicated id %q, got %+v", fileID, added2)
	}
	if got := mgr.List(); len(got) != 1 {
		t.Fatalf("expected 1 entry in list after duplicate register, got %d", len(got))
	}

	// Persistence across restarts.
	reloadedMgr := NewLocalFilesManager(baseDir)
	if got := reloadedMgr.List(); len(got) != 1 || got[0].ID != fileID || got[0].Path != mdPath {
		t.Fatalf("expected persisted entry after reload, got %+v", got)
	}

	// Read live content & hash.
	doc, status, err := reloadedMgr.Read(fileID)
	if err != nil || status != http.StatusOK || doc.Content != initialText || doc.Hash == "" {
		t.Fatalf("unexpected Read result: status=%d err=%v doc=%+v", status, err, doc)
	}

	// Save back to original file on disk.
	updatedText := "---\ntitle: demo\n---\n\n# 设计说明\n\n修改后的段落\n"
	saved, status, err := reloadedMgr.Save(fileID, updatedText, doc.Hash, false)
	if err != nil || status != http.StatusOK || saved.Hash == doc.Hash {
		t.Fatalf("Save failed: status=%d err=%v saved=%+v", status, err, saved)
	}
	diskRaw, err := os.ReadFile(mdPath)
	if err != nil || string(diskRaw) != updatedText {
		t.Fatalf("disk content mismatch after Save: err=%v got=%q", err, string(diskRaw))
	}

	// External edit causes optimistic-concurrency 409 conflict unless forced.
	externalText := "# 外部程序已修改\n"
	if err := os.WriteFile(mdPath, []byte(externalText), 0o644); err != nil {
		t.Fatal(err)
	}
	conflictDoc, status, err := reloadedMgr.Save(fileID, "# 本地覆盖\n", saved.Hash, false)
	if err == nil || status != http.StatusConflict || conflictDoc.Content != externalText {
		t.Fatalf("expected 409 conflict with latest disk content, got status=%d err=%v doc=%+v", status, err, conflictDoc)
	}
	// Force save overrides external change.
	forced, status, err := reloadedMgr.Save(fileID, "# 强制保存\n", saved.Hash, true)
	if err != nil || status != http.StatusOK {
		t.Fatalf("forced Save failed: status=%d err=%v", status, err)
	}
	if raw, _ := os.ReadFile(mdPath); string(raw) != "# 强制保存\n" || forced.Hash == "" {
		t.Fatalf("forced Save did not persist to disk: %q", string(raw))
	}

	// Safe relative image reading & path-traversal rejection.
	gotImg, mime, status, err := reloadedMgr.ReadAsset(fileID, "./assets/arch.png")
	if err != nil || status != http.StatusOK || mime != "image/png" || !bytes.Equal(gotImg, imgBytes) {
		t.Fatalf("ReadAsset failed: status=%d mime=%q err=%v", status, mime, err)
	}
	if _, _, status, err := reloadedMgr.ReadAsset(fileID, "../escape.png"); err == nil || status != http.StatusForbidden {
		t.Fatalf("expected 403 for parent traversal asset, got status=%d err=%v", status, err)
	}

	// Close must ONLY remove from registry and NEVER delete the original file on disk.
	if closed := reloadedMgr.Close(fileID); !closed {
		t.Fatalf("expected Close to return true")
	}
	if got := reloadedMgr.List(); len(got) != 0 {
		t.Fatalf("expected empty list after Close, got %d", len(got))
	}
	if _, err := os.Stat(mdPath); err != nil {
		t.Fatalf("Close MUST NOT delete the original file on disk: %v", err)
	}
}

func TestDesktopControlServerLocalFilesHTTP(t *testing.T) {
	baseDir := t.TempDir()
	workDir := t.TempDir()
	mdPath := filepath.Join(workDir, "readme.md")
	if err := os.WriteFile(mdPath, []byte("# Hello\n\nBody\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	mgr := NewLocalFilesManager(baseDir)
	added := mgr.Register([]string{mdPath})
	fileID := added[0].ID

	secret := "0123456789abcdef0123456789abcdef"
	ctrl, err := StartDesktopControlServer(DesktopControlHandlers{
		GetSecret:  func() string { return secret },
		LocalFiles: mgr,
	})
	if err != nil {
		t.Fatalf("StartDesktopControlServer: %v", err)
	}
	defer ctrl.Close()

	// Unauthenticated requests must be rejected.
	if resp, err := http.Get(ctrl.URL() + "/desktop/local-files"); err != nil {
		t.Fatal(err)
	} else {
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("expected 403 without secret, got %d", resp.StatusCode)
		}
	}

	client := &http.Client{}
	doReq := func(method, path string, body any) *http.Response {
		var reader *bytes.Reader
		if body != nil {
			b, _ := json.Marshal(body)
			reader = bytes.NewReader(b)
		} else {
			reader = bytes.NewReader(nil)
		}
		req, err := http.NewRequest(method, ctrl.URL()+path, reader)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("X-Desktop-Secret", secret)
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		resp, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		return resp
	}

	// List
	resp := doReq(http.MethodGet, "/desktop/local-files", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /desktop/local-files status=%d", resp.StatusCode)
	}
	var listBody struct {
		Files []LocalFileSummary `json:"files"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&listBody); err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if len(listBody.Files) != 1 || listBody.Files[0].ID != fileID {
		t.Fatalf("unexpected list response: %+v", listBody.Files)
	}

	// Read
	resp = doReq(http.MethodGet, "/desktop/local-files/read?id="+url.QueryEscape(fileID), nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /desktop/local-files/read status=%d", resp.StatusCode)
	}
	var doc LocalFileDocument
	if err := json.NewDecoder(resp.Body).Decode(&doc); err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if doc.Content != "# Hello\n\nBody\n" {
		t.Fatalf("unexpected content: %q", doc.Content)
	}

	// Save
	resp = doReq(http.MethodPost, "/desktop/local-files/save", map[string]any{
		"id":           fileID,
		"content":      "# Hello\n\nEdited\n",
		"expectedHash": doc.Hash,
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("POST /desktop/local-files/save status=%d", resp.StatusCode)
	}
	_ = resp.Body.Close()

	// Close
	resp = doReq(http.MethodPost, "/desktop/local-files/close", map[string]any{"id": fileID})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("POST /desktop/local-files/close status=%d", resp.StatusCode)
	}
	_ = resp.Body.Close()
	if got, _ := os.ReadFile(mdPath); string(got) != "# Hello\n\nEdited\n" {
		t.Fatalf("disk file should stay intact with saved content after close, got %q", string(got))
	}
}
