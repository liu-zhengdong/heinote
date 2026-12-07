package main

import (
	"bytes"
	"fmt"
	"io"
	"io/fs"
	"mime"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"
)

var extraMIMETypes = map[string]string{
	".png":  "image/png",
	".jpg":  "image/jpeg",
	".jpeg": "image/jpeg",
	".gif":  "image/gif",
	".webp": "image/webp",
	".avif": "image/avif",
	".bmp":  "image/bmp",
	".svg":  "image/svg+xml",
	".pdf":  "application/pdf",
}

var imageMIMETypes = map[string]bool{
	"image/png":     true,
	"image/jpeg":    true,
	"image/gif":     true,
	"image/webp":    true,
	"image/avif":    true,
	"image/bmp":     true,
	"image/svg+xml": true,
}

func guessMIME(path, explicit string) string {
	if explicit != "" {
		return strings.ToLower(explicit)
	}
	ext := strings.ToLower(filepath.Ext(path))
	if v, ok := extraMIMETypes[ext]; ok {
		return v
	}
	if guessed := mime.TypeByExtension(ext); guessed != "" {
		if idx := strings.IndexByte(guessed, ';'); idx >= 0 {
			guessed = guessed[:idx]
		}
		return strings.ToLower(strings.TrimSpace(guessed))
	}
	return "application/octet-stream"
}

func uploadFile(c *Client, scope, filePath, remotePath, name, contentType string) (int, any) {
	p := expandHome(filePath)
	info, err := os.Stat(p)
	if err != nil || info.IsDir() {
		die(fmt.Sprintf("文件不存在: %s", filePath), 2)
	}
	data, err := os.ReadFile(p)
	if err != nil {
		die(fmt.Sprintf("读取文件失败: %v", err), 2)
	}
	q := url.Values{}
	if remotePath != "" {
		q.Set("path", remotePath)
	}
	if name != "" {
		q.Set("name", name)
	} else {
		q.Set("name", filepath.Base(p))
	}
	media := guessMIME(p, contentType)
	endpoint := fmt.Sprintf("%s/api/v1/files/%s?%s", c.URL, url.PathEscape(scope), q.Encode())
	req, err := http.NewRequest("PUT", endpoint, bytes.NewReader(data))
	if err != nil {
		die(fmt.Sprintf("构造上传请求失败: %v", err), 2)
	}
	req.Header.Set("Authorization", "Bearer "+c.Token)
	req.Header.Set("Content-Type", media)
	req.Header.Set("User-Agent", "heinote-cli/"+Version)

	httpClient := &http.Client{Timeout: 120 * time.Second}
	res, err := httpClient.Do(req)
	if err != nil {
		die(fmt.Sprintf("无法连接 %s: %v", c.URL, err), 2)
	}
	defer res.Body.Close()
	c.observeServerVersion(res.Header)
	raw, _ := io.ReadAll(res.Body)
	fmt.Fprintf(os.Stderr, "# PUT /api/v1/files/%s -> %d\n", scope, res.StatusCode)
	return res.StatusCode, decodePayload(raw)
}

func findByBasename(rootDir, basenameLower string) string {
	type match struct {
		rel  string
		full string
	}
	var matches []match
	_ = filepath.WalkDir(rootDir, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if d.IsDir() {
			if path != rootDir && strings.HasPrefix(d.Name(), ".") {
				return filepath.SkipDir
			}
			return nil
		}
		if strings.ToLower(d.Name()) == basenameLower {
			rel, err := filepath.Rel(rootDir, path)
			if err == nil {
				matches = append(matches, match{rel: rel, full: path})
			}
		}
		return nil
	})
	if len(matches) == 0 {
		return ""
	}
	sort.Slice(matches, func(i, j int) bool {
		if len(matches[i].rel) != len(matches[j].rel) {
			return len(matches[i].rel) < len(matches[j].rel)
		}
		return matches[i].rel < matches[j].rel
	})
	return matches[0].full
}

func isFile(p string) bool {
	info, err := os.Stat(p)
	return err == nil && !info.IsDir()
}

