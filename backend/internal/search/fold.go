package search

import (
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"
)

/* ── NFKC + lowercase search folding (zero external dependencies) ─────────── */

// halfwidthKatakana maps U+FF61..U+FF9F to their NFKC fullwidth equivalents.
var halfwidthKatakana = [63]rune{
	0x3002, 0x300C, 0x300D, 0x3001, 0x30FB, 0x30F2, 0x30A1, 0x30A3,
	0x30A5, 0x30A7, 0x30A9, 0x30E3, 0x30E5, 0x30E7, 0x30C3, 0x30FC,
	0x30A2, 0x30A4, 0x30A6, 0x30A8, 0x30AA, 0x30AB, 0x30AD, 0x30AF,
	0x30B1, 0x30B3, 0x30B5, 0x30B7, 0x30B9, 0x30BB, 0x30BD, 0x30BF,
	0x30C1, 0x30C4, 0x30C6, 0x30C8, 0x30CA, 0x30CB, 0x30CC, 0x30CD,
	0x30CE, 0x30CF, 0x30D2, 0x30D5, 0x30D8, 0x30DB, 0x30DE, 0x30DF,
	0x30E0, 0x30E1, 0x30E2, 0x30E4, 0x30E6, 0x30E8, 0x30E9, 0x30EA,
	0x30EB, 0x30EC, 0x30ED, 0x30EF, 0x30F3, 0x3099, 0x309A,
}

// kanaDakuten composes base kana + U+3099 (combining voiced sound mark).
var kanaDakuten = map[rune]rune{
	// Hiragana
	'か': 'が', 'き': 'ぎ', 'く': 'ぐ', 'け': 'げ', 'こ': 'ご',
	'さ': 'ざ', 'し': 'じ', 'す': 'ず', 'せ': 'ぜ', 'そ': 'ぞ',
	'た': 'だ', 'ち': 'ぢ', 'つ': 'づ', 'て': 'で', 'と': 'ど',
	'は': 'ば', 'ひ': 'び', 'ふ': 'ぶ', 'へ': 'べ', 'ほ': 'ぼ',
	'う': 'ゔ', 'ゝ': 'ゞ',
	// Katakana
	'カ': 'ガ', 'キ': 'ギ', 'ク': 'グ', 'ケ': 'ゲ', 'コ': 'ゴ',
	'サ': 'ザ', 'シ': 'ジ', 'ス': 'ズ', 'セ': 'ゼ', 'ソ': 'ゾ',
	'タ': 'ダ', 'チ': 'ヂ', 'ツ': 'ヅ', 'テ': 'デ', 'ト': 'ド',
	'ハ': 'バ', 'ヒ': 'ビ', 'フ': 'ブ', 'ヘ': 'ベ', 'ホ': 'ボ',
	'ウ': 'ヴ', 'ワ': 'ヷ', 'ヰ': 'ヸ', 'ヱ': 'ヹ', 'ヲ': 'ヺ', 'ヽ': 'ヾ',
}

// kanaHandakuten composes base kana + U+309A (combining semi-voiced sound mark).
var kanaHandakuten = map[rune]rune{
	'は': 'ぱ', 'ひ': 'ぴ', 'ふ': 'ぷ', 'へ': 'ぺ', 'ほ': 'ぽ',
	'ハ': 'パ', 'ヒ': 'ピ', 'フ': 'プ', 'ヘ': 'ペ', 'ホ': 'ポ',
}

// latinCompose covers common NFD combining diacritics (grave, acute, circumflex, tilde, diaeresis, ring, cedilla).
type runePair struct{ base, mark rune }

var latinCompose = map[runePair]rune{
	{'A', 0x0300}: 'À', {'A', 0x0301}: 'Á', {'A', 0x0302}: 'Â', {'A', 0x0303}: 'Ã', {'A', 0x0308}: 'Ä', {'A', 0x030A}: 'Å',
	{'a', 0x0300}: 'à', {'a', 0x0301}: 'á', {'a', 0x0302}: 'â', {'a', 0x0303}: 'ã', {'a', 0x0308}: 'ä', {'a', 0x030A}: 'å',
	{'C', 0x0327}: 'Ç', {'c', 0x0327}: 'ç',
	{'E', 0x0300}: 'È', {'E', 0x0301}: 'É', {'E', 0x0302}: 'Ê', {'E', 0x0308}: 'Ë',
	{'e', 0x0300}: 'è', {'e', 0x0301}: 'é', {'e', 0x0302}: 'ê', {'e', 0x0308}: 'ë',
	{'I', 0x0300}: 'Ì', {'I', 0x0301}: 'Í', {'I', 0x0302}: 'Î', {'I', 0x0308}: 'Ï',
	{'i', 0x0300}: 'ì', {'i', 0x0301}: 'í', {'i', 0x0302}: 'î', {'i', 0x0308}: 'ï',
	{'N', 0x0303}: 'Ñ', {'n', 0x0303}: 'ñ',
	{'O', 0x0300}: 'Ò', {'O', 0x0301}: 'Ó', {'O', 0x0302}: 'Ô', {'O', 0x0303}: 'Õ', {'O', 0x0308}: 'Ö',
	{'o', 0x0300}: 'ò', {'o', 0x0301}: 'ó', {'o', 0x0302}: 'ô', {'o', 0x0303}: 'õ', {'o', 0x0308}: 'ö',
	{'U', 0x0300}: 'Ù', {'U', 0x0301}: 'Ú', {'U', 0x0302}: 'Û', {'U', 0x0308}: 'Ü',
	{'u', 0x0300}: 'ù', {'u', 0x0301}: 'ú', {'u', 0x0302}: 'û', {'u', 0x0308}: 'ü',
	{'Y', 0x0301}: 'Ý', {'y', 0x0301}: 'ý', {'y', 0x0308}: 'ÿ',
}

