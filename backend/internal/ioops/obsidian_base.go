package ioops

import (
	"fmt"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/core"
)

type baseSchema struct {
	keys     []string
	ids      map[string]string
	names    map[string]string
	formulas map[string]*baseExpr
	views    []baseMap
}

var baseFileLabels = map[string]string{
	"file.ext": "扩展名", "file.path": "路径", "file.folder": "文件夹", "file.size": "大小", "file.mtime": "更新时间", "file.ctime": "创建时间", "file.tags": "标签",
}

func baseViewFilter(v row) (string, string) {
	f := v["filters"]
	if and := baseList(asBaseMap(f).values["and"]); len(and) == 1 {
		f = and[0]
	}
	text, _ := f.(string)
	if e := parseBaseExpr(text); e != nil && e.op == "==" && e.left.op == "field" && e.right.op == "lit" {
		return e.left.value.(string), baseString(e.right.value)
	}
	return "", ""
}

func baseGroup(v row) string { return baseString(asBaseMap(v["groupBy"]).values["property"]) }

func readBaseSchema(root row) baseSchema {
	schema := baseSchema{ids: map[string]string{"file.name": "name"}, names: map[string]string{"file.name": "笔记"}, formulas: map[string]*baseExpr{}}
	add := func(key string) {
		if key == "" || key == "file.basename" || schema.ids[key] != "" {
			return
		}
		schema.keys = append(schema.keys, key)
		schema.ids[key] = newID("property_p")
		schema.names[key] = key
		if label := baseFileLabels[key]; label != "" {
			schema.names[key] = label
		}
	}
	formulas := asBaseMap(root["formulas"])
	for _, name := range formulas.keys {
		text, ok := formulas.values[name].(string)
		if !ok {
			continue
		}
		key := "formula." + name
		add(key)
		schema.formulas[key] = parseBaseExpr(text)
		schema.names[key] = name
	}
	props := asBaseMap(root["properties"])
	for _, name := range props.keys {
		key := strings.TrimPrefix(name, "note.")
		add(key)
		val := props.values[name]
		display, ok := val.(string)
		if !ok {
			display, ok = asBaseMap(val).values["displayName"].(string)
		}
		if ok {
			schema.names[key] = display
		}
	}
	for _, item := range baseList(root["views"]) {
		view, ok := item.(baseMap)
		if !ok {
			continue
		}
		v := view.values
		for _, col := range baseList(v["order"]) {
			add(baseString(col))
		}
		for _, sort := range baseList(v["sort"]) {
			add(baseString(asBaseMap(sort).values["property"]))
		}
		key, _ := baseViewFilter(v)
		add(key)
		add(baseGroup(v))
		schema.views = append(schema.views, view)
	}
	return schema
}

// Apply group order only to inferred select options, preserving all other
// options in natural order after the explicitly named groups.
func orderBaseOptions(property row, groups []any) {
	options, _ := property["options"].([]string)
	if len(options) == 0 || len(groups) == 0 {
		return
	}
	rank := map[string]int{}
	for i, g := range groups {
		rank[baseString(g)] = i + 1
	}
	pos := func(key string) int {
		if p := rank[key]; p > 0 {
			return p
		}
		return len(groups) + 1
	}
	slices.SortStableFunc(options, func(a, b string) int { return pos(a) - pos(b) })
}

func (s baseSchema) view(v row, properties map[string]row) row {
	kind := baseString(v["type"])
	group := baseGroup(v)
	switch kind {
	case "cards":
		kind = "gallery"
		if group != "" {
			kind = "board"
		}
	case "list":
	default:
		kind = "table"
	}
	name := "view"
	if v["name"] != nil {
		name = baseString(v["name"])
	}
	view := row{"id": newID("view_v"), "name": name, "kind": kind}
	if id := s.ids[group]; id != "" && id != "name" {
		view["group_by"] = id
		orderBaseOptions(properties[group], baseList(v["groupOrder"]))
	}
	if key, value := baseViewFilter(v); key != "" && key != "file.name" {
		view["filter"] = row{"property_id": s.ids[key], "value": value}
	}
	var sorts []row
	for _, item := range baseList(v["sort"]) {
		sort := asBaseMap(item).values
		id := s.ids[baseString(sort["property"])]
		if id == "" {
			continue
		}
		direction := "asc"
		if strings.EqualFold(baseString(sort["direction"]), "desc") {
			direction = "desc"
		}
		sorts = append(sorts, row{"property_id": id, "direction": direction})
	}
	if len(sorts) > 0 {
		view["sorts"] = sorts
	}
	widths := row{}
	for key, value := range asBaseMap(v["columnSize"]).values {
		if width := baseNum(value); width > 0 && width < 1e308 && s.ids[key] != "" {
			widths[s.ids[key]] = width
		}
	}
	if len(widths) > 0 {
		view["widths"] = widths
	}
	return view
}

