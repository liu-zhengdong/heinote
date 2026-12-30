package v1

import (
	"fmt"
	"slices"
	"sort"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/core"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
)

var (
	propertyTypeLabels = map[string]string{
		"text": "Text", "number": "Number", "select": "Select", "multi_select": "Multi-select",
		"status": "Status", "date": "Date", "checkbox": "Checkbox", "url": "URL",
		"email": "Email", "phone": "Phone",
		"person": "Person", "image": "Files & media", "relation": "Relation", "formula": "Formula",
		"created_time": "Created time", "last_edited_time": "Last edited time",
		"created_by": "Created by", "last_edited_by": "Last edited by", "id": "ID",
	}
	viewKindLabels = map[string]string{
		"table": "Table", "board": "Board", "list": "List", "gallery": "Gallery", "calendar": "Calendar",
	}
	optionColorSet = func() map[string]bool {
		m := map[string]bool{"default": true}
		for _, c := range core.ColorNames {
			m[c] = true
		}
		return m
	}()
	filterOpsByType = map[string][]string{
		"text":             {"contains", "not_contains", "is", "is_not", "is_empty", "is_not_empty"},
		"url":              {"contains", "not_contains", "is", "is_not", "is_empty", "is_not_empty"},
		"email":            {"contains", "not_contains", "is", "is_not", "is_empty", "is_not_empty"},
		"phone":            {"contains", "not_contains", "is", "is_not", "is_empty", "is_not_empty"},
		"person":           {"contains", "not_contains", "is", "is_not", "is_empty", "is_not_empty"},
		"number":           {"eq", "neq", "gt", "gte", "lt", "lte", "is_empty", "is_not_empty"},
		"select":           {"is", "is_not", "is_empty", "is_not_empty"},
		"status":           {"is", "is_not", "is_empty", "is_not_empty"},
		"multi_select":     {"contains", "not_contains", "is_empty", "is_not_empty"},
		"date":             {"on", "before", "after", "on_or_before", "on_or_after", "is_empty", "is_not_empty"},
		"checkbox":         {"is"},
		"relation":         {"contains", "not_contains", "is_empty", "is_not_empty"},
		"formula":          {"contains", "not_contains", "is", "is_not", "eq", "neq", "gt", "gte", "lt", "lte", "is_empty", "is_not_empty"},
		"created_time":     {"on", "before", "after", "on_or_before", "on_or_after"},
		"last_edited_time": {"on", "before", "after", "on_or_before", "on_or_after"},
		"created_by":       {"contains", "not_contains", "is", "is_not", "is_empty", "is_not_empty"},
		"last_edited_by":   {"contains", "not_contains", "is", "is_not", "is_empty", "is_not_empty"},
		"id":               {"contains", "not_contains", "is", "is_not"},
		"image":            {},
	}
	statusGroupOrder = map[string]int{"todo": 0, "progress": 1, "complete": 2}
)

func sortStatusOptionsByGroup(opts []core.StatusOption) []core.StatusOption {
	out := append([]core.StatusOption(nil), opts...)
	sort.SliceStable(out, func(i, j int) bool {
		return statusGroupOrder[out[i].Group] < statusGroupOrder[out[j].Group]
	})
	return out
}

func boardGroupableProperties(props []core.DatabaseProperty) []core.DatabaseProperty {
	var out []core.DatabaseProperty
	for _, p := range props {
		if p.Type == "status" || (p.Type == "select" && len(p.Options) > 0) {
			out = append(out, p)
		}
	}
	return out
}

func calcKinds(column string, prop *core.DatabaseProperty) []string {
	if column == core.TitleColumn || prop == nil {
		return []string{"count"}
	}
	countOps := []string{"count", "count_empty", "count_not_empty", "count_unique"}
	switch prop.Type {
	case "number":
		return []string{"count", "sum", "avg", "min", "max"}
	case "formula":
		return []string{"count", "count_empty", "count_not_empty", "count_unique", "sum", "avg", "min", "max"}
	case "checkbox":
		return []string{"count", "checked", "unchecked", "percent_checked"}
	case "relation":
		return []string{"count", "count_unique"}
	case "date", "created_time", "last_edited_time":
		return []string{"count", "earliest", "latest"}
	case "image":
		return nil
	default:
		return countOps
	}
}

