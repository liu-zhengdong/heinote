package core

import (
	"encoding/json"
	"fmt"
	"strings"
	"time"
)

/* ── Database Model, Filters, Sorts, Groups & Calcs (database-model.ts) ───── */

var PropertyLabels = map[string]string{
	"text": "Text", "number": "Number", "status": "Status", "person": "Person",
	"select": "Select", "multi_select": "Multi-select", "date": "Date", "image": "Image",
	"checkbox": "Checkbox", "url": "URL", "email": "Email", "phone": "Phone",
	"relation": "Relation", "formula": "Formula",
	"created_time": "Created time", "last_edited_time": "Last edited time",
	"created_by": "Created by", "last_edited_by": "Last edited by", "id": "ID",
}

var DefaultStatusOptions = []StatusOption{
	{ID: "not-started", Name: "Not started", Color: "default", Group: "todo"},
	{ID: "in-progress", Name: "In progress", Color: "blue", Group: "progress"},
	{ID: "done", Name: "Done", Color: "green", Group: "complete"},
}

var (
	textFilterOps     = []string{"contains", "not_contains", "is", "is_not", "is_empty", "is_not_empty"}
	numberFilterOps   = []string{"eq", "neq", "gt", "gte", "lt", "lte", "is_empty", "is_not_empty"}
	dateFilterOps     = []string{"before", "after", "on_or_before", "on_or_after", "is", "is_empty", "is_not_empty"}
	checkboxFilterOps = []string{"is"}
	optionFilterOps   = []string{"is", "is_not", "is_empty", "is_not_empty"}
	multiFilterOps    = []string{"contains", "not_contains", "is_empty", "is_not_empty"}
)

var FilterOps = map[string][]string{
	"text": textFilterOps, "url": textFilterOps, "email": textFilterOps, "phone": textFilterOps,
	"person": textFilterOps, "created_by": textFilterOps, "last_edited_by": textFilterOps, "id": textFilterOps,
	"formula":          textFilterOps,
	"number":           numberFilterOps,
	"date":             dateFilterOps,
	"created_time":     dateFilterOps,
	"last_edited_time": dateFilterOps,
	"checkbox":         checkboxFilterOps,
	"select":           optionFilterOps,
	"status":           optionFilterOps,
	"multi_select":     multiFilterOps,
	"relation":         multiFilterOps,
	"image":            {},
}

// PropertyName matches src/features/database/database-model.ts propertyName.
func PropertyName(prop DatabaseProperty) string {
	if strings.TrimSpace(prop.Name) != "" {
		return prop.Name
	}
	return PropertyLabels[prop.Type]
}

// TitleName matches src/features/database/database-model.ts titleName.
func TitleName(config DatabaseConfig) string {
	if strings.TrimSpace(config.TitleName) != "" {
		return config.TitleName
	}
	return "Name"
}

// AvailableName matches src/features/database/database-model.ts availableName.
func AvailableName(taken []string, base string) string {
	existing := make(map[string]struct{}, len(taken))
	for _, name := range taken {
		existing[strings.ToLower(name)] = struct{}{}
	}
	if _, ok := existing[strings.ToLower(base)]; !ok {
		return base
	}
	for suffix := 2; ; suffix++ {
		cand := fmt.Sprintf("%s %d", base, suffix)
		if _, ok := existing[strings.ToLower(cand)]; !ok {
			return cand
		}
	}
}

// StatusOptions returns the property's status options or DefaultStatusOptions.
func StatusOptions(prop DatabaseProperty) []StatusOption {
	if len(prop.StatusOptions) > 0 {
		return prop.StatusOptions
	}
	return DefaultStatusOptions
}

// DefaultStatus returns the default status option for a status property.
func DefaultStatus(prop DatabaseProperty) StatusOption {
	opts := StatusOptions(prop)
	if prop.DefaultStatus != "" {
		for _, o := range opts {
			if o.ID == prop.DefaultStatus {
				return o
			}
		}
	}
	for _, o := range opts {
		if o.Group == "todo" {
			return o
		}
	}
	return opts[0]
}

// StatusOf resolves a stored value to its StatusOption or DefaultStatus.
func StatusOf(prop DatabaseProperty, value string) StatusOption {
	opts := StatusOptions(prop)
	for _, o := range opts {
		if o.Name == value {
			return o
		}
	}
	trimmed := strings.TrimSpace(value)
	for _, o := range opts {
		if trimmed == o.Name {
			return o
		}
	}
	return DefaultStatus(prop)
}

// PropertyOptions returns the ordered option names of a status/select/multi_select property.
func PropertyOptions(prop DatabaseProperty) []string {
	if prop.Type == "status" {
		opts := StatusOptions(prop)
		out := make([]string, len(opts))
		for i, o := range opts {
			out[i] = o.Name
		}
		return out
	}
	return prop.Options
}

