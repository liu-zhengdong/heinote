package core

import (
	"fmt"
	"math"
	"strconv"
	"strings"
	"unicode"
)

/* ── Formula Engine (src/features/database/formula.ts) ────────────────────── */

const (
	maxFormulaExpressionLen = 4000
	maxFormulaTokens        = 512
	maxFormulaDepth         = 32
)

// FormulaValue is a tagged union of null | float64 | string | bool.
type FormulaValue struct {
	Kind string // "null" | "number" | "string" | "bool"
	Num  float64
	Str  string
	Bool bool
}

func fvNull() FormulaValue         { return FormulaValue{Kind: "null"} }
func fvNum(n float64) FormulaValue { return FormulaValue{Kind: "number", Num: n} }
func fvStr(s string) FormulaValue  { return FormulaValue{Kind: "string", Str: s} }
func fvBool(b bool) FormulaValue   { return FormulaValue{Kind: "bool", Bool: b} }

// Any converts FormulaValue to a standard JSON-compatible Go value (nil, float64, string, bool).
func (v FormulaValue) Any() any {
	switch v.Kind {
	case "number":
		return v.Num
	case "string":
		return v.Str
	case "bool":
		return v.Bool
	default:
		return nil
	}
}

// MarshalJSON encodes FormulaValue as a native JSON primitive.
func (v FormulaValue) MarshalJSON() ([]byte, error) {
	return MarshalJSONNoEscape(v.Any())
}

// FormulaResult mirrors src/features/database/formula.ts FormulaResult.
type FormulaResult struct {
	Value FormulaValue `json:"value"`
	Text  string       `json:"text"`
	Error string       `json:"error,omitempty"`
}

type formulaError struct {
	msg string
}

func (e formulaError) Error() string { return e.msg }

type formulaTokenKind string

const (
	ftNumber   formulaTokenKind = "number"
	ftString   formulaTokenKind = "string"
	ftIdent    formulaTokenKind = "ident"
	ftOp       formulaTokenKind = "op"
	ftLParen   formulaTokenKind = "lparen"
	ftRParen   formulaTokenKind = "rparen"
	ftComma    formulaTokenKind = "comma"
	ftQuestion formulaTokenKind = "question"
	ftColon    formulaTokenKind = "colon"
	ftEOF      formulaTokenKind = "eof"
)

type formulaToken struct {
	kind  formulaTokenKind
	value string
	pos   int
}

func scanFormulaString(runes []rune, start int) (string, int, error) {
	quote := runes[start]
	i := start + 1
	n := len(runes)
	var out strings.Builder
	for i < n {
		cur := runes[i]
		i++
		if cur == '\\' {
			if i >= n {
				return "", i, formulaError{"字符串转义未结束"}
			}
			esc := runes[i]
			i++
			switch esc {
			case 'n':
				out.WriteByte('\n')
			case 't':
				out.WriteByte('\t')
			default:
				out.WriteRune(esc)
			}
		} else if cur == quote {
			return out.String(), i, nil
		} else {
			out.WriteRune(cur)
		}
	}
	return "", i, formulaError{"字符串缺少结束引号"}
}

func scanFormulaIdentOrKeyword(runes []rune, start int) (formulaTokenKind, string, int) {
	i := start
	for i < len(runes) && ((runes[i] >= 'A' && runes[i] <= 'Z') || (runes[i] >= 'a' && runes[i] <= 'z') || (runes[i] >= '0' && runes[i] <= '9') || runes[i] == '_') {
		i++
	}
	word := string(runes[start:i])
	switch strings.ToLower(word) {
	case "and":
		return ftOp, "&&", i
	case "or":
		return ftOp, "||", i
	case "not":
		return ftOp, "!", i
	default:
		return ftIdent, word, i
	}
}