func createDatabaseProperty(propID, propType string, existing []core.DatabaseProperty) core.DatabaseProperty {
	taken := make([]string, len(existing))
	for i, p := range existing {
		taken[i] = p.Name
	}
	base := propertyTypeLabels[propType]
	if base == "" {
		base = "Property"
	}
	return core.DatabaseProperty{
		ID:   propID,
		Name: core.AvailableName(taken, base),
		Type: propType,
	}
}

func createView(viewID, kind string, cfg core.DatabaseConfig) (core.DatabaseConfig, core.DatabaseView) {
	props := append([]core.DatabaseProperty(nil), cfg.Properties...)
	taken := make([]string, len(cfg.Views))
	for i, v := range cfg.Views {
		taken[i] = v.Name
	}
	label := viewKindLabels[kind]
	if label == "" {
		label = "Table"
	}
	view := core.DatabaseView{
		ID:   viewID,
		Name: core.AvailableName(taken, label),
		Kind: kind,
	}
	if kind == "board" {
		bg := boardGroupableProperties(props)
		if len(bg) > 0 {
			view.GroupBy = bg[0].ID
		} else {
			p := createDatabaseProperty("property_"+httpx.NewUUID(), "status", props)
			props = append(props, p)
			view.GroupBy = p.ID
		}
	}
	if kind == "calendar" {
		dateID := ""
		for _, p := range props {
			if p.Type == "date" {
				dateID = p.ID
				break
			}
		}
		if dateID == "" {
			p := createDatabaseProperty("property_"+httpx.NewUUID(), "date", props)
			props = append(props, p)
			dateID = p.ID
		}
		view.DateBy = dateID
	}
	next := cfg
	next.Properties = props
	next.Views = append(append([]core.DatabaseView(nil), cfg.Views...), view)
	return next, view
}

func newDatabaseConfig(kind, viewID string) core.DatabaseConfig {
	cfg, _ := createView(viewID, kind, core.DatabaseConfig{Properties: []core.DatabaseProperty{}, Views: []core.DatabaseView{}})
	return cfg
}

func changeViewKind(view core.DatabaseView, kind string, cfg core.DatabaseConfig) (core.DatabaseConfig, core.DatabaseView) {
	without := make([]core.DatabaseView, 0, len(cfg.Views))
	for _, v := range cfg.Views {
		if v.ID != view.ID {
			without = append(without, v)
		}
	}
	tmpCfg := cfg
	tmpCfg.Views = without
	freshCfg, freshView := createView(view.ID, kind, tmpCfg)
	renamed := true
	for _, lbl := range viewKindLabels {
		if view.Name == lbl || strings.HasPrefix(view.Name, lbl+" ") {
			renamed = false
			break
		}
	}
	changed := view
	changed.Kind = kind
	if !renamed {
		changed.Name = freshView.Name
	}
	if freshView.GroupBy != "" {
		changed.GroupBy = freshView.GroupBy
	}
	if freshView.DateBy != "" {
		changed.DateBy = freshView.DateBy
	}
	nextCfg := cfg
	nextCfg.Properties = freshCfg.Properties
	nextCfg.Views = make([]core.DatabaseView, len(cfg.Views))
	for i, v := range cfg.Views {
		if v.ID == view.ID {
			nextCfg.Views[i] = changed
		} else {
			nextCfg.Views[i] = v
		}
	}
	return nextCfg, changed
}

func mapViewFilters(view core.DatabaseView, fn func(core.FilterCondition) *core.FilterCondition) core.DatabaseView {
	next := view
	if view.Filter != nil {
		v := view.Filter.Value
		mapped := fn(core.FilterCondition{PropertyID: view.Filter.PropertyID, Op: "is", Value: &v})
		if mapped == nil {
			next.Filter = nil
		} else {
			val := ""
			if mapped.Value != nil {
				val = *mapped.Value
			}
			next.Filter = &core.LegacyFilter{PropertyID: mapped.PropertyID, Value: val}
		}
	}
	if len(view.Filters) > 0 {
		var out []core.ViewFilter
		for _, item := range view.Filters {
			if item.IsGroup() {
				var conds []core.FilterCondition
				for _, c := range item.Conditions {
					if m := fn(c); m != nil {
						conds = append(conds, *m)
					}
				}
				if len(conds) > 0 {
					out = append(out, core.ViewFilter{Logic: item.Logic, Conditions: conds})
				}
			} else if item.IsCondition() {
				if m := fn(item.AsCondition()); m != nil {
					out = append(out, core.ViewFilter{PropertyID: m.PropertyID, Op: m.Op, Value: m.Value})
				}
			}
		}
		next.Filters = out
	}
	return next
}

