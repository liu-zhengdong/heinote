package main

import (
	"fmt"
	"io"
	"sort"
	"strconv"
	"strings"
)

// flagSpec defines an accepted CLI flag for a subcommand and serves as the
// single source of truth for parsing, --help rendering, and JSON introspection.
type flagSpec struct {
	name      string   // without leading "--", e.g. "parent-id"
	isBool    bool     // true for switch flags (--force, --pinned)
	multi     bool     // true for repeatable flags (--db, --attach, --link)
	required  bool     // true if required
	valueName string   // optional placeholder in help, e.g. "ID", "JSON", "PATH"
	choices   []string // optional enum values
	help      string   // concise Chinese description
}

type flagMetaJSON struct {
	Name      string   `json:"name"`
	Type      string   `json:"type"`
	Repeatable bool    `json:"repeatable,omitempty"`
	Required  bool     `json:"required,omitempty"`
	ValueName string   `json:"valueName,omitempty"`
	Choices   []string `json:"choices,omitempty"`
	Help      string   `json:"help,omitempty"`
}

func (f flagSpec) toMeta() flagMetaJSON {
	typ := "string"
	if f.isBool {
		typ = "boolean"
	}
	return flagMetaJSON{
		Name:       "--" + f.name,
		Type:       typ,
		Repeatable: f.multi,
		Required:   f.required,
		ValueName:  f.valueName,
		Choices:    f.choices,
		Help:       f.help,
	}
}

// parsedArgs holds parsed GNU/argparse-style flags and positional arguments.
type parsedArgs struct {
	pos     []string
	values  map[string]string
	multis  map[string][]string
	bools   map[string]bool
	present map[string]bool
	usage   string
}

func levenshtein(a, b string) int {
	ra, rb := []rune(a), []rune(b)
	na, nb := len(ra), len(rb)
	if na == 0 {
		return nb
	}
	if nb == 0 {
		return na
	}
	prev := make([]int, nb+1)
	curr := make([]int, nb+1)
	for j := 0; j <= nb; j++ {
		prev[j] = j
	}
	for i := 1; i <= na; i++ {
		curr[0] = i
		for j := 1; j <= nb; j++ {
			cost := 1
			if ra[i-1] == rb[j-1] {
				cost = 0
			}
			del := prev[j] + 1
			ins := curr[j-1] + 1
			sub := prev[j-1] + cost
			m := del
			if ins < m {
				m = ins
			}
			if sub < m {
				m = sub
			}
			curr[j] = m
		}
		prev, curr = curr, prev
	}
	return prev[nb]
}

// suggestClosest returns up to maxResults candidate names close to `target`.
func suggestClosest(target string, candidates []string, maxResults int) []string {
	type scored struct {
		name  string
		score int
	}
	normTarget := strings.ToLower(strings.ReplaceAll(target, "_", "-"))
	var matches []scored
	for _, cand := range candidates {
		normCand := strings.ToLower(cand)
		d := levenshtein(normTarget, normCand)
		// Bonus for substring or prefix match (e.g. "list-pages" -> "pages")
		if strings.Contains(normCand, normTarget) || strings.Contains(normTarget, normCand) {
			if d > 2 {
				d = 2
			}
		}
		maxAllowed := 3
		if len(normTarget) > 6 {
			maxAllowed = 4
		}
		if d <= maxAllowed {
			matches = append(matches, scored{name: cand, score: d})
		}
	}
	sort.Slice(matches, func(i, j int) bool {
		if matches[i].score != matches[j].score {
			return matches[i].score < matches[j].score
		}
		return matches[i].name < matches[j].name
	})
	if len(matches) > maxResults {
		matches = matches[:maxResults]
	}
	out := make([]string, len(matches))
	for i, m := range matches {
		out[i] = m.name
	}
	return out
}

func parseFlags(args []string, specs []flagSpec) (*parsedArgs, error) {
	return parseFlagsWithUsage(args, specs, currentCmdUsage)
}