func tokenizeFormula(source string) ([]formulaToken, error) {
	if utf16Len(source) > maxFormulaExpressionLen {
		return nil, formulaError{"公式长度不能超过 4000 字符"}
	}
	var tokens []formulaToken
	push := func(kind formulaTokenKind, value string, pos int) error {
		if len(tokens) >= maxFormulaTokens {
			return formulaError{"公式过于复杂"}
		}
		tokens = append(tokens, formulaToken{kind: kind, value: value, pos: pos})
		return nil
	}

	punctTokens := map[rune]formulaTokenKind{
		'(': ftLParen, ')': ftRParen, ',': ftComma, '?': ftQuestion, ':': ftColon,
	}
	runes := []rune(source)
	n := len(runes)
	for i := 0; i < n; {
		ch := runes[i]
		if unicode.IsSpace(ch) {
			i++
			continue
		}
		if kind, ok := punctTokens[ch]; ok {
			if err := push(kind, string(ch), i); err != nil {
				return nil, err
			}
			i++
			continue
		}
		if i+1 < n {
			two := string(runes[i : i+2])
			if two == "==" || two == "!=" || two == "<=" || two == ">=" || two == "&&" || two == "||" {
				if err := push(ftOp, two, i); err != nil {
					return nil, err
				}
				i += 2
				continue
			}
		}
		if strings.ContainsRune("+-*/%<>!", ch) {
			if err := push(ftOp, string(ch), i); err != nil {
				return nil, err
			}
			i++
			continue
		}
		if ch == '"' || ch == '\'' {
			str, nextI, err := scanFormulaString(runes, i)
			if err != nil {
				return nil, err
			}
			if err := push(ftString, str, i); err != nil {
				return nil, err
			}
			i = nextI
			continue
		}
		if (ch >= '0' && ch <= '9') || (ch == '.' && i+1 < n && runes[i+1] >= '0' && runes[i+1] <= '9') {
			start, dots := i, 0
			for i < n && ((runes[i] >= '0' && runes[i] <= '9') || (runes[i] == '.' && dots == 0)) {
				if runes[i] == '.' {
					dots++
				}
				i++
			}
			if err := push(ftNumber, string(runes[start:i]), start); err != nil {
				return nil, err
			}
			continue
		}
		if (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || ch == '_' {
			kind, val, nextI := scanFormulaIdentOrKeyword(runes, i)
			if err := push(kind, val, i); err != nil {
				return nil, err
			}
			i = nextI
			continue
		}
		return nil, formulaError{fmt.Sprintf("无法识别的字符「%c」", ch)}
	}
	tokens = append(tokens, formulaToken{kind: ftEOF, value: "", pos: n})
	return tokens, nil
}

type exprNode struct {
	kind       string // "literal" | "unary" | "binary" | "ternary" | "call"
	literal    FormulaValue
	op         string
	arg        *exprNode
	left       *exprNode
	right      *exprNode
	test       *exprNode
	consequent *exprNode
	alternate  *exprNode
	callName   string
	callArgs   []*exprNode
}

type formulaParser struct {
	tokens []formulaToken
	index  int
	depth  int
}

func (p *formulaParser) peek() formulaToken {
	if p.index < len(p.tokens) {
		return p.tokens[p.index]
	}
	return p.tokens[len(p.tokens)-1]
}

func (p *formulaParser) next() formulaToken {
	tok := p.peek()
	p.index++
	return tok
}

func (p *formulaParser) matchOp(ops ...string) (string, bool) {
	tok := p.peek()
	if tok.kind == ftOp {
		for _, op := range ops {
			if tok.value == op {
				p.index++
				return op, true
			}
		}
	}
	return "", false
}

func (p *formulaParser) enter(fn func() (*exprNode, error)) (*exprNode, error) {
	p.depth++
	if p.depth > maxFormulaDepth {
		p.depth--
		return nil, formulaError{"公式嵌套层数过深"}
	}
	res, err := fn()
	p.depth--
	return res, err
}

func (p *formulaParser) parse() (*exprNode, error) {
	node, err := p.parseTernary()
	if err != nil {
		return nil, err
	}
	if p.peek().kind != ftEOF {
		return nil, formulaError{fmt.Sprintf("意外的符号「%s」", p.peek().value)}
	}
	return node, nil
}

func (p *formulaParser) parseTernary() (*exprNode, error) {
	return p.enter(func() (*exprNode, error) {
		test, err := p.parseOr()
		if err != nil {
			return nil, err
		}
		if p.peek().kind == ftQuestion {
			p.next()
			cons, err := p.parseTernary()
			if err != nil {
				return nil, err
			}
			if p.peek().kind != ftColon {
				return nil, formulaError{"三元表达式缺少「:」"}
			}
			p.next()
			alt, err := p.parseTernary()
			if err != nil {
				return nil, err
			}
			return &exprNode{kind: "ternary", test: test, consequent: cons, alternate: alt}, nil
		}
		return test, nil
	})
}

func (p *formulaParser) parseOr() (*exprNode, error) {
	left, err := p.parseAnd()
	if err != nil {
		return nil, err
	}
	for {
		if _, ok := p.matchOp("||"); !ok {
			break
		}
		right, err := p.parseAnd()
		if err != nil {
			return nil, err
		}
		left = &exprNode{kind: "binary", op: "||", left: left, right: right}
	}
	return left, nil
}

func (p *formulaParser) parseAnd() (*exprNode, error) {
	left, err := p.parseEquality()
	if err != nil {
		return nil, err
	}
	for {
		if _, ok := p.matchOp("&&"); !ok {
			break
		}
		right, err := p.parseEquality()
		if err != nil {
			return nil, err
		}
		left = &exprNode{kind: "binary", op: "&&", left: left, right: right}
	}
	return left, nil
}

func (p *formulaParser) parseEquality() (*exprNode, error) {
	left, err := p.parseCompare()
	if err != nil {
		return nil, err
	}
	for {
		op, ok := p.matchOp("==", "!=")
		if !ok {
			break
		}
		right, err := p.parseCompare()
		if err != nil {
			return nil, err
		}
		left = &exprNode{kind: "binary", op: op, left: left, right: right}
	}
	return left, nil
}

func (p *formulaParser) parseCompare() (*exprNode, error) {
	left, err := p.parseAdd()
	if err != nil {
		return nil, err
	}
	for {
		op, ok := p.matchOp("<", "<=", ">", ">=")
		if !ok {
			break
		}
		right, err := p.parseAdd()
		if err != nil {
			return nil, err
		}
		left = &exprNode{kind: "binary", op: op, left: left, right: right}
	}
	return left, nil
}

func (p *formulaParser) parseAdd() (*exprNode, error) {
	left, err := p.parseMul()
	if err != nil {
		return nil, err
	}
	for {
		op, ok := p.matchOp("+", "-")
		if !ok {
			break
		}
		right, err := p.parseMul()
		if err != nil {
			return nil, err
		}
		left = &exprNode{kind: "binary", op: op, left: left, right: right}
	}
	return left, nil
}

func (p *formulaParser) parseMul() (*exprNode, error) {
	left, err := p.parseUnary()
	if err != nil {
		return nil, err
	}
	for {
		op, ok := p.matchOp("*", "/", "%")
		if !ok {
			break
		}
		right, err := p.parseUnary()
		if err != nil {
			return nil, err
		}
		left = &exprNode{kind: "binary", op: op, left: left, right: right}
	}
	return left, nil
}

func (p *formulaParser) parseUnary() (*exprNode, error) {
	if op, ok := p.matchOp("-", "+", "!"); ok {
		return p.enter(func() (*exprNode, error) {
			arg, err := p.parseUnary()
			if err != nil {
				return nil, err
			}
			return &exprNode{kind: "unary", op: op, arg: arg}, nil
		})
	}
	return p.parsePrimary()
}

func (p *formulaParser) parsePrimary() (*exprNode, error) {
	tok := p.peek()
	switch tok.kind {
	case ftNumber:
		p.next()
		num, err := strconv.ParseFloat(tok.value, 64)
		if err != nil || math.IsNaN(num) || math.IsInf(num, 0) {
			return nil, formulaError{fmt.Sprintf("无效数字「%s」", tok.value)}
		}
		return &exprNode{kind: "literal", literal: fvNum(num)}, nil
	case ftString:
		p.next()
		return &exprNode{kind: "literal", literal: fvStr(tok.value)}, nil
	case ftIdent:
		p.next()
		lower := strings.ToLower(tok.value)
		if p.peek().kind == ftLParen {
			p.next()
			var args []*exprNode
			if p.peek().kind != ftRParen {
				for {
					arg, err := p.parseTernary()
					if err != nil {
						return nil, err
					}
					args = append(args, arg)
					if p.peek().kind == ftComma {
						p.next()
						continue
					}
					break
				}
			}
			if p.peek().kind != ftRParen {
				return nil, formulaError{fmt.Sprintf("函数 %s 缺少右括号", tok.value)}
			}
			p.next()
			return &exprNode{kind: "call", callName: lower, callArgs: args}, nil
		}
		switch lower {
		case "true":
			return &exprNode{kind: "literal", literal: fvBool(true)}, nil
		case "false":
			return &exprNode{kind: "literal", literal: fvBool(false)}, nil
		case "null":
			return &exprNode{kind: "literal", literal: fvNull()}, nil
		default:
			return nil, formulaError{fmt.Sprintf("未定义标识符「%s」，引用属性请用 prop(\"%s\")", tok.value, tok.value)}
		}
	case ftLParen:
		p.next()
		inner, err := p.parseTernary()
		if err != nil {
			return nil, err
		}
		if p.peek().kind != ftRParen {
			return nil, formulaError{"缺少右括号「)」"}
		}
		p.next()
		return inner, nil
	default:
		return nil, formulaError{"公式语法不完整"}
	}
}

func compileFormula(expression string) (*exprNode, error) {
	tokens, err := tokenizeFormula(expression)
	if err != nil {
		return nil, err
	}
	return (&formulaParser{tokens: tokens}).parse()
}