func changePropertyType(cfg core.DatabaseConfig, propID, newType string, rows []*core.NotePage) core.DatabaseConfig {
	var cur *core.DatabaseProperty
	var otherNames []string
	for i := range cfg.Properties {
		if cfg.Properties[i].ID == propID {
			p := cfg.Properties[i]
			cur = &p
		} else {
			otherNames = append(otherNames, cfg.Properties[i].Name)
		}
	}
	if cur == nil || cur.Type == newType {
		return cfg
	}
	oldLabel := propertyTypeLabels[cur.Type]
	name := cur.Name
	if name == "" || name == oldLabel || strings.HasPrefix(name, oldLabel+" ") {
		name = core.AvailableName(otherNames, propertyTypeLabels[newType])
	}
	nextProp := core.DatabaseProperty{
		ID:            cur.ID,
		Name:          name,
		Type:          newType,
		Icon:          cur.Icon,
		StatusOptions: cur.StatusOptions,
		DefaultStatus: cur.DefaultStatus,
	}
	var held []string
	for _, r := range rows {
		raw := strings.TrimSpace(r.Properties[propID])
		if raw == "" {
			continue
		}
		if cur.Type == "multi_select" {
			held = append(held, core.MultiValues(raw)...)
		} else {
			held = append(held, raw)
		}
	}
	if newType == "select" || newType == "multi_select" {
		var opts []string
		if cur.Type == "status" {
			for _, so := range core.StatusOptions(*cur) {
				opts = append(opts, so.Name)
			}
		} else {
			opts = append(opts, cur.Options...)
		}
		for _, v := range held {
			if !slices.Contains(opts, v) {
				opts = append(opts, v)
			}
		}
		nextProp.Options = opts
		nextProp.OptionColors = cur.OptionColors
	}
	if newType == "status" {
		opts := append([]core.StatusOption(nil), core.StatusOptions(*cur)...)
		origLen := len(opts)
		ids := map[string]bool{}
		for _, so := range opts {
			ids[so.ID] = true
		}
		var cand []string
		if cur.Type == "select" || cur.Type == "multi_select" {
			cand = append(cand, cur.Options...)
		}
		cand = append(cand, held...)
		for _, v := range cand {
			if len(opts) >= core.MaxStatusOptions {
				break
			}
			v = strings.TrimSpace(v)
			if v == "" {
				continue
			}
			dup := false
			for _, so := range opts {
				if so.Name == v {
					dup = true
					break
				}
			}
			if dup {
				continue
			}
			id := fmt.Sprintf("status-%d", len(opts))
			for suf := 2; ids[id]; suf++ {
				id = fmt.Sprintf("status-%d-%d", len(opts), suf)
			}
			ids[id] = true
			opts = append(opts, core.StatusOption{ID: id, Name: v, Color: "default", Group: "todo"})
		}
		if len(opts) != origLen {
			nextProp.StatusOptions = sortStatusOptionsByGroup(opts)
		}
	}
	out := cfg
	out.Properties = make([]core.DatabaseProperty, len(cfg.Properties))
	for i, p := range cfg.Properties {
		if p.ID == propID {
			out.Properties[i] = nextProp
		} else {
			out.Properties[i] = p
		}
	}
	out.Views = make([]core.DatabaseView, len(cfg.Views))
	for i, v := range cfg.Views {
		mapped := mapViewFilters(v, func(c core.FilterCondition) *core.FilterCondition {
			if c.PropertyID != propID {
				return &c
			}
			ops := filterOpsByType[newType]
			if len(ops) == 0 {
				return nil
			}
			op := c.Op
			if op == "" || !slices.Contains(ops, op) {
				op = core.DefaultFilterOp(newType)
			}
			kept := core.FilterCondition{PropertyID: propID, Op: op}
			if core.FilterNeedsValue(op) {
				val := ""
				if c.Value != nil {
					val = *c.Value
				}
				kept.Value = &val
			}
			return &kept
		})
		if mapped.Filter != nil && newType != "select" && newType != "status" {
			mapped.Filter = nil
		}
		out.Views[i] = mapped
	}
	return out
}