func (s baseSchema) value(key string, f row) any {
	switch key {
	case "tags", "file.tags":
		return f["file.tags"]
	case "file.mtime", "file.ctime":
		if ms, ok := f[key].(float64); ok && ms > 0 {
			return time.UnixMilli(int64(ms)).UTC().Format("2006-01-02")
		}
	}
	if strings.HasPrefix(key, "formula.") {
		return s.formulas[key].eval(f)
	}
	return f[key]
}

var baseDate = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}`)

func (s baseSchema) column(key string, notes []*obsNote) row {
	id := s.ids[key]
	property := row{"id": id, "name": s.names[key], "type": "text"}
	options := map[string]bool{}
	dated, present, multi := true, false, false
	for _, n := range notes {
		raw := s.value(key, n.facts)
		if raw == nil {
			continue
		}
		present = true
		text, isString := raw.(string)
		if !isString || !baseDate.MatchString(text) {
			dated = false
		}
		if list, ok := raw.([]any); ok {
			multi = true
			text = baseJoin(list, "、")
		} else {
			text = baseString(raw)
			if len(options) <= 12 {
				options[text] = true
			}
			if isString && text == "" {
				continue
			}
		}
		n.properties[id] = text
	}
	switch {
	case strings.HasPrefix(key, "formula."):
	case key == "tags" || key == "file.tags":
		property["type"] = "select"
		property["options"] = []string{}
	case dated && present:
		property["type"] = "date"
	case !multi && len(options) > 0 && len(options) <= 12:
		names := make([]string, 0, len(options))
		for k := range options {
			names = append(names, k)
		}
		slices.SortFunc(names, core.CompareNaturalText)
		property["type"] = "select"
		property["options"] = names
	}
	return property
}

func (v *obsVault) database(e entry, notes []obsNote) error {
	if err := v.ctx.Err(); err != nil {
		return err
	}
	data, err := e.read()
	if err != nil {
		return err
	}
	root, ok := parseBaseYAML(string(data))
	if !ok {
		v.warn(e.Path + "：YAML 解析失败，按普通页面导入")
		return nil
	}
	schema := readBaseSchema(root.values)
	filter := baseFilter("and", root.values["filters"])
	page := v.addPage("", noteName(e.Path), v.folder(noteDir(e.Path)))
	page.Kind = "database"
	var matched []*obsNote
	for i := range notes {
		n := &notes[i]
		if !filter(n.facts) {
			continue
		}
		if n.dbID != "" {
			v.warn(fmt.Sprintf("%s：笔记 %s 已被其他 database 占用，该行未移动", e.Path, n.path))
			continue
		}
		n.dbID = page.ID
		n.properties = map[string]string{}
		n.order = len(matched) * core.RowOrderStep
		matched = append(matched, n)
	}
	columns := make([]row, 0, len(schema.keys))
	byKey := map[string]row{}
	for _, key := range schema.keys {
		if err := v.ctx.Err(); err != nil {
			return err
		}
		col := schema.column(key, matched)
		byKey[key] = col
		columns = append(columns, col)
	}
	views := make([]row, 0, len(schema.views))
	for _, view := range schema.views {
		views = append(views, schema.view(view.values, byKey))
	}
	page.Fields["database"] = row{"properties": columns, "views": views, "title_name": schema.names["file.name"]}
	return nil
}
