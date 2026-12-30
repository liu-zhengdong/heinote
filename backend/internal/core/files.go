package core

import (
	"fmt"
	"math"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode"
)

var (
	reStoredID      = regexp.MustCompile(`^[A-Za-z0-9_-]{1,80}$`)
	reMediaType     = regexp.MustCompile(`^[\w.+-]{1,60}/[\w.+-]{1,60}$`)
	reImageType     = regexp.MustCompile(`(?i)^image/(?:png|jpe?g|gif|webp|avif|bmp|svg\+xml)$`)
	reDeviceName    = regexp.MustCompile(`(?i)^(?:con|prn|aux|nul|com[1-9]|lpt[1-9]|conin\$|conout\$)(?:\.|$)`)
	reFileExtension = regexp.MustCompile(`(?i)\.([A-Za-z][A-Za-z0-9]{0,9}|7z|3gp|3g2)$`)
)

func hasUnportableChar(s string) bool {
	for _, r := range s {
		if r <= 0x1f || r == 0x7f {
			return true
		}
		switch r {
		case '\\', ':', '*', '?', '"', '<', '>', '|':
			return true
		}
	}
	return false
}

func portableSegment(segment string) bool {
	if len(segment) == 0 || utf16Len(segment) > 100 {
		return false
	}
	decoded := segment
	if d, err := url.PathUnescape(segment); err == nil {
		decoded = d
	}
	if hasUnportableChar(segment) || hasUnportableChar(decoded) {
		return false
	}
	if strings.HasSuffix(decoded, ".") || strings.HasSuffix(decoded, " ") {
		return false
	}
	if decoded == "." || decoded == ".." {
		return false
	}
	if strings.Contains(decoded, "/") {
		return false
	}
	if reDeviceName.MatchString(decoded) {
		return false
	}
	return true
}

// ValidStoredFilePath matches src/core/files.ts validStoredFilePath.
func ValidStoredFilePath(value string) bool {
	if utf16Len(value) > 320 {
		return false
	}
	segments := strings.Split(value, "/")
	if len(segments) < 2 || segments[0] != "files" {
		return false
	}
	for _, seg := range segments[1:] {
		if !portableSegment(seg) {
			return false
		}
	}
	return true
}

// NormalizeMediaType matches src/core/files.ts normalizeMediaType.
func NormalizeMediaType(value any) string {
	s, ok := value.(string)
	if !ok {
		return "application/octet-stream"
	}
	base := s
	if idx := strings.IndexByte(base, ';'); idx >= 0 {
		base = base[:idx]
	}
	base = strings.ToLower(strings.TrimSpace(base))
	if reMediaType.MatchString(base) {
		return base
	}
	return "application/octet-stream"
}

// NormalizeAudioDuration matches src/core/files.ts normalizeAudioDuration.
func NormalizeAudioDuration(value any) *float64 {
	n, ok := asFiniteFloat(value)
	if !ok || n <= 0 || n > 86400 {
		return nil
	}
	rounded := jsRound(n*100) / 100
	if rounded <= 0 {
		return nil
	}
	return &rounded
}

func normalizeDimension(value any) *int {
	n, ok := asFiniteFloat(value)
	if !ok || n <= 0 || n > 50000 {
		return nil
	}
	d := jsRoundInt(n)
	return &d
}

