package core

import (
	"math"
	"strings"
	"unicode"
	"unicode/utf8"
)

// MarkdownInlineOptions mirrors src/core/inline-markdown.ts MarkdownInlineOptions.
type MarkdownInlineOptions struct {
	ResolveImage func(alt, href, raw string) InlineContent
	ResolveLink  func(label, href, raw string) InlineContent
}

type inlineMatch struct {
	start int
	end   int
	runs  func(marks InlineMarks, opts *MarkdownInlineOptions) InlineContent
}

func mergeMarks(base, extra InlineMarks) InlineMarks {
	out := base
	if extra.Bold {
		out.Bold = true
	}
	if extra.Italic {
		out.Italic = true
	}
	if extra.Underline {
		out.Underline = true
	}
	if extra.Strike {
		out.Strike = true
	}
	if extra.Code {
		out.Code = true
	}
	if extra.Link != "" {
		out.Link = extra.Link
	}
	if extra.Color != "" {
		out.Color = extra.Color
	}
	return out
}

func applyMarksToResolved(resolved InlineContent, currentMarks InlineMarks) InlineContent {
	if currentMarks.IsEmpty() {
		return resolved
	}
	out := make(InlineContent, len(resolved))
	for i, r := range resolved {
		cp := r.Clone()
		merged := currentMarks
		if cp.Marks != nil {
			merged = mergeMarks(merged, *cp.Marks)
		}
		cp.Marks = merged.Clone()
		out[i] = cp
	}
	return out
}

func isWordByte(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || (b >= '0' && b <= '9') || b == '_'
}

/* ── Individual readers matching READERS order in src/core/inline-markdown.ts ── */

// 1. `([^`\n]+)`
func findInlineCode(text string, from int) (int, int, string, bool) {
	n := len(text)
	for i := from; i < n; i++ {
		if text[i] != '`' {
			continue
		}
		// Find closing backtick before newline, with at least 1 char inside.
		for j := i + 1; j < n; j++ {
			if text[j] == '\n' {
				break
			}
			if text[j] == '`' {
				if j > i+1 {
					return i, j + 1, text[i+1 : j], true
				}
				break
			}
		}
	}
	return 0, 0, "", false
}

// 2. (?<!\\)\$\$(?!\$)([^\n\u2063]+?)(?<!\\)\$\$
func findDoubleMath(text string, from int) (int, int, string, bool) {
	n := len(text)
	for i := from; i+3 < n; i++ {
		if text[i] != '$' || text[i+1] != '$' {
			continue
		}
		if i > 0 && text[i-1] == '\\' {
			continue
		}
		if i+2 < n && text[i+2] == '$' {
			continue
		}
		// Lazy match of [^\n\u2063]+? up to (?<!\\)$$
		for j := i + 2; j < n; {
			if text[j] == '\n' {
				break
			}
			r, sz := utf8.DecodeRuneInString(text[j:])
			if r == '\u2063' {
				break
			}
			if j > i+2 && text[j] == '$' && j+1 < n && text[j+1] == '$' && text[j-1] != '\\' {
				return i, j + 2, text[i+2 : j], true
			}
			j += sz
		}
	}
	return 0, 0, "", false
}

// 3. (?<!\\)\\\(([^\n\u2063]+?)(?<!\\)\\\)
func findParenMath(text string, from int) (int, int, string, bool) {
	n := len(text)
	for i := from; i+3 < n; i++ {
		if text[i] != '\\' || text[i+1] != '(' {
			continue
		}
		if i > 0 && text[i-1] == '\\' {
			continue
		}
		for j := i + 2; j < n; {
			if text[j] == '\n' {
				break
			}
			r, sz := utf8.DecodeRuneInString(text[j:])
			if r == '\u2063' {
				break
			}
			if j > i+2 && text[j] == '\\' && j+1 < n && text[j+1] == ')' && text[j-1] != '\\' {
				return i, j + 2, text[i+2 : j], true
			}
			j += sz
		}
	}
	return 0, 0, "", false
}

