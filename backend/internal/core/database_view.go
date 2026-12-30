package core

import (
	"fmt"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

func isASCIIDigit(b byte) bool {
	return b >= '0' && b <= '9'
}

// CompareNaturalText matches Intl.Collator(undefined, { numeric: true, sensitivity: "base" })
// for ASCII/Unicode text with embedded decimal number runs (e.g. "001-2" < "001-10").
func CompareNaturalText(left, right string) int {
	a := strings.ToLower(left)
	b := strings.ToLower(right)
	i, j := 0, 0
	for i < len(a) && j < len(b) {
		if isASCIIDigit(a[i]) && isASCIIDigit(b[j]) {
			ai := i
			for ai < len(a) && isASCIIDigit(a[ai]) {
				ai++
			}
			bj := j
			for bj < len(b) && isASCIIDigit(b[bj]) {
				bj++
			}
			numA := strings.TrimLeft(a[i:ai], "0")
			numB := strings.TrimLeft(b[j:bj], "0")
			if len(numA) != len(numB) {
				if len(numA) < len(numB) {
					return -1
				}
				return 1
			}
			if numA != numB {
				if numA < numB {
					return -1
				}
				return 1
			}
			i, j = ai, bj
			continue
		}
		ra, sa := utf8.DecodeRuneInString(a[i:])
		rb, sb := utf8.DecodeRuneInString(b[j:])
		if ra != rb {
			if ra < rb {
				return -1
			}
			return 1
		}
		i += sa
		j += sb
	}
	if i < len(a) {
		return 1
	}
	if j < len(b) {
		return -1
	}
	return 0
}

func comparePropertyValues(prop *DatabaseProperty, left, right string) int {
	if prop != nil && (prop.Type == "status" || prop.Type == "select") {
		opts := PropertyOptions(*prop)
		rank := func(val string) int {
			for idx, o := range opts {
				if o == val {
					return idx
				}
			}
			return len(opts)
		}
		return rank(left) - rank(right)
	}
	if prop != nil && prop.Type == "number" {
		a, _ := parseJSFiniteNumber(left)
		b, _ := parseJSFiniteNumber(right)
		if a < b {
			return -1
		}
		if a > b {
			return 1
		}
		return 0
	}
	if prop != nil && prop.Type == "formula" {
		if strings.TrimSpace(left) != "" && strings.TrimSpace(right) != "" {
			a, aok := parseJSFiniteNumber(left)
			b, bok := parseJSFiniteNumber(right)
			if aok && bok {
				if a < b {
					return -1
				}
				if a > b {
					return 1
				}
				return 0
			}
		}
	}
	if prop != nil && prop.Type == "checkbox" {
		la, lb := 0, 0
		if left == "true" {
			la = 1
		}
		if right == "true" {
			lb = 1
		}
		return la - lb
	}
	if prop != nil && prop.Type == "multi_select" {
		mvL := MultiValues(left)
		mvR := MultiValues(right)
		left, right = "", ""
		if len(mvL) > 0 {
			left = mvL[0]
		}
		if len(mvR) > 0 {
			right = mvR[0]
		}
	} else if prop != nil && prop.Type == "date" {
		if s, _, ok := DateRange(left); ok {
			left = s
		}
		if s, _, ok := DateRange(right); ok {
			right = s
		}
	}
	return CompareNaturalText(left, right)
}

// RowKey matches src/features/database/database-model.ts rowKey.
func RowKey(page *NotePage) float64 {
	if page == nil {
		return 0
	}
	if page.RowOrder != nil {
		return *page.RowOrder
	}
	if t, ok := parseJSDate(page.CreatedAt); ok {
		return float64(t.UnixMilli())
	}
	return 0
}

// DatabaseRows returns non-trashed, non-purging document rows of databaseID sorted by (rowKey, id).
func DatabaseRows(pages map[string]*NotePage, databaseID string) []*NotePage {
	dbPage := pages[databaseID]
	if dbPage == nil || dbPage.Kind != "database" {
		return []*NotePage{}
	}
	purging := PurgingPageIDs(pages)
	var rows []*NotePage
	for _, p := range pages {
		if p == nil || p.ParentID == nil || *p.ParentID != databaseID || p.Kind != "document" || boolVal(p.Archived) {
			continue
		}
		if _, isP := purging[p.ID]; isP {
			continue
		}
		rows = append(rows, p)
	}
	sort.Slice(rows, func(i, j int) bool {
		ki, kj := RowKey(rows[i]), RowKey(rows[j])
		if ki != kj {
			return ki < kj
		}
		return rows[i].ID < rows[j].ID
	})
	return rows
}

// ViewRows filters, searches and stably sorts rows according to view.
func ViewRows(
	rows []*NotePage,
	view DatabaseView,
	properties []DatabaseProperty,
	query string,
	pageTitle func(pageID string) string,
	now time.Time,
) []*NotePage {
	next := make([]*NotePage, 0, len(rows))
	needle := strings.ToLower(strings.TrimSpace(query))
	hasFilter := FilterCount(view) > 0
	for _, p := range rows {
		if needle != "" && !strings.Contains(strings.ToLower(p.Title), needle) {
			continue
		}
		if hasFilter && !FiltersMatch(p, view, properties, now) {
			continue
		}
		next = append(next, p)
	}

	sorts := ViewSorts(view, properties)
	if len(sorts) == 0 {
		return next
	}
	type sortKey struct {
		prop *DatabaseProperty
		sign int
	}
	keys := make([]sortKey, len(sorts))
	for i, s := range sorts {
		var p *DatabaseProperty
		for j := range properties {
			if properties[j].ID == s.PropertyID {
				p = &properties[j]
				break
			}
		}
		sign := 1
		if s.Direction == "desc" {
			sign = -1
		}
		keys[i] = sortKey{prop: p, sign: sign}
	}
	readKey := func(p *NotePage, prop *DatabaseProperty) string {
		if prop == nil {
			return p.Title
		}
		val := PropertyValue(p, *prop, properties, now)
		if prop.Type == "relation" {
			ids := RelationIDs(val)
			if len(ids) > 0 && pageTitle != nil {
				return pageTitle(ids[0])
			}
			return ""
		}
		return val
	}
	isEmptyForSort := func(prop *DatabaseProperty, val string) bool {
		if prop != nil && prop.Type == "checkbox" {
			return false
		}
		if prop != nil && prop.Type == "number" {
			_, ok := parseJSFiniteNumber(val)
			return !ok
		}
		return val == ""
	}

	sort.SliceStable(next, func(i, j int) bool {
		for _, k := range keys {
			a := readKey(next[i], k.prop)
			b := readKey(next[j], k.prop)
			ea := isEmptyForSort(k.prop, a)
			eb := isEmptyForSort(k.prop, b)
			if ea || eb {
				if ea != eb {
					return !ea
				}
				continue
			}
			cmp := k.sign * comparePropertyValues(k.prop, a, b)
			if cmp != 0 {
				return cmp < 0
			}
		}
		return false
	})
	return next
}

// GroupableProperties matches src/features/database/database-model.ts groupableProperties.
func GroupableProperties(properties []DatabaseProperty) []DatabaseProperty {
	var out []DatabaseProperty
	for _, p := range properties {
		switch p.Type {
		case "status", "person", "checkbox", "date":
			out = append(out, p)
		case "select", "multi_select":
			if len(p.Options) > 0 {
				out = append(out, p)
			}
		}
	}
	return out
}

// GroupProperty matches src/features/database/database-model.ts groupProperty.
func GroupProperty(view DatabaseView, properties []DatabaseProperty) *DatabaseProperty {
	if view.Kind != "table" && view.Kind != "list" {
		return nil
	}
	for _, p := range GroupableProperties(properties) {
		if p.ID == view.GroupBy {
			cp := p
			return &cp
		}
	}
	return nil
}

// ViewGroup mirrors src/features/database/database-model.ts ViewGroup.
type ViewGroup struct {
	Key   string      `json:"key"`
	Value string      `json:"value"`
	Seed  *string     `json:"seed"`
	Rows  []*NotePage `json:"rows"`
}

// ViewGroups matches src/features/database/database-model.ts viewGroups.
func ViewGroups(rows []*NotePage, view DatabaseView, properties []DatabaseProperty, now time.Time) []ViewGroup {
	prop := GroupProperty(view, properties)
	if prop == nil {
		cp := append([]*NotePage(nil), rows...)
		return []ViewGroup{{Key: "", Value: "", Seed: nil, Rows: cp}}
	}
	bucket := make(map[string][]*NotePage)
	var bucketKeyOrder []string
	add := func(key string, row *NotePage) {
		if _, exists := bucket[key]; !exists {
			bucketKeyOrder = append(bucketKeyOrder, key)
		}
		bucket[key] = append(bucket[key], row)
	}
	for _, row := range rows {
		val := PropertyValue(row, *prop, properties, now)
		switch prop.Type {
		case "multi_select":
			held := MultiValues(val)
			if len(held) > 0 {
				for _, name := range held {
					add(name, row)
				}
			} else {
				add("", row)
			}
		case "checkbox":
			if val == "true" {
				add("true", row)
			} else {
				add("false", row)
			}
		case "date":
			if s, _, ok := DateRange(val); ok {
				add(s, row)
			} else {
				add("", row)
			}
		default:
			add(val, row)
		}
	}
	optioned := prop.Type == "select" || prop.Type == "status" || prop.Type == "multi_select"
	var order []string
	seenOrder := make(map[string]struct{})
	appendOrder := func(k string) {
		if _, ok := seenOrder[k]; !ok {
			seenOrder[k] = struct{}{}
			order = append(order, k)
		}
	}
	switch {
	case prop.Type == "checkbox":
		appendOrder("false")
		appendOrder("true")
	case optioned:
		for _, opt := range PropertyOptions(*prop) {
			appendOrder(opt)
		}
	case prop.Type == "date":
		var days []string
		for _, k := range bucketKeyOrder {
			if IsDay(k) {
				days = append(days, k)
			}
		}
		sort.Strings(days)
		for _, d := range days {
			appendOrder(d)
		}
	default:
		var keys []string
		for _, k := range bucketKeyOrder {
			if k != "" {
				keys = append(keys, k)
			}
		}
		sort.Slice(keys, func(i, j int) bool { return CompareNaturalText(keys[i], keys[j]) < 0 })
		for _, k := range keys {
			appendOrder(k)
		}
	}
	for _, k := range bucketKeyOrder {
		if k != "" {
			appendOrder(k)
		}
	}
	appendOrder("")

	var result []ViewGroup
	for _, key := range order {
		held := bucket[key]
		if len(held) == 0 && (key == "" || (!optioned && prop.Type != "checkbox")) {
			continue
		}
		if held == nil {
			held = []*NotePage{}
		}
		var seed *string
		if key != "" {
			if prop.Type == "multi_select" {
				s := ToMultiValue([]string{key})
				seed = &s
			} else {
				s := key
				seed = &s
			}
		}
		result = append(result, ViewGroup{Key: key, Value: key, Seed: seed, Rows: held})
	}
	return result
}

func calcNumericAggregate(cells []string, kind string) *string {
	var nums []float64
	for _, c := range cells {
		// Matches JS cells.map(Number).filter(Number.isFinite): "" / whitespace -> 0.
		trimmed := strings.TrimSpace(c)
		if trimmed == "" {
			nums = append(nums, 0)
			continue
		}
		if n, ok := parseJSFiniteNumber(trimmed); ok {
			nums = append(nums, n)
		}
	}
	if len(nums) == 0 {
		return nil
	}
	var val float64
	switch kind {
	case "sum":
		for _, n := range nums {
			val += n
		}
	case "avg":
		for _, n := range nums {
			val += n
		}
		val /= float64(len(nums))
	case "min":
		val = nums[0]
		for _, n := range nums[1:] {
			if n < val {
				val = n
			}
		}
	case "max":
		val = nums[0]
		for _, n := range nums[1:] {
			if n > val {
				val = n
			}
		}
	}
	fixed, _ := strconv.ParseFloat(fmt.Sprintf("%.2f", val), 64)
	if fixed == 0 {
		fixed = 0
	}
	return strPtr(jsFormatNumber(fixed))
}

func calcCountUnique(cells []string, prop *DatabaseProperty, isEmpty func(string) bool) string {
	set := make(map[string]struct{})
	if prop != nil && prop.Type == "multi_select" {
		for _, c := range cells {
			for _, name := range MultiValues(c) {
				set[name] = struct{}{}
			}
		}
		return strconv.Itoa(len(set))
	}
	if prop != nil && prop.Type == "relation" {
		for _, c := range cells {
			for _, id := range RelationIDs(c) {
				set[id] = struct{}{}
			}
		}
		return strconv.Itoa(len(set))
	}
	for _, c := range cells {
		if !isEmpty(c) {
			set[c] = struct{}{}
		}
	}
	return strconv.Itoa(len(set))
}

// CalcValue matches src/features/database/database-model.ts calcValue.
func CalcValue(rows []*NotePage, column string, prop *DatabaseProperty, kind string, allProps []DatabaseProperty, now time.Time) *string {
	cells := make([]string, len(rows))
	for i, row := range rows {
		if column == TitleColumn {
			cells[i] = row.Title
		} else if prop != nil {
			cells[i] = PropertyValue(row, *prop, allProps, now)
		}
	}
	isEmpty := func(val string) bool {
		if prop != nil && prop.Type == "multi_select" {
			return len(MultiValues(val)) == 0
		}
		if prop != nil && prop.Type == "checkbox" {
			return false
		}
		return val == ""
	}
	countIf := func(pred func(string) bool) *string {
		n := 0
		for _, c := range cells {
			if pred(c) {
				n++
			}
		}
		return strPtr(strconv.Itoa(n))
	}
	switch kind {
	case "count":
		return strPtr(strconv.Itoa(len(rows)))
	case "count_unique":
		return strPtr(calcCountUnique(cells, prop, isEmpty))
	case "count_empty":
		return countIf(isEmpty)
	case "count_not_empty":
		return countIf(func(c string) bool { return !isEmpty(c) })
	case "checked":
		return countIf(func(c string) bool { return c == "true" })
	case "unchecked":
		return countIf(func(c string) bool { return c != "true" })
	case "percent_checked":
		if len(rows) == 0 {
			return nil
		}
		checked := 0
		for _, c := range cells {
			if c == "true" {
				checked++
			}
		}
		return strPtr(fmt.Sprintf("%d%%", jsRoundInt((float64(checked)/float64(len(rows)))*100)))
	case "sum", "avg", "min", "max":
		return calcNumericAggregate(cells, kind)
	case "earliest", "latest":
		best := ""
		for _, c := range cells {
			if isEmpty(c) {
				continue
			}
			key := c
			if prop != nil && prop.Type == "date" {
				if s, _, ok := DateRange(c); ok {
					key = s
				} else {
					key = ""
				}
			}
			if key == "" {
				continue
			}
			if best == "" || (kind == "earliest" && key < best) || (kind == "latest" && key > best) {
				best = key
			}
		}
		if best == "" {
			return nil
		}
		return strPtr(best)
	}
	return nil
}
