package core

import (
	"encoding/json"
	"fmt"
	"math"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"
)

func formulaIsTruthy(v FormulaValue) bool {
	switch v.Kind {
	case "null":
		return false
	case "bool":
		return v.Bool
	case "string":
		return v.Str != ""
	case "number":
		return !math.IsNaN(v.Num) && !math.IsInf(v.Num, 0) && v.Num != 0
	default:
		return false
	}
}

func formulaIsEmpty(v FormulaValue) bool {
	switch v.Kind {
	case "null":
		return true
	case "bool":
		return !v.Bool
	case "string":
		return v.Str == ""
	case "number":
		return math.IsNaN(v.Num) || math.IsInf(v.Num, 0)
	default:
		return true
	}
}

func parseJSFiniteNumber(s string) (float64, bool) {
	trimmed := strings.TrimSpace(s)
	if trimmed == "" || strings.ContainsRune(trimmed, '_') {
		return 0, false
	}
	n, err := strconv.ParseFloat(trimmed, 64)
	if err != nil || math.IsNaN(n) || math.IsInf(n, 0) {
		return 0, false
	}
	return n, true
}

func formulaToNum(v FormulaValue) (float64, bool) {
	switch v.Kind {
	case "null":
		return 0, false
	case "number":
		if math.IsNaN(v.Num) || math.IsInf(v.Num, 0) {
			return 0, false
		}
		return v.Num, true
	case "bool":
		if v.Bool {
			return 1, true
		}
		return 0, true
	case "string":
		return parseJSFiniteNumber(v.Str)
	default:
		return 0, false
	}
}

func jsFormatNumber(v float64) string {
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return ""
	}
	if v == 0 {
		return "0"
	}
	// Remove floating point dust via 12-significant-digit precision like JS Number(v.toPrecision(12)).
	precStr := strconv.FormatFloat(v, 'g', 12, 64)
	norm, err := strconv.ParseFloat(precStr, 64)
	if err != nil || math.IsNaN(norm) || math.IsInf(norm, 0) {
		return ""
	}
	if norm == 0 {
		return "0"
	}
	abs := math.Abs(norm)
	if abs >= 1e-6 && abs < 1e21 {
		s := strconv.FormatFloat(norm, 'f', -1, 64)
		return s
	}
	// Scientific notation matching JS (strip leading zeros in exponent, e.g. 1e-7 instead of 1e-07).
	s := strconv.FormatFloat(norm, 'e', -1, 64)
	if idx := strings.IndexByte(s, 'e'); idx >= 0 {
		mantissa := s[:idx]
		expPart := s[idx+1:]
		sign := expPart[:1]
		digits := strings.TrimLeft(expPart[1:], "0")
		if digits == "" {
			digits = "0"
		}
		return mantissa + "e" + sign + digits
	}
	return s
}

// FormatFormulaValue matches src/features/database/formula.ts formatFormulaValue.
func FormatFormulaValue(v FormulaValue) string {
	switch v.Kind {
	case "null", "":
		return ""
	case "bool":
		if v.Bool {
			return "true"
		}
		return "false"
	case "number":
		return jsFormatNumber(v.Num)
	case "string":
		return v.Str
	default:
		return ""
	}
}

func parseFormulaDate(v FormulaValue) (time.Time, bool) {
	if v.Kind != "string" {
		return time.Time{}, false
	}
	trimmed := strings.TrimSpace(v.Str)
	if trimmed == "" {
		return time.Time{}, false
	}
	first := trimmed
	if idx := strings.IndexByte(trimmed, '/'); idx >= 0 {
		first = strings.TrimSpace(trimmed[:idx])
	}
	if reISODate.MatchString(first) {
		y, _ := strconv.Atoi(first[0:4])
		m, _ := strconv.Atoi(first[5:7])
		d, _ := strconv.Atoi(first[8:10])
		return time.Date(y, time.Month(m), d, 0, 0, 0, 0, time.UTC), true
	}
	return parseJSDate(first)
}

func toISODayUTC(t time.Time) string {
	u := t.UTC()
	return fmt.Sprintf("%04d-%02d-%02d", u.Year(), int(u.Month()), u.Day())
}

