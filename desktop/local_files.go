package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	maxLocalFileEntries    = 128
	maxLocalMarkdownRead   = 4 * 1024 * 1024
	localFilesRegistryName = "local-files.json"
)

// LocalFileEntry is the persisted minimal record for an externally opened `.md`
// file. Content always lives on disk; only the path registration is persisted.
type LocalFileEntry struct {
	ID       string `json:"id"`
	Path     string `json:"path"`
	Name     string `json:"name"`
	Dir      string `json:"dir"`
	OpenedAt string `json:"openedAt"`
}

type localFilesDiskRecord struct {
	Entries []LocalFileEntry `json:"entries"`
}

// LocalFilesManager tracks external `.md` files opened by the desktop app so
// they live in a dedicated local workspace rather than polluting personal notes.
type LocalFilesManager struct {
	mu      sync.Mutex
	baseDir string
	entries []LocalFileEntry
}

func NewLocalFilesManager(baseDir string) *LocalFilesManager {
	m := &LocalFilesManager{baseDir: baseDir}
	m.loadLocked()
	return m
}

func localFilesPath(baseDir string) string {
	return filepath.Join(baseDir, localFilesRegistryName)
}

func canonicalLocalFilePath(raw string) (string, string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || !isMarkdownPath(trimmed) {
		return "", "", errors.New("仅支持打开 .md 或 .markdown 文件")
	}
	abs, err := filepath.Abs(trimmed)
	if err != nil {
		return "", "", err
	}
	cleaned := filepath.Clean(abs)
	key := cleaned
	if runtime.GOOS == "windows" {
		key = strings.ToLower(cleaned)
	}
	sum := sha256.Sum256([]byte(key))
	id := "lf_" + hex.EncodeToString(sum[:8])
	return id, cleaned, nil
}

func sha256Hex(raw []byte) string {
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:])
}

func statLocalFileEntry(entry LocalFileEntry) LocalFileSummary {
	summary := LocalFileSummary{
		ID:       entry.ID,
		Path:     entry.Path,
		Name:     entry.Name,
		Dir:      entry.Dir,
		OpenedAt: entry.OpenedAt,
	}
	info, err := os.Stat(entry.Path)
	if err != nil || info.IsDir() {
		return summary
	}
	summary.Exists = true
	summary.Size = info.Size()
	summary.MtimeMs = info.ModTime().UnixMilli()
	return summary
}

func (m *LocalFilesManager) loadLocked() {
	if strings.TrimSpace(m.baseDir) == "" {
		return
	}
	raw, err := os.ReadFile(localFilesPath(m.baseDir))
	if err != nil {
		return
	}
	var disk localFilesDiskRecord
	if err := json.Unmarshal(raw, &disk); err != nil {
		return
	}
	seen := make(map[string]struct{}, len(disk.Entries))
	loaded := make([]LocalFileEntry, 0, len(disk.Entries))
	for _, entry := range disk.Entries {
		id, cleaned, err := canonicalLocalFilePath(entry.Path)
		if err != nil {
			continue
		}
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}
		openedAt := strings.TrimSpace(entry.OpenedAt)
		if openedAt == "" {
			openedAt = time.Now().UTC().Format(time.RFC3339Nano)
		}
		loaded = append(loaded, LocalFileEntry{
			ID:       id,
			Path:     cleaned,
			Name:     filepath.Base(cleaned),
			Dir:      filepath.Dir(cleaned),
			OpenedAt: openedAt,
		})
	}
	sortLocalFileEntries(loaded)
	if len(loaded) > maxLocalFileEntries {
		loaded = loaded[:maxLocalFileEntries]
	}
	m.entries = loaded
}

func sortLocalFileEntries(entries []LocalFileEntry) {
	sort.SliceStable(entries, func(i, j int) bool {
		return entries[i].OpenedAt > entries[j].OpenedAt
	})
}

func (m *LocalFilesManager) persistLocked() {
	if strings.TrimSpace(m.baseDir) == "" {
		return
	}
	_ = os.MkdirAll(m.baseDir, 0o755)
	encoded, err := json.MarshalIndent(localFilesDiskRecord{Entries: m.entries}, "", "  ")
	if err != nil {
		return
	}
	target := localFilesPath(m.baseDir)
	tmp := target + ".tmp"
	if err := os.WriteFile(tmp, encoded, 0o600); err != nil {
		return
	}
	_ = os.Rename(tmp, target)
}

func (m *LocalFilesManager) findLocked(id string) (LocalFileEntry, bool) {
	target := strings.TrimSpace(id)
	for _, entry := range m.entries {
		if entry.ID == target {
			return entry, true
		}
	}
	return LocalFileEntry{}, false
}

