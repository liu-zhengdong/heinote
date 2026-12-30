package v1

import (
	"fmt"
	"slices"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/core"
)

func checkDistinctStrings(vals []string, label string) error {
	seen := map[string]bool{}
	for _, v := range vals {
		if seen[v] {
			return badReq(label + "不能重复。")
		}
		seen[v] = true
	}
	return nil
}

func checkProperty(p core.DatabaseProperty) error {
	if !isSafeKey(p.ID) || p.ID == core.TitleColumn {
		return badReq("属性标识无效，或 name 保留给标题列。")
	}
	if _, ok := propertyTypeLabels[p.Type]; !ok {
		return badReq("无效的属性类型：" + p.Type)
	}
	if len(p.Options) > 100 || len(core.StatusOptions(p)) > 100 {
		return badReq("单个属性最多包含 100 个选项。")
	}
	if len(p.Options) > 0 {
		if err := checkDistinctStrings(p.Options, "选项名称"); err != nil {
			return err
		}
	}
	if len(p.StatusOptions) > 0 {
		ids := make([]string, len(p.StatusOptions))
		names := make([]string, len(p.StatusOptions))
		for i, o := range p.StatusOptions {
			if !isSafeKey(o.ID) || strings.TrimSpace(o.Name) == "" {
				return badReq("状态选项无效。")
			}
			ids[i] = o.ID
			names[i] = strings.ToLower(strings.TrimSpace(o.Name))
		}
		if err := checkDistinctStrings(ids, "状态标识"); err != nil {
			return err
		}
		if err := checkDistinctStrings(names, "状态名称"); err != nil {
			return err
		}
	}
	for name, col := range p.OptionColors {
		if !slices.Contains(p.Options, name) {
			return badReq("选项颜色引用了不存在的选项。")
		}
		if !optionColorSet[col] {
			return badReq("无效的选项颜色。")
		}
	}
	if p.DefaultStatus != "" {
		found := false
		for _, o := range core.StatusOptions(p) {
			if o.ID == p.DefaultStatus {
				found = true
				break
			}
		}
		if !found {
			return badReq("默认状态不存在。")
		}
	}
	if p.Type == "relation" {
		if p.RelationDatabase == "" {
			return badReq("关联属性必须指定目标数据库。")
		}
		if p.RelationOrigin != "" && (p.RelationTwoWay != nil || p.RelationLimit != "" || p.RelationBacklinkName != "") {
			return badReq("镜像属性不持有方向字段。")
		}
		if p.RelationOrigin == "" && p.RelationBacklinkName != "" && (p.RelationTwoWay == nil || !*p.RelationTwoWay) {
			return badReq("relation_backlink_name 属于双向关联。")
		}
	} else if p.RelationDatabase != "" || p.RelationOrigin != "" {
		return badReq("关联字段仅属于关联属性。")
	}
	if p.Formula != "" {
		if p.Type != "formula" {
			return badReq("formula 字段仅属于公式属性。")
		}
		if ok, errMsg := core.ValidateFormula(p.Formula); !ok {
			return badReq("公式语法错误：" + errMsg)
		}
	}
	return nil
}

func findProp(cfg core.DatabaseConfig, propID string) *core.DatabaseProperty {
	for i := range cfg.Properties {
		if cfg.Properties[i].ID == propID {
			return &cfg.Properties[i]
		}
	}
	return nil
}

func checkLegacyFilter(f *core.LegacyFilter, cfg core.DatabaseConfig) error {
	p := findProp(cfg, f.PropertyID)
	if p == nil || (p.Type != "select" && p.Type != "status") {
		return badReq("筛选只支持当前数据库的 Select 或 Status 属性。")
	}
	if f.Value != "" && !slices.Contains(core.PropertyOptions(*p), f.Value) {
		return badReq("筛选选项不存在。")
	}
	return nil
}

func checkCondition(c core.FilterCondition, cfg core.DatabaseConfig) error {
	p := findProp(cfg, c.PropertyID)
	if p == nil || !core.Filterable(*p) {
		return badReq("筛选只支持当前数据库的属性，图片属性除外。")
	}
	op := c.Op
	if op == "" {
		op = core.DefaultFilterOp(p.Type)
	}
	if !slices.Contains(filterOpsByType[p.Type], op) {
		return badReq(fmt.Sprintf("该运算符不适用于 %s 属性。", p.Type))
	}
	if core.FilterNeedsValue(op) && c.Value == nil {
		return badReq("该筛选条件缺少比较值。")
	}
	val := ""
	if c.Value != nil {
		val = *c.Value
	}
	if (p.Type == "select" || p.Type == "status" || p.Type == "multi_select") && core.FilterNeedsValue(op) {
		if !slices.Contains(core.PropertyOptions(*p), val) {
			return badReq("筛选选项不存在。")
		}
	}
	if p.Type == "checkbox" && val != "true" && val != "false" {
		return badReq("勾选筛选的值必须是 true 或 false。")
	}
	return nil
}