func readFormulaProperty(row *NotePage, nameOrID string, allProps []DatabaseProperty, now time.Time, visiting map[string]struct{}) (FormulaValue, error) {
	clean := strings.TrimSpace(nameOrID)
	if clean == "" {
		return fvNull(), nil
	}
	lower := strings.ToLower(clean)
	if lower == "name" || clean == "名称" || clean == "标题" {
		return fvStr(PageName(row, nil)), nil
	}
	var prop *DatabaseProperty
	for i := range allProps {
		if allProps[i].ID == clean {
			prop = &allProps[i]
			break
		}
	}
	if prop == nil {
		for i := range allProps {
			if strings.ToLower(strings.TrimSpace(allProps[i].Name)) == lower {
				prop = &allProps[i]
				break
			}
		}
	}
	if prop == nil {
		return fvNull(), nil
	}
	if prop.Type == "formula" {
		if _, cycle := visiting[prop.ID]; cycle {
			label := prop.Name
			if label == "" {
				label = prop.ID
			}
			return fvNull(), formulaError{fmt.Sprintf("公式存在循环引用「%s」", label)}
		}
		nested := evalFormulaProperty(row, *prop, allProps, now, visiting)
		if nested.Error != "" {
			return fvNull(), formulaError{nested.Error}
		}
		return nested.Value, nil
	}
	switch prop.Type {
	case "created_time":
		return fvStr(row.CreatedAt), nil
	case "last_edited_time":
		return fvStr(row.UpdatedAt), nil
	case "created_by":
		return fvStr(row.CreatedBy), nil
	case "last_edited_by":
		return fvStr(row.UpdatedBy), nil
	case "id":
		return fvStr(row.ID), nil
	}
	raw := ""
	if row.Properties != nil {
		raw = row.Properties[prop.ID]
	}
	switch prop.Type {
	case "number":
		if n, ok := parseJSFiniteNumber(raw); ok {
			return fvNum(n), nil
		}
		return fvNull(), nil
	case "checkbox":
		return fvBool(raw == "true"), nil
	case "multi_select":
		if raw == "" {
			return fvStr(""), nil
		}
		var parsed []any
		if err := json.Unmarshal([]byte(raw), &parsed); err == nil {
			var parts []string
			for _, item := range parsed {
				if s, ok := item.(string); ok {
					parts = append(parts, s)
				}
			}
			return fvStr(strings.Join(parts, ", ")), nil
		}
		return fvStr(raw), nil
	default:
		return fvStr(raw), nil
	}
}

func compareFormulaEqual(left, right FormulaValue) bool {
	if left.Kind == right.Kind {
		switch left.Kind {
		case "null":
			return true
		case "bool":
			return left.Bool == right.Bool
		case "number":
			return left.Num == right.Num
		case "string":
			return left.Str == right.Str
		}
	}
	if formulaIsEmpty(left) && formulaIsEmpty(right) {
		return true
	}
	if left.Kind != "bool" && right.Kind != "bool" {
		a, aok := formulaToNum(left)
		b, bok := formulaToNum(right)
		if aok && bok {
			return a == b
		}
	}
	return FormatFormulaValue(left) == FormatFormulaValue(right)
}

func compareFormulaOrdered(left, right FormulaValue) (int, bool) {
	if left.Kind == "null" || right.Kind == "null" {
		return 0, false
	}
	if left.Kind != "bool" && right.Kind != "bool" {
		a, aok := formulaToNum(left)
		b, bok := formulaToNum(right)
		if aok && bok {
			if a < b {
				return -1, true
			}
			if a > b {
				return 1, true
			}
			return 0, true
		}
	}
	sa := FormatFormulaValue(left)
	sb := FormatFormulaValue(right)
	if sa < sb {
		return -1, true
	}
	if sa > sb {
		return 1, true
	}
	return 0, true
}