// List returns all currently opened local Markdown files with live disk stat.
func (m *LocalFilesManager) List() []LocalFileSummary {
	m.mu.Lock()
	snapshot := make([]LocalFileEntry, len(m.entries))
	copy(snapshot, m.entries)
	m.mu.Unlock()

	out := make([]LocalFileSummary, 0, len(snapshot))
	for _, entry := range snapshot {
		out = append(out, statLocalFileEntry(entry))
	}
	return out
}

// Register adds or refreshes one or more local `.md` file paths, deduplicating
// by canonical path and returning the registered summaries in input order.
func (m *LocalFilesManager) Register(paths []string) []LocalFileSummary {
	m.mu.Lock()
	defer m.mu.Unlock()

	var added []LocalFileSummary
	now := time.Now().UTC()
	changed := false
	for idx, raw := range paths {
		id, cleaned, err := canonicalLocalFilePath(raw)
		if err != nil {
			continue
		}
		info, err := os.Stat(cleaned)
		if err != nil || info.IsDir() {
			continue
		}
		stamp := now.Add(time.Duration(idx) * time.Millisecond).Format(time.RFC3339Nano)
		entry := LocalFileEntry{
			ID:       id,
			Path:     cleaned,
			Name:     filepath.Base(cleaned),
			Dir:      filepath.Dir(cleaned),
			OpenedAt: stamp,
		}
		replaced := false
		for i := range m.entries {
			if m.entries[i].ID == id {
				m.entries[i] = entry
				replaced = true
				break
			}
		}
		if !replaced {
			m.entries = append([]LocalFileEntry{entry}, m.entries...)
		}
		changed = true
		added = append(added, statLocalFileEntry(entry))
	}
	if changed {
		sortLocalFileEntries(m.entries)
		if len(m.entries) > maxLocalFileEntries {
			m.entries = m.entries[:maxLocalFileEntries]
		}
		m.persistLocked()
	}
	return added
}

// Read returns the current disk content and metadata for a registered local file.
func (m *LocalFilesManager) Read(id string) (LocalFileDocument, int, error) {
	m.mu.Lock()
	entry, ok := m.findLocked(id)
	m.mu.Unlock()
	if !ok {
		return LocalFileDocument{}, http.StatusNotFound, errors.New("未找到该本地文件记录")
	}
	summary := statLocalFileEntry(entry)
	if !summary.Exists {
		return LocalFileDocument{LocalFileSummary: summary}, http.StatusOK, nil
	}
	if summary.Size > maxLocalMarkdownRead {
		return LocalFileDocument{}, http.StatusRequestEntityTooLarge, errors.New("本地 Markdown 文件超过 4MB 上限")
	}
	raw, err := os.ReadFile(entry.Path)
	if err != nil {
		return LocalFileDocument{}, http.StatusInternalServerError, err
	}
	return LocalFileDocument{
		LocalFileSummary: summary,
		Content:          string(raw),
		Hash:             sha256Hex(raw),
	}, http.StatusOK, nil
}

// Save writes updated Markdown content directly back to the registered disk file.
// When force is false and expectedHash is provided, a hash mismatch returns 409.
func (m *LocalFilesManager) Save(id, content, expectedHash string, force bool) (LocalFileDocument, int, error) {
	m.mu.Lock()
	entry, ok := m.findLocked(id)
	m.mu.Unlock()
	if !ok {
		return LocalFileDocument{}, http.StatusNotFound, errors.New("未找到该本地文件记录")
	}
	if len(content) > maxLocalMarkdownRead {
		return LocalFileDocument{}, http.StatusRequestEntityTooLarge, errors.New("保存内容超过 4MB 上限")
	}

	var mode os.FileMode = 0o644
	if info, err := os.Stat(entry.Path); err == nil {
		if info.IsDir() {
			return LocalFileDocument{}, http.StatusBadRequest, errors.New("目标路径是文件夹而非文件")
		}
		mode = info.Mode().Perm()
		if !force && strings.TrimSpace(expectedHash) != "" {
			diskRaw, readErr := os.ReadFile(entry.Path)
			if readErr == nil {
				diskHash := sha256Hex(diskRaw)
				if diskHash != strings.TrimSpace(expectedHash) {
					return LocalFileDocument{
						LocalFileSummary: statLocalFileEntry(entry),
						Content:          string(diskRaw),
						Hash:             diskHash,
					}, http.StatusConflict, errors.New("磁盘上的原文件已被其他程序修改")
				}
			}
		}
	} else if !os.IsNotExist(err) {
		return LocalFileDocument{}, http.StatusInternalServerError, err
	} else if !force && strings.TrimSpace(expectedHash) != "" {
		return LocalFileDocument{
			LocalFileSummary: statLocalFileEntry(entry),
		}, http.StatusConflict, errors.New("磁盘上的原文件已被移动或删除")
	}

	if err := os.MkdirAll(filepath.Dir(entry.Path), 0o755); err != nil {
		return LocalFileDocument{}, http.StatusInternalServerError, err
	}
	outBytes := []byte(content)
	if err := os.WriteFile(entry.Path, outBytes, mode); err != nil {
		return LocalFileDocument{}, http.StatusInternalServerError, fmt.Errorf("写入原文件失败：%w", err)
	}
	return LocalFileDocument{
		LocalFileSummary: statLocalFileEntry(entry),
		Content:          content,
		Hash:             sha256Hex(outBytes),
	}, http.StatusOK, nil
}

