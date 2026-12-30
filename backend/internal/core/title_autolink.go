package core

import (
	"strings"
	"unicode"
	"unicode/utf16"
	"unicode/utf8"
)

/* ── Title runs (src/core/title.ts) ──────────────────────────────────────── */

// Capitalized uppercases the first UTF-16 code unit (matching JS charAt(0).toUpperCase() + slice(1)).
func Capitalized(word string) string {
	if word == "" {
		return ""
	}
	r, size := utf8.DecodeRuneInString(word)
	return strings.ToUpper(string(r)) + word[size:]
}

// TitleRuns keeps only single-line text and safe links (no mentions, no bold/italic/code/color).
func TitleRuns(content InlineContent) InlineContent {
	runs := make(InlineContent, 0, len(content))
	for _, run := range NormalizeInlineContent(content) {
		if run.Mention != nil {
			continue
		}
		var marks *InlineMarks
		if run.Marks != nil && run.Marks.Link != "" {
			marks = &InlineMarks{Link: run.Marks.Link}
		}
		runs = append(runs, InlineRun{
			Text:  reLineBreaks.ReplaceAllString(run.Text, " "),
			Marks: marks,
		})
	}
	return NormalizeInlineContent(runs)
}

// TitleHasLinks reports whether any run carries a link mark.
func TitleHasLinks(content InlineContent) bool {
	for _, run := range content {
		if run.Marks != nil && run.Marks.Link != "" {
			return true
		}
	}
	return false
}

// PageTitleContent matches src/core/title.ts pageTitleContent.
func PageTitleContent(title string, titleContent InlineContent) InlineContent {
	runs := TitleRuns(titleContent)
	if TitleHasLinks(runs) && InlinePlainText(runs) == title {
		return runs
	}
	return InlineFromText(title, nil)
}

// TitleFields matches src/core/title.ts titleFields.
func TitleFields(content InlineContent) (string, InlineContent) {
	runs := TitleRuns(content)
	plain := InlinePlainText(runs)
	if TitleHasLinks(runs) {
		return plain, runs
	}
	return plain, nil
}

func onLetterUTF16(text string, offset int, dir int) int {
	units := utf16.Encode([]rune(text))
	if offset > 0 && offset < len(units) && units[offset] >= 0xdc00 && units[offset] <= 0xdfff {
		if dir < 0 {
			return offset - 1
		}
		return offset + 1
	}
	return offset
}

// ReplaceInTitle matches src/core/title.ts replaceInTitle.
func ReplaceInTitle(content InlineContent, start, end int, text string) InlineContent {
	head, rest := SplitInlineContent(content, start)
	span := end - start
	if span < 0 {
		span = 0
	}
	removed, tail := SplitInlineContent(rest, span)
	var beforeLink string
	if len(head) > 0 && head[len(head)-1].Marks != nil {
		beforeLink = head[len(head)-1].Marks.Link
	}
	var link string
	if len(removed) > 0 {
		if removed[0].Marks != nil {
			link = removed[0].Marks.Link
		}
	} else if beforeLink != "" && len(tail) > 0 && tail[0].Marks != nil && tail[0].Marks.Link == beforeLink {
		link = beforeLink
	}
	line := reLineBreaks.ReplaceAllString(text, " ")
	out := make(InlineContent, 0, len(head)+len(tail)+1)
	out = append(out, head...)
	if line != "" {
		var marks *InlineMarks
		if link != "" {
			marks = &InlineMarks{Link: link}
		}
		out = append(out, InlineRun{Text: line, Marks: marks})
	}
	out = append(out, tail...)
	return TitleRuns(out)
}

// CarriedTitle matches src/core/title.ts carriedTitle.
func CarriedTitle(before InlineContent, title string) InlineContent {
	old := InlinePlainText(before)
	if old == title {
		return before
	}
	prefix, suffix := SharedEnds(old, title)
	oldLen := utf16Len(old)
	titleLen := utf16Len(title)
	start := onLetterUTF16(old, prefix, -1)
	end := onLetterUTF16(old, oldLen-suffix, 1)
	inserted := utf16Slice(title, start, titleLen-(oldLen-end))
	return ReplaceInTitle(before, start, end, inserted)
}

// RenamedTitle matches src/core/title.ts renamedTitle.
func RenamedTitle(pageTitle string, pageTitleRuns InlineContent, nextTitle string) (string, InlineContent) {
	before := PageTitleContent(pageTitle, pageTitleRuns)
	if !TitleHasLinks(before) {
		return nextTitle, nil
	}
	carried := CarriedTitle(before, nextTitle)
	if TitleHasLinks(carried) && InlinePlainText(carried) == nextTitle {
		return nextTitle, carried
	}
	return nextTitle, nil
}