func evalFormulaNode(node *exprNode, row *NotePage, allProps []DatabaseProperty, now time.Time, visiting map[string]struct{}) (FormulaValue, error) {
	switch node.kind {
	case "literal":
		return node.literal, nil
	case "unary":
		val, err := evalFormulaNode(node.arg, row, allProps, now, visiting)
		if err != nil {
			return fvNull(), err
		}
		if node.op == "!" {
			return fvBool(!formulaIsTruthy(val)), nil
		}
		n, ok := formulaToNum(val)
		if !ok {
			return fvNull(), nil
		}
		if node.op == "-" {
			return fvNum(-n), nil
		}
		return fvNum(n), nil
	case "ternary":
		cond, err := evalFormulaNode(node.test, row, allProps, now, visiting)
		if err != nil {
			return fvNull(), err
		}
		if formulaIsTruthy(cond) {
			return evalFormulaNode(node.consequent, row, allProps, now, visiting)
		}
		return evalFormulaNode(node.alternate, row, allProps, now, visiting)
	case "binary":
		if node.op == "&&" {
			left, err := evalFormulaNode(node.left, row, allProps, now, visiting)
			if err != nil {
				return fvNull(), err
			}
			if !formulaIsTruthy(left) {
				return fvBool(false), nil
			}
			right, err := evalFormulaNode(node.right, row, allProps, now, visiting)
			if err != nil {
				return fvNull(), err
			}
			return fvBool(formulaIsTruthy(right)), nil
		}
		if node.op == "||" {
			left, err := evalFormulaNode(node.left, row, allProps, now, visiting)
			if err != nil {
				return fvNull(), err
			}
			if formulaIsTruthy(left) {
				return fvBool(true), nil
			}
			right, err := evalFormulaNode(node.right, row, allProps, now, visiting)
			if err != nil {
				return fvNull(), err
			}
			return fvBool(formulaIsTruthy(right)), nil
		}
		left, err := evalFormulaNode(node.left, row, allProps, now, visiting)
		if err != nil {
			return fvNull(), err
		}
		right, err := evalFormulaNode(node.right, row, allProps, now, visiting)
		if err != nil {
			return fvNull(), err
		}
		if node.op == "+" {
			if left.Kind == "string" || right.Kind == "string" {
				return fvStr(FormatFormulaValue(left) + FormatFormulaValue(right)), nil
			}
			a, aok := formulaToNum(left)
			b, bok := formulaToNum(right)
			if !aok || !bok {
				return fvNull(), nil
			}
			return fvNum(a + b), nil
		}
		if node.op == "-" || node.op == "*" || node.op == "/" || node.op == "%" {
			a, aok := formulaToNum(left)
			b, bok := formulaToNum(right)
			if !aok || !bok {
				return fvNull(), nil
			}
			switch node.op {
			case "-":
				return fvNum(a - b), nil
			case "*":
				return fvNum(a * b), nil
			case "/":
				if b == 0 {
					return fvNull(), nil
				}
				return fvNum(a / b), nil
			case "%":
				if b == 0 {
					return fvNull(), nil
				}
				return fvNum(math.Mod(a, b)), nil
			}
		}
		if node.op == "==" || node.op == "!=" {
			eq := compareFormulaEqual(left, right)
			if node.op == "!=" {
				eq = !eq
			}
			return fvBool(eq), nil
		}
		cmp, ok := compareFormulaOrdered(left, right)
		if !ok {
			return fvBool(false), nil
		}
		switch node.op {
		case "<":
			return fvBool(cmp < 0), nil
		case "<=":
			return fvBool(cmp <= 0), nil
		case ">":
			return fvBool(cmp > 0), nil
		case ">=":
			return fvBool(cmp >= 0), nil
		}
		return fvNull(), nil
	case "call":
		return evalFormulaCall(node.callName, node.callArgs, row, allProps, now, visiting)
	default:
		return fvNull(), nil
	}
}

func jsStringSliceUTF16(s string, start int, hasEnd bool, end int) string {
	units := utf16.Encode([]rune(s))
	n := len(units)
	if start < 0 {
		start = n + start
		if start < 0 {
			start = 0
		}
	}
	if start > n {
		start = n
	}
	e := n
	if hasEnd {
		e = end
		if e < 0 {
			e = n + e
			if e < 0 {
				e = 0
			}
		}
		if e > n {
			e = n
		}
	}
	if start >= e {
		return ""
	}
	return string(utf16.Decode(units[start:e]))
}

func formulaArg(args []FormulaValue, i int) FormulaValue {
	if i < len(args) {
		return args[i]
	}
	return fvNull()
}

