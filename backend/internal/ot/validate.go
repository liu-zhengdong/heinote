package ot

import (
	"errors"
	"math"
	"strings"
)

// This is the wire schema from server/collaboration.ts, separate from the
// document-dependent range checks in ValidateTextOps.
type rule func(any) bool
type shape map[string]rule

func (s shape) accepts(r Record) bool {
	for k, v := range r {
		if k == "type" {
			continue
		}
		if strings.HasSuffix(k, "?") { // optionality is schema notation only
			return false
		}
		check := s[k]
		if check == nil {
			check = s[k+"?"]
		}
		if check == nil || !check(v) {
			return false
		}
	}
	for k := range s {
		if _, ok := r[k]; !ok && !strings.HasSuffix(k, "?") {
			return false
		}
	}
	return true
}

func identifier(limit int) rule {
	return func(v any) bool { s := str(v); return s != "" && UTF16Len(s) <= limit }
}

func nullableID(v any) bool { return v == nil || idRule(v) }
func finite(v any) bool     { _, ok := num(v); return ok }
func index(v any) bool {
	n, ok := num(v)
	return ok && n >= 0 && n <= 9007199254740991 && math.Trunc(n) == n
}

func offset(v any) bool      { return index(v) && integer(v) <= 10_000_000 }
func object(v any) bool      { return obj(v) != nil }
func stringArray(v any) bool { _, ok := array[string](v); return ok }
func blockIDs(v any) bool {
	list, ok := array[string](v)
	if !ok || len(list) == 0 || len(list) > 2000 {
		return false
	}
	for _, s := range list {
		if !idRule(s) {
			return false
		}
	}
	return true
}

func orders(v any) bool {
	for _, order := range obj(v) {
		if !finite(order) {
			return false
		}
	}
	return object(v)
}

func reparent(v any) bool {
	for _, spec := range obj(v) {
		r := obj(spec)
		parent, ok := r["parentId"]
		if _, isString := parent.(string); len(r) != 2 || !ok || (!isString && parent != nil) || !finite(r["order"]) {
			return false
		}
	}
	return object(v)
}

func validStep(step TextStep) bool {
	count := len(step)
	if marks, ok := step["marks"]; ok {
		if !object(marks) {
			return false
		}
		count--
	}
	if count != 1 {
		return false
	}
	if n, ok := step["retain"]; ok {
		return offset(n)
	}
	if n, ok := step["delete"]; ok {
		return len(step) == 1 && offset(n)
	}
	if s, ok := step["insert"].(string); ok {
		return UTF16Len(s) <= 1_000_000
	}
	r := obj(step["insert"])
	return len(r) == 1 && object(r["embed"])
}

func validSteps(v any) bool {
	steps, ok := array[Record](v)
	if !ok || len(steps) > 5000 {
		return false
	}
	for _, step := range steps {
		if !validStep(step) {
			return false
		}
	}
	return true
}

var idRule = identifier(256)
var opShapes = map[string]shape{
	"text":             {"field": identifier(512), "ops": validSteps},
	"split_block":      {"blockId": idRule, "offset": offset, "newBlockId": idRule, "newKind": identifier(64), "newProps?": object, "parentId?": nullableID, "order?": finite, "rebalancedOrders?": orders},
	"merge_block":      {"intoBlockId": idRule, "fromBlockId": idRule, "joinOffset?": index, "intoParentId?": nullableID, "movedChildOrders?": orders},
	"create_block":     {"block": object, "parentId?": nullableID, "afterId?": nullableID, "beforeId?": nullableID, "assignedOrder?": finite, "rebalancedOrders?": orders},
	"delete_blocks":    {"blockIds": blockIDs, "reparentTo?": reparent, "fallbackBlock?": object},
	"move_blocks":      {"blockIds": blockIDs, "parentId": nullableID, "afterId?": nullableID, "beforeId?": nullableID, "assignedOrders?": orders, "rebalancedOrders?": orders, "skippedIds?": stringArray},
	"set_block_fields": {"blockId": idRule, "patch": object, "removedTableRows?": stringArray, "removedTableColumns?": stringArray},
	"set_page_fields":  {"patch": object},
}

// ValidatePageOp checks the original JSON operation, before compaction or OT.
func ValidatePageOp(op PageOp) error {
	if s := opShapes[str(op["type"])]; s == nil || !s.accepts(op) {
		return errors.New("协作操作格式不正确。")
	}
	return nil
}
