package ioops

import (
	"fmt"
	"math"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// The Base expression language differs from HeiNote formulas in precedence,
// strict comparisons, file fields and date arithmetic. Compile once per
// schema and use only this closed set of operations on imported metadata.
type baseExpr struct {
	op          string
	value       any
	left, right *baseExpr
}

var baseTokens = regexp.MustCompile(`"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[A-Za-z_一-鿿][A-Za-z0-9_一-鿿]*|[0-9]+(?:\.[0-9]+)?|\.[0-9]+|==|!=|>=|<=|&&|\|\||\S`)
var basePrecedence = map[string]int{"||": 1, "&&": 2, "==": 3, "!=": 3, ">": 3, "<": 3, ">=": 3, "<=": 3, "+": 4, "-": 4, "*": 5, "/": 5, "%": 5}

type baseParser struct {
	tokens  []string
	invalid bool
}

func parseBaseExpr(text string) *baseExpr {
	p := baseParser{tokens: baseTokens.FindAllString(text, 513)}
	if len(p.tokens) > 512 {
		return nil
	}
	expr := p.parse(1)
	if p.invalid || len(p.tokens) != 0 {
		return nil
	}
	return expr
}
func (p *baseParser) peek() string {
	if len(p.tokens) == 0 {
		return ""
	}
	return p.tokens[0]
}
func (p *baseParser) take() string {
	if len(p.tokens) == 0 {
		p.invalid = true
		return ""
	}
	t := p.tokens[0]
	p.tokens = p.tokens[1:]
	return t
}
func (p *baseParser) call(target *baseExpr, name string) *baseExpr {
	expr := &baseExpr{op: "call", value: name, left: target}
	if p.peek() == "(" {
		p.take()
		// All supported functions take zero or one argument.
		if p.peek() != ")" {
			expr.right = p.parse(1)
		}
		for p.peek() == "," {
			p.take()
			p.parse(1)
		}
		if p.take() != ")" {
			p.invalid = true
		}
	}
	return expr
}
func (p *baseParser) parse(level int) *baseExpr {
	tok := p.take()
	expr := &baseExpr{op: "lit"}
	switch tok {
	case "":
		return expr
	case "!", "-":
		expr = &baseExpr{op: "unary", value: tok, right: p.parse(3)}
	case "(":
		expr = p.parse(1)
		if p.take() != ")" {
			p.invalid = true
		}
	case "true", "false", "null":
		expr.value = baseScalar(tok)
	default:
		if tok[0] == '"' || tok[0] == '\'' {
			expr.value = baseScalar(tok)
		} else if tok[0] >= '0' && tok[0] <= '9' || tok[0] == '.' {
			// base.ts represents numeric *expression* tokens as strings.
			expr.value = tok
		} else if p.peek() == "(" {
			expr = p.call(nil, tok)
		} else {
			expr = &baseExpr{op: "field", value: tok}
		}
	}
	for p.peek() == "." {
		p.take()
		member := p.take()
		if expr.op == "field" && p.peek() != "(" {
			expr.value = expr.value.(string) + "." + member
		} else {
			expr = p.call(expr, member)
		}
	}
	for basePrecedence[p.peek()] >= level {
		op := p.take()
		expr = &baseExpr{op: op, left: expr, right: p.parse(basePrecedence[op] + 1)}
	}
	return expr
}

func baseString(x any) string {
	switch n := x.(type) {
	case nil:
		return ""
	case float64:
		if math.IsInf(n, 1) {
			return "Infinity"
		}
		if math.IsInf(n, -1) {
			return "-Infinity"
		}
		if n == 0 {
			return "0"
		}
		return strconv.FormatFloat(n, 'f', -1, 64)
	case []any:
		return baseJoin(n, ",")
	default:
		return fmt.Sprint(x)
	}
}
func baseJoin(a []any, sep string) string {
	values := make([]string, len(a))
	for i, v := range a {
		values[i] = baseString(v)
	}
	return strings.Join(values, sep)
}
func baseBool(x any) bool {
	switch n := x.(type) {
	case nil:
		return false
	case bool:
		return n
	case float64:
		return n != 0
	case string:
		return n != ""
	case []any:
		return len(n) != 0
	default:
		return true
	}
}
func baseNum(x any) float64 {
	if x == true {
		return 1
	}
	n, _ := strconv.ParseFloat(baseString(x), 64)
	if math.IsNaN(n) {
		return 0
	}
	return n
}
func (e *baseExpr) eval(f row) any {
	if e == nil {
		return nil
	}
	switch e.op {
	case "lit":
		return e.value
	case "field":
		return f[e.value.(string)]
	case "unary":
		v := e.right.eval(f)
		if e.value == "!" {
			return !baseBool(v)
		}
		if n, ok := v.(float64); ok {
			return -n
		}
		return nil
	}
	l := e.left.eval(f)
	if e.op == "||" {
		return baseBool(l) || baseBool(e.right.eval(f))
	}
	if e.op == "&&" {
		return baseBool(l) && baseBool(e.right.eval(f))
	}
	r := e.right.eval(f)
	_, sl := l.(string)
	_, sr := r.(string)
	a, al := l.(float64)
	b, br := r.(float64)
	switch e.op {
	case "call":
		return evalBaseCall(e.value.(string), l, r, f)
	case "+":
		if sl || sr {
			return baseString(l) + baseString(r)
		}
		return baseNum(l) + baseNum(r)
	case "-":
		if al && br {
			return a - b
		}
		return nil
	case "*":
		return baseNum(l) * baseNum(r)
	case "/":
		return baseNum(l) / baseNum(r)
	case "%":
		return math.Mod(baseNum(l), baseNum(r))
	case "==", "!=":
		_, array := l.([]any)
		return (!array && l == r) == (e.op == "==")
	}
	if sl && sr {
		a, b = float64(strings.Compare(l.(string), r.(string))), 0
	} else if !al || !br {
		return false
	}
	switch e.op {
	case "<":
		return a < b
	case "<=":
		return a <= b
	case ">":
		return a > b
	case ">=":
		return a >= b
	}
	return nil
}

func evalBaseCall(name string, target, arg any, f row) any {
	key := baseString(arg)
	x, str := target.(string)
	n, num := target.(float64)
	switch name {
	case "inFolder":
		if target == nil {
			x = baseString(f["file.folder"])
		}
		return x == key || strings.HasPrefix(x, key+"/")
	case "hasProperty":
		return f["note."+key] != nil
	case "contains":
		if list, ok := target.([]any); ok {
			for _, item := range list {
				if strings.EqualFold(baseString(item), key) {
					return true
				}
			}
			return false
		}
		return strings.Contains(strings.ToLower(baseString(target)), strings.ToLower(key))
	case "isEmpty":
		return !baseBool(target)
	case "startsWith":
		return strings.HasPrefix(baseString(target), key)
	case "endsWith":
		return strings.HasSuffix(baseString(target), key)
	case "days":
		if num {
			return n / 86400000
		}
	case "round":
		if num {
			return math.Floor(n + 0.5)
		}
	case "floor":
		if num {
			return math.Floor(n)
		}
	case "now":
		return float64(time.Now().UnixMilli())
	case "lower", "toLowerCase":
		if str {
			return strings.ToLower(x)
		}
		return target
	case "upper", "toUpperCase":
		if str {
			return strings.ToUpper(x)
		}
		return target
	case "join":
		if list, ok := target.([]any); ok {
			return baseJoin(list, key)
		}
		return target
	default:
		return true
	}
	return nil
}

type basePredicate func(row) bool

func baseFilter(op string, node any) basePredicate {
	list, ok := node.([]any)
	if !ok {
		list = []any{node}
	}
	var children []basePredicate
	for _, item := range list {
		switch v := item.(type) {
		case string:
			expr := parseBaseExpr(v)
			children = append(children, func(f row) bool { return expr == nil || baseBool(expr.eval(f)) })
		case baseMap:
			for _, key := range v.keys {
				if key == "or" || key == "and" || key == "not" {
					children = append(children, baseFilter(key, v.values[key]))
				}
			}
		}
	}
	return func(f row) bool {
		for _, c := range children {
			if c(f) == (op == "or") {
				return op != "and"
			}
		}
		return op == "and"
	}
}
