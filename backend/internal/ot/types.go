// Package ot implements HeiNote's semantic page operations. Values on the wire
// are JSON objects: absent fields and explicit null (notably parentId and marks)
// have different meanings. Operations never mutate their input or committed log.
package ot

import (
	"math"
	"slices"
)

type Record = map[string]any
type PageOp = Record
type TextStep = Record
type RichText = []Record

type RecordRow struct {
	ID    string `json:"id"`
	Value Record `json:"value"`
}

type Records struct {
	Page   Record      `json:"page"`
	Blocks []RecordRow `json:"blocks"`
}

type PageState struct {
	PageID string
	Page   Record
	Blocks map[string]Record // keyed by bare block ID
}

type OrphanedText struct {
	Field   string   `json:"field"`
	Content RichText `json:"content"`
}

type ApplyResult struct {
	Applied  PageOp         `json:"applied"`
	Orphaned []OrphanedText `json:"orphaned"`
}

type ApplyMode string

const (
	Materialize ApplyMode = "materialize"
	Replay      ApplyMode = "replay"
)

func str(v any) string { s, _ := v.(string); return s }
func obj(v any) Record { r, _ := v.(Record); return r }

func num(v any) (float64, bool) {
	switch x := v.(type) {
	case float64:
		return x, !math.IsInf(x, 0) && !math.IsNaN(x)
	case int:
		return float64(x), true
	case int64:
		return float64(x), true
	}
	return 0, false
}

func integer(v any) int { n, _ := num(v); return int(n) }

// array accepts both JSON-decoded arrays and arrays created by this package.
func array[T any](v any) ([]T, bool) {
	if a, ok := v.([]T); ok {
		return a, a != nil
	}
	raw, ok := v.([]any)
	if !ok || raw == nil {
		return nil, false
	}
	out := make([]T, len(raw))
	for i, item := range raw {
		t, ok := item.(T)
		if !ok {
			return nil, false
		}
		out[i] = t
	}
	return out, true
}

func ids(v any) []string     { a, _ := array[string](v); return a }
func Steps(v any) []TextStep { a, _ := array[Record](v); return a }

// Stored data can include legacy non-object entries. Keep all valid runs
// when normalizing instead of treating an entire field as empty.
func objects(v any) []Record {
	if a, ok := v.([]Record); ok {
		return a
	}
	a, _ := v.([]any)
	out := make([]Record, 0, len(a))
	for _, item := range a {
		if r := obj(item); r != nil {
			out = append(out, r)
		}
	}
	return out
}

func Runs(v any) RichText { return NormalizeRichText(objects(v)) }

func cloneRecord(in Record) Record {
	if in == nil {
		return nil
	}
	out := make(Record, len(in))
	for k, v := range in {
		out[k] = clone(v)
	}
	return out
}

func clone(v any) any {
	switch a := v.(type) {
	case Record:
		return cloneRecord(a)
	case []any:
		out := make([]any, len(a))
		for i, item := range a {
			out[i] = clone(item)
		}
		return out
	case []Record:
		return cloneRecords(a)
	case []string:
		return slices.Clone(a)
	}
	return v
}

func cloneRecords(in []Record) []Record {
	out := make([]Record, len(in))
	for i, r := range in {
		out[i] = cloneRecord(r)
	}
	return out
}

func without(r Record, keys ...string) Record {
	for _, key := range keys {
		delete(r, key)
	}
	return r
}

func copyKeys(dst, src Record, keys ...string) {
	for _, key := range keys {
		if v, ok := src[key]; ok {
			dst[key] = clone(v)
		} else {
			delete(dst, key)
		}
	}
}

func idSet(list []string) map[string]bool {
	set := make(map[string]bool, len(list))
	for _, id := range list {
		set[id] = true
	}
	return set
}