func resolveLocalAsset(target, baseDir, assetsDir, mdPath string) string {
	raw := strings.TrimSpace(target)
	if raw == "" {
		die(fmt.Sprintf("Markdown 存在空的本地附件引用（来源: %s）", mdPath), 2)
	}
	cleaned := raw
	if strings.Contains(raw, "#") && !isFile(filepath.Join(baseDir, raw)) {
		cleaned = strings.TrimSpace(strings.SplitN(raw, "#", 2)[0])
	}
	candidates := []string{cleaned}
	if unquoted, err := url.PathUnescape(cleaned); err == nil && unquoted != cleaned {
		candidates = append(candidates, unquoted)
	}

	for _, cand := range candidates {
		expanded := expandHome(cand)
		if filepath.IsAbs(expanded) {
			if isFile(expanded) {
				return expanded
			}
			continue
		}
		relPath := filepath.Clean(filepath.Join(baseDir, cand))
		if isFile(relPath) {
			return relPath
		}
		if assetsDir != "" {
			trimmed := strings.TrimLeft(cand, "./")
			assetRel := filepath.Clean(filepath.Join(assetsDir, trimmed))
			if isFile(assetRel) {
				return assetRel
			}
		}
	}

	for _, cand := range candidates {
		slash := strings.ReplaceAll(cand, "\\", "/")
		baseName := strings.ToLower(filepath.Base(slash))
		if baseName == "" || baseName == "." || baseName == "/" {
			continue
		}
		if assetsDir != "" {
			if found := findByBasename(assetsDir, baseName); found != "" {
				return found
			}
		}
		if !strings.Contains(cand, "/") && !strings.Contains(cand, "\\") {
			if found := findByBasename(baseDir, baseName); found != "" {
				return found
			}
		}
	}

	die(fmt.Sprintf("找不到 Markdown 引用的本地附件: %s（来源: %s）", target, mdPath), 2)
	return ""
}

var mdTitleSuffixRe = regexp.MustCompile(`^(.*?)\s+(?:"[^"]*"|'[^']*')$`)
var sizeOnlyRe = regexp.MustCompile(`^\d+(?:x\d+)?$`)
var fenceRe = regexp.MustCompile(`^\s*(` + "`" + `{3,}|~{3,})`)

func parseMDLinkInner(inner string) string {
	s := strings.TrimSpace(inner)
	if strings.HasPrefix(s, "<") {
		if end := strings.IndexByte(s, '>'); end > 0 {
			return strings.TrimSpace(s[1:end])
		}
	}
	if m := mdTitleSuffixRe.FindStringSubmatch(s); m != nil {
		return strings.TrimSpace(m[1])
	}
	return s
}

func isRemoteOrStored(target string) bool {
	low := strings.ToLower(target)
	return strings.HasPrefix(low, "http://") ||
		strings.HasPrefix(low, "https://") ||
		strings.HasPrefix(low, "data:") ||
		strings.HasPrefix(target, "/api/v1/files/") ||
		strings.HasPrefix(target, "files/") ||
		strings.HasPrefix(target, "#")
}

func rewriteMarkdownLine(line string, scope string, ensureUploaded func(string) map[string]any) string {
	var out strings.Builder
	n := len(line)
	for i := 0; i < n; {
		// Preserve inline code spans of arbitrary backtick length.
		if line[i] == '`' {
			start := i
			for i < n && line[i] == '`' {
				i++
			}
			ticks := line[start:i]
			if closeIdx := strings.Index(line[i:], ticks); closeIdx >= 0 {
				end := i + closeIdx + len(ticks)
				out.WriteString(line[start:end])
				i = end
			} else {
				out.WriteString(ticks)
			}
			continue
		}

		// Wikilink embed: ![[target|alias]]
		if i+3 < n && line[i] == '!' && line[i+1] == '[' && line[i+2] == '[' {
			endIdx := strings.Index(line[i+3:], "]]")
			if endIdx >= 0 {
				wiki := line[i+3 : i+3+endIdx]
				if !strings.ContainsAny(wiki, "\n") {
					targetPart, alias, _ := strings.Cut(wiki, "|")
					target := strings.TrimSpace(targetPart)
					alias = strings.TrimSpace(alias)
					if isRemoteOrStored(target) {
						out.WriteString(line[i : i+3+endIdx+2])
					} else {
						stored := ensureUploaded(target)
						storedPath, _ := stored["path"].(string)
						storedName, _ := stored["name"].(string)
						storedType, _ := stored["type"].(string)
						href := fmt.Sprintf("/api/v1/files/%s?path=%s", url.PathEscape(scope), url.QueryEscape(storedPath))
						if imageMIMETypes[strings.ToLower(storedType)] {
							alt := alias
							if alt == "" || sizeOnlyRe.MatchString(alt) {
								alt = storedName
							}
							out.WriteString(fmt.Sprintf("![%s](%s)", alt, href))
						} else {
							label := alias
							if label == "" {
								label = storedName
							}
							if label == "" {
								label = "file"
							}
							out.WriteString(fmt.Sprintf("[%s](%s)", label, href))
						}
					}
					i = i + 3 + endIdx + 2
					continue
				}
			}
		}

		// Standard markdown image: ![alt](target) allowing one level of balanced parentheses.
		if i+2 < n && line[i] == '!' && line[i+1] == '[' {
			closeBracket := strings.IndexByte(line[i+2:], ']')
			if closeBracket >= 0 {
				altEnd := i + 2 + closeBracket
				if altEnd+1 < n && line[altEnd+1] == '(' {
					depth := 1
					j := altEnd + 2
					for j < n && depth > 0 && line[j] != '\n' {
						if line[j] == '(' {
							depth++
						} else if line[j] == ')' {
							depth--
						}
						j++
					}
					if depth == 0 {
						alt := line[i+2 : altEnd]
						inner := line[altEnd+2 : j-1]
						target := parseMDLinkInner(inner)
						if isRemoteOrStored(target) {
							out.WriteString(line[i:j])
						} else {
							stored := ensureUploaded(target)
							storedPath, _ := stored["path"].(string)
							storedName, _ := stored["name"].(string)
							storedType, _ := stored["type"].(string)
							href := fmt.Sprintf("/api/v1/files/%s?path=%s", url.PathEscape(scope), url.QueryEscape(storedPath))
							if imageMIMETypes[strings.ToLower(storedType)] {
								out.WriteString(fmt.Sprintf("![%s](%s)", alt, href))
							} else {
								label := strings.TrimSpace(alt)
								if label == "" {
									label = storedName
								}
								if label == "" {
									label = "file"
								}
								out.WriteString(fmt.Sprintf("[%s](%s)", label, href))
							}
						}
						i = j
						continue
					}
				}
			}
		}

		out.WriteByte(line[i])
		i++
	}
	return out.String()
}