var compatExpansions = map[rune]string{
	0x00A0: " ", 0x3000: " ",
	0xFB00: "ff", 0xFB01: "fi", 0xFB02: "fl", 0xFB03: "ffi", 0xFB04: "ffl",
	0x2122: "tm", 0x2026: "...",
	0xFFE0: "¢", 0xFFE1: "£", 0xFFE2: "¬", 0xFFE3: " ¯", 0xFFE4: "¦", 0xFFE5: "¥", 0xFFE6: "₩",
}

// FoldSearch normalizes width and composition (NFKC-compatible for search) and lowercases text.
// Mirrors server/search-index.ts foldSearch (`text.normalize("NFKC").toLowerCase()`).
func FoldSearch(text string) string {
	if text == "" {
		return ""
	}
	// Fast path for pure ASCII: only lowercase needed.
	asciiOnly := true
	for i := 0; i < len(text); i++ {
		if text[i] >= utf8.RuneSelf {
			asciiOnly = false
			break
		}
	}
	if asciiOnly {
		return strings.ToLower(text)
	}

	// Step 1: compatibility width mapping (fullwidth ASCII, halfwidth katakana, compat forms).
	mapped := make([]rune, 0, len(text))
	for _, r := range text {
		switch {
		case r >= 0xFF01 && r <= 0xFF5E:
			mapped = append(mapped, r-0xFEE0)
		case r >= 0xFF61 && r <= 0xFF9F:
			mapped = append(mapped, halfwidthKatakana[r-0xFF61])
		default:
			if exp, ok := compatExpansions[r]; ok {
				for _, er := range exp {
					mapped = append(mapped, er)
				}
			} else {
				mapped = append(mapped, r)
			}
		}
	}

	// Step 2: canonical composition for kana dakuten/handakuten and common Latin NFD sequences, then lowercase.
	var b strings.Builder
	b.Grow(len(text))
	for i := 0; i < len(mapped); i++ {
		cur := mapped[i]
		if i+1 < len(mapped) {
			next := mapped[i+1]
			if next == 0x3099 {
				if comp, ok := kanaDakuten[cur]; ok {
					b.WriteRune(unicode.ToLower(comp))
					i++
					continue
				}
			} else if next == 0x309A {
				if comp, ok := kanaHandakuten[cur]; ok {
					b.WriteRune(unicode.ToLower(comp))
					i++
					continue
				}
			} else if comp, ok := latinCompose[runePair{cur, next}]; ok {
				b.WriteRune(unicode.ToLower(comp))
				i++
				continue
			}
		}
		b.WriteRune(unicode.ToLower(cur))
	}
	return b.String()
}

// CanUseTrigram reports whether foldedQuery can use SQLite FTS5 trigram MATCH
// (requires at least 3 Unicode code points and no NUL byte).
func CanUseTrigram(foldedQuery string) bool {
	if foldedQuery == "" || strings.IndexByte(foldedQuery, 0) >= 0 {
		return false
	}
	count := 0
	for range foldedQuery {
		count++
		if count >= 3 {
			return true
		}
	}
	return false
}

// FTSPhrase escapes foldedQuery as an FTS5 phrase literal.
func FTSPhrase(foldedQuery string) string {
	return `"` + strings.ReplaceAll(foldedQuery, `"`, `""`) + `"`
}

/* ── Page-chat mention parsing (mirrors src/core/page-chat.ts) ────────────── */

var (
	rePageMention = regexp.MustCompile(`\[\[page:([A-Za-z0-9_-]+)\]\]`)
	reChatToken   = regexp.MustCompile(`\[\[page:([A-Za-z0-9_-]+)\]\]|\[\[private-page\]\]|@\[user:([A-Za-z0-9_-]+)(?::([^\]]+))?\]|@\[agent:([A-Za-z0-9_-]+)(?::([^\]]+))?\]`)
)

