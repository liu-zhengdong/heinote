package ioops

import (
	"path"
	"regexp"
	"strconv"
	"strings"
)

// Obsidian emits ordered mappings, sequences and simple scalars. Keeping
// insertion order matters for .base properties and formula columns.
type baseMap struct {
	keys   []string
	values row
}

func asBaseMap(x any) baseMap { m, _ := x.(baseMap); return m }
func baseList(x any) []any    { a, _ := x.([]any); return a }

var baseUnescape = strings.NewReplacer(`\n`, "\n", `\t`, "\t", `\r`, "\r", `\\`, `\`, `\"`, `"`)

func baseScalar(value string) any {
	value = strings.TrimSpace(value)
	if strings.HasPrefix(value, "[") && strings.HasSuffix(value, "]") {
		items := []any{}
		inner := strings.TrimSpace(value[1 : len(value)-1])
		if inner != "" {
			for item := range strings.SplitSeq(inner, ",") {
				items = append(items, baseScalarAtom(item))
			}
		}
		return items
	}
	return baseScalarAtom(value)
}
func baseScalarAtom(value string) any {
	value = strings.TrimSpace(value)
	switch value {
	case "", "null", "~":
		return nil
	case "true", "True":
		return true
	case "false", "False":
		return false
	}
	if len(value) >= 2 && value[0] == value[len(value)-1] {
		inner := value[1 : len(value)-1]
		switch value[0] {
		case '"':
			return baseUnescape.Replace(inner)
		case '\'':
			return strings.ReplaceAll(inner, "''", "'")
		}
	}
	if f, err := strconv.ParseFloat(value, 64); err == nil {
		return f
	}
	return value
}

type yamlLine struct {
	indent int
	text   string
}

func parseBaseYAML(source string) (baseMap, bool) {
	var lines []yamlLine
	for line := range strings.SplitSeq(strings.ReplaceAll(strings.ReplaceAll(source, "\r\n", "\n"), "\r", "\n"), "\n") {
		text := strings.TrimSpace(line)
		if text == "" || text[0] == '#' {
			continue
		}
		indent := strings.Index(line, text)
		// A "- key: value" item is a map whose first key starts at the
		// column immediately after "- ". Parse it like the remaining keys.
		if rest, ok := strings.CutPrefix(text, "- "); ok && rest[0] != '"' && rest[0] != '\'' && strings.Contains(rest, ":") {
			lines = append(lines, yamlLine{indent, "-"})
			indent += 2
			text = strings.TrimSpace(rest)
		}
		lines = append(lines, yamlLine{indent, text})
	}
	if len(lines) == 0 {
		return baseMap{}, true
	}
	index := 0
	var parse func(int) (any, bool)
	parse = func(depth int) (any, bool) {
		if depth > 64 {
			return nil, false
		}
		level := lines[index].indent
		sequence := false
		mapping := baseMap{values: row{}}
		var list []any
		for index < len(lines) && lines[index].indent == level {
			text := lines[index].text
			index++
			var key, value string
			if text == "-" || strings.HasPrefix(text, "- ") {
				if len(mapping.keys) > 0 {
					return nil, false
				}
				sequence = true
				value = strings.TrimSpace(text[1:])
			} else {
				k, v, ok := strings.Cut(text, ":")
				if !ok || sequence || k == "" {
					return nil, false
				}
				key = strings.Trim(strings.TrimSpace(k), "'\"")
				value = strings.TrimSpace(v)
			}
			var node any
			if value == "" && index < len(lines) && lines[index].indent > level {
				child, ok := parse(depth + 1)
				if !ok {
					return nil, false
				}
				node = child
			} else {
				if strings.HasPrefix(value, "[") && !strings.HasSuffix(value, "]") {
					return nil, false
				}
				node = baseScalar(value)
			}
			if sequence {
				list = append(list, node)
			} else {
				if _, ok := mapping.values[key]; !ok {
					mapping.keys = append(mapping.keys, key)
				}
				mapping.values[key] = node
			}
		}
		if sequence {
			return list, true
		}
		return mapping, true
	}
	root, ok := parse(0)
	m, isMap := root.(baseMap)
	return m, ok && isMap && index == len(lines)
}

var (
	obsTag       = regexp.MustCompile(`(?:^|\s)#([A-Za-z0-9_一-鿿/-]+)`)
	obsFrontList = regexp.MustCompile(`^\s+-\s+`)
)

// Frontmatter tolerates malformed keys; unlike a .base schema it is kept
// verbatim as a YAML code block even if a key cannot be interpreted.
func obsFacts(e entry, matter []string, body string) row {
	facts := row{
		"file.name": noteName(e.Path), "file.basename": noteName(e.Path),
		"file.ext": strings.TrimPrefix(path.Ext(e.Path), "."), "file.path": e.Path,
		"file.folder": noteDir(e.Path), "file.size": float64(e.Size), "file.mtime": float64(e.MTime), "file.ctime": float64(e.MTime),
	}
	tags := []any{}
	seen := map[string]bool{}
	addTag := func(tag string) {
		tag = strings.ToLower(tag)
		if tag != "" && !seen[tag] {
			tags = append(tags, tag)
			seen[tag] = true
		}
	}
	for _, m := range obsTag.FindAllStringSubmatch(body, -1) {
		addTag(m[1])
	}
	if matter != nil {
		lines := strings.Split(matter[1], "\n")
		for i := 0; i < len(lines); i++ {
			key, val, ok := strings.Cut(lines[i], ":")
			if !ok || key == "" || key[0] == ' ' || key[0] == '\t' {
				continue
			}
			key = strings.TrimSpace(key)
			value := baseScalar(val)
			if strings.TrimSpace(val) == "" {
				var items []any
				for i+1 < len(lines) && obsFrontList.MatchString(lines[i+1]) {
					i++
					items = append(items, baseScalar(strings.TrimPrefix(strings.TrimSpace(lines[i]), "-")))
				}
				if len(items) > 0 {
					value = items
				}
			}
			if key == "tags" {
				if items, ok := value.([]any); ok {
					for _, tag := range items {
						addTag(baseString(tag))
					}
				} else {
					addTag(baseString(value))
				}
			}
			facts["note."+key] = value
			facts[key] = value
		}
	}
	facts["file.tags"] = tags
	if _, ok := facts["tags"]; !ok {
		facts["tags"] = tags
	}
	return facts
}