// NormalizeStoredFile validates an untrusted file reference (map or *StoredFile).
func NormalizeStoredFile(value any) *StoredFile {
	if value == nil {
		return nil
	}
	if sf, ok := value.(*StoredFile); ok {
		if sf == nil {
			return nil
		}
		m := map[string]any{
			"path":  sf.Path,
			"owner": sf.Owner,
			"name":  sf.Name,
			"size":  float64(sf.Size),
			"type":  sf.Type,
		}
		if sf.Space != "" {
			m["space"] = sf.Space
		}
		if sf.Width != nil {
			m["width"] = float64(*sf.Width)
		}
		if sf.Height != nil {
			m["height"] = float64(*sf.Height)
		}
		if sf.Duration != nil {
			m["duration"] = *sf.Duration
		}
		if sf.Preview != "" {
			m["preview"] = sf.Preview
		}
		value = m
	} else if sf, ok := value.(StoredFile); ok {
		return NormalizeStoredFile(&sf)
	}
	candidate, ok := value.(map[string]any)
	if !ok {
		return nil
	}
	pathStr, ok := candidate["path"].(string)
	if !ok || !ValidStoredFilePath(pathStr) {
		return nil
	}
	ownerStr, ok := candidate["owner"].(string)
	if !ok || !reStoredID.MatchString(ownerStr) {
		return nil
	}
	out := &StoredFile{
		Path:  pathStr,
		Owner: ownerStr,
		Name:  "file",
		Type:  NormalizeMediaType(candidate["type"]),
	}
	if spaceStr, ok := candidate["space"].(string); ok && reStoredID.MatchString(spaceStr) {
		out.Space = spaceStr
	}
	if nameStr, ok := candidate["name"].(string); ok && strings.TrimSpace(nameStr) != "" {
		out.Name = utf16Slice(nameStr, 0, 255)
	}
	if sizeVal, ok := asFiniteFloat(candidate["size"]); ok && sizeVal >= 0 {
		out.Size = jsRoundInt(sizeVal)
	}
	w := normalizeDimension(candidate["width"])
	h := normalizeDimension(candidate["height"])
	if w != nil && h != nil {
		out.Width = w
		out.Height = h
	}
	out.Duration = NormalizeAudioDuration(candidate["duration"])
	if prevStr, ok := candidate["preview"].(string); ok && ValidStoredFilePath(prevStr) {
		out.Preview = prevStr
	}
	return out
}

// IsImageType matches src/core/files.ts isImageType.
func IsImageType(mediaType string) bool {
	return reImageType.MatchString(mediaType)
}

// NormalizeImageWidth matches src/core/files.ts normalizeImageWidth.
func NormalizeImageWidth(value any) *int {
	n, ok := asFiniteFloat(value)
	if !ok || n < 40 || n > 4000 {
		return nil
	}
	w := jsRoundInt(n)
	return &w
}

// FormatFileSize matches src/core/files.ts formatFileSize.
func FormatFileSize(bytes int) string {
	if bytes < 1024 {
		return fmt.Sprintf("%d B", bytes)
	}
	if bytes < 1024*1024 {
		if bytes < 10*1024 {
			return fmt.Sprintf("%.1f KB", float64(bytes)/1024)
		}
		return fmt.Sprintf("%.0f KB", float64(bytes)/1024)
	}
	if bytes < 1024*1024*1024 {
		if bytes < 10*1024*1024 {
			return fmt.Sprintf("%.1f MB", float64(bytes)/(1024*1024))
		}
		return fmt.Sprintf("%.0f MB", float64(bytes)/(1024*1024))
	}
	return fmt.Sprintf("%.2f GB", float64(bytes)/(1024*1024*1024))
}

/* ── Embeds (src/core/embeds.ts) ─────────────────────────────────────────── */

var (
	reVideoID     = regexp.MustCompile(`^[A-Za-z0-9_-]{11}$`)
	reXHandle     = regexp.MustCompile(`^[A-Za-z0-9_]{1,15}$`)
	reXPostID     = regexp.MustCompile(`^[0-9]{1,19}$`)
	reDigits1to6  = regexp.MustCompile(`^[0-9]{1,6}$`)
	reStartHMS    = regexp.MustCompile(`^(?:([0-9]{1,2})h)?(?:([0-9]{1,4})m)?(?:([0-9]{1,6})s)?$`)
	reTwimgPic    = regexp.MustCompile(`^https://pbs\.twimg\.com/(media|amplify_video_thumb|ext_tw_video_thumb|tweet_video_thumb|profile_images)/[A-Za-z0-9_-]+(?:/[A-Za-z0-9_-]+)*\.(?:jpg|jpeg|png|webp|gif)$`)
	reMediaStand  = regexp.MustCompile(`(?i)(^|\s)pic\.(?:twitter|x)\.com/[A-Za-z0-9]+`)
	reMultiSpace  = regexp.MustCompile(`\s+`)
	reHorizSpace  = regexp.MustCompile(`[^\S\n]+`)
	reEdgeNewline = regexp.MustCompile(` ?\n ?`)
	reManyNewline = regexp.MustCompile(`\n{3,}`)
)