// 4. (?<!\\)(?<!\$)\$(?!\$)(?!\s)((?:\\\$|[^$\n\u2063])+?)(?<!\s)(?<!\\)\$(?!\$)(?!\d)
func findSingleMath(text string, from int) (int, int, string, bool) {
	n := len(text)
	for i := from; i+2 < n; i++ {
		if text[i] != '$' {
			continue
		}
		if i > 0 && (text[i-1] == '\\' || text[i-1] == '$') {
			continue
		}
		if i+1 >= n || text[i+1] == '$' {
			continue
		}
		nextR, _ := utf8.DecodeRuneInString(text[i+1:])
		if unicode.IsSpace(nextR) {
			continue
		}
		// Walk inner tokens: either `\$` or any rune not in {$, \n, \u2063}
		for j := i + 1; j < n; {
			if text[j] == '\n' {
				break
			}
			if text[j] == '\\' && j+1 < n && text[j+1] == '$' {
				j += 2
				continue
			}
			if text[j] == '$' {
				if j > i+1 {
					// Check (?<!\s)(?<!\\) before closing $, and (?!$)(?!\d) after closing $
					prevR, _ := utf8.DecodeLastRuneInString(text[:j])
					if !unicode.IsSpace(prevR) && prevR != '\\' {
						afterOK := true
						if j+1 < n && (text[j+1] == '$' || (text[j+1] >= '0' && text[j+1] <= '9')) {
							afterOK = false
						}
						if afterOK {
							return i, j + 1, text[i+1 : j], true
						}
					}
				}
				break
			}
			r, sz := utf8.DecodeRuneInString(text[j:])
			if r == '\u2063' {
				break
			}
			j += sz
		}
	}
	return 0, 0, "", false
}

// 5 (optional). !\[([^\]\n]*)\]\(([^\s)]+)(?:\s+"[^"]*")?\)
func findMarkdownImage(text string, from int) (int, int, string, string, bool) {
	n := len(text)
	for i := from; i+4 < n; i++ {
		if text[i] != '!' || text[i+1] != '[' {
			continue
		}
		closeBracket := -1
		for j := i + 2; j < n; j++ {
			if text[j] == '\n' {
				break
			}
			if text[j] == ']' {
				closeBracket = j
				break
			}
		}
		if closeBracket < 0 || closeBracket+1 >= n || text[closeBracket+1] != '(' {
			continue
		}
		hrefStart := closeBracket + 2
		j := hrefStart
		for j < n {
			r, sz := utf8.DecodeRuneInString(text[j:])
			if unicode.IsSpace(r) || r == ')' {
				break
			}
			j += sz
		}
		if j == hrefStart || j >= n {
			continue
		}
		hrefEnd := j
		// Optional title: (?:\s+"[^"]*")?
		if text[j] != ')' {
			wsStart := j
			for j < n {
				r, sz := utf8.DecodeRuneInString(text[j:])
				if !unicode.IsSpace(r) {
					break
				}
				j += sz
			}
			if j == wsStart || j >= n || text[j] != '"' {
				continue
			}
			j++
			for j < n && text[j] != '"' {
				j++
			}
			if j >= n || text[j] != '"' {
				continue
			}
			j++
		}
		if j < n && text[j] == ')' {
			return i, j + 1, text[i+2 : closeBracket], text[hrefStart:hrefEnd], true
		}
	}
	return 0, 0, "", "", false
}

// 6. \[([^\]\n]+)\]\(((?:[^\s()]|\([^\s()]*\))+)\)
func findMarkdownLink(text string, from int) (int, int, string, string, bool) {
	n := len(text)
	for i := from; i+4 < n; i++ {
		if text[i] != '[' {
			continue
		}
		closeBracket := -1
		for j := i + 1; j < n; j++ {
			if text[j] == '\n' {
				break
			}
			if text[j] == ']' {
				closeBracket = j
				break
			}
		}
		if closeBracket <= i+1 || closeBracket+1 >= n || text[closeBracket+1] != '(' {
			continue
		}
		hrefStart := closeBracket + 2
		j := hrefStart
		valid := true
		for j < n {
			if text[j] == ')' {
				break
			}
			if text[j] == '(' {
				j++
				for j < n {
					if text[j] == ')' {
						break
					}
					r, sz := utf8.DecodeRuneInString(text[j:])
					if unicode.IsSpace(r) || r == '(' {
						valid = false
						break
					}
					j += sz
				}
				if !valid || j >= n || text[j] != ')' {
					valid = false
					break
				}
				j++
				continue
			}
			r, sz := utf8.DecodeRuneInString(text[j:])
			if unicode.IsSpace(r) {
				valid = false
				break
			}
			j += sz
		}
		if valid && j > hrefStart && j < n && text[j] == ')' {
			return i, j + 1, text[i+1 : closeBracket], text[hrefStart:j], true
		}
	}
	return 0, 0, "", "", false
}