// Close removes a file from the opened local-files list without touching disk.
func (m *LocalFilesManager) Close(id string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	target := strings.TrimSpace(id)
	for i, entry := range m.entries {
		if entry.ID == target {
			m.entries = append(m.entries[:i], m.entries[i+1:]...)
			m.persistLocked()
			return true
		}
	}
	return false
}

// Reveal highlights the local file in Windows Explorer / macOS Finder.
func (m *LocalFilesManager) Reveal(id string) (int, error) {
	m.mu.Lock()
	entry, ok := m.findLocked(id)
	m.mu.Unlock()
	if !ok {
		return http.StatusNotFound, errors.New("未找到该本地文件记录")
	}
	if err := revealPathInOS(entry.Path); err != nil {
		return http.StatusInternalServerError, err
	}
	return http.StatusOK, nil
}

// ReadAsset safely reads a relative image referenced by a registered `.md` file,
// enforcing strict confinement inside the markdown file's own directory tree.
func (m *LocalFilesManager) ReadAsset(id, rawRef string) ([]byte, string, int, error) {
	m.mu.Lock()
	entry, ok := m.findLocked(id)
	m.mu.Unlock()
	if !ok {
		return nil, "", http.StatusNotFound, errors.New("未找到该本地文件记录")
	}
	trimmedRef := strings.TrimSpace(strings.Trim(rawRef, "<>"))
	if trimmedRef == "" || isExternalImageRef(trimmedRef) {
		return nil, "", http.StatusBadRequest, errors.New("无效的图片路径")
	}
	decodedRef := trimmedRef
	if unescaped, err := url.PathUnescape(trimmedRef); err == nil {
		decodedRef = unescaped
	}
	if filepath.IsAbs(decodedRef) {
		return nil, "", http.StatusForbidden, errors.New("不允许读取绝对路径资源")
	}
	baseDir := filepath.Dir(entry.Path)
	candidate := filepath.Clean(filepath.Join(baseDir, filepath.FromSlash(decodedRef)))
	rel, err := filepath.Rel(baseDir, candidate)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(os.PathSeparator)) {
		return nil, "", http.StatusForbidden, errors.New("仅允许读取文档同目录及子目录内的图片")
	}
	mimeType, ok := imageMimeForPath(candidate)
	if !ok {
		return nil, "", http.StatusForbidden, errors.New("仅支持读取常见图片格式")
	}
	stat, err := os.Stat(candidate)
	if err != nil || stat.IsDir() {
		return nil, "", http.StatusNotFound, errors.New("图片文件不存在")
	}
	if stat.Size() <= 0 || stat.Size() > maxDesktopAttachmentBytes {
		return nil, "", http.StatusRequestEntityTooLarge, errors.New("图片超过 10MB 上限")
	}
	raw, err := os.ReadFile(candidate)
	if err != nil {
		return nil, "", http.StatusInternalServerError, err
	}
	return raw, mimeType, http.StatusOK, nil
}

// BuildImportPayload reads the registered file and its relative local images
// for importing into personal notes. If overrideMarkdown is provided, it uses
// that text while still collecting relative images from the file's directory.
func (m *LocalFilesManager) BuildImportPayload(id, overrideMarkdown string, useOverride bool) (desktopMarkdownImportPayload, int, error) {
	m.mu.Lock()
	entry, ok := m.findLocked(id)
	m.mu.Unlock()
	if !ok {
		return desktopMarkdownImportPayload{}, http.StatusNotFound, errors.New("未找到该本地文件记录")
	}
	if useOverride {
		return collectLocalMarkdownPayloadFromContent(entry.Path, overrideMarkdown), http.StatusOK, nil
	}
	payload, err := collectLocalMarkdownPayload(entry.Path)
	if err != nil {
		return desktopMarkdownImportPayload{}, http.StatusBadRequest, err
	}
	return payload, http.StatusOK, nil
}