var youtubeHosts = map[string]struct{}{
	"youtube.com": {}, "www.youtube.com": {}, "m.youtube.com": {}, "music.youtube.com": {},
	"youtube-nocookie.com": {}, "www.youtube-nocookie.com": {},
}

var xHosts = map[string]struct{}{
	"x.com": {}, "www.x.com": {}, "mobile.x.com": {},
	"twitter.com": {}, "www.twitter.com": {}, "mobile.twitter.com": {},
}

var xPages = map[string]struct{}{
	"home": {}, "explore": {}, "search": {}, "i": {}, "settings": {}, "notifications": {},
	"messages": {}, "compose": {}, "hashtag": {}, "intent": {}, "share": {}, "login": {},
	"signup": {}, "tos": {}, "privacy": {},
}

func startSeconds(value string) *int {
	if value == "" {
		return nil
	}
	var secs int
	if reDigits1to6.MatchString(value) {
		n, err := strconv.Atoi(value)
		if err != nil {
			return nil
		}
		secs = n
	} else {
		m := reStartHMS.FindStringSubmatch(value)
		if m == nil || (m[1] == "" && m[2] == "" && m[3] == "") {
			return nil
		}
		h, _ := strconv.Atoi(m[1])
		min, _ := strconv.Atoi(m[2])
		s, _ := strconv.Atoi(m[3])
		secs = h*3600 + min*60 + s
	}
	if secs > 0 && secs <= 24*60*60 {
		return &secs
	}
	return nil
}

func splitNonEmptyPath(p string) []string {
	raw := strings.Split(p, "/")
	out := make([]string, 0, len(raw))
	for _, seg := range raw {
		if seg != "" {
			out = append(out, seg)
		}
	}
	return out
}

// EmbedFromURL matches src/core/embeds.ts embedFromUrl.
func EmbedFromURL(address string) *Embed {
	trimmed := strings.TrimSpace(address)
	if trimmed == "" {
		return nil
	}
	u, err := url.Parse(trimmed)
	if err != nil {
		return nil
	}
	scheme := strings.ToLower(u.Scheme)
	if (scheme != "https" && scheme != "http") || u.User != nil {
		return nil
	}
	host := strings.ToLower(u.Hostname())
	if host == "youtu.be" {
		return youtubeEmbed(u, host)
	}
	if _, ok := youtubeHosts[host]; ok {
		return youtubeEmbed(u, host)
	}
	if _, ok := xHosts[host]; ok {
		return xPostEmbed(u)
	}
	return nil
}

func youtubeEmbed(u *url.URL, host string) *Embed {
	parts := splitNonEmptyPath(u.Path)
	var id string
	vertical := false
	switch {
	case host == "youtu.be":
		if len(parts) > 0 {
			id = parts[0]
		}
	case len(parts) == 1 && parts[0] == "watch":
		id = u.Query().Get("v")
	case len(parts) >= 2 && parts[0] == "shorts":
		id = parts[1]
		vertical = true
	case len(parts) >= 2 && (parts[0] == "embed" || parts[0] == "live" || parts[0] == "v"):
		id = parts[1]
	}
	if !reVideoID.MatchString(id) {
		return nil
	}
	q := u.Query()
	rawStart := q.Get("t")
	if rawStart == "" {
		rawStart = q.Get("start")
	}
	start := startSeconds(rawStart)
	var addr string
	if vertical {
		addr = "https://www.youtube.com/shorts/" + id
	} else {
		addr = "https://www.youtube.com/watch?v=" + id
		if start != nil {
			addr += fmt.Sprintf("&t=%ds", *start)
		}
	}
	return &Embed{
		Provider: "youtube",
		URL:      addr,
		VideoID:  id,
		Start:    start,
		Vertical: vertical,
	}
}

