package chatnet

import (
	"bytes"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"image/jpeg"
	"image/png"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strings"

	xwebp "golang.org/x/image/webp"

	"github.com/liu-zhengdong/heinote/backend/internal/avatar"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
)

var (
	reAuthAvatarData = regexp.MustCompile(`^data:(image/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$`)
	reDeviceID       = regexp.MustCompile(`^[A-Za-z0-9._-]+$`)
	reUploadAvatar   = regexp.MustCompile(`^upload:[0-9a-f]{64}\.(?:webp|png|jpg)$`)
	presetAvatarIDs  = map[string]bool{
		"claude": true, "codex": true, "gpt": true, "gemini": true, "cursor": true, "deepseek": true,
	}
	namePresetRules = []struct {
		re     *regexp.Regexp
		preset string
	}{
		{regexp.MustCompile(`(?i)deepseek`), "deepseek"},
		{regexp.MustCompile(`(?i)claude|anthropic`), "claude"},
		{regexp.MustCompile(`(?i)codex|openai|chatgpt|gpt`), "gpt"},
		{regexp.MustCompile(`(?i)gemini|google`), "gemini"},
		{regexp.MustCompile(`(?i)cursor`), "cursor"},
	}
)

func tokenAvatarURL(tokenID, raw string) string {
	if !reUploadAvatar.MatchString(raw) {
		return ""
	}
	file := strings.TrimPrefix(raw, "upload:")
	return "/api/tokens/" + url.PathEscape(tokenID) + "/avatar/" + url.PathEscape(file)
}

func validateRequestAvatarRef(raw string) (string, error) {
	if raw == "" || raw == "initial" {
		return raw, nil
	}
	if strings.HasPrefix(raw, "preset:") && presetAvatarIDs[strings.TrimPrefix(raw, "preset:")] {
		return raw, nil
	}
	if reUploadAvatar.MatchString(raw) {
		return "", badReq("跨实例授权请求不能直接引用 upload 路径，请改用 avatarData 或 preset。")
	}
	return "", badReq("头像引用无效。")
}

func presetForName(name string) string {
	for _, rule := range namePresetRules {
		if rule.re.MatchString(name) {
			return rule.preset
		}
	}
	return ""
}

func parseAllowedScopes(raw sql.NullString) []string {
	if !raw.Valid || strings.TrimSpace(raw.String) == "" {
		return nil
	}
	var list []string
	if json.Unmarshal([]byte(raw.String), &list) != nil {
		return nil
	}
	seen := map[string]bool{}
	out := make([]string, 0, len(list))
	for _, item := range list {
		if v := strings.TrimSpace(item); v != "" && !seen[v] {
			seen[v] = true
			out = append(out, v)
		}
	}
	return out
}

func normalizeAllowedScopesInput(raw []string) ([]string, error) {
	if raw == nil {
		return nil, nil
	}
	seen := map[string]bool{}
	out := make([]string, 0, len(raw))
	for _, item := range raw {
		v := strings.TrimSpace(item)
		if v == "" || len(v) > 128 {
			return nil, badReq("空间白名单包含无效空间 ID。")
		}
		if !seen[v] {
			seen[v] = true
			out = append(out, v)
		}
	}
	if len(out) > 100 {
		return nil, badReq("空间白名单条目过多。")
	}
	return out, nil
}

func normalizeAuthAvatarData(raw string) (string, error) {
	match := reAuthAvatarData.FindStringSubmatch(strings.TrimSpace(raw))
	if len(match) != 3 {
		return "", badReq("头像数据必须为 PNG、JPEG 或 WebP Base64 Data URL。")
	}
	decoded, err := base64.StdEncoding.DecodeString(match[2])
	if err != nil || len(decoded) == 0 || len(decoded) > maxAuthAvatarBytes {
		return "", httpx.Fail(413, fmt.Sprintf("头像数据大小必须在 1 字节到 %d KiB 之间。", maxAuthAvatarBytes/1024), "too_large")
	}
	prepared, err := avatar.PrepareAsset(decoded, match[1])
	if err != nil {
		return "", err
	}
	outBytes, outType := prepared.Bytes, prepared.ContentType
	if len(outBytes) > maxAuthAvatarBytes {
		// Pure-Go lossless VP8L lacks lossy compression; re-encode the already-sanitized
		// 512x512 image as compressed PNG or JPEG (both accepted by decodeStoredAuthAvatarData).
		if img, decErr := xwebp.Decode(bytes.NewReader(prepared.Bytes)); decErr == nil {
			var pngBuf bytes.Buffer
			enc := png.Encoder{CompressionLevel: png.BestCompression}
			if enc.Encode(&pngBuf, img) == nil && pngBuf.Len() <= maxAuthAvatarBytes {
				outBytes, outType = pngBuf.Bytes(), "image/png"
			} else {
				var jpgBuf bytes.Buffer
				if jpeg.Encode(&jpgBuf, img, &jpeg.Options{Quality: 85}) == nil && jpgBuf.Len() <= maxAuthAvatarBytes {
					outBytes, outType = jpgBuf.Bytes(), "image/jpeg"
				}
			}
		}
	}
	if len(outBytes) > maxAuthAvatarBytes {
		return "", httpx.Fail(413, fmt.Sprintf("处理后的头像超过 %d KiB 上限。", maxAuthAvatarBytes/1024), "too_large")
	}
	return "data:" + outType + ";base64," + base64.StdEncoding.EncodeToString(outBytes), nil
}

func decodeStoredAuthAvatarData(raw string) (data []byte, contentType, ext string, ok bool) {
	match := reAuthAvatarData.FindStringSubmatch(strings.TrimSpace(raw))
	if len(match) != 3 {
		return nil, "", "", false
	}
	decoded, err := base64.StdEncoding.DecodeString(match[2])
	if err != nil || len(decoded) == 0 || len(decoded) > maxAuthAvatarBytes {
		return nil, "", "", false
	}
	ext = "jpg"
	switch match[1] {
	case "image/webp":
		ext = "webp"
	case "image/png":
		ext = "png"
	}
	return decoded, match[1], ext, true
}

func nonEmptyOr(v, fallback string) string {
	if v != "" {
		return v
	}
	return fallback
}

func readBodyBytes(r *http.Request, maxBytes int64) ([]byte, error) {
	if r.Body == nil {
		return nil, nil
	}
	raw, err := io.ReadAll(io.LimitReader(r.Body, maxBytes+1))
	if err != nil {
		return nil, badReq("请求体读取失败。")
	}
	if int64(len(raw)) > maxBytes {
		return nil, httpx.Fail(413, "请求体过大。", "too_large")
	}
	return bytes.TrimSpace(raw), nil
}