func checkFilters(filters []core.ViewFilter, cfg core.DatabaseConfig) error {
	groups := 0
	for _, item := range filters {
		if item.IsGroup() {
			groups++
			if groups > 1 {
				return badReq("筛选最多包含一个条件组。")
			}
			for _, c := range item.Conditions {
				if err := checkCondition(c, cfg); err != nil {
					return err
				}
			}
		} else if item.IsCondition() {
			if err := checkCondition(item.AsCondition(), cfg); err != nil {
				return err
			}
		} else {
			return badReq("筛选条件无效。")
		}
	}
	return nil
}

func checkSorts(sorts []core.ViewSort, cfg core.DatabaseConfig) error {
	ids := make([]string, len(sorts))
	for i, s := range sorts {
		ids[i] = s.PropertyID
		if s.PropertyID != core.TitleColumn {
			p := findProp(cfg, s.PropertyID)
			if p == nil || !core.Sortable(*p) {
				return badReq("排序列不存在，或是图片属性。")
			}
		}
	}
	return checkDistinctStrings(ids, "排序列")
}

func checkView(view core.DatabaseView, cfg core.DatabaseConfig) error {
	if !isSafeKey(view.ID) {
		return badReq("视图标识无效。")
	}
	if _, ok := viewKindLabels[view.Kind]; !ok {
		return badReq("无效的视图类型：" + view.Kind)
	}
	if view.Filter != nil {
		if err := checkLegacyFilter(view.Filter, cfg); err != nil {
			return err
		}
	}
	if len(view.Filters) > 0 {
		if err := checkFilters(view.Filters, cfg); err != nil {
			return err
		}
	}
	if len(view.Sorts) > 0 {
		if err := checkSorts(view.Sorts, cfg); err != nil {
			return err
		}
	}
	if view.GroupBy != "" {
		p := findProp(cfg, view.GroupBy)
		ok := false
		if p != nil {
			if view.Kind == "board" {
				ok = len(boardGroupableProperties([]core.DatabaseProperty{*p})) > 0
			} else if view.Kind == "table" || view.Kind == "list" {
				ok = len(core.GroupableProperties([]core.DatabaseProperty{*p})) > 0
			}
		}
		if !ok {
			if view.Kind == "board" {
				return badReq("分组列必须是有选项的 Select 或 Status。")
			}
			return badReq("分组列必须属于可分组类型（Status、Select、Multi-select、Person、Checkbox、Date）。")
		}
	}
	if view.DateBy != "" {
		p := findProp(cfg, view.DateBy)
		if p == nil || p.Type != "date" {
			return badReq("日历列必须是日期属性。")
		}
	}
	if view.CardPreview != "" && view.CardPreview != "cover" && view.CardPreview != "content" && view.CardPreview != "none" {
		p := findProp(cfg, view.CardPreview)
		if p == nil || p.Type != "image" {
			return badReq("卡片预览必须是图片属性、cover、content 或 none。")
		}
	}
	for _, k := range view.Hidden {
		if k == core.TitleColumn {
			return badReq("标题列不能隐藏。")
		}
		if findProp(cfg, k) == nil {
			return badReq("视图引用了不存在的属性。")
		}
	}
	for _, k := range view.CardProperties {
		if k != core.TitleColumn && findProp(cfg, k) == nil {
			return badReq("视图引用了不存在的属性。")
		}
	}
	for k := range view.Widths {
		if k != core.TitleColumn && findProp(cfg, k) == nil {
			return badReq("视图引用了不存在的属性。")
		}
	}
	for k := range view.Wrap {
		if k != core.TitleColumn && findProp(cfg, k) == nil {
			return badReq("视图引用了不存在的属性。")
		}
	}
	for k, fn := range view.Calcs {
		p := findProp(cfg, k)
		if k != core.TitleColumn && p == nil {
			return badReq("汇总行引用了不存在的属性。")
		}
		if !slices.Contains(calcKinds(k, p), fn) {
			return badReq("该列不支持此汇总函数。")
		}
	}
	return nil
}
