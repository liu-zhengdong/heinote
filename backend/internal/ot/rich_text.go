package ot

import (
	"maps"
	"reflect"
	"strings"
	"unicode/utf16"
)

// UTF16Len matches JS string.length and DOM offsets without allocating a []rune.
func UTF16Len(s string) int {
	n := 0
	for _, r := range s {
		n += utf16.RuneLen(r)
	}
	return n
}

// Return the byte boundary at or immediately before units, and its UTF-16 offset.
func boundary(s string, units int) (int, int) {
	n := 0
	for i, r := range s {
		size := utf16.RuneLen(r)
		if n+size > units {
			return i, n
		}
		n += size
	}
	return len(s), n
}

func RichTextLength(runs RichText) int {
	n := 0
	for _, r := range runs {
		if obj(r["embed"]) != nil {
			n++
		} else {
			n += UTF16Len(str(r["text"]))
		}
	}
	return n
}

func RichTextPlain(runs RichText) string {
	var b strings.Builder
	for _, r := range runs {
		if obj(r["embed"]) != nil {
			b.WriteRune('\u2063')
		} else {
			b.WriteString(str(r["text"]))
		}
	}
	return b.String()
}

func ClampTextBoundary(runs RichText, offset int) int {
	n := 0
	for _, r := range runs {
		if n >= offset {
			break
		}
		if obj(r["embed"]) != nil {
			n++
			continue
		}
		s := str(r["text"])
		i, units := boundary(s, offset-n)
		n += units
		if i < len(s) {
			break
		}
	}
	return n
}

func IsValidTextBoundary(runs RichText, offset int) bool {
	return offset >= 0 && ClampTextBoundary(runs, offset) == offset
}