func evalFormulaMathCall(name string, args []FormulaValue) (FormulaValue, bool) {
	switch name {
	case "round":
		n, ok := formulaToNum(formulaArg(args, 0))
		if !ok {
			return fvNull(), true
		}
		digits := 0
		if d, ok := formulaToNum(formulaArg(args, 1)); ok {
			digits = int(math.Trunc(d))
		}
		digits = max(0, min(8, digits))
		factor := math.Pow(10, float64(digits))
		res := jsRound(n*factor) / factor
		if res == 0 {
			res = 0
		}
		return fvNum(res), true
	case "floor":
		n, ok := formulaToNum(formulaArg(args, 0))
		if !ok {
			return fvNull(), true
		}
		return fvNum(math.Floor(n)), true
	case "ceil":
		n, ok := formulaToNum(formulaArg(args, 0))
		if !ok {
			return fvNull(), true
		}
		return fvNum(math.Ceil(n)), true
	case "abs":
		n, ok := formulaToNum(formulaArg(args, 0))
		if !ok {
			return fvNull(), true
		}
		return fvNum(math.Abs(n)), true
	case "sqrt":
		n, ok := formulaToNum(formulaArg(args, 0))
		if !ok || n < 0 {
			return fvNull(), true
		}
		return fvNum(math.Sqrt(n)), true
	case "pow":
		a, aok := formulaToNum(formulaArg(args, 0))
		b, bok := formulaToNum(formulaArg(args, 1))
		if !aok || !bok {
			return fvNull(), true
		}
		res := math.Pow(a, b)
		if math.IsNaN(res) || math.IsInf(res, 0) {
			return fvNull(), true
		}
		return fvNum(res), true
	case "min", "max":
		best, found := 0.0, false
		for _, v := range args {
			n, ok := formulaToNum(v)
			if !ok {
				continue
			}
			if !found || (name == "min" && n < best) || (name == "max" && n > best) {
				best, found = n, true
			}
		}
		if !found {
			return fvNull(), true
		}
		return fvNum(best), true
	default:
		return fvNull(), false
	}
}

func evalFormulaDateCall(name string, args []FormulaValue, now time.Time) (FormulaValue, bool) {
	switch name {
	case "now":
		return fvStr(now.UTC().Format("2006-01-02T15:04:05.000Z")), true
	case "today":
		return fvStr(fmt.Sprintf("%04d-%02d-%02d", now.Year(), int(now.Month()), now.Day())), true
	case "datebetween":
		d1, ok1 := parseFormulaDate(formulaArg(args, 0))
		d2, ok2 := parseFormulaDate(formulaArg(args, 1))
		if !ok1 || !ok2 {
			return fvNull(), true
		}
		unit := "days"
		if len(args) >= 3 {
			if u := strings.ToLower(strings.TrimSpace(FormatFormulaValue(args[2]))); u != "" {
				unit = u
			}
		}
		diffMS := float64(d1.UTC().UnixMilli() - d2.UTC().UnixMilli())
		switch unit {
		case "hours", "hour":
			return fvNum(math.Trunc(diffMS / 3600000)), true
		case "weeks", "week":
			return fvNum(math.Trunc(diffMS / (7 * 86400000))), true
		case "months", "month":
			u1, u2 := d1.UTC(), d2.UTC()
			return fvNum(float64((u1.Year()-u2.Year())*12 + int(u1.Month()-u2.Month()))), true
		case "years", "year":
			return fvNum(float64(d1.UTC().Year() - d2.UTC().Year())), true
		default:
			return fvNum(math.Trunc(diffMS / 86400000)), true
		}
	case "dateadd":
		d, ok1 := parseFormulaDate(formulaArg(args, 0))
		amt, ok2 := formulaToNum(formulaArg(args, 1))
		if !ok1 || !ok2 {
			return fvNull(), true
		}
		unit := "days"
		if len(args) >= 3 {
			if u := strings.ToLower(strings.TrimSpace(FormatFormulaValue(args[2]))); u != "" {
				unit = u
			}
		}
		delta, u := int(math.Trunc(amt)), d.UTC()
		var next time.Time
		switch unit {
		case "weeks", "week":
			next = time.Date(u.Year(), u.Month(), u.Day()+delta*7, u.Hour(), u.Minute(), u.Second(), u.Nanosecond(), time.UTC)
		case "months", "month":
			next = time.Date(u.Year(), u.Month()+time.Month(delta), u.Day(), u.Hour(), u.Minute(), u.Second(), u.Nanosecond(), time.UTC)
		case "years", "year":
			next = time.Date(u.Year()+delta, u.Month(), u.Day(), u.Hour(), u.Minute(), u.Second(), u.Nanosecond(), time.UTC)
		default:
			next = time.Date(u.Year(), u.Month(), u.Day()+delta, u.Hour(), u.Minute(), u.Second(), u.Nanosecond(), time.UTC)
		}
		return fvStr(toISODayUTC(next)), true
	case "formatdate":
		d, ok := parseFormulaDate(formulaArg(args, 0))
		if !ok {
			return fvStr(""), true
		}
		fmtStr := "YYYY-MM-DD"
		if len(args) >= 2 {
			if s := FormatFormulaValue(args[1]); s != "" {
				fmtStr = s
			}
		}
		u := d.UTC()
		res := strings.ReplaceAll(fmtStr, "YYYY", fmt.Sprintf("%04d", u.Year()))
		res = strings.ReplaceAll(res, "MM", fmt.Sprintf("%02d", int(u.Month())))
		res = strings.ReplaceAll(res, "DD", fmt.Sprintf("%02d", u.Day()))
		res = strings.ReplaceAll(res, "HH", fmt.Sprintf("%02d", u.Hour()))
		res = strings.ReplaceAll(res, "mm", fmt.Sprintf("%02d", u.Minute()))
		return fvStr(res), true
	default:
		return fvNull(), false
	}
}

