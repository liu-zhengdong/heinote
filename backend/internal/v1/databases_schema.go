package v1

import (
	"encoding/json"
	"net/http"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/collab"
	"github.com/liu-zhengdong/heinote/backend/internal/core"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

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
	if err := checkAllowedKeys(raw, map[string]bool{"requestId": true, "baseRevision": true, "property": true}); err != nil {
		return err
	}
	reqID, baseRev := strVal(raw["requestId"]), strVal(raw["baseRevision"])
	if reqID == "" {
		return fieldBadReq("requestId", "缺少 requestId。")
	}
	if baseRev == "" {
		return fieldBadReq("baseRevision", "缺少 baseRevision。")
	}
	if raw["property"] == nil {
		return fieldBadReq("property", "缺少 property。")
	}
	var prop core.DatabaseProperty
	if err := decodeStrictValue(raw["property"], &prop); err != nil {
		return err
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

func mergePropertyPatch(base core.DatabaseProperty, propPatchMap map[string]any) (core.DatabaseProperty, error) {
	curMap := map[string]any{}
	cb, _ := core.MarshalJSONNoEscape(base)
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
		return core.DatabaseProperty{}, badReq("属性修改格式无效。")
	}
	if len(nextProp.StatusOptions) > 0 {
		nextProp.StatusOptions = sortStatusOptionsByGroup(nextProp.StatusOptions)
	}
	if _, hasDef := propPatchMap["default_status"]; !hasDef && propPatchMap["status_options"] != nil && nextProp.DefaultStatus != "" {
		stillExists := false
		for _, opt := range core.StatusOptions(nextProp) {
			if opt.ID == nextProp.DefaultStatus {
				stillExists = true
				break
			}
		}
		if !stillExists {
			nextProp.DefaultStatus = ""
		}
	}
	if nextProp.Type == "relation" && nextProp.RelationOrigin == "" && nextProp.RelationTwoWay != nil && !*nextProp.RelationTwoWay {
		nextProp.RelationBacklinkName = ""
	}
	return nextProp, checkProperty(nextProp)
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
	if err := checkAllowedKeys(raw, map[string]bool{"requestId": true, "baseRevision": true, "property": true}); err != nil {
		return err
	}
	reqID, baseRev := strVal(raw["requestId"]), strVal(raw["baseRevision"])
	propPatchMap, ok := raw["property"].(map[string]any)
	if reqID == "" {
		return fieldBadReq("requestId", "缺少 requestId。")
	}
	if baseRev == "" {
		return fieldBadReq("baseRevision", "缺少 baseRevision。")
	}
	if !ok || len(propPatchMap) == 0 {
		return badReq("请提供属性修改。")
	}
	if err := checkAllowedKeys(propPatchMap, map[string]bool{
		"name": true, "type": true, "icon": true, "options": true, "option_colors": true,
		"status_options": true, "default_status": true,
		"relation_database": true, "relation_limit": true, "relation_two_way": true,
		"relation_backlink_name": true, "relation_origin": true, "formula": true,
	}); err != nil {
		return err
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
			nextProp, err := mergePropertyPatch(*findProp(cfg, propID), propPatchMap)
			if err != nil {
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
	if err := checkAllowedKeys(raw, map[string]bool{"requestId": true, "baseRevision": true, "view": true}); err != nil {
		return err
	}
	reqID, baseRev := strVal(raw["requestId"]), strVal(raw["baseRevision"])
	if reqID == "" {
		return fieldBadReq("requestId", "缺少 requestId。")
	}
	if baseRev == "" {
		return fieldBadReq("baseRevision", "缺少 baseRevision。")
	}
	if raw["view"] == nil {
		return fieldBadReq("view", "缺少 view。")
	}
	var viewIn core.DatabaseView
	if err := decodeStrictValue(raw["view"], &viewIn); err != nil || !isSafeKey(viewIn.ID) {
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
	if err := checkAllowedKeys(raw, map[string]bool{"requestId": true, "baseRevision": true, "view": true}); err != nil {
		return err
	}
	reqID, baseRev := strVal(raw["requestId"]), strVal(raw["baseRevision"])
	viewPatch, ok := raw["view"].(map[string]any)
	if reqID == "" {
		return fieldBadReq("requestId", "缺少 requestId。")
	}
	if baseRev == "" {
		return fieldBadReq("baseRevision", "缺少 baseRevision。")
	}
	if !ok || len(viewPatch) == 0 {
		return badReq("请提供视图修改。")
	}
	if err := checkAllowedKeys(viewPatch, map[string]bool{
		"name": true, "kind": true, "filter": true, "filters": true, "sorts": true,
		"group_by": true, "date_by": true, "card_preview": true, "card_properties": true,
		"hidden": true, "calcs": true, "widths": true, "wrap": true,
	}); err != nil {
		return err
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
