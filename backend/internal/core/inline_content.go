package core

import (
	"encoding/json"
	"fmt"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf16"
)

/* ── UTF-16 helpers matching JavaScript string offsets ────────────────────── */

func utf16Len(s string) int {
	n := 0
	for _, r := range s {
		if r >= 0x10000 {
			n += 2
		} else {
			n++
		}
	}
	return n
}

func utf16Slice(s string, start, end int) string {
	units := utf16.Encode([]rune(s))
	if start < 0 {
		start = 0
	}
	if end > len(units) {
		end = len(units)
	}
	if start >= end {
		return ""
	}
	return string(utf16.Decode(units[start:end]))
}

func utf16IndexToByteIndex(s string, u16Offset int) int {
	if u16Offset <= 0 {
		return 0
	}
	u := 0
	for i, r := range s {
		if u >= u16Offset {
			return i
		}
		if r >= 0x10000 {
			u += 2
		} else {
			u++
		}
	}
	return len(s)
}

func byteIndexToUTF16(s string, byteIdx int) int {
	return utf16Len(s[:byteIdx])
}

func unmarshalMap(raw []byte, dst *map[string]any) error {
	return json.Unmarshal(raw, dst)
}

/* ── Link & Mention validation (src/core/inline-content.ts) ───────────────── */