func evalFormulaCall(name string, argNodes []*exprNode, row *NotePage, allProps []DatabaseProperty, now time.Time, visiting map[string]struct{}) (FormulaValue, error) {
	evalAt := func(idx int) (FormulaValue, error) {
		if idx < len(argNodes) {
			return evalFormulaNode(argNodes[idx], row, allProps, now, visiting)
		}
		return fvNull(), nil
	}
	if name == "if" {
		if len(argNodes) < 2 {
			return fvNull(), formulaError{"if 需要至少 2 个参数"}
		}
		cond, err := evalAt(0)
		if err != nil {
			return fvNull(), err
		}
		if formulaIsTruthy(cond) {
			return evalAt(1)
		}
		if len(argNodes) >= 3 {
			return evalAt(2)
		}
		return fvNull(), nil
	}
	if name == "prop" {
		if len(argNodes) != 1 {
			return fvNull(), formulaError{"prop 需要 1 个属性名参数"}
		}
		target, err := evalAt(0)
		if err != nil {
			return fvNull(), err
		}
		if target.Kind != "string" {
			return fvNull(), nil
		}
		return readFormulaProperty(row, target.Str, allProps, now, visiting)
	}

	args := make([]FormulaValue, len(argNodes))
	for i, an := range argNodes {
		v, err := evalFormulaNode(an, row, allProps, now, visiting)
		if err != nil {
			return fvNull(), err
		}
		args[i] = v
	}
	if res, ok := evalFormulaMathCall(name, args); ok {
		return res, nil
	}
	if res, ok := evalFormulaDateCall(name, args, now); ok {
		return res, nil
	}
	switch name {
	case "empty":
		return fvBool(formulaIsEmpty(formulaArg(args, 0))), nil
	case "coalesce":
		for _, v := range args {
			if !formulaIsEmpty(v) {
				return v, nil
			}
		}
		return fvNull(), nil
	case "tonumber":
		if n, ok := formulaToNum(formulaArg(args, 0)); ok {
			return fvNum(n), nil
		}
		return fvNull(), nil
	case "format":
		return fvStr(FormatFormulaValue(formulaArg(args, 0))), nil
	case "concat":
		var b strings.Builder
		for _, v := range args {
			b.WriteString(FormatFormulaValue(v))
		}
		return fvStr(b.String()), nil
	case "length":
		return fvNum(float64(utf16Len(FormatFormulaValue(formulaArg(args, 0))))), nil
	case "lower":
		return fvStr(strings.ToLower(FormatFormulaValue(formulaArg(args, 0)))), nil
	case "upper":
		return fvStr(strings.ToUpper(FormatFormulaValue(formulaArg(args, 0)))), nil
	case "trim":
		return fvStr(strings.TrimSpace(FormatFormulaValue(formulaArg(args, 0)))), nil
	case "contains":
		return fvBool(strings.Contains(FormatFormulaValue(formulaArg(args, 0)), FormatFormulaValue(formulaArg(args, 1)))), nil
	case "replace":
		return fvStr(strings.ReplaceAll(FormatFormulaValue(formulaArg(args, 0)), FormatFormulaValue(formulaArg(args, 1)), FormatFormulaValue(formulaArg(args, 2)))), nil
	case "slice":
		str := FormatFormulaValue(formulaArg(args, 0))
		start := 0
		if s, ok := formulaToNum(formulaArg(args, 1)); ok {
			start = int(math.Trunc(s))
		}
		hasEnd, end := false, 0
		if len(args) >= 3 {
			if e, ok := formulaToNum(formulaArg(args, 2)); ok {
				hasEnd, end = true, int(math.Trunc(e))
			}
		}
		return fvStr(jsStringSliceUTF16(str, start, hasEnd, end)), nil
	default:
		return fvNull(), formulaError{fmt.Sprintf("未知函数「%s」", name)}
	}
}