func patchMarks(base, patch Record, embed bool) Record {
	// A retain patch may explicitly remove a key. Formatting an embed can
	// never turn it into a link or code span.
	var out Record
	for _, src := range []Record{base, patch} {
		for k, v := range src {
			if v == nil || v == false || (embed && (k == "link" || k == "code")) {
				delete(out, k)
				continue
			}
			if out == nil {
				out = Record{}
			}
			out[k] = clone(v)
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func mergePatches(first, second Record) Record {
	if len(first)+len(second) == 0 {
		return nil
	}
	out := Record{}
	for _, patch := range []Record{first, second} {
		for k, v := range patch {
			if v == false {
				v = nil
			}
			out[k] = clone(v)
		}
	}
	return out
}

func marksDelta(before, after Record) Record {
	if reflect.DeepEqual(before, after) {
		return nil
	}
	delta := Record{}
	for k, v := range before {
		if !reflect.DeepEqual(v, after[k]) {
			delta[k] = nil
		}
	}
	for k, v := range after {
		if !reflect.DeepEqual(v, before[k]) {
			delta[k] = clone(v)
		}
	}
	return delta
}

// A span is either a retain/delete or an insert (also used for document runs).
// Its width always counts UTF-16 units. Embeds consume exactly one unit.
type span struct {
	kind         string
	n            int
	text         string
	embed, marks Record
}

func insertion(text string, embed, marks Record) span {
	n := 1
	if embed != nil {
		text = ""
	} else {
		n = UTF16Len(text)
	}
	return span{kind: "insert", n: n, text: text, embed: embed, marks: marks}
}

func runSpan(r Record) span { return insertion(str(r["text"]), obj(r["embed"]), obj(r["marks"])) }
func stepSpan(op TextStep) span {
	marks := obj(op["marks"])
	if n, ok := op["retain"]; ok {
		return span{kind: "retain", n: integer(n), marks: marks}
	}
	if n, ok := op["delete"]; ok {
		return span{kind: "delete", n: integer(n)}
	}
	return insertion(str(op["insert"]), obj(obj(op["insert"])["embed"]), marks)
}

func StepLength(op TextStep) int { return stepSpan(op).n }

// Coalesce runs and operations with the same rules. Accumulate a long series
// of adjacent inserts (including a paste diff) without quadratic copying.
type builder struct {
	list   []span
	joined strings.Builder
}

func (b *builder) push(p span) {
	if p.n <= 0 {
		return
	}
	if len(b.list) > 0 {
		prev := &b.list[len(b.list)-1]
		if p.kind == prev.kind && prev.embed == nil && p.embed == nil && reflect.DeepEqual(prev.marks, p.marks) {
			prev.n += p.n
			if p.kind == "insert" {
				if b.joined.Len() == 0 {
					b.joined.WriteString(prev.text)
				}
				b.joined.WriteString(p.text)
				prev.text = b.joined.String()
			}
			return
		}
		b.joined.Reset()
	}
	b.list = append(b.list, p)
}

func (b *builder) spans() []span {
	n := len(b.list)
	if n > 0 && b.list[n-1].kind == "retain" && len(b.list[n-1].marks) == 0 {
		n--
	}
	return b.list[:n]
}

func (b *builder) export(runs bool) []Record {
	list := b.spans()
	out := make([]Record, len(list))
	for i, p := range list {
		r := Record{}
		if p.kind != "insert" {
			r[p.kind] = p.n
		} else if p.embed != nil {
			r["embed"] = cloneRecord(p.embed)
			if !runs {
				r = Record{"insert": r}
			}
		} else if runs {
			r["text"] = p.text
		} else {
			r["insert"] = p.text
		}
		if len(p.marks) > 0 {
			r["marks"] = p.marks
		}
		out[i] = r
	}
	return out
}

func (b *builder) run(p span, patch Record) {
	p.marks = patchMarks(p.marks, patch, p.embed != nil)
	b.push(p)
}

func NormalizeRichText(runs RichText) RichText {
	var b builder
	for _, r := range runs {
		b.run(runSpan(r), nil)
	}
	return b.export(true)
}

func SliceRichText(runs RichText, start, end int) RichText {
	var b builder
	pos := 0
	for _, r := range runs {
		if pos >= end {
			break
		}
		p := runSpan(r)
		until := pos + p.n
		if until > start {
			if p.embed == nil {
				lo, left := boundary(p.text, start-pos)
				hi, right := boundary(p.text, end-pos)
				if hi > lo {
					p.text, p.n = p.text[lo:hi], right-left
				} else {
					p.n = 0
				}
			}
			b.run(p, nil)
		}
		pos = until
	}
	return b.export(true)
}

func SplitRichText(runs RichText, offset int) (RichText, RichText) {
	at := ClampTextBoundary(runs, offset)
	return SliceRichText(runs, 0, at), SliceRichText(runs, at, RichTextLength(runs))
}

func ConcatRichText(left, right RichText) RichText {
	var b builder
	for _, runs := range []RichText{left, right} {
		for _, r := range runs {
			b.run(runSpan(r), nil)
		}
	}
	return b.export(true)
}

func compact(ops []TextStep) *builder {
	var b builder
	for _, op := range ops {
		p := stepSpan(op)
		if p.kind == "insert" {
			b.run(p, nil)
		} else {
			p.marks = mergePatches(p.marks, nil)
			b.push(p)
		}
	}
	return &b
}

func CompactTextOps(ops []TextStep) []TextStep { return compact(ops).export(false) }
func IsNoopTextOps(ops []TextStep) bool        { return len(compact(ops).spans()) == 0 }
func ExtractInsertedRuns(ops []TextStep) RichText {
	var b builder
	for _, op := range ops {
		if _, ok := op["insert"]; ok {
			b.run(stepSpan(op), nil)
		}
	}
	return b.export(true)
}

func subtractMarks(a, b Record) Record {
	out := maps.Clone(a)
	for k := range b {
		delete(out, k)
	}
	if len(out) == 0 {
		return nil
	}
	return out
}