// 7. \*\*\*([^*\n]+)\*\*\*
func findBoldItalic(text string, from int) (int, int, string, bool) {
	n := len(text)
	for i := from; i+6 < n; i++ {
		if text[i] != '*' || text[i+1] != '*' || text[i+2] != '*' {
			continue
		}
		for j := i + 3; j < n; j++ {
			if text[j] == '\n' {
				break
			}
			if text[j] == '*' {
				if j > i+3 && j+2 < n && text[j+1] == '*' && text[j+2] == '*' {
					return i, j + 3, text[i+3 : j], true
				}
				break
			}
		}
	}
	return 0, 0, "", false
}

// 8 & 9. **((?:[^*\n]|\*(?!\*))+)** or __((?:[^_\n]|_(?!_))+)__
func findDoubleDelim(text string, from int, ch byte) (int, int, string, bool) {
	n := len(text)
	for i := from; i+4 < n; i++ {
		if text[i] != ch || text[i+1] != ch {
			continue
		}
		// Inner cannot start with double delim, and greedy matches up to last valid closing delim on line.
		lastClose := -1
		for j := i + 2; j < n; j++ {
			if text[j] == '\n' {
				break
			}
			if text[j] == ch {
				if j+1 < n && text[j+1] == ch {
					if j > i+2 {
						lastClose = j
					}
					break
				}
				// Single delim is allowed inside; keep going.
			}
		}
		if lastClose > i+2 {
			// JS regex `((?:[^*\n]|\*(?!\*))+)` is greedy, wait: it CANNOT cross `**`,
			// because the alternation only allows `\*(?!\*)`, so it stops at the FIRST `**`!
			return i, lastClose + 2, text[i+2 : lastClose], true
		}
	}
	return 0, 0, "", false
}

// 10. ~~([^~\n]+)~~
func findStrike(text string, from int) (int, int, string, bool) {
	n := len(text)
	for i := from; i+4 < n; i++ {
		if text[i] != '~' || text[i+1] != '~' {
			continue
		}
		for j := i + 2; j < n; j++ {
			if text[j] == '\n' {
				break
			}
			if text[j] == '~' {
				if j > i+2 && j+1 < n && text[j+1] == '~' {
					return i, j + 2, text[i+2 : j], true
				}
				break
			}
		}
	}
	return 0, 0, "", false
}

// 11 & 12. (?<![*\w])\*((?:[^*\n]|\*\*)+)\* or (?<![_\w])_((?:[^_\n]|__)+)_
func findSingleItalic(text string, from int, ch byte) (int, int, string, bool) {
	n := len(text)
	for i := from; i+2 < n; i++ {
		if text[i] != ch {
			continue
		}
		if i > 0 && (text[i-1] == ch || isWordByte(text[i-1])) {
			continue
		}
		// Match greedy ((?:[^ch\n]|ch ch)+) followed by ch.
		// Because it's greedy, try the longest valid span on this line (skipping pairs ch+ch inside).
		j := i + 1
		lastClose := -1
		for j < n && text[j] != '\n' {
			if text[j] == ch {
				if j+1 < n && text[j+1] == ch {
					// Could consume ch+ch as part of body, OR first ch could be the closer if j > i+1.
					if j > i+1 {
						lastClose = j
					}
					j += 2
					continue
				}
				if j > i+1 {
					lastClose = j
				}
				// Single ch cannot be consumed by (?:[^ch\n]|ch ch), so the inner loop ends here.
				break
			}
			j++
		}
		if lastClose > i+1 {
			return i, lastClose + 1, text[i+1 : lastClose], true
		}
	}
	return 0, 0, "", false
}