/* ── Autolink (src/core/autolink.ts) ─────────────────────────────────────── */

// FoundAddress describes a web address found in text (Start/End in UTF-16 units).
type FoundAddress struct {
	Start int    `json:"start"`
	End   int    `json:"end"`
	Href  string `json:"href"`
}

func isAutolinkPrevBlocked(r rune) bool {
	if r == '_' {
		return true
	}
	return unicode.Is(unicode.Latin, r) ||
		unicode.Is(unicode.Cyrillic, r) ||
		unicode.Is(unicode.Greek, r) ||
		unicode.Is(unicode.Number, r)
}

func isCJKOrFullwidth(r rune) bool {
	if (r >= 0x3000 && r <= 0x303f) || (r >= 0xff00 && r <= 0xffef) {
		return true
	}
	return unicode.Is(unicode.Han, r) ||
		unicode.Is(unicode.Hiragana, r) ||
		unicode.Is(unicode.Katakana, r) ||
		unicode.Is(unicode.Hangul, r)
}

func isAutolinkStop(r rune) bool {
	if unicode.IsSpace(r) {
		return true
	}
	switch r {
	case '<', '>', '"', '\'', '`', '\u2063':
		return true
	}
	return isCJKOrFullwidth(r)
}

func isTrailingPunct(r rune) bool {
	switch r {
	case '.', ',', ';', ':', '!', '?', '…', '*', '_', '~':
		return true
	}
	return false
}

func autolinkHref(written string) string {
	href := written
	if len(written) >= 4 && strings.EqualFold(written[:4], "www.") {
		href = "https://" + written
	}
	if !validWebHost(href) {
		return ""
	}
	return href
}

// FindAddresses matches src/core/autolink.ts findAddresses (offsets in UTF-16 units).
func FindAddresses(text string) []FoundAddress {
	found := make([]FoundAddress, 0)
	n := len(text)
	for i := 0; i < n; {
		// Check prefix http://, https://, or www. (case-insensitive)
		prefixLen := 0
		if n-i >= 8 && strings.EqualFold(text[i:i+8], "https://") {
			prefixLen = 8
		} else if n-i >= 7 && strings.EqualFold(text[i:i+7], "http://") {
			prefixLen = 7
		} else if n-i >= 4 && strings.EqualFold(text[i:i+4], "www.") {
			prefixLen = 4
		}
		if prefixLen == 0 {
			_, sz := utf8.DecodeRuneInString(text[i:])
			i += sz
			continue
		}
		if i > 0 {
			prevRune, _ := utf8.DecodeLastRuneInString(text[:i])
			if isAutolinkPrevBlocked(prevRune) {
				i++
				continue
			}
		}
		j := i + prefixLen
		for j < n {
			r, sz := utf8.DecodeRuneInString(text[j:])
			if isAutolinkStop(r) {
				break
			}
			j += sz
		}
		if j == i+prefixLen {
			// Match requires at least 1 char after prefix.
			i += prefixLen
			continue
		}
		written := text[i:j]
		for len(written) > 0 {
			last, sz := utf8.DecodeLastRuneInString(written)
			if isTrailingPunct(last) {
				written = written[:len(written)-sz]
			} else if last == ')' && strings.Count(written, ")") > strings.Count(written, "(") {
				written = written[:len(written)-1]
			} else if last == ']' && strings.Count(written, "]") > strings.Count(written, "[") {
				written = written[:len(written)-1]
			} else {
				break
			}
		}
		if href := autolinkHref(written); href != "" {
			startU16 := byteIndexToUTF16(text, i)
			found = append(found, FoundAddress{
				Start: startU16,
				End:   startU16 + utf16Len(written),
				Href:  href,
			})
		}
		i = j
	}
	return found
}

func isLinkableRange(content InlineContent, start, end int) bool {
	runs := SliceInlineContent(content, start, end)
	if len(runs) == 0 {
		return false
	}
	for _, r := range runs {
		if r.Mention != nil {
			return false
		}
		if r.Marks != nil && (r.Marks.Link != "" || r.Marks.Code) {
			return false
		}
	}
	return true
}

// LinkifyContent matches src/core/autolink.ts linkifyContent.
func LinkifyContent(content InlineContent, from, to int) InlineContent {
	next := content
	for _, addr := range FindAddresses(InlinePlainText(content)) {
		if addr.Start < from || addr.End > to {
			continue
		}
		if !isLinkableRange(next, addr.Start, addr.End) {
			continue
		}
		next = ApplyMarkToRange(next, addr.Start, addr.End, "link", addr.Href)
	}
	return next
}