func parseFlagsWithUsage(args []string, specs []flagSpec, usage string) (*parsedArgs, error) {
	byName := make(map[string]flagSpec, len(specs)+2)
	candNames := make([]string, 0, len(specs))
	for _, s := range specs {
		byName[s.name] = s
		candNames = append(candNames, s.name)
	}
	// Allow --compact / --quiet anywhere on any subcommand as ergonomic global flags.
	if _, exists := byName["compact"]; !exists {
		byName["compact"] = flagSpec{name: "compact", isBool: true}
	}
	if _, exists := byName["quiet"]; !exists {
		byName["quiet"] = flagSpec{name: "quiet", isBool: true}
	}

	res := &parsedArgs{
		values:  map[string]string{},
		multis:  map[string][]string{},
		bools:   map[string]bool{},
		present: map[string]bool{},
		usage:   usage,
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
		if arg == "-q" {
			res.bools["quiet"] = true
			res.present["quiet"] = true
			enableGlobalQuiet()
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
			suggestions := suggestClosest(name, candNames, 3)
			msg := fmt.Sprintf("未知选项: --%s", name)
			if len(suggestions) > 0 {
				prefixed := make([]string, len(suggestions))
				for idx, s := range suggestions {
					prefixed[idx] = "--" + s
				}
				msg += fmt.Sprintf("（你是想用 %s 吗？）", strings.Join(prefixed, " / "))
			} else if len(candNames) > 0 {
				sort.Strings(candNames)
				prefixed := make([]string, len(candNames))
				for idx, s := range candNames {
					prefixed[idx] = "--" + s
				}
				msg += fmt.Sprintf("（可用选项: %s）", strings.Join(prefixed, ", "))
			}
			if usage != "" {
				msg += "\n用法: " + usage
			}
			return nil, fmt.Errorf("%s", msg)
		}
		res.present[name] = true
		if spec.isBool {
			b := true
			if hasEq {
				parsed, err := strconv.ParseBool(eqVal)
				if err != nil {
					return nil, fmt.Errorf("选项 --%s 需要布尔值，收到: %s", name, eqVal)
				}
				b = parsed
			}
			res.bools[name] = b
			if name == "compact" && b {
				enableGlobalCompact()
			}
			if name == "quiet" && b {
				enableGlobalQuiet()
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

func (p *parsedArgs) failWithUsage(msg string) {
	if p.usage != "" {
		msg += "\n用法: " + p.usage
	}
	die(msg, 2)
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
		p.failWithUsage(fmt.Sprintf("选项 --%s 需要整数: %s", name, p.values[name]))
	}
	return v, true
}

func (p *parsedArgs) floatOpt(name string) (float64, bool) {
	if !p.present[name] {
		return 0, false
	}
	v, err := strconv.ParseFloat(p.values[name], 64)
	if err != nil {
		p.failWithUsage(fmt.Sprintf("选项 --%s 需要数值: %s", name, p.values[name]))
	}
	return v, true
}

func (p *parsedArgs) requirePos(index int, label string) string {
	if index >= len(p.pos) {
		p.failWithUsage(fmt.Sprintf("缺少参数: %s", label))
	}
	return p.pos[index]
}

func (p *parsedArgs) requirePosList(label string) []string {
	if len(p.pos) == 0 {
		p.failWithUsage(fmt.Sprintf("至少需要一个参数: %s", label))
	}
	return p.pos
}

func (p *parsedArgs) requireFlag(name string) string {
	if !p.present[name] {
		p.failWithUsage(fmt.Sprintf("缺少必填选项: --%s", name))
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
	p.failWithUsage(fmt.Sprintf("选项 --%s 的值必须是 %s 之一，收到: %s", name, strings.Join(allowed, "/"), val))
}

func ridSpecs(withForce bool) []flagSpec {
	specs := []flagSpec{{name: "request-id", valueName: "ID", help: "显式幂等标识；默认按业务参数自动生成"}}
	if withForce {
		specs = append(specs, flagSpec{name: "force", isBool: true, help: "生成新幂等标识，允许有意重复相同业务输入"})
	}
	return specs
}

func renderCommandHelp(w io.Writer, spec commandSpec) {
	usage := spec.usage
	if usage == "" {
		usage = "heinote " + spec.name
	}
	fmt.Fprintf(w, "heinote %s — %s\n\n用法:\n  %s\n", spec.name, spec.help, usage)
	if len(spec.flags) > 0 {
		fmt.Fprintln(w, "\n选项:")
		for _, f := range spec.flags {
			left := "--" + f.name
			if !f.isBool {
				vn := f.valueName
				if vn == "" {
					vn = "VALUE"
				}
				left += " <" + vn + ">"
			}
			var tags []string
			if f.required {
				tags = append(tags, "必填")
			}
			if f.multi {
				tags = append(tags, "可重复")
			}
			if len(f.choices) > 0 {
				tags = append(tags, "可选: "+strings.Join(f.choices, "|"))
			}
			desc := f.help
			if len(tags) > 0 {
				if desc != "" {
					desc += "（" + strings.Join(tags, "，") + "）"
				} else {
					desc = strings.Join(tags, "，")
				}
			}
			fmt.Fprintf(w, "  %-28s %s\n", left, desc)
		}
	}
	fmt.Fprintln(w, "\n全局选项:\n  --compact                    输出单行紧凑 JSON（省 token，也可用 HEINOTE_COMPACT=1）\n  --quiet, -q                  静默 stderr 的 HTTP 状态日志行\n  --url <URL>                  临时覆盖 HEINOTE_URL（需置于子命令前）\n  --token <TOKEN>              临时覆盖 HEINOTE_TOKEN（需置于子命令前）\n  --timeout <秒>               自定义 HTTP 超时秒数，默认 60（需置于子命令前）")
}