func xPostEmbed(u *url.URL) *Embed {
	parts := splitNonEmptyPath(u.Path)
	if len(parts) < 3 || (parts[1] != "status" && parts[1] != "statuses") {
		return nil
	}
	handle, id := parts[0], parts[2]
	if !reXHandle.MatchString(handle) || !reXPostID.MatchString(id) {
		return nil
	}
	if _, reserved := xPages[strings.ToLower(handle)]; reserved {
		return nil
	}
	return &Embed{
		Provider: "x",
		URL:      "https://x.com/" + handle + "/status/" + id,
		Handle:   handle,
		PostID:   id,
	}
}

func isStrippedEmbedRune(r rune) bool {
	if r >= 0 && r < 0x09 {
		return true
	}
	if r >= 0x0b && r < 0x20 {
		return true
	}
	if r >= 0x7f && r < 0xa0 {
		return true
	}
	switch r {
	case 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069, 0xfeff:
		return true
	}
	return false
}

func cleanEmbedWords(value any, max int, keepLines bool) string {
	s, ok := value.(string)
	if !ok {
		return ""
	}
	s = normalizeLineEndings(s)
	var b strings.Builder
	b.Grow(len(s))
	for _, r := range s {
		if isStrippedEmbedRune(r) {
			b.WriteByte(' ')
		} else {
			b.WriteRune(r)
		}
	}
	words := b.String()
	if keepLines {
		words = reHorizSpace.ReplaceAllString(words, " ")
		words = reEdgeNewline.ReplaceAllString(words, "\n")
		words = reManyNewline.ReplaceAllString(words, "\n\n")
		words = strings.TrimSpace(words)
	} else {
		words = strings.TrimSpace(reMultiSpace.ReplaceAllString(words, " "))
	}
	if utf16Len(words) > max {
		return strings.TrimRightFunc(utf16Slice(words, 0, max-1), unicode.IsSpace) + "…"
	}
	return words
}

func withoutMediaStandIns(words any) any {
	s, ok := words.(string)
	if !ok {
		return words
	}
	// Replace /(^|\s)pic\.(?:twitter|x)\.com\/[A-Za-z0-9]+(?=\s|$)/gi with $1
	out := s
	for {
		locs := reMediaStand.FindStringSubmatchIndex(out)
		if locs == nil {
			break
		}
		matchStart, matchEnd := locs[0], locs[1]
		group1Start, group1End := locs[2], locs[3]
		if matchEnd < len(out) {
			r, _ := decodeRuneAt(out, matchEnd)
			if !unicode.IsSpace(r) {
				// Not followed by whitespace or end; advance past matchStart+1
				return s
			}
		}
		out = out[:matchStart] + out[group1Start:group1End] + out[matchEnd:]
	}
	return out
}

func decodeRuneAt(s string, byteIdx int) (rune, int) {
	for _, r := range s[byteIdx:] {
		return r, len(string(r))
	}
	return 0, 0
}

func normalizeEmbedPicture(value any, as string) string {
	s, ok := value.(string)
	if !ok || utf16Len(s) > 300 {
		return ""
	}
	m := reTwimgPic.FindStringSubmatch(s)
	if m == nil {
		return ""
	}
	isAvatar := m[1] == "profile_images"
	if isAvatar != (as == "avatar") {
		return ""
	}
	return s
}

func normalizePostTime(value any) string {
	s, ok := value.(string)
	if !ok || utf16Len(s) > 40 {
		return ""
	}
	t, ok := parseJSDate(s)
	if !ok {
		return ""
	}
	return t.UTC().Format("2006-01-02T15:04:05.000Z")
}