// 13. <br\s*\/?> (case-insensitive)
func findBrTag(text string, from int) (int, int, bool) {
	n := len(text)
	for i := from; i+3 < n; i++ {
		if text[i] != '<' {
			continue
		}
		if (text[i+1] != 'b' && text[i+1] != 'B') || (text[i+2] != 'r' && text[i+2] != 'R') {
			continue
		}
		j := i + 3
		for j < n {
			r, sz := utf8.DecodeRuneInString(text[j:])
			if !unicode.IsSpace(r) {
				break
			}
			j += sz
		}
		if j < n && text[j] == '/' {
			j++
		}
		if j < n && text[j] == '>' {
			return i, j + 1, true
		}
	}
	return 0, 0, false
}

func makeEquationRuns(raw, inner string, marks InlineMarks) InlineContent {
	expr := strings.TrimSpace(inner)
	if expr == "" {
		return InlineContent{{Text: raw, Marks: marks.Clone()}}
	}
	return InlineContent{{
		Text:    MentionChar,
		Mention: &Mention{Kind: "equation", Expression: expr},
		Marks:   marks.Clone(),
	}}
}

func markdownRuns(text string, marks InlineMarks, opts *MarkdownInlineOptions) InlineContent {
	runs := make(InlineContent, 0)
	at := 0
	for {
		var best *inlineMatch
		consider := func(m inlineMatch) {
			if best == nil || m.start < best.start {
				cp := m
				best = &cp
			}
		}

		// Order strictly mirrors activeReaders in src/core/inline-markdown.ts:
		// 0: code
		if s, e, inner, ok := findInlineCode(text, at); ok {
			innerCopy := inner
			consider(inlineMatch{start: s, end: e, runs: func(cur InlineMarks, _ *MarkdownInlineOptions) InlineContent {
				m := mergeMarks(cur, InlineMarks{Code: true})
				return InlineContent{{Text: innerCopy, Marks: m.Clone()}}
			}})
		}
		// 1: $$...$$
		if s, e, inner, ok := findDoubleMath(text, at); ok {
			raw, innerCopy := text[s:e], inner
			consider(inlineMatch{start: s, end: e, runs: func(cur InlineMarks, _ *MarkdownInlineOptions) InlineContent {
				return makeEquationRuns(raw, innerCopy, cur)
			}})
		}
		// 2: \(...\)
		if s, e, inner, ok := findParenMath(text, at); ok {
			raw, innerCopy := text[s:e], inner
			consider(inlineMatch{start: s, end: e, runs: func(cur InlineMarks, _ *MarkdownInlineOptions) InlineContent {
				return makeEquationRuns(raw, innerCopy, cur)
			}})
		}
		// 3: $...$
		if s, e, inner, ok := findSingleMath(text, at); ok {
			raw, innerCopy := text[s:e], inner
			consider(inlineMatch{start: s, end: e, runs: func(cur InlineMarks, _ *MarkdownInlineOptions) InlineContent {
				return makeEquationRuns(raw, innerCopy, cur)
			}})
		}
		// 4 (optional): ![alt](href)
		if opts != nil && opts.ResolveImage != nil {
			if s, e, alt, href, ok := findMarkdownImage(text, at); ok {
				raw, altCopy, hrefCopy := text[s:e], alt, href
				consider(inlineMatch{start: s, end: e, runs: func(cur InlineMarks, o *MarkdownInlineOptions) InlineContent {
					resolved := o.ResolveImage(DecodeHTMLEntities(altCopy), DecodeHTMLEntities(hrefCopy), raw)
					if resolved != nil {
						return applyMarksToResolved(resolved, cur)
					}
					return InlineContent{{Text: DecodeHTMLEntities(raw), Marks: cur.Clone()}}
				}})
			}
		}
		// 5: [label](href)
		if s, e, label, rawHref, ok := findMarkdownLink(text, at); ok {
			raw, labelCopy, hrefCopy := text[s:e], label, rawHref
			consider(inlineMatch{start: s, end: e, runs: func(cur InlineMarks, o *MarkdownInlineOptions) InlineContent {
				decodedHref := DecodeHTMLEntities(hrefCopy)
				if o != nil && o.ResolveLink != nil {
					if resolved := o.ResolveLink(DecodeHTMLEntities(labelCopy), decodedHref, raw); resolved != nil {
						return applyMarksToResolved(resolved, cur)
					}
				}
				if href, ok := NormalizeMarkdownLinkHref(decodedHref); ok {
					return markdownRuns(labelCopy, mergeMarks(cur, InlineMarks{Link: href}), o)
				}
				return InlineContent{{Text: DecodeHTMLEntities(raw), Marks: cur.Clone()}}
			}})
		}
		// 6: ***...***
		if s, e, inner, ok := findBoldItalic(text, at); ok {
			innerCopy := inner
			consider(inlineMatch{start: s, end: e, runs: func(cur InlineMarks, o *MarkdownInlineOptions) InlineContent {
				return markdownRuns(innerCopy, mergeMarks(cur, InlineMarks{Bold: true, Italic: true}), o)
			}})
		}
		// 7: **...**
		if s, e, inner, ok := findDoubleDelim(text, at, '*'); ok {
			innerCopy := inner
			consider(inlineMatch{start: s, end: e, runs: func(cur InlineMarks, o *MarkdownInlineOptions) InlineContent {
				return markdownRuns(innerCopy, mergeMarks(cur, InlineMarks{Bold: true}), o)
			}})
		}
		// 8: __...__
		if s, e, inner, ok := findDoubleDelim(text, at, '_'); ok {
			innerCopy := inner
			consider(inlineMatch{start: s, end: e, runs: func(cur InlineMarks, o *MarkdownInlineOptions) InlineContent {
				return markdownRuns(innerCopy, mergeMarks(cur, InlineMarks{Bold: true}), o)
			}})
		}
		// 9: ~~...~~
		if s, e, inner, ok := findStrike(text, at); ok {
			innerCopy := inner
			consider(inlineMatch{start: s, end: e, runs: func(cur InlineMarks, o *MarkdownInlineOptions) InlineContent {
				return markdownRuns(innerCopy, mergeMarks(cur, InlineMarks{Strike: true}), o)
			}})
		}
		// 10: *...*
		if s, e, inner, ok := findSingleItalic(text, at, '*'); ok {
			innerCopy := inner
			consider(inlineMatch{start: s, end: e, runs: func(cur InlineMarks, o *MarkdownInlineOptions) InlineContent {
				return markdownRuns(innerCopy, mergeMarks(cur, InlineMarks{Italic: true}), o)
			}})
		}
		// 11: _..._
		if s, e, inner, ok := findSingleItalic(text, at, '_'); ok {
			innerCopy := inner
			consider(inlineMatch{start: s, end: e, runs: func(cur InlineMarks, o *MarkdownInlineOptions) InlineContent {
				return markdownRuns(innerCopy, mergeMarks(cur, InlineMarks{Italic: true}), o)
			}})
		}
		// 12: <br>
		if s, e, ok := findBrTag(text, at); ok {
			consider(inlineMatch{start: s, end: e, runs: func(cur InlineMarks, _ *MarkdownInlineOptions) InlineContent {
				return InlineContent{{Text: "\n", Marks: cur.Clone()}}
			}})
		}

		if best == nil {
			runs = append(runs, InlineRun{Text: DecodeHTMLEntities(text[at:]), Marks: marks.Clone()})
			return runs
		}
		if best.start > at {
			runs = append(runs, InlineRun{Text: DecodeHTMLEntities(text[at:best.start]), Marks: marks.Clone()})
		}
		runs = append(runs, best.runs(marks, opts)...)
		at = best.end
	}
}

// MarkdownInlineToContent matches src/core/inline-markdown.ts markdownInlineToContent.
func MarkdownInlineToContent(text string, opts *MarkdownInlineOptions) InlineContent {
	return LinkifyContent(NormalizeInlineContent(markdownRuns(text, InlineMarks{}, opts)), 0, math.MaxInt)
}
