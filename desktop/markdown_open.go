package main

import (
	"encoding/base64"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

const (
	maxDesktopMarkdownBytes       = 2 * 1024 * 1024
	maxDesktopAttachmentBytes     = 10 * 1024 * 1024
	maxDesktopAttachmentsTotalRaw = 10 * 1024 * 1024
	maxDesktopAttachmentCount     = 32
)

var (
	mdImagePattern   = regexp.MustCompile(`!\[[^\]\n]*\]\(([^\s)]+)(?:\s+"[^"]*")?\)`)
	wikiImagePattern = regexp.MustCompile(`!\[\[([^\]|\n]+?)(?:\|[^\]\n]*)?\]\]`)
)

func isMarkdownPath(p string) bool {
	ext := strings.ToLower(filepath.Ext(strings.TrimSpace(p)))
	return ext == ".md" || ext == ".markdown"
}

func collectMarkdownArgs(args []string) []string {
	seen := make(map[string]struct{}, len(args))
	var out []string
	for _, raw := range args {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" || !isMarkdownPath(trimmed) {
			continue
		}
		abs, err := filepath.Abs(trimmed)
		if err != nil {
			continue
		}
		info, err := os.Stat(abs)
		if err != nil || info.IsDir() {
			continue
		}
		if _, dup := seen[abs]; dup {
			continue
		}
		seen[abs] = struct{}{}
		out = append(out, abs)
	}
	return out
}

func imageMimeForPath(p string) (string, bool) {
	switch strings.ToLower(filepath.Ext(p)) {
	case ".png":
		return "image/png", true
	case ".jpg", ".jpeg":
		return "image/jpeg", true
	case ".gif":
		return "image/gif", true
	case ".webp":
		return "image/webp", true
	case ".svg":
		return "image/svg+xml", true
	case ".bmp":
		return "image/bmp", true
	case ".avif":
		return "image/avif", true
	default:
		return "", false
	}
}

func isExternalImageRef(ref string) bool {
	lower := strings.ToLower(strings.TrimSpace(ref))
	return strings.HasPrefix(lower, "http://") ||
		strings.HasPrefix(lower, "https://") ||
		strings.HasPrefix(lower, "data:") ||
		strings.HasPrefix(lower, "mailto:") ||
		strings.HasPrefix(lower, "//") ||
		strings.HasPrefix(lower, "#")
}

func collectLocalMarkdownPayload(filePath string) (desktopMarkdownImportPayload, error) {
	info, err := os.Stat(filePath)
	if err != nil {
		return desktopMarkdownImportPayload{}, err
	}
	if info.IsDir() {
		return desktopMarkdownImportPayload{}, fmt.Errorf("not a file: %s", filePath)
	}
	if info.Size() > maxDesktopMarkdownBytes {
		return desktopMarkdownImportPayload{}, fmt.Errorf("markdown file exceeds 2MB limit")
	}
	rawBytes, err := os.ReadFile(filePath)
	if err != nil {
		return desktopMarkdownImportPayload{}, err
	}
	return collectLocalMarkdownPayloadFromContent(filePath, string(rawBytes)), nil
}

func collectLocalMarkdownPayloadFromContent(filePath, markdown string) desktopMarkdownImportPayload {
	baseDir := filepath.Dir(filePath)

	var refs []string
	for _, m := range mdImagePattern.FindAllStringSubmatch(markdown, -1) {
		if len(m) > 1 {
			refs = append(refs, m[1])
		}
	}
	for _, m := range wikiImagePattern.FindAllStringSubmatch(markdown, -1) {
		if len(m) > 1 {
			refs = append(refs, m[1])
		}
	}

	seenRef := make(map[string]struct{})
	var attachments []desktopMarkdownAttachment
	totalRaw := 0
	for _, rawRef := range refs {
		if len(attachments) >= maxDesktopAttachmentCount {
			break
		}
		trimmedRef := strings.TrimSpace(strings.Trim(rawRef, "<>"))
		if trimmedRef == "" || isExternalImageRef(trimmedRef) {
			continue
		}
		if _, dup := seenRef[trimmedRef]; dup {
			continue
		}
		seenRef[trimmedRef] = struct{}{}

		decodedRef := trimmedRef
		if unescaped, err := url.PathUnescape(trimmedRef); err == nil {
			decodedRef = unescaped
		}
		if filepath.IsAbs(decodedRef) {
			continue
		}
		candidate := filepath.Clean(filepath.Join(baseDir, filepath.FromSlash(decodedRef)))
		rel, err := filepath.Rel(baseDir, candidate)
		if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(os.PathSeparator)) {
			// Keep image reads strictly inside the markdown file's own directory tree.
			continue
		}
		mimeType, ok := imageMimeForPath(candidate)
		if !ok {
			continue
		}
		stat, err := os.Stat(candidate)
		if err != nil || stat.IsDir() || stat.Size() <= 0 || stat.Size() > maxDesktopAttachmentBytes {
			continue
		}
		if totalRaw+int(stat.Size()) > maxDesktopAttachmentsTotalRaw {
			continue
		}
		imgBytes, err := os.ReadFile(candidate)
		if err != nil {
			continue
		}
		totalRaw += len(imgBytes)
		attachments = append(attachments, desktopMarkdownAttachment{
			Ref:        trimmedRef,
			Name:       filepath.Base(candidate),
			Type:       mimeType,
			DataBase64: base64.StdEncoding.EncodeToString(imgBytes),
		})
	}

	return desktopMarkdownImportPayload{
		FileName:    filepath.Base(filePath),
		Markdown:    markdown,
		Attachments: attachments,
	}
}