// ExtractMentionedPageIDs extracts unique page IDs from `[[page:<id>]]` tokens.
func ExtractMentionedPageIDs(body string) []string {
	matches := rePageMention.FindAllStringSubmatch(body, -1)
	if len(matches) == 0 {
		return nil
	}
	seen := make(map[string]struct{}, len(matches))
	out := make([]string, 0, len(matches))
	for _, m := range matches {
		if m[1] == "" {
			continue
		}
		if _, dup := seen[m[1]]; dup {
			continue
		}
		seen[m[1]] = struct{}{}
		out = append(out, m[1])
	}
	return out
}

// FormatChatPlainText renders chat body tokens to human-readable plain text,
// mirroring src/core/page-chat.ts formatChatPlainText.
func FormatChatPlainText(
	body string,
	resolvePageTitle func(pageID string) string,
	resolveUserName func(userID, fallbackName string) string,
) string {
	locs := reChatToken.FindAllStringSubmatchIndex(body, -1)
	if len(locs) == 0 {
		return strings.TrimSpace(body)
	}
	var b strings.Builder
	b.Grow(len(body))
	cursor := 0
	for _, loc := range locs {
		if loc[0] > cursor {
			b.WriteString(body[cursor:loc[0]])
		}
		full := body[loc[0]:loc[1]]
		switch {
		case full == "[[private-page]]":
			b.WriteString("「未公开页面」")
		case loc[2] >= 0:
			pid := body[loc[2]:loc[3]]
			title := ""
			if resolvePageTitle != nil {
				title = resolvePageTitle(pid)
			}
			if title != "" {
				b.WriteString("「" + title + "」")
			} else {
				b.WriteString("「未公开页面」")
			}
		case loc[4] >= 0:
			uid := body[loc[4]:loc[5]]
			fb := ""
			if loc[6] >= 0 {
				fb = body[loc[6]:loc[7]]
			}
			name := fb
			if resolveUserName != nil {
				name = resolveUserName(uid, fb)
			}
			if name == "" {
				name = "用户"
			}
			b.WriteString("@" + name)
		case loc[8] >= 0:
			fb := ""
			if loc[10] >= 0 {
				fb = body[loc[10]:loc[11]]
			}
			if fb == "" {
				fb = "Agent"
			}
			b.WriteString("@" + fb)
		}
		cursor = loc[1]
	}
	if cursor < len(body) {
		b.WriteString(body[cursor:])
	}
	return strings.TrimSpace(b.String())
}

/* ── Memo summary title (mirrors src/core/memos.ts memoSummaryTitle) ──────── */

var (
	reMemoHeading  = regexp.MustCompile(`^#{1,6}\s+`)
	reMemoBullet   = regexp.MustCompile(`^[-*+]\s+(?:\[[ xX]\]\s+)?`)
	reMemoNumbered = regexp.MustCompile(`^\d+\.\s+`)
	reMemoQuote    = regexp.MustCompile(`^>\s+`)
	reMemoTag      = regexp.MustCompile(`(^|[\s(（\[【])#([^\s#.,，。!?！？:：;；)）\]】` + "`" + `'"\\]{1,40})`)
	reMultiSpace2  = regexp.MustCompile(`\s{2,}`)
)

// MemoSummaryTitle derives a concise title for memo search hits (mirrors src/core/memos.ts).
func MemoSummaryTitle(text string) string {
	for _, rawLine := range strings.Split(text, "\n") {
		line := strings.TrimSpace(rawLine)
		line = reMemoHeading.ReplaceAllString(line, "")
		line = reMemoBullet.ReplaceAllString(line, "")
		line = reMemoNumbered.ReplaceAllString(line, "")
		line = reMemoQuote.ReplaceAllString(line, "")
		withoutTags := reMemoTag.ReplaceAllString(line, "$1")
		withoutTags = strings.TrimSpace(reMultiSpace2.ReplaceAllString(withoutTags, " "))
		if withoutTags != "" {
			return truncateUTF16Ellipsis(withoutTags, 60)
		}
	}
	return "来自闪念的页面"
}

func truncateUTF16Ellipsis(s string, maxUnits int) string {
	// Use UTF-16 code units matching JS string.length / slice.
	u16 := 0
	for _, r := range s {
		if r >= 0x10000 {
			u16 += 2
		} else {
			u16++
		}
	}
	if u16 <= maxUnits {
		return s
	}
	cut := sliceUTF16(s, maxUnits-1)
	return strings.TrimRightFunc(cut, unicode.IsSpace) + "…"
}

func sliceUTF16(s string, maxUnits int) string {
	if maxUnits <= 0 {
		return ""
	}
	u := 0
	for i, r := range s {
		w := 1
		if r >= 0x10000 {
			w = 2
		}
		if u+w > maxUnits {
			return s[:i]
		}
		u += w
	}
	return s
}
