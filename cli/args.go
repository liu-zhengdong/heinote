package main

import (
	"fmt"
	"strconv"
	"strings"
)

// flagSpec defines an accepted CLI flag for a subcommand.
type flagSpec struct {
	name   string // without leading "--", e.g. "parent-id"
	isBool bool   // true for switch flags (--force, --pinned)
	multi  bool   // true for repeatable flags (--db, --attach, --link)
}

// parsedArgs holds parsed GNU/argparse-style flags and positional arguments.
type parsedArgs struct {
	pos     []string
	values  map[string]string
	multis  map[string][]string
	bools   map[string]bool
	present map[string]bool
}

func parseFlags(args []string, specs []flagSpec) (*parsedArgs, error) {
	byName := make(map[string]flagSpec, len(specs))
	for _, s := range specs {
		byName[s.name] = s
	}
	res := &parsedArgs{
		values:  map[string]string{},
		multis:  map[string][]string{},
		bools:   map[string]bool{},
		present: map[string]bool{},
	}

	stopFlags := false
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if stopFlags {
			res.pos = append(res.pos, arg)
			continue
		}
		if arg == "--" {
			stopFlags = true
			continue
		}
		if arg == "-h" || arg == "--help" {
			res.bools["help"] = true
			res.present["help"] = true
			continue
		}
		if !strings.HasPrefix(arg, "--") || arg == "-" {
			res.pos = append(res.pos, arg)
			continue
		}

		raw := arg[2:]
		name := raw
		hasEq := false
		eqVal := ""
		if idx := strings.IndexByte(raw, '='); idx >= 0 {
			name = raw[:idx]
			eqVal = raw[idx+1:]
			hasEq = true
		}

		spec, ok := byName[name]
		if !ok {
			return nil, fmt.Errorf("未知选项: --%s", name)
		}
		res.present[name] = true
		if spec.isBool {
			if hasEq {
				b, err := strconv.ParseBool(eqVal)
				if err != nil {
					return nil, fmt.Errorf("选项 --%s 需要布尔值，收到: %s", name, eqVal)
				}
				res.bools[name] = b
			} else {
				res.bools[name] = true
			}
			continue
		}

		var val string
		if hasEq {
			val = eqVal
		} else {
			if i+1 >= len(args) {
				return nil, fmt.Errorf("选项 --%s 缺少参数值", name)
			}
			i++
			val = args[i]
		}
		if spec.multi {
			res.multis[name] = append(res.multis[name], val)
		} else {
			res.values[name] = val
		}
	}
	return res, nil
}

func (p *parsedArgs) has(name string) bool {
	return p.present[name]
}

func (p *parsedArgs) str(name string) string {
	return p.values[name]
}

func (p *parsedArgs) strDefault(name, def string) string {
	if p.present[name] {
		return p.values[name]
	}
	return def
}

func (p *parsedArgs) flag(name string) bool {
	return p.bools[name]
}

func (p *parsedArgs) list(name string) []string {
	return p.multis[name]
}

func (p *parsedArgs) intOpt(name string) (int, bool) {
	if !p.present[name] {
		return 0, false
	}
	v, err := strconv.Atoi(p.values[name])
	if err != nil {
		die(fmt.Sprintf("选项 --%s 需要整数: %s", name, p.values[name]), 2)
	}
	return v, true
}

func (p *parsedArgs) floatOpt(name string) (float64, bool) {
	if !p.present[name] {
		return 0, false
	}
	v, err := strconv.ParseFloat(p.values[name], 64)
	if err != nil {
		die(fmt.Sprintf("选项 --%s 需要数值: %s", name, p.values[name]), 2)
	}
	return v, true
}

func (p *parsedArgs) requirePos(index int, label string) string {
	if index >= len(p.pos) {
		die(fmt.Sprintf("缺少参数: %s", label), 2)
	}
	return p.pos[index]
}

func (p *parsedArgs) requirePosList(label string) []string {
	if len(p.pos) == 0 {
		die(fmt.Sprintf("至少需要一个参数: %s", label), 2)
	}
	return p.pos
}

func (p *parsedArgs) requireFlag(name string) string {
	if !p.present[name] {
		die(fmt.Sprintf("缺少必填选项: --%s", name), 2)
	}
	return p.values[name]
}

func (p *parsedArgs) checkChoice(name string, allowed ...string) {
	if !p.present[name] {
		return
	}
	val := p.values[name]
	for _, a := range allowed {
		if val == a {
			return
		}
	}
	die(fmt.Sprintf("选项 --%s 的值必须是 %s 之一，收到: %s", name, strings.Join(allowed, "/"), val), 2)
}

func ridSpecs(withForce bool) []flagSpec {
	specs := []flagSpec{{name: "request-id"}}
	if withForce {
		specs = append(specs, flagSpec{name: "force", isBool: true})
	}
	return specs
}
