package ot

import (
	"errors"
	"fmt"
	"math"
)

// A cursor consumes spans in order, using an implicit infinite retain at
// the end of an operation list. No slice of the caller's steps is modified.
type cursor []span

func (c cursor) kind() string {
	if len(c) == 0 {
		return ""
	}
	return c[0].kind
}

func (c cursor) width() int {
	if len(c) == 0 {
		return math.MaxInt
	}
	return c[0].n
}

func (c *cursor) take(n int) span {
	if len(*c) == 0 {
		return span{kind: "retain", n: n}
	}
	first := &(*c)[0]
	p := *first
	if p.n == n {
		*c = (*c)[1:]
		return p
	}
	if p.text != "" {
		i, units := boundary(p.text, n)
		p.text, first.text = p.text[:i], p.text[i:]
		p.n = units
	} else {
		p.n = n
	}
	first.n -= n
	return p
}

func document(runs RichText) (cursor, int) {
	c := make(cursor, 0, len(runs))
	total := 0
	for _, r := range runs {
		p := runSpan(r)
		if p.n > 0 {
			c = append(c, p)
			total += p.n
		}
	}
	return c, total
}

// Walk raw steps before compaction so even a trailing retain is checked.
// Validate, apply and invert share the same forward-only UTF-16 cursor.
func walk(runs RichText, ops []TextStep, output, inverse *builder) error {
	c, remaining := document(runs)
	for _, op := range ops {
		p := stepSpan(op)
		if p.kind == "insert" {
			if output != nil {
				output.run(p, nil)
			}
			if inverse != nil {
				inverse.push(span{kind: "delete", n: p.n})
			}
			continue
		}
		n, ok := num(op[p.kind])
		if !ok || n < 0 || math.Trunc(n) != n {
			return fmt.Errorf("%s 必须是非负整数。", p.kind)
		}
		if n > float64(remaining) {
			return errors.New("文字范围超出段落。")
		}
		remaining -= p.n
		for p.n > 0 {
			size := min(c.width(), p.n)
			run := c.take(size)
			if run.n != size {
				return errors.New("文字范围不能切开 emoji 字符。")
			}
			p.n -= size
			if p.kind == "delete" {
				if inverse != nil {
					inverse.run(run, nil)
				}
				continue
			}
			if output != nil {
				output.run(run, p.marks)
			}
			if inverse != nil {
				prev := patchMarks(run.marks, nil, run.embed != nil)
				next := patchMarks(prev, p.marks, run.embed != nil)
				inverse.push(span{kind: "retain", n: size, marks: marksDelta(next, prev)})
			}
		}
	}
	if output != nil {
		for _, p := range c {
			output.run(p, nil)
		}
	}
	return nil
}

func ValidateTextOps(runs RichText, ops []TextStep) error { return walk(runs, ops, nil, nil) }
func ApplyTextOps(runs RichText, ops []TextStep) (RichText, error) {
	var b builder
	if err := walk(runs, ops, &b, nil); err != nil {
		return nil, err
	}
	return b.export(true), nil
}

func InvertTextOps(runs RichText, ops []TextStep) []TextStep {
	var inv builder
	if walk(runs, CompactTextOps(ops), nil, &inv) != nil {
		return []TextStep{}
	}
	return inv.export(false)
}

// ComposeTextOps combines successive edits to the same field.
func ComposeTextOps(first, second []TextStep) []TextStep {
	a, b := cursor(compact(first).spans()), cursor(compact(second).spans())
	var out builder
	for len(a)+len(b) > 0 {
		switch {
		case b.kind() == "insert":
			out.push(b.take(b.width()))
		case a.kind() == "delete":
			out.push(a.take(a.width()))
		default:
			n := min(a.width(), b.width())
			l, r := a.take(n), b.take(n)
			if l.n != n { // would split an inserted surrogate pair
				return nil
			}
			if r.kind == "delete" {
				if l.kind == "retain" {
					out.push(r)
				}
			} else if l.kind == "insert" {
				out.run(l, r.marks)
			} else {
				l.marks = mergePatches(l.marks, r.marks)
				out.push(l)
			}
		}
	}
	return out.export(false)
}

// TransformTextPair returns (left after right, right after left). The earlier
// commit inserts first. The later commit wins overlapping mark keys.
func TransformTextPair(left, right []TextStep) ([]TextStep, []TextStep) {
	a, b := cursor(compact(left).spans()), cursor(compact(right).spans())
	var lout, rout builder
	for len(a)+len(b) > 0 {
		switch {
		case a.kind() == "insert":
			l := a.take(a.width())
			lout.push(l)
			rout.push(span{kind: "retain", n: l.n})
		case b.kind() == "insert":
			r := b.take(b.width())
			rout.push(r)
			lout.push(span{kind: "retain", n: r.n})
		default:
			n := min(a.width(), b.width())
			l, r := a.take(n), b.take(n)
			switch {
			case l.kind == "delete" && r.kind == "delete":
				continue
			case l.kind == "delete":
				lout.push(l)
			case r.kind == "delete":
				rout.push(r)
			default:
				l.marks = subtractMarks(l.marks, r.marks)
				lout.push(l)
				rout.push(r)
			}
		}
	}
	return lout.export(false), rout.export(false)
}

func SplitTextOpsAt(ops []TextStep, offset int) (left, right []TextStep, nextOffset int) {
	var l, r builder
	pos := 0
	nextOffset = offset
	for _, p := range compact(ops).spans() {
		if p.kind == "insert" {
			if pos <= offset {
				l.push(p)
				nextOffset += p.n
			} else {
				r.push(p)
			}
			continue
		}
		before := p
		before.n = max(0, min(offset-pos, p.n))
		pos += p.n
		p.n -= before.n
		l.push(before)
		r.push(p)
		if p.kind == "delete" {
			nextOffset -= before.n
		}
	}
	return l.export(false), r.export(false), max(0, nextOffset)
}

func ShiftTextOps(ops []TextStep, offset int) []TextStep {
	if offset <= 0 {
		return CompactTextOps(ops)
	}
	return CompactTextOps(append([]TextStep{{"retain": offset}}, ops...))
}

func TransformTextOffset(offset int, ops []TextStep, bias string) int {
	pos, next := 0, 0
	for _, p := range compact(ops).spans() {
		if p.kind == "insert" {
			if pos > offset || (pos == offset && bias == "left") {
				return next
			}
			next += p.n
			continue
		}
		end := pos + p.n
		if end > offset || (end == offset && bias == "left") {
			if p.kind == "retain" {
				next += offset - pos
			}
			return next
		}
		if p.kind == "retain" {
			next += p.n
		}
		pos = end
	}
	return next + max(0, offset-pos)
}
