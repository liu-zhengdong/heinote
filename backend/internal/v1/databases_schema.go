package v1

import (
	"encoding/json"
	"fmt"
	"net/http"
	"slices"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/collab"
	"github.com/liu-zhengdong/heinote/backend/internal/core"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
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

func mergeViewFields(base, over core.DatabaseView) core.DatabaseView {
	out := base
	if over.Name != "" {
		out.Name = over.Name
	}
	if over.Kind != "" {
		out.Kind = over.Kind
	}
	if over.Filter != nil {
		out.Filter = over.Filter
	}
	if len(over.Filters) > 0 {
		out.Filters = over.Filters
	}
	if len(over.Sorts) > 0 {
		out.Sorts = over.Sorts
	}
	if over.GroupBy != "" {
		out.GroupBy = over.GroupBy
	}
	if over.DateBy != "" {
		out.DateBy = over.DateBy
	}
	if over.CardPreview != "" {
		out.CardPreview = over.CardPreview
	}
	if len(over.CardProperties) > 0 {
		out.CardProperties = over.CardProperties
	}
	if len(over.Hidden) > 0 {
		out.Hidden = over.Hidden
	}
	if len(over.Calcs) > 0 {
		out.Calcs = over.Calcs
	}
	if len(over.Widths) > 0 {
		out.Widths = over.Widths
	}
	if len(over.Wrap) > 0 {
		out.Wrap = over.Wrap
	}
	return out
}

func (s *Service) handleAddDatabaseProperty(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.actor(r)
	if err != nil {
		return err
	}
	raw, err := decodeRawMap(r, 256<<10)
	if err != nil {
		return err
	}
	reqID, baseRev := strVal(raw["requestId"]), strVal(raw["baseRevision"])
	if reqID == "" || baseRev == "" || raw["property"] == nil {
		return badReq("缺少 requestId、baseRevision 或 property。")
	}
	var prop core.DatabaseProperty
	pb, _ := core.MarshalJSONNoEscape(raw["property"])
	if err := json.Unmarshal(pb, &prop); err != nil {
		return badReq("property 格式无效。")
	}
	if len(prop.StatusOptions) > 0 {
		prop.StatusOptions = sortStatusOptionsByGroup(prop.StatusOptions)
	}
	dbID := r.PathValue("id")
	return s.RunMutation(w, r, actor, reqID, raw,
		func(b *collab.Batch) (any, error) { return s.loadDatabaseQ(b.Tx, actor, dbID, true) },
		func(b *collab.Batch, target any) (Reply, error) {
			db := target.(*LoadedDatabase)
			tx := b.Tx
			if err := s.checkRevisionQ(tx, db.Scope, db.Page.ID, baseRev); err != nil {
				return Reply{}, err
			}
			if findProp(db.Config, prop.ID) != nil {
				return Reply{}, badReq("属性标识已存在。")
			}
			if len(db.Config.Properties) >= 100 {
				return Reply{}, badReq("数据库最多包含 100 个属性。")
			}
			if err := checkProperty(prop); err != nil {
				return Reply{}, err
			}
			cfg := db.Config
			cfg.Properties = append(append([]core.DatabaseProperty(nil), cfg.Properties...), prop)
			var writes []store.Write
			if prop.Type == "relation" {
				delta, err := s.computeMirrorDeltaQ(tx, actor, db.Page.ID, db.Page.Title, prop, false)
				if err != nil {
					return Reply{}, err
				}
				if delta != nil {
					if delta.target.Page.ID == db.Page.ID {
						cfg = applyMirrorDelta(cfg, delta)
					} else if delta.add != nil || delta.removeID != "" || delta.renameID != "" {
						wTarget, err := s.pagePatchWriteQ(tx, actor, delta.target.Scope, delta.target.Page.ID, store.Row{"database": configToRowMap(applyMirrorDelta(delta.target.Config, delta))})
						if err != nil {
							return Reply{}, err
						}
						writes = append(writes, wTarget)
					}
				}
			}
			if len(cfg.Properties) > 100 {
				return Reply{}, badReq("数据库最多包含 100 个属性。")
			}
			wMain, err := s.pagePatchWriteQ(tx, actor, db.Scope, db.Page.ID, store.Row{"database": configToRowMap(cfg)})
			if err != nil {
				return Reply{}, err
			}
			allWrites := append([]store.Write{wMain}, writes...)
			if _, err := s.CheckpointTx(b, actor, db.Page.ID, "Agent 数据库修改前", false, false); err != nil {
				return Reply{}, err
			}
			if _, err := s.applyWritesTx(b, actor, allWrites); err != nil {
				return Reply{}, err
			}
			recordTokenEventQ(tx, actor.TokenID, "database", db.Page.ID, db.Page.Title, nil)
			dto, err := s.PageDTOQ(tx, actor, db.Page.ID)
			if err != nil {
				return Reply{}, err
			}
			pids := make([]string, len(allWrites))
			for i, wr := range allWrites {
				pids[i] = wr.ID
			}
			return Reply{Status: 201, Body: dto, Scope: db.Scope, PageIDs: pids}, nil
		},
		nil,
	)
}

func (s *Service) syncRelationOnPropUpdateQ(tx store.Querier, actor store.Actor, db *LoadedDatabase, cfg core.DatabaseConfig, propID string, prev, next core.DatabaseProperty) (core.DatabaseConfig, []store.Write, error) {
	var peerWrites []store.Write
	if next.Type == "relation" && next.RelationOrigin == "" {
		delta, err := s.computeMirrorDeltaQ(tx, actor, db.Page.ID, db.Page.Title, next, true)
		if err != nil {
			return cfg, nil, err
		}
		if delta != nil {
			if delta.target.Page.ID == db.Page.ID {
				cfg = applyMirrorDelta(cfg, delta)
			} else if delta.add != nil || delta.removeID != "" || delta.renameID != "" {
				pw, err := s.pagePatchWriteQ(tx, actor, delta.target.Scope, delta.target.Page.ID, store.Row{"database": configToRowMap(applyMirrorDelta(delta.target.Config, delta))})
				if err != nil {
					return cfg, nil, err
				}
				peerWrites = append(peerWrites, pw)
			}
		}
	} else if prev.Type == "relation" && next.Type != "relation" && prev.RelationOrigin == "" {
		tDB, err := s.loadDatabaseQ(tx, actor, prev.RelationDatabase, true)
		if err != nil {
			return cfg, nil, err
		}
		for _, tp := range tDB.Config.Properties {
			if tp.Type == "relation" && tp.RelationOrigin == propID {
				pw, err := s.pagePatchWriteQ(tx, actor, tDB.Scope, tDB.Page.ID, store.Row{"database": configToRowMap(removeProperty(tDB.Config, tp.ID))})
				if err != nil {
					return cfg, nil, err
				}
				peerWrites = append(peerWrites, pw)
				break
			}
		}
	}
	return cfg, peerWrites, nil
}

func (s *Service) remapStatusOptionsOnUpdateQ(tx store.Querier, actor store.Actor, db *LoadedDatabase, cfg *core.DatabaseConfig, propID string, prev, next core.DatabaseProperty) ([]store.Write, error) {
	nextOpts := core.StatusOptions(next)
	beforeOpts := core.StatusOptions(prev)
	remap := func(val string) (string, bool) {
		for _, bOpt := range beforeOpts {
			if bOpt.Name == val || bOpt.Name == strings.TrimSpace(val) {
				for _, nOpt := range nextOpts {
					if nOpt.ID == bOpt.ID {
						return nOpt.Name, true
					}
				}
				return "", true
			}
		}
		return "", false
	}
	var rowWrites []store.Write
	for _, row := range db.Rows {
		if v, ok := row.Properties[propID]; ok {
			if nextVal, matched := remap(v); matched && nextVal != v {
				rw, err := s.pagePatchWriteQ(tx, actor, db.Scope, row.ID, store.Row{"properties": map[string]any{propID: nextVal}})
				if err != nil {
					return nil, err
				}
				rowWrites = append(rowWrites, rw)
			}
		}
	}
	for vi := range cfg.Views {
		cfg.Views[vi] = mapViewFilters(cfg.Views[vi], func(cond core.FilterCondition) *core.FilterCondition {
			if cond.PropertyID != propID {
				return &cond
			}
			curVal := ""
			if cond.Value != nil {
				curVal = *cond.Value
			}
			nextVal, matched := remap(curVal)
			if !matched {
				return &cond
			}
			if nextVal == "" {
				return nil
			}
			cp := cond
			cp.Value = &nextVal
			return &cp
		})
	}
	return rowWrites, nil
}

func (s *Service) handleUpdateDatabaseProperty(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.actor(r)
	if err != nil {
		return err
	}
	raw, err := decodeRawMap(r, 256<<10)
	if err != nil {
		return err
	}
	reqID, baseRev := strVal(raw["requestId"]), strVal(raw["baseRevision"])
	propPatchMap, ok := raw["property"].(map[string]any)
	if reqID == "" || baseRev == "" || !ok || len(propPatchMap) == 0 {
		return badReq("请提供属性修改。")
	}
	dbID, propID := r.PathValue("id"), r.PathValue("propertyId")
	if !isSafeKey(propID) || propID == core.TitleColumn {
		return badReq("属性标识无效。")
	}
	return s.RunMutation(w, r, actor, reqID, raw,
		func(b *collab.Batch) (any, error) { return s.loadDatabaseQ(b.Tx, actor, dbID, true) },
		func(b *collab.Batch, target any) (Reply, error) {
			db, tx := target.(*LoadedDatabase), b.Tx
			if err := s.checkRevisionQ(tx, db.Scope, db.Page.ID, baseRev); err != nil {
				return Reply{}, err
			}
			prev := findProp(db.Config, propID)
			if prev == nil {
				return Reply{}, httpx.Fail(404, "属性不存在。", "not_found")
			}
			prevCopy := *prev
			if prevCopy.Type == "relation" && prevCopy.RelationOrigin != "" && propPatchMap["type"] != nil {
				return Reply{}, badReq("镜像属性的类型不能更改。")
			}
			cfg := db.Config
			if newType := strVal(propPatchMap["type"]); newType != "" {
				cfg = changePropertyType(cfg, propID, newType, db.Rows)
			}
			curMap := map[string]any{}
			cb, _ := core.MarshalJSONNoEscape(*findProp(cfg, propID))
			_ = json.Unmarshal(cb, &curMap)
			for k, v := range propPatchMap {
				if k == "default_status" && v == nil {
					delete(curMap, k)
				} else {
					curMap[k] = v
				}
			}
			mb, _ := core.MarshalJSONNoEscape(curMap)
			var nextProp core.DatabaseProperty
			if err := json.Unmarshal(mb, &nextProp); err != nil {
				return Reply{}, badReq("属性修改格式无效。")
			}
			if len(nextProp.StatusOptions) > 0 {
				nextProp.StatusOptions = sortStatusOptionsByGroup(nextProp.StatusOptions)
			}
			if nextProp.Type == "relation" && nextProp.RelationOrigin == "" && nextProp.RelationTwoWay != nil && !*nextProp.RelationTwoWay {
				nextProp.RelationBacklinkName = ""
			}
			if err := checkProperty(nextProp); err != nil {
				return Reply{}, err
			}
			if prevCopy.Type == "relation" && nextProp.Type == "relation" && nextProp.RelationDatabase != prevCopy.RelationDatabase {
				return Reply{}, badReq("关联的目标数据库创建后不可更改。")
			}
			if nextProp.RelationOrigin != "" && nextProp.RelationOrigin != prevCopy.RelationOrigin {
				return Reply{}, badReq("镜像的配对关系创建后不可更改。")
			}
			cfg, peerWrites, err := s.syncRelationOnPropUpdateQ(tx, actor, db, cfg, propID, prevCopy, nextProp)
			if err != nil {
				return Reply{}, err
			}
			if len(cfg.Properties) > 100 {
				return Reply{}, badReq("数据库最多包含 100 个属性。")
			}
			if prevCopy.Type != "status" && nextProp.Type == "status" {
				allowed := map[string]bool{}
				for _, opt := range core.PropertyOptions(nextProp) {
					allowed[opt] = true
				}
				for _, row := range db.Rows {
					if v := strings.TrimSpace(row.Properties[propID]); v != "" && !allowed[v] {
						return Reply{}, badReq("状态类型变更无法保留全部现有值。请先整理选项。")
					}
				}
			}
			for i := range cfg.Properties {
				if cfg.Properties[i].ID == propID {
					cfg.Properties[i] = nextProp
				}
			}
			var rowWrites []store.Write
			if prevCopy.Type == "status" && nextProp.Type == "status" && propPatchMap["status_options"] != nil {
				if rowWrites, err = s.remapStatusOptionsOnUpdateQ(tx, actor, db, &cfg, propID, prevCopy, nextProp); err != nil {
					return Reply{}, err
				}
			}
			wMain, err := s.pagePatchWriteQ(tx, actor, db.Scope, db.Page.ID, store.Row{"database": configToRowMap(cfg)})
			if err != nil {
				return Reply{}, err
			}
			allWrites := append(append([]store.Write{wMain}, peerWrites...), rowWrites...)
			if _, err := s.CheckpointTx(b, actor, db.Page.ID, "Agent 数据库修改前", false, false); err != nil {
				return Reply{}, err
			}
			for _, rw := range rowWrites {
				if _, err := s.CheckpointTx(b, actor, rw.ID, "Agent 数据库修改前", false, false); err != nil {
					return Reply{}, err
				}
			}
			if _, err := s.applyWritesTx(b, actor, allWrites); err != nil {
				return Reply{}, err
			}
			recordTokenEventQ(tx, actor.TokenID, "database", db.Page.ID, db.Page.Title, nil)
			dto, err := s.PageDTOQ(tx, actor, db.Page.ID)
			if err != nil {
				return Reply{}, err
			}
			pids := make([]string, len(allWrites))
			for i, wr := range allWrites {
				pids[i] = wr.ID
			}
			return Reply{Status: 200, Body: dto, Scope: db.Scope, PageIDs: pids}, nil
		},
		nil,
	)
}

func (s *Service) handleAddDatabaseView(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.actor(r)
	if err != nil {
		return err
	}
	raw, err := decodeRawMap(r, 256<<10)
	if err != nil {
		return err
	}
	reqID, baseRev := strVal(raw["requestId"]), strVal(raw["baseRevision"])
	if reqID == "" || baseRev == "" || raw["view"] == nil {
		return badReq("缺少 requestId、baseRevision 或 view。")
	}
	var viewIn core.DatabaseView
	vb, _ := core.MarshalJSONNoEscape(raw["view"])
	if err := json.Unmarshal(vb, &viewIn); err != nil || !isSafeKey(viewIn.ID) {
		return badReq("view 格式无效。")
	}
	dbID := r.PathValue("id")
	return s.RunMutation(w, r, actor, reqID, raw,
		func(b *collab.Batch) (any, error) { return s.loadDatabaseQ(b.Tx, actor, dbID, true) },
		func(b *collab.Batch, target any) (Reply, error) {
			db := target.(*LoadedDatabase)
			tx := b.Tx
			if err := s.checkRevisionQ(tx, db.Scope, db.Page.ID, baseRev); err != nil {
				return Reply{}, err
			}
			for _, v := range db.Config.Views {
				if v.ID == viewIn.ID {
					return Reply{}, badReq("视图标识已存在。")
				}
			}
			if len(db.Config.Views) >= 100 {
				return Reply{}, badReq("数据库最多包含 100 个视图。")
			}
			nextCfg, made := createView(viewIn.ID, viewIn.Kind, db.Config)
			merged := mergeViewFields(made, viewIn)
			nextCfg.Views[len(nextCfg.Views)-1] = merged
			if err := checkView(merged, nextCfg); err != nil {
				return Reply{}, err
			}
			wMain, err := s.pagePatchWriteQ(tx, actor, db.Scope, db.Page.ID, store.Row{"database": configToRowMap(nextCfg)})
			if err != nil {
				return Reply{}, err
			}
			if _, err := s.CheckpointTx(b, actor, db.Page.ID, "Agent 数据库修改前", false, false); err != nil {
				return Reply{}, err
			}
			if _, err := s.applyWritesTx(b, actor, []store.Write{wMain}); err != nil {
				return Reply{}, err
			}
			recordTokenEventQ(tx, actor.TokenID, "database", db.Page.ID, db.Page.Title, nil)
			dto, err := s.PageDTOQ(tx, actor, db.Page.ID)
			if err != nil {
				return Reply{}, err
			}
			return Reply{Status: 201, Body: dto, Scope: db.Scope, PageIDs: []string{db.Page.ID}}, nil
		},
		nil,
	)
}

func (s *Service) handleUpdateDatabaseView(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.actor(r)
	if err != nil {
		return err
	}
	raw, err := decodeRawMap(r, 256<<10)
	if err != nil {
		return err
	}
	reqID, baseRev := strVal(raw["requestId"]), strVal(raw["baseRevision"])
	viewPatch, ok := raw["view"].(map[string]any)
	if reqID == "" || baseRev == "" || !ok || len(viewPatch) == 0 {
		return badReq("请提供视图修改。")
	}
	dbID, viewID := r.PathValue("id"), r.PathValue("viewId")
	return s.RunMutation(w, r, actor, reqID, raw,
		func(b *collab.Batch) (any, error) { return s.loadDatabaseQ(b.Tx, actor, dbID, true) },
		func(b *collab.Batch, target any) (Reply, error) {
			db := target.(*LoadedDatabase)
			tx := b.Tx
			if err := s.checkRevisionQ(tx, db.Scope, db.Page.ID, baseRev); err != nil {
				return Reply{}, err
			}
			var prev *core.DatabaseView
			for i := range db.Config.Views {
				if db.Config.Views[i].ID == viewID {
					v := db.Config.Views[i]
					prev = &v
					break
				}
			}
			if prev == nil {
				return Reply{}, httpx.Fail(404, "视图不存在。", "not_found")
			}
			cfg, curView := db.Config, *prev
			if nk := strVal(viewPatch["kind"]); nk != "" {
				cfg, curView = changeViewKind(curView, nk, cfg)
			}
			curMap := map[string]any{}
			cb, _ := core.MarshalJSONNoEscape(curView)
			_ = json.Unmarshal(cb, &curMap)
			for k, v := range viewPatch {
				if k == "filter" && v == nil {
					delete(curMap, "filter")
					delete(curMap, "filters")
				} else if k == "filter" {
					curMap["filter"] = v
					delete(curMap, "filters")
				} else if k == "filters" {
					curMap["filters"] = v
					delete(curMap, "filter")
				} else if k == "group_by" && strVal(v) == "" {
					delete(curMap, "group_by")
				} else {
					curMap[k] = v
				}
			}
			mb, _ := core.MarshalJSONNoEscape(curMap)
			var nextView core.DatabaseView
			if err := json.Unmarshal(mb, &nextView); err != nil {
				return Reply{}, badReq("视图修改格式无效。")
			}
			if err := checkView(nextView, cfg); err != nil {
				return Reply{}, err
			}
			for i := range cfg.Views {
				if cfg.Views[i].ID == viewID {
					cfg.Views[i] = nextView
				}
			}
			wMain, err := s.pagePatchWriteQ(tx, actor, db.Scope, db.Page.ID, store.Row{"database": configToRowMap(cfg)})
			if err != nil {
				return Reply{}, err
			}
			if _, err := s.CheckpointTx(b, actor, db.Page.ID, "Agent 数据库修改前", false, false); err != nil {
				return Reply{}, err
			}
			if _, err := s.applyWritesTx(b, actor, []store.Write{wMain}); err != nil {
				return Reply{}, err
			}
			recordTokenEventQ(tx, actor.TokenID, "database", db.Page.ID, db.Page.Title, nil)
			dto, err := s.PageDTOQ(tx, actor, db.Page.ID)
			if err != nil {
				return Reply{}, err
			}
			return Reply{Status: 200, Body: dto, Scope: db.Scope, PageIDs: []string{db.Page.ID}}, nil
		},
		nil,
	)
}
