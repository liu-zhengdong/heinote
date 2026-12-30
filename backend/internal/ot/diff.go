package ot

import (
	"reflect"
	"unicode/utf16"
	"unicode/utf8"
)

// Myers compares code points, not code units. Marks are deltas on matched
// atoms, so a formatting change never deletes and reinserts the underlying text.
type atom struct {
	ch           rune
	embed, marks Record
}

func atoms(runs RichText) []atom {
	count := 0
	for _, run := range runs {
		if obj(run["embed"]) != nil {
			count++
		} else {
			count += utf8.RuneCountInString(str(run["text"]))
		}
	}
	out := make([]atom, 0, count)
	for _, run := range runs {
		embed := obj(run["embed"])
		marks := patchMarks(obj(run["marks"]), nil, embed != nil)
		if embed != nil {
			out = append(out, atom{embed: embed, marks: marks})
			continue
		}
		for _, ch := range str(run["text"]) {
			out = append(out, atom{ch: ch, marks: marks})
		}
	}
	return out
}

func (a atom) same(b atom) bool { return a.ch == b.ch && reflect.DeepEqual(a.embed, b.embed) }
func (a atom) width() int {
	if a.embed != nil {
		return 1
	}
	return utf16.RuneLen(a.ch)
}

type edit struct {
	x      int
	insert bool
}

// The frontier at edit distance d stores every other diagonal (-d,-d+2,...,d).
// Use the same deletion tie-break in the forward search and backtracking.
func previous(front []int, i int) (int, bool) {
	if i == 0 || (i < len(front) && front[i-1] < front[i]) {
		return front[i], true
	}
	return front[i-1], false
}

func myers(a, b []atom) []edit {
	const maxD = 512
	bound := min(len(a)+len(b), maxD)
	if len(a) == 0 || len(b) == 0 || len(a)-len(b) > bound || len(b)-len(a) > bound {
		return nil
	}
	trace := make([][]int, bound+1)
	for d := 0; d <= bound; d++ {
		trace[d] = make([]int, d+1)
		for i := 0; i <= d; i++ {
			x := 0
			if d > 0 {
				prev, ins := previous(trace[d-1], i)
				x = prev
				if !ins {
					x++
				}
			}
			y := x - (2*i - d)
			for x < len(a) && y < len(b) && a[x].same(b[y]) {
				x++
				y++
			}
			trace[d][i] = x
			if x < len(a) || y < len(b) {
				continue
			}
			edits := make([]edit, d)
			for j := d; j > 0; j-- {
				px, ins := previous(trace[j-1], i)
				if !ins {
					i--
				}
				edits[j-1] = edit{px, ins}
			}
			return edits
		}
	}
	return nil
}

func DiffRichText(before, after RichText) []TextStep {
	a, b := atoms(before), atoms(after)
	var out builder
	retain := func(count int) {
		for i := 0; i < count; i++ {
			out.push(span{kind: "retain", n: a[i].width(), marks: marksDelta(a[i].marks, b[i].marks)})
		}
		a, b = a[count:], b[count:]
	}
	insert := func(at atom) {
		p := span{kind: "insert", n: at.width(), marks: at.marks, embed: at.embed}
		if at.embed == nil {
			p.text = string(at.ch)
		}
		out.push(p)
	}
	prefix, suffix := 0, 0
	for prefix < min(len(a), len(b)) && a[prefix].same(b[prefix]) {
		prefix++
	}
	retain(prefix)
	for suffix < min(len(a), len(b)) && a[len(a)-1-suffix].same(b[len(b)-1-suffix]) {
		suffix++
	}
	n, m := len(a)-suffix, len(b)-suffix
	if edits := myers(a[:n], b[:m]); len(edits) > 0 {
		// Replay the shortest edit path from left to right.
		consumed := 0
		for _, e := range edits {
			retain(e.x - consumed)
			consumed = e.x
			if e.insert {
				insert(b[0])
				b = b[1:]
			} else {
				out.push(span{kind: "delete", n: a[0].width()})
				a = a[1:]
				consumed++
			}
		}
	} else {
		// Empty side or distance beyond 512: replace only the unmatched middle.
		for _, at := range a[:n] {
			out.push(span{kind: "delete", n: at.width()})
		}
		for _, at := range b[:m] {
			insert(at)
		}
		a, b = a[n:], b[m:]
	}
	retain(len(a))
	return out.export(false)
}