func prepareMarkdownFile(c *Client, mdPath, scope, assetsDir string) string {
	mdAbs, err := filepath.Abs(expandHome(mdPath))
	if err != nil || !isFile(mdAbs) {
		die(fmt.Sprintf("Markdown 文件不存在: %s", mdPath), 2)
	}
	rawBytes, err := os.ReadFile(mdAbs)
	if err != nil {
		die(fmt.Sprintf("读取 Markdown 文件失败: %v", err), 2)
	}
	baseDir := filepath.Dir(mdAbs)
	assetsAbs := ""
	if assetsDir != "" {
		aAbs, err := filepath.Abs(expandHome(assetsDir))
		if err != nil {
			die(fmt.Sprintf("资源目录不存在: %s", assetsDir), 2)
		}
		info, err := os.Stat(aAbs)
		if err != nil || !info.IsDir() {
			die(fmt.Sprintf("资源目录不存在: %s", assetsDir), 2)
		}
		assetsAbs = aAbs
	}

	uploadedByReal := map[string]map[string]any{}
	ensureUploaded := func(target string) map[string]any {
		localPath := resolveLocalAsset(target, baseDir, assetsAbs, mdPath)
		real, err := filepath.EvalSymlinks(localPath)
		if err != nil {
			real = localPath
		}
		if stored, ok := uploadedByReal[real]; ok {
			return stored
		}
		st, payload := uploadFile(c, scope, real, "", filepath.Base(real), "")
		stored, ok := payload.(map[string]any)
		if st >= 400 || !ok {
			emit(st, payload)
		}
		uploadedByReal[real] = stored
		return stored
	}

	source := string(rawBytes)
	var out strings.Builder
	activeFence := ""
	start := 0
	for start < len(source) {
		nl := strings.IndexByte(source[start:], '\n')
		var line string
		if nl >= 0 {
			line = source[start : start+nl+1]
			start += nl + 1
		} else {
			line = source[start:]
			start = len(source)
		}
		if activeFence == "" {
			if m := fenceRe.FindStringSubmatch(line); m != nil {
				activeFence = m[1]
				out.WriteString(line)
				continue
			}
			out.WriteString(rewriteMarkdownLine(line, scope, ensureUploaded))
		} else {
			out.WriteString(line)
			stripped := strings.TrimSpace(line)
			ch := activeFence[0]
			if len(stripped) >= len(activeFence) && strings.Trim(stripped, string(ch)) == "" {
				activeFence = ""
			}
		}
	}

	if len(uploadedByReal) > 0 {
		fmt.Fprintf(os.Stderr, "# 已自动上传 %d 个本地附件\n", len(uploadedByReal))
	}
	return out.String()
}