// NormalizeEmbed matches src/core/embeds.ts normalizeEmbed.
func NormalizeEmbed(value any) *Embed {
	if value == nil {
		return nil
	}
	if emb, ok := value.(*Embed); ok {
		if emb == nil {
			return nil
		}
		raw, err := MarshalJSONNoEscape(emb)
		if err != nil {
			return nil
		}
		var m map[string]any
		if err := unmarshalMap(raw, &m); err != nil {
			return nil
		}
		value = m
	} else if emb, ok := value.(Embed); ok {
		return NormalizeEmbed(&emb)
	}
	record, ok := value.(map[string]any)
	if !ok {
		return nil
	}
	rawURL, _ := record["url"].(string)
	base := EmbedFromURL(rawURL)
	if base == nil {
		return nil
	}
	if r, ok := record["read"].(bool); ok && r {
		base.Read = true
	}
	if base.Provider == "youtube" {
		base.Title = cleanEmbedWords(record["title"], 200, false)
		base.Author = cleanEmbedWords(record["author"], 100, false)
		return base
	}
	sensitive, _ := record["sensitive"].(bool)
	base.Name = cleanEmbedWords(record["name"], 100, false)
	base.Text = cleanEmbedWords(withoutMediaStandIns(record["text"]), 1000, true)
	base.Date = cleanEmbedWords(record["date"], 40, false)
	base.Posted = normalizePostTime(record["posted"])
	base.Avatar = normalizeEmbedPicture(record["avatar"], "avatar")
	base.Sensitive = sensitive
	if !sensitive {
		if arr, ok := record["media"].([]any); ok {
			var kept []PostMedia
			for _, item := range arr {
				if len(kept) == 4 {
					break
				}
				m, ok := item.(map[string]any)
				if !ok {
					continue
				}
				kind, _ := m["kind"].(string)
				if kind != "photo" && kind != "video" && kind != "gif" {
					continue
				}
				addr := normalizeEmbedPicture(m["url"], "media")
				if addr == "" {
					continue
				}
				pm := PostMedia{Kind: kind, URL: addr}
				w, wok := wholeInt(m["width"], 100000)
				h, hok := wholeInt(m["height"], 100000)
				if wok && hok && w > 0 && h > 0 {
					pm.Width = intPtr(w)
					pm.Height = intPtr(h)
				}
				kept = append(kept, pm)
			}
			if len(kept) > 0 {
				base.Media = kept
			}
		}
	}
	return base
}

func wholeInt(v any, most int) (int, bool) {
	f, ok := asFiniteFloat(v)
	if !ok || math.Trunc(f) != f || f < 0 || f > float64(most) {
		return 0, false
	}
	return int(f), true
}

func normalizeLineEndings(s string) string {
	if !strings.ContainsRune(s, '\r') {
		return s
	}
	var b strings.Builder
	b.Grow(len(s))
	for i := 0; i < len(s); i++ {
		if s[i] == '\r' {
			b.WriteByte('\n')
			if i+1 < len(s) && s[i+1] == '\n' {
				i++
			}
		} else {
			b.WriteByte(s[i])
		}
	}
	return b.String()
}

// parseJSDate parses ISO 8601 and common RFC date strings like JS Date.parse.
func parseJSDate(raw string) (time.Time, bool) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return time.Time{}, false
	}
	if reISODate.MatchString(s) {
		t, err := time.Parse("2006-01-02", s)
		if err != nil {
			return time.Time{}, false
		}
		return t.UTC(), true
	}
	layouts := []string{
		time.RFC3339Nano,
		time.RFC3339,
		"2006-01-02T15:04:05.999999999",
		"2006-01-02T15:04:05",
		"2006-01-02 15:04:05",
		"2006-01-02T15:04Z07:00",
		"2006-01-02T15:04",
		time.RFC1123Z,
		time.RFC1123,
		time.RFC822Z,
		time.RFC822,
		"Jan 2, 2006",
		"January 2, 2006",
		"2006/01/02",
	}
	for _, layout := range layouts {
		if t, err := time.Parse(layout, s); err == nil {
			return t, true
		}
	}
	return time.Time{}, false
}