// IsMetaType reports whether type is a read-only meta property.
func IsMetaType(propType string) bool {
	switch propType {
	case "created_time", "last_edited_time", "created_by", "last_edited_by", "id":
		return true
	}
	return false
}

// IsDay reports whether value is a real calendar date YYYY-MM-DD (e.g. rejects 2026-02-30).
func IsDay(value string) bool {
	if !reISODate.MatchString(value) {
		return false
	}
	t, err := time.Parse("2006-01-02", value)
	if err != nil {
		return false
	}
	return t.Format("2006-01-02") == value
}

// DateRange parses "YYYY-MM-DD" or "YYYY-MM-DD/YYYY-MM-DD".
func DateRange(value string) (start, end string, ok bool) {
	if reISODate.MatchString(value) {
		return value, "", true
	}
	idx := strings.IndexByte(value, '/')
	if idx < 0 {
		return "", "", false
	}
	s := value[:idx]
	e := value[idx+1:]
	if reISODate.MatchString(s) && reISODate.MatchString(e) {
		return s, e, true
	}
	return "", "", false
}

// MultiValues decodes a multi_select JSON array (or plain fallback string).
func MultiValues(value string) []string {
	if value == "" {
		return nil
	}
	var parsed []any
	if err := json.Unmarshal([]byte(value), &parsed); err == nil {
		out := make([]string, 0, len(parsed))
		for _, item := range parsed {
			if s, ok := item.(string); ok && s != "" {
				out = append(out, s)
			}
		}
		return out
	}
	return []string{value}
}

// ToMultiValue encodes option names as a JSON array (or "" if empty).
func ToMultiValue(names []string) string {
	if len(names) == 0 {
		return ""
	}
	b, _ := MarshalJSONNoEscape(names)
	return string(b)
}

// RelationIDs extracts non-blank page IDs from a relation cell value.
func RelationIDs(value string) []string {
	vals := MultiValues(value)
	out := make([]string, 0, len(vals))
	for _, id := range vals {
		if strings.TrimSpace(id) != "" {
			out = append(out, id)
		}
	}
	return out
}

// PropertyValue matches src/features/database/database-model.ts propertyValue (with explicit now for deterministic formulas).
func PropertyValue(row *NotePage, prop DatabaseProperty, allProps []DatabaseProperty, now time.Time) string {
	if row == nil {
		return ""
	}
	switch prop.Type {
	case "created_time":
		return row.CreatedAt
	case "last_edited_time":
		return row.UpdatedAt
	case "created_by":
		return row.CreatedBy
	case "last_edited_by":
		return row.UpdatedBy
	case "id":
		return row.ID
	case "formula":
		props := allProps
		if len(props) == 0 {
			props = []DatabaseProperty{prop}
		}
		return EvaluateFormula(row, prop, props, now).Text
	}
	val := ""
	if row.Properties != nil {
		val = row.Properties[prop.ID]
	}
	if prop.Type == "status" {
		return StatusOf(prop, val).Name
	}
	return val
}

// Sortable reports whether a property can be sorted.
func Sortable(prop DatabaseProperty) bool {
	return prop.Type != "image"
}

// Filterable reports whether a property supports filtering.
func Filterable(prop DatabaseProperty) bool {
	return len(FilterOps[prop.Type]) > 0
}

// DefaultFilterOp returns the default filter operator for propType.
func DefaultFilterOp(propType string) string {
	ops := FilterOps[propType]
	if len(ops) == 0 {
		return ""
	}
	return ops[0]
}

// FilterNeedsValue reports whether op requires an operand value.
func FilterNeedsValue(op string) bool {
	return op != "is_empty" && op != "is_not_empty"
}

// ActiveView returns the preferred view, or first view, or fallback table view.
func ActiveView(config DatabaseConfig, preferredID string) DatabaseView {
	if preferredID != "" {
		for _, v := range config.Views {
			if v.ID == preferredID {
				return v
			}
		}
	}
	if len(config.Views) > 0 {
		return config.Views[0]
	}
	return DatabaseView{ID: "table", Name: "Table", Kind: "table"}
}

// ViewSorts returns valid sort keys for view against properties.
func ViewSorts(view DatabaseView, properties []DatabaseProperty) []ViewSort {
	out := make([]ViewSort, 0, len(view.Sorts))
	for _, s := range view.Sorts {
		if s.PropertyID == TitleColumn {
			out = append(out, s)
			continue
		}
		for _, p := range properties {
			if p.ID == s.PropertyID && Sortable(p) {
				out = append(out, s)
				break
			}
		}
	}
	return out
}

// ViewFilters returns normalized filter items (falling back to legacy view.Filter).
func ViewFilters(view DatabaseView) []ViewFilter {
	if len(view.Filters) > 0 {
		out := make([]ViewFilter, 0, len(view.Filters))
		for _, item := range view.Filters {
			if item.IsCondition() || item.IsGroup() {
				out = append(out, item)
			}
		}
		return out
	}
	if view.Filter != nil && view.Filter.PropertyID != "" {
		val := view.Filter.Value
		return []ViewFilter{{PropertyID: view.Filter.PropertyID, Op: "is", Value: &val}}
	}
	return nil
}