// ValidateFormula matches src/features/database/formula.ts validateFormula.
func ValidateFormula(expression string) (bool, string) {
	trimmed := strings.TrimSpace(expression)
	if trimmed == "" {
		return true, ""
	}
	if _, err := compileFormula(trimmed); err != nil {
		return false, err.Error()
	}
	return true, ""
}

func evalFormulaProperty(row *NotePage, property DatabaseProperty, allProps []DatabaseProperty, now time.Time, visiting map[string]struct{}) FormulaResult {
	expr := strings.TrimSpace(property.Formula)
	if expr == "" {
		return FormulaResult{Value: fvNull(), Text: ""}
	}
	visiting[property.ID] = struct{}{}
	defer delete(visiting, property.ID)
	ast, err := compileFormula(expr)
	if err != nil {
		return FormulaResult{Value: fvNull(), Text: "", Error: err.Error()}
	}
	val, err := evalFormulaNode(ast, row, allProps, now, visiting)
	if err != nil {
		return FormulaResult{Value: fvNull(), Text: "", Error: err.Error()}
	}
	return FormulaResult{Value: val, Text: FormatFormulaValue(val)}
}

// EvaluateFormula matches src/features/database/formula.ts evaluateFormula.
func EvaluateFormula(row *NotePage, property DatabaseProperty, allProps []DatabaseProperty, now time.Time) FormulaResult {
	if now.IsZero() {
		now = time.Now()
	}
	return evalFormulaProperty(row, property, allProps, now, make(map[string]struct{}))
}

// PreviewFormula matches src/features/database/formula.ts previewFormula.
func PreviewFormula(expression string, row *NotePage, allProps []DatabaseProperty, selfPropertyID string, now time.Time) FormulaResult {
	if now.IsZero() {
		now = time.Now()
	}
	expr := strings.TrimSpace(expression)
	if expr == "" {
		return FormulaResult{Value: fvNull(), Text: ""}
	}
	if ok, errMsg := ValidateFormula(expr); !ok {
		return FormulaResult{Value: fvNull(), Text: "", Error: errMsg}
	}
	if row == nil {
		return FormulaResult{Value: fvNull(), Text: ""}
	}
	visiting := make(map[string]struct{})
	if selfPropertyID != "" {
		visiting[selfPropertyID] = struct{}{}
	}
	ast, err := compileFormula(expr)
	if err != nil {
		return FormulaResult{Value: fvNull(), Text: "", Error: err.Error()}
	}
	val, err := evalFormulaNode(ast, row, allProps, now, visiting)
	if err != nil {
		return FormulaResult{Value: fvNull(), Text: "", Error: err.Error()}
	}
	return FormulaResult{Value: val, Text: FormatFormulaValue(val)}
}