func removeProperty(cfg core.DatabaseConfig, propID string) core.DatabaseConfig {
	out := cfg
	out.Properties = make([]core.DatabaseProperty, 0, len(cfg.Properties))
	for _, p := range cfg.Properties {
		if p.ID != propID {
			out.Properties = append(out.Properties, p)
		}
	}
	out.Views = make([]core.DatabaseView, len(cfg.Views))
	for i, v := range cfg.Views {
		next := mapViewFilters(v, func(c core.FilterCondition) *core.FilterCondition {
			if c.PropertyID == propID {
				return nil
			}
			return &c
		})
		if len(next.Sorts) > 0 {
			var kept []core.ViewSort
			for _, s := range next.Sorts {
				if s.PropertyID != propID {
					kept = append(kept, s)
				}
			}
			next.Sorts = kept
		}
		if next.GroupBy == propID {
			next.GroupBy = ""
		}
		if next.DateBy == propID {
			next.DateBy = ""
		}
		if next.CardPreview == propID {
			next.CardPreview = ""
		}
		if len(next.CardProperties) > 0 {
			var cp []string
			for _, id := range next.CardProperties {
				if id != propID {
					cp = append(cp, id)
				}
			}
			next.CardProperties = cp
		}
		if len(next.Hidden) > 0 {
			var hd []string
			for _, id := range next.Hidden {
				if id != propID {
					hd = append(hd, id)
				}
			}
			next.Hidden = hd
		}
		if len(next.Calcs) > 0 {
			nc := make(map[string]string, len(next.Calcs))
			for k, val := range next.Calcs {
				if k != propID {
					nc[k] = val
				}
			}
			if len(nc) > 0 {
				next.Calcs = nc
			} else {
				next.Calcs = nil
			}
		}
		if len(next.Widths) > 0 {
			nw := make(map[string]float64, len(next.Widths))
			for k, val := range next.Widths {
				if k != propID {
					nw[k] = val
				}
			}
			next.Widths = nw
		}
		out.Views[i] = next
	}
	return out
}

func relationPeer(prop core.DatabaseProperty, other *core.DatabaseConfig) *core.DatabaseProperty {
	if other == nil {
		return nil
	}
	if prop.RelationOrigin != "" {
		for i := range other.Properties {
			if other.Properties[i].ID == prop.RelationOrigin && other.Properties[i].Type == "relation" {
				p := other.Properties[i]
				return &p
			}
		}
		return nil
	}
	if prop.RelationTwoWay == nil || !*prop.RelationTwoWay {
		return nil
	}
	for i := range other.Properties {
		if other.Properties[i].Type == "relation" && other.Properties[i].RelationOrigin == prop.ID {
			p := other.Properties[i]
			return &p
		}
	}
	return nil
}

type peerRowWrite struct {
	rowID string
	value string
}

func relationPeerWrites(prop core.DatabaseProperty, other *core.DatabaseConfig, otherRows []*core.NotePage, rowID string, prev, next []string) (peerID string, writes []peerRowWrite, ok bool) {
	peer := relationPeer(prop, other)
	if peer == nil {
		return "", nil, false
	}
	linked := map[string]bool{}
	for _, id := range next {
		linked[id] = true
	}
	touched := map[string]bool{}
	var order []string
	for _, id := range append(append([]string(nil), prev...), next...) {
		if !touched[id] {
			touched[id] = true
			order = append(order, id)
		}
	}
	rowByID := make(map[string]*core.NotePage, len(otherRows))
	for _, r := range otherRows {
		rowByID[r.ID] = r
	}
	for _, id := range order {
		row := rowByID[id]
		if row == nil {
			continue
		}
		held := core.RelationIDs(row.Properties[peer.ID])
		has := slices.Contains(held, rowID)
		if linked[id] && !has {
			writes = append(writes, peerRowWrite{rowID: id, value: core.ToMultiValue(append(held, rowID))})
		} else if !linked[id] && has {
			var filtered []string
			for _, h := range held {
				if h != rowID {
					filtered = append(filtered, h)
				}
			}
			writes = append(writes, peerRowWrite{rowID: id, value: core.ToMultiValue(filtered)})
		}
	}
	return peer.ID, writes, true
}

func relationMirrorProperty(forward core.DatabaseProperty, sourceDBID, sourceTitle, propID string, taken []string) core.DatabaseProperty {
	base := strings.TrimSpace(forward.RelationBacklinkName)
	if base == "" {
		base = strings.TrimSpace(sourceTitle)
	}
	if base == "" {
		base = "Relation"
	}
	return core.DatabaseProperty{
		ID:               propID,
		Name:             core.AvailableName(taken, base),
		Type:             "relation",
		RelationDatabase: sourceDBID,
		RelationOrigin:   forward.ID,
	}
}