// FilterConditions flattens all conditions inside view's filters.
func FilterConditions(view DatabaseView) []FilterCondition {
	var out []FilterCondition
	for _, item := range ViewFilters(view) {
		if item.IsGroup() {
			for _, cond := range item.Conditions {
				if cond.PropertyID != "" {
					out = append(out, cond)
				}
			}
		} else if item.IsCondition() {
			out = append(out, item.AsCondition())
		}
	}
	return out
}

// FilterCount returns the total number of conditions in view.
func FilterCount(view DatabaseView) int {
	return len(FilterConditions(view))
}

func opAllowedForType(propType, op string) bool {
	for _, allowed := range FilterOps[propType] {
		if allowed == op {
			return true
		}
	}
	return false
}

func dayOfProperty(prop DatabaseProperty, value string) string {
	if prop.Type == "date" {
		if start, _, ok := DateRange(value); ok {
			return start
		}
		return ""
	}
	if len(value) >= 10 {
		return value[:10]
	}
	return value
}

func conditionMatches(row *NotePage, cond FilterCondition, properties []DatabaseProperty, now time.Time) bool {
	var prop *DatabaseProperty
	for i := range properties {
		if properties[i].ID == cond.PropertyID {
			prop = &properties[i]
			break
		}
	}
	if prop == nil {
		return false
	}
	op := cond.Op
	if op == "" {
		op = DefaultFilterOp(prop.Type)
	}
	if !opAllowedForType(prop.Type, op) {
		return false
	}
	cell := PropertyValue(row, *prop, properties, now)
	var empty bool
	switch prop.Type {
	case "multi_select":
		empty = len(MultiValues(cell)) == 0
	case "relation":
		empty = len(RelationIDs(cell)) == 0
	case "checkbox":
		empty = false
	default:
		empty = cell == ""
	}
	if op == "is_empty" {
		return empty
	}
	if op == "is_not_empty" {
		return !empty
	}
	operand := ""
	if cond.Value != nil {
		operand = *cond.Value
	}
	if operand == "" {
		return false
	}
	if empty {
		return op == "is_not" || op == "not_contains" || op == "neq"
	}
	switch prop.Type {
	case "number":
		left, lok := parseJSFiniteNumber(cell)
		right, rok := parseJSFiniteNumber(operand)
		if !lok || !rok {
			return false
		}
		switch op {
		case "eq":
			return left == right
		case "neq":
			return left != right
		case "gt":
			return left > right
		case "gte":
			return left >= right
		case "lt":
			return left < right
		case "lte":
			return left <= right
		}
		return false
	case "date", "created_time", "last_edited_time":
		left := dayOfProperty(*prop, cell)
		right := dayOfProperty(*prop, operand)
		if !IsDay(left) || !IsDay(right) {
			return false
		}
		switch op {
		case "before":
			return left < right
		case "after":
			return left > right
		case "on_or_before":
			return left <= right
		case "on_or_after":
			return left >= right
		case "is":
			return left == right
		}
		return false
	case "checkbox":
		actual := "false"
		if cell == "true" {
			actual = "true"
		}
		return op == "is" && actual == operand
	case "select", "status":
		if op == "is" {
			return cell == operand
		}
		return cell != operand
	case "multi_select":
		held := false
		for _, v := range MultiValues(cell) {
			if v == operand {
				held = true
				break
			}
		}
		if op == "contains" {
			return held
		}
		return !held
	case "relation":
		held := false
		for _, id := range RelationIDs(cell) {
			if id == operand {
				held = true
				break
			}
		}
		if op == "contains" {
			return held
		}
		return !held
	default:
		lower := strings.ToLower(cell)
		needle := strings.ToLower(operand)
		switch op {
		case "contains":
			return strings.Contains(lower, needle)
		case "not_contains":
			return !strings.Contains(lower, needle)
		case "is":
			return cell == operand
		case "is_not":
			return cell != operand
		}
		return false
	}
}

// FiltersMatch matches src/features/database/database-model.ts filtersMatch.
func FiltersMatch(row *NotePage, view DatabaseView, properties []DatabaseProperty, now time.Time) bool {
	for _, item := range ViewFilters(view) {
		if item.IsGroup() {
			if item.Logic == "or" {
				matched := false
				for _, cond := range item.Conditions {
					if conditionMatches(row, cond, properties, now) {
						matched = true
						break
					}
				}
				if !matched {
					return false
				}
			} else {
				for _, cond := range item.Conditions {
					if !conditionMatches(row, cond, properties, now) {
						return false
					}
				}
			}
		} else if item.IsCondition() {
			if !conditionMatches(row, item.AsCondition(), properties, now) {
				return false
			}
		}
	}
	return true
}