var (
	reKeptLink   = regexp.MustCompile(`(?i)^(?:https?://|mailto:[^\s]+|#)`)
	reWebLink    = regexp.MustCompile(`(?i)^https?://`)
	reMailtoLink = regexp.MustCompile(`(?i)^mailto:[^\s]+$`)
	reWebAddress = regexp.MustCompile(`(?i)^https?://\S+$`)
	rePageID     = regexp.MustCompile(`^[A-Za-z0-9_-]{1,80}$`)
	reISODate    = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}$`)
	reTLDLetters = regexp.MustCompile(`\p{L}{2,}$`)
	reLineBreaks = regexp.MustCompile(`[\r\n\x{2028}\x{2029}]+`)
)

// IsKeptLink reports whether href is http(s)://, mailto:, or #page.
func IsKeptLink(href string) bool {
	return reKeptLink.MatchString(href)
}

// IsWebLink reports whether href is an http(s) URL.
func IsWebLink(href string) bool {
	return reWebLink.MatchString(href)
}

// IsMailtoLink reports whether href is a mailto: address.
func IsMailtoLink(href string) bool {
	return reMailtoLink.MatchString(href)
}

// IsExternalLink reports whether href is http(s) or mailto:.
func IsExternalLink(href string) bool {
	return IsWebLink(href) || IsMailtoLink(href)
}

// IsWebAddress reports whether text is a single web address.
func IsWebAddress(text string) bool {
	return reWebAddress.MatchString(text)
}

func validWebHost(rawURL string) bool {
	u, err := url.Parse(rawURL)
	if err != nil {
		return false
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return false
	}
	host := u.Hostname()
	if host == "" || !strings.Contains(host, ".") || strings.HasPrefix(host, ".") || strings.HasSuffix(host, ".") {
		return false
	}
	// Reject host containing invalid characters that JS URL would fail on.
	for _, r := range host {
		if unicode.IsSpace(r) || r == '<' || r == '>' || r == '"' || r == '\\' {
			return false
		}
	}
	parts := strings.Split(host, ".")
	last := parts[len(parts)-1]
	return reTLDLetters.MatchString(last)
}

// NormalizeMarkdownLinkHref matches src/core/inline-content.ts normalizeMarkdownLinkHref.
func NormalizeMarkdownLinkHref(raw string) (string, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", false
	}
	if IsKeptLink(trimmed) {
		return trimmed, true
	}
	if len(trimmed) >= 4 && strings.EqualFold(trimmed[:4], "www.") {
		promoted := "https://" + trimmed
		if validWebHost(promoted) {
			return promoted, true
		}
	}
	return "", false
}

// SharedEnds returns shared UTF-16 prefix and suffix lengths of before and after.
func SharedEnds(before, after string) (prefix, suffix int) {
	bu := utf16.Encode([]rune(before))
	au := utf16.Encode([]rune(after))
	shortest := len(bu)
	if len(au) < shortest {
		shortest = len(au)
	}
	for prefix < shortest && bu[prefix] == au[prefix] {
		prefix++
	}
	for suffix < shortest-prefix && bu[len(bu)-1-suffix] == au[len(au)-1-suffix] {
		suffix++
	}
	return prefix, suffix
}

// NormalizeMention validates an untrusted mention (map or *Mention).
func NormalizeMention(value any) *Mention {
	if value == nil {
		return nil
	}
	if m, ok := value.(*Mention); ok {
		if m == nil {
			return nil
		}
		raw, err := MarshalJSONNoEscape(m)
		if err != nil {
			return nil
		}
		var obj map[string]any
		if err := json.Unmarshal(raw, &obj); err != nil {
			return nil
		}
		value = obj
	} else if m, ok := value.(Mention); ok {
		return NormalizeMention(&m)
	}
	candidate, ok := value.(map[string]any)
	if !ok {
		return nil
	}
	kind, _ := candidate["kind"].(string)
	switch kind {
	case "page":
		pageID, _ := candidate["page_id"].(string)
		if !rePageID.MatchString(pageID) {
			return nil
		}
		out := &Mention{Kind: "page", PageID: pageID}
		if b, ok := candidate["expanded"].(bool); ok && b {
			out.Expanded = true
		}
		if b, ok := candidate["locked"].(bool); ok && b {
			out.Locked = true
		}
		if v, ok := candidate["view"].(string); ok && rePageID.MatchString(v) {
			out.View = v
		}
		return out
	case "date":
		d, _ := candidate["date"].(string)
		if !reISODate.MatchString(d) {
			return nil
		}
		if !isJSValidISODate(d) {
			return nil
		}
		return &Mention{Kind: "date", Date: d}
	case "equation":
		expr, ok := candidate["expression"].(string)
		if !ok {
			return nil
		}
		return &Mention{Kind: "equation", Expression: utf16Slice(expr, 0, 10000)}
	case "image":
		file := NormalizeStoredFile(candidate["file"])
		if file == nil || !IsImageType(file.Type) {
			return nil
		}
		out := &Mention{Kind: "image", File: file}
		if w, ok := asFiniteFloat(candidate["width"]); ok && w >= 16 && w <= 10000 {
			out.Width = intPtr(jsRoundInt(w))
		}
		return out
	case "file":
		file := NormalizeStoredFile(candidate["file"])
		if file == nil {
			return nil
		}
		out := &Mention{Kind: "file", File: file}
		if d, ok := candidate["display"].(string); ok && (d == "inline" || d == "card") {
			out.Display = d
		}
		return out
	default:
		return nil
	}
}

// isJSValidISODate matches `!Number.isNaN(Date.parse(date))` for YYYY-MM-DD strings.
// Note: JS Date.parse("2026-02-30") rolls over to March 2 and is valid, while month 00 or >12 or day 00 or >31 is NaN.
func isJSValidISODate(s string) bool {
	if !reISODate.MatchString(s) {
		return false
	}
	month, _ := strconv.Atoi(s[5:7])
	day, _ := strconv.Atoi(s[8:10])
	return month >= 1 && month <= 12 && day >= 1 && day <= 31
}

// NormalizeMarks matches src/core/inline-content.ts normalizedMarks.
func NormalizeMarks(marks *InlineMarks, isMention bool) *InlineMarks {
	if marks == nil {
		return nil
	}
	next := &InlineMarks{
		Bold:      marks.Bold,
		Italic:    marks.Italic,
		Underline: marks.Underline,
		Strike:    marks.Strike,
	}
	if marks.Code && !isMention {
		next.Code = true
	}
	if marks.Link != "" && !isMention && IsKeptLink(marks.Link) {
		next.Link = marks.Link
	}
	if IsContentColor(marks.Color) {
		next.Color = marks.Color
	}
	if next.IsEmpty() {
		return nil
	}
	return next
}

func normalizeMarksFromMap(v any, isMention bool) *InlineMarks {
	if v == nil {
		return nil
	}
	if m, ok := v.(*InlineMarks); ok {
		return NormalizeMarks(m, isMention)
	}
	if m, ok := v.(InlineMarks); ok {
		return NormalizeMarks(&m, isMention)
	}
	raw, ok := v.(map[string]any)
	if !ok {
		return nil
	}
	m := &InlineMarks{}
	if b, ok := raw["bold"].(bool); ok && b {
		m.Bold = true
	}
	if b, ok := raw["italic"].(bool); ok && b {
		m.Italic = true
	}
	if b, ok := raw["underline"].(bool); ok && b {
		m.Underline = true
	}
	if b, ok := raw["strike"].(bool); ok && b {
		m.Strike = true
	}
	if b, ok := raw["code"].(bool); ok && b {
		m.Code = true
	}
	if s, ok := raw["link"].(string); ok {
		m.Link = s
	}
	if s, ok := raw["color"].(string); ok {
		m.Color = s
	}
	return NormalizeMarks(m, isMention)
}

// NormalizeInlineContent merges adjacent runs with identical marks, validates mentions,
// and strips stray MentionChar from non-mention text runs.
func NormalizeInlineContent(content InlineContent) InlineContent {
	result := make(InlineContent, 0, len(content))
	var pendingText strings.Builder
	var pendingMarks *InlineMarks
	hasPending := false
	flushPending := func() {
		if !hasPending {
			return
		}
		result = append(result, InlineRun{Text: pendingText.String(), Marks: pendingMarks})
		pendingText.Reset()
		hasPending = false
	}
	for _, run := range content {
		if run.Text == "" {
			continue
		}
		mention := NormalizeMention(run.Mention)
		marks := NormalizeMarks(run.Marks, mention != nil)
		if mention != nil {
			flushPending()
			result = append(result, InlineRun{
				Text:    MentionChar,
				Marks:   marks,
				Mention: mention,
			})
			continue
		}
		text := strings.ReplaceAll(run.Text, MentionChar, "")
		if text == "" {
			continue
		}
		if hasPending && pendingMarks.Equal(marks) {
			pendingText.WriteString(text)
		} else {
			flushPending()
			pendingText.WriteString(text)
			pendingMarks = marks
			hasPending = true
		}
	}
	flushPending()
	return result
}

// NormalizeInlineContentAny normalizes an untrusted JSON slice (or InlineContent) into InlineContent.
func NormalizeInlineContentAny(value any) InlineContent {
	if value == nil {
		return InlineContent{}
	}
	if ic, ok := value.(InlineContent); ok {
		return NormalizeInlineContent(ic)
	}
	if runs, ok := value.([]InlineRun); ok {
		return NormalizeInlineContent(InlineContent(runs))
	}
	arr, ok := value.([]any)
	if !ok {
		return InlineContent{}
	}
	raw := make(InlineContent, 0, len(arr))
	for _, item := range arr {
		obj, ok := item.(map[string]any)
		if !ok {
			continue
		}
		text, ok := obj["text"].(string)
		if !ok || text == "" {
			continue
		}
		mention := NormalizeMention(obj["mention"])
		marks := normalizeMarksFromMap(obj["marks"], mention != nil)
		raw = append(raw, InlineRun{Text: text, Marks: marks, Mention: mention})
	}
	return NormalizeInlineContent(raw)
}

var monthNames = []string{
	"January", "February", "March", "April", "May", "June",
	"July", "August", "September", "October", "November", "December",
}

// DateLabel matches src/core/inline-content.ts dateLabel.
func DateLabel(date string, now *time.Time) string {
	parts := strings.Split(date, "-")
	if len(parts) != 3 {
		return date
	}
	year, _ := strconv.Atoi(parts[0])
	month, _ := strconv.Atoi(parts[1])
	day, _ := strconv.Atoi(parts[2])
	if now != nil {
		target := time.Date(year, time.Month(month), day, 0, 0, 0, 0, time.UTC)
		ref := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, time.UTC)
		days := int(jsRound(target.Sub(ref).Hours() / 24))
		switch days {
		case 0:
			return "Today"
		case 1:
			return "Tomorrow"
		case -1:
			return "Yesterday"
		}
	}
	mName := ""
	if month >= 1 && month <= 12 {
		mName = monthNames[month-1]
	}
	return fmt.Sprintf("%s %d, %d", mName, day, year)
}

// InlineFromText builds normalized InlineContent from plain text and optional marks.
func InlineFromText(text string, marks *InlineMarks) InlineContent {
	if text == "" {
		return InlineContent{}
	}
	norm := NormalizeMarks(marks, false)
	return InlineContent{{Text: text, Marks: norm}}
}

// InlinePlainText joins raw text of all runs (mentions contribute MentionChar).
func InlinePlainText(content InlineContent) string {
	var b strings.Builder
	for _, r := range content {
		b.WriteString(r.Text)
	}
	return b.String()
}

// InlineReadableText renders mentions using describe.
func InlineReadableText(content InlineContent, describe DescribeMention) string {
	var b strings.Builder
	for _, r := range content {
		if r.Mention != nil {
			b.WriteString(describe(r.Mention).Label)
		} else {
			b.WriteString(r.Text)
		}
	}
	return b.String()
}

// InlineReadable replaces mentions with their readable label, preserving marks.
func InlineReadable(content InlineContent, describe DescribeMention) InlineContent {
	out := make(InlineContent, 0, len(content))
	for _, r := range content {
		if r.Mention != nil {
			out = append(out, InlineRun{Text: describe(r.Mention).Label, Marks: r.Marks.Clone()})
		} else {
			out = append(out, r.Clone())
		}
	}
	return NormalizeInlineContent(out)
}

func mentionKey(m *Mention) string {
	switch m.Kind {
	case "page":
		exp, lock := "", ""
		if m.Expanded {
			exp = "open"
		}
		if m.Locked {
			lock = "lock"
		}
		return fmt.Sprintf("%s:%s:%s:%s", m.PageID, exp, lock, m.View)
	case "image":
		w := ""
		if m.Width != nil {
			w = strconv.Itoa(*m.Width)
		}
		p, prev := "", ""
		if m.File != nil {
			p = m.File.Path
			prev = m.File.Preview
		}
		return fmt.Sprintf("%s:%s:%s", p, prev, w)
	case "file":
		p, name := "", ""
		if m.File != nil {
			p = m.File.Path
			name = m.File.Name
		}
		return fmt.Sprintf("file:%s:%s:%s", p, name, m.Display)
	case "equation":
		return "equation:" + m.Expression
	default:
		return m.Date
	}
}

// InlineSignature matches src/core/inline-content.ts inlineSignature.
func InlineSignature(content InlineContent) string {
	var b strings.Builder
	for _, r := range content {
		if r.Mention != nil {
			b.WriteString(MentionChar)
			b.WriteString(mentionKey(r.Mention))
			b.WriteString(MentionChar)
		} else {
			b.WriteString(r.Text)
		}
	}
	return b.String()
}

// SameInlineContent reports exact normalized equality.
func SameInlineContent(left, right InlineContent) bool {
	lb, _ := MarshalJSONNoEscape(NormalizeInlineContent(left))
	rb, _ := MarshalJSONNoEscape(NormalizeInlineContent(right))
	return string(lb) == string(rb)
}

// SplitInlineContent splits content at UTF-16 offset into left and right.
func SplitInlineContent(content InlineContent, offset int) (InlineContent, InlineContent) {
	left := InlineContent{}
	right := InlineContent{}
	remaining := offset
	if remaining < 0 {
		remaining = 0
	}
	for _, run := range NormalizeInlineContent(content) {
		if remaining <= 0 {
			right = append(right, run.Clone())
			continue
		}
		rLen := utf16Len(run.Text)
		if remaining >= rLen {
			left = append(left, run.Clone())
			remaining -= rLen
			continue
		}
		before := utf16Slice(run.Text, 0, remaining)
		after := utf16Slice(run.Text, remaining, rLen)
		if before != "" {
			cp := run.Clone()
			cp.Text = before
			left = append(left, cp)
		}
		if after != "" {
			cp := run.Clone()
			cp.Text = after
			right = append(right, cp)
		}
		remaining = 0
	}
	return NormalizeInlineContent(left), NormalizeInlineContent(right)
}

// SliceInlineContent extracts content in UTF-16 range [start, end).
func SliceInlineContent(content InlineContent, start, end int) InlineContent {
	_, rest := SplitInlineContent(content, start)
	span := end - start
	if span < 0 {
		span = 0
	}
	middle, _ := SplitInlineContent(rest, span)
	return middle
}

// ApplyMarkToRange sets or clears one mark across UTF-16 range [start, end).
func ApplyMarkToRange(content InlineContent, start, end int, mark string, value any) InlineContent {
	if end <= start {
		return NormalizeInlineContent(content)
	}
	head, rest := SplitInlineContent(content, start)
	middle, tail := SplitInlineContent(rest, end-start)
	combined := make(InlineContent, 0, len(head)+len(middle)+len(tail))
	combined = append(combined, head...)
	for _, run := range middle {
		var m InlineMarks
		if run.Marks != nil {
			m = *run.Marks
		}
		switch mark {
		case "bold":
			b, _ := value.(bool)
			m.Bold = b
		case "italic":
			b, _ := value.(bool)
			m.Italic = b
		case "underline":
			b, _ := value.(bool)
			m.Underline = b
		case "strike":
			b, _ := value.(bool)
			m.Strike = b
		case "code":
			b, _ := value.(bool)
			m.Code = b
		case "link":
			s, _ := value.(string)
			m.Link = s
		case "color":
			s, _ := value.(string)
			m.Color = s
		}
		combined = append(combined, InlineRun{
			Text:    run.Text,
			Marks:   NormalizeMarks(&m, run.Mention != nil),
			Mention: run.Mention.Clone(),
		})
	}
	combined = append(combined, tail...)
	return NormalizeInlineContent(combined)
}

// SoleLink returns the page mention if content consists solely of whitespace and one page mention.
func SoleLink(content InlineContent) *Mention {
	var link *Mention
	mentionCount := 0
	for _, run := range content {
		if run.Mention != nil {
			mentionCount++
			if mentionCount > 1 || run.Mention.Kind != "page" {
				return nil
			}
			link = run.Mention
		} else if strings.TrimSpace(run.Text) != "" {
			return nil
		}
	}
	if mentionCount == 1 {
		return link
	}
	return nil
}

// MountedLink returns SoleLink when expanded is true.
func MountedLink(content InlineContent) *Mention {
	link := SoleLink(content)
	if link != nil && link.Expanded {
		return link
	}
	return nil
}

/* ── StoredRuns (src/core/stored-runs.ts) ────────────────────────────────── */

// StoredRuns converts window InlineContent to stored rich-text runs.
func StoredRuns(content InlineContent) []StoredRun {
	out := make([]StoredRun, 0, len(content))
	for _, run := range content {
		if run.Mention != nil {
			out = append(out, StoredRun{
				Embed: &StoredEmbed{Mention: run.Mention.Clone()},
				Marks: run.Marks.Clone(),
			})
		} else {
			out = append(out, StoredRun{
				Text:  run.Text,
				Marks: run.Marks.Clone(),
			})
		}
	}
	return out
}

// ContentOfRuns converts untrusted stored rich-text runs (from JSON record) into InlineContent.
func ContentOfRuns(value any) InlineContent {
	if value == nil {
		return InlineContent{}
	}
	if runs, ok := value.([]StoredRun); ok {
		out := make(InlineContent, 0, len(runs))
		for _, r := range runs {
			if r.Embed != nil {
				out = append(out, InlineRun{Text: MentionChar, Marks: r.Marks.Clone(), Mention: r.Embed.Mention.Clone()})
			} else {
				out = append(out, InlineRun{Text: r.Text, Marks: r.Marks.Clone()})
			}
		}
		return NormalizeInlineContent(out)
	}
	arr, ok := value.([]any)
	if !ok {
		return InlineContent{}
	}
	out := make(InlineContent, 0, len(arr))
	for _, item := range arr {
		obj, ok := item.(map[string]any)
		if !ok {
			continue
		}
		if embed, ok := obj["embed"].(map[string]any); ok {
			mention := NormalizeMention(embed["mention"])
			marks := normalizeMarksFromMap(obj["marks"], mention != nil)
			out = append(out, InlineRun{Text: MentionChar, Marks: marks, Mention: mention})
			continue
		}
		text, ok := obj["text"].(string)
		if !ok || text == "" {
			continue
		}
		marks := normalizeMarksFromMap(obj["marks"], false)
		out = append(out, InlineRun{Text: text, Marks: marks})
	}
	return NormalizeInlineContent(out)
}
