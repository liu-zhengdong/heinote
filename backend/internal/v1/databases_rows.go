package v1

import (
	"encoding/json"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/collab"
	"github.com/liu-zhengdong/heinote/backend/internal/core"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

func (s *Service) rowDTOQ(q store.Querier, actor store.Actor, rowID string, cfg core.DatabaseConfig) (map[string]any, error) {
	dto, err := s.PageDTOQ(q, actor, rowID)
	if err != nil {
		return nil, err
	}
	now := time.Now().UTC()
	vals := make(map[string]string, len(cfg.Properties))
	for _, p := range cfg.Properties {
		if p.Type == "image" {
			continue
		}
		vals[p.ID] = core.PropertyValue(dto.Page, p, cfg.Properties, now)
	}
	return map[string]any{
		"id":            dto.ID,
		"title":         dto.Title,
		"text":          dto.Text,
		"revision":      dto.Revision,
		"scope":         dto.Scope,
		"page":          dto.Page,
		"trashed":       dto.Trashed,
		"collaboration": dto.Collaboration,
		"values":        vals,
	}, nil
}

func (s *Service) normalizeRowPropValueQ(q store.Querier, actor store.Actor, prop *core.DatabaseProperty, val string) (string, error) {
	switch prop.Type {
	case "relation":
		var ids, parsed []string
		if json.Unmarshal([]byte(val), &parsed) == nil {
			ids = parsed
		} else if trimmed := strings.TrimSpace(val); trimmed != "" {
			ids = []string{trimmed}
		}
		seen := map[string]bool{}
		var uniq []string
		for _, id := range ids {
			if id != "" && !seen[id] {
				seen[id] = true
				uniq = append(uniq, id)
			}
		}
		if len(uniq) == 0 {
			return "", badReq("关联值必须是页面 ID 的 JSON 数组。")
		}
		if prop.RelationLimit == "1" && len(uniq) > 1 {
			return "", badReq("该关联最多链接一个页面。")
		}
		target, err := s.loadDatabaseQ(q, actor, prop.RelationDatabase, false)
		if err != nil {
			return "", err
		}
		rowSet := make(map[string]bool, len(target.Rows))
		for _, r := range target.Rows {
			rowSet[r.ID] = true
		}
		for _, linked := range uniq {
			if !rowSet[linked] {
				return "", badReq("关联引用的页面不是目标数据库的条目。")
			}
		}
		return core.ToMultiValue(uniq), nil
	case "status", "select":
		if !slices.Contains(core.PropertyOptions(*prop), val) {
			return "", badReq("属性值不在选项中。")
		}
	case "multi_select":
		var names []string
		if json.Unmarshal([]byte(val), &names) != nil {
			for _, part := range strings.Split(val, ",") {
				if t := strings.TrimSpace(part); t != "" {
					names = append(names, t)
				}
			}
		}
		seen := map[string]bool{}
		var dedup []string
		for _, n := range names {
			if !seen[n] {
				seen[n] = true
				dedup = append(dedup, n)
			}
		}
		opts := core.PropertyOptions(*prop)
		if len(dedup) == 0 {
			return "", badReq("属性值不在选项中。")
		}
		for _, n := range dedup {
			if !slices.Contains(opts, n) {
				return "", badReq("属性值不在选项中。")
			}
		}
		return core.ToMultiValue(dedup), nil
	case "number":
		if !reNumericValue.MatchString(strings.TrimSpace(val)) {
			return "", badReq("数值必须是数字或留空。")
		}
	case "checkbox":
		if val != "true" && val != "false" {
			return "", badReq("勾选值必须是 true、false 或留空。")
		}
		if val == "false" {
			return "", nil
		}
	case "date":
		start, end, ok := core.DateRange(val)
		if !ok || !core.IsDay(start) || (end != "" && !core.IsDay(end)) {
			return "", badReq("日期必须是真实的 YYYY-MM-DD 或 YYYY-MM-DD/YYYY-MM-DD。")
		}
		if end != "" && end < start {
			return end + "/" + start, nil
		}
	}
	return val, nil
}

func (s *Service) buildRowPatchQ(q store.Querier, actor store.Actor, db *LoadedDatabase, raw map[string]any) (store.Row, map[string]*string, error) {
	patch := store.Row{}
	if tv, has := raw["title"]; has {
		ts, ok := tv.(string)
		if !ok || len([]rune(ts)) > 500 {
			return nil, nil, badReq("标题无效。")
		}
		patch["title_content"] = []any{map[string]any{"text": ts}}
	}
	var normalized map[string]*string
	if pv, has := raw["properties"]; has && pv != nil {
		pm, ok := pv.(map[string]any)
		if !ok {
			return nil, nil, badReq("properties 必须是对象。")
		}
		normalized = make(map[string]*string, len(pm))
		patchProps := make(map[string]any, len(pm))
		for key, rawVal := range pm {
			prop := findProp(db.Config, key)
			if prop == nil || prop.Type == "image" {
				return nil, nil, badReq("属性不存在，或图片应使用 propertyFiles。")
			}
			if core.IsMetaType(prop.Type) || prop.Type == "formula" {
				return nil, nil, badReq("该属性为只读列，不能直接赋值。")
			}
			if rawVal == nil {
				normalized[key] = nil
				patchProps[key] = nil
				continue
			}
			val, err := scalarToString(rawVal)
			if err != nil {
				return nil, nil, fieldBadReq("properties."+key, "属性值格式无效。")
			}
			if val != "" {
				if val, err = s.normalizeRowPropValueQ(q, actor, prop, val); err != nil {
					return nil, nil, err
				}
			}
			vCopy := val
			normalized[key] = &vCopy
			patchProps[key] = val
		}
		patch["properties"] = patchProps
	}
	if pfv, has := raw["propertyFiles"]; has && pfv != nil {
		pfm, ok := pfv.(map[string]any)
		if !ok {
			return nil, nil, badReq("propertyFiles 格式无效。")
		}
		outFiles := make(map[string]any, len(pfm))
		for key, listRaw := range pfm {
			p := findProp(db.Config, key)
			if p == nil || p.Type != "image" {
				return nil, nil, badReq("图片属性不存在。")
			}
			arr, ok := listRaw.([]any)
			if !ok || len(arr) > core.MaxRowImages {
				return nil, nil, badReq("图片数量超出限制。")
			}
			checked := make([]any, len(arr))
			for i, item := range arr {
				sf, err := s.CheckedStoredFileQ(q, actor, db.Scope, item, true)
				if err != nil {
					return nil, nil, err
				}
				b, _ := core.MarshalJSONNoEscape(sf)
				var m map[string]any
				_ = json.Unmarshal(b, &m)
				checked[i] = m
			}
			outFiles[key] = checked
		}
		patch["property_files"] = outFiles
	}
	return patch, normalized, nil
}

func (s *Service) relationPeerPageWritesQ(q store.Querier, actor store.Actor, db *LoadedDatabase, rowID string, prev map[string]string, normalized map[string]*string) ([]store.Write, error) {
	var writes []store.Write
	for key, valPtr := range normalized {
		prop := findProp(db.Config, key)
		if prop == nil || prop.Type != "relation" || prop.RelationDatabase == "" {
			continue
		}
		target, err := s.loadDatabaseQ(q, actor, prop.RelationDatabase, false)
		if err != nil {
			return nil, err
		}
		prevVal := ""
		if prev != nil {
			prevVal = prev[key]
		}
		nextVal := ""
		if valPtr != nil {
			nextVal = *valPtr
		}
		peerID, pWrites, ok := relationPeerWrites(*prop, &target.Config, target.Rows, rowID, core.RelationIDs(prevVal), core.RelationIDs(nextVal))
		if !ok {
			continue
		}
		for _, pw := range pWrites {
			found, err := s.LoadPageQ(q, actor, pw.rowID, false)
			if err != nil {
				return nil, err
			}
			w, err := s.pagePatchWriteQ(q, actor, found.Scope, pw.rowID, store.Row{"properties": map[string]any{peerID: pw.value}})
			if err != nil {
				return nil, err
			}
			writes = append(writes, w)
		}
	}
	return writes, nil
}

type mirrorDelta struct {
	target   *LoadedDatabase
	add      *core.DatabaseProperty
	removeID string
	renameID string
	renameTo string
}

func (s *Service) HandleCreateDatabaseRow(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.actor(r)
	if err != nil {
		return err
	}
	raw, err := decodeRawMap(r, 2<<20)
	if err != nil {
		return err
	}
	if err := checkAllowedKeys(raw, map[string]bool{
		"requestId": true, "baseRevision": true, "title": true,
		"text": true, "markdown": true, "properties": true, "propertyFiles": true,
	}); err != nil {
		return err
	}
	reqID, baseRev := strVal(raw["requestId"]), strVal(raw["baseRevision"])
	if reqID == "" {
		return fieldBadReq("requestId", "缺少 requestId。")
	}
	if baseRev == "" {
		return fieldBadReq("baseRevision", "缺少 baseRevision。")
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
			_, hasText := raw["text"]
			_, hasMD := raw["markdown"]
			if hasText && hasMD {
				return Reply{}, badReq("text 与 markdown 只能提供一个。")
			}
			patch, normalized, err := s.buildRowPatchQ(tx, actor, db, raw)
			if err != nil {
				return Reply{}, err
			}
			if pm, ok := patch["properties"].(map[string]any); ok {
				kept := map[string]any{}
				for k, v := range pm {
					if v != nil {
						kept[k] = v
					}
				}
				patch["properties"] = kept
			}
			patch["row_order"] = float64(time.Now().UnixMilli())
			var textPtr, mdPtr *string
			if hasText {
				ts := strVal(raw["text"])
				textPtr = &ts
			}
			if hasMD {
				ms := strVal(raw["markdown"])
				mdPtr = &ms
			}
			pid := db.Page.ID
			rowID, err := s.createDBPageTx(b, actor, db.Scope, "document", &pid, strVal(raw["title"]), textPtr, patch, mdPtr)
			if err != nil {
				return Reply{}, err
			}
			var peerWrites []store.Write
			if len(normalized) > 0 {
				peerWrites, err = s.relationPeerPageWritesQ(tx, actor, db, rowID, nil, normalized)
				if err != nil {
					return Reply{}, err
				}
				if len(peerWrites) > 0 {
					if _, err := s.applyWritesTx(b, actor, peerWrites); err != nil {
						return Reply{}, err
					}
				}
			}
			recordTokenEventQ(tx, actor.TokenID, "create", rowID, strVal(raw["title"]), nil)
			savedRow, _ := s.deps.Store.RecordQ(tx, db.Scope, "pages", rowID)
			dto, err := s.rowDTOQ(tx, actor, rowID, db.Config)
			if err != nil {
				return Reply{}, err
			}
			pids := []string{db.Page.ID, rowID}
			for _, pw := range peerWrites {
				pids = append(pids, pw.ID)
			}
			return Reply{
				Status: 201, Body: dto, Scope: db.Scope, PageIDs: pids,
				Mutations: []PageMutation{{Scope: db.Scope, PageID: rowID, Previous: nil, Next: savedRow}},
			}, nil
		},
		nil,
	)
}

func (s *Service) HandleUpdateDatabaseRow(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.actor(r)
	if err != nil {
		return err
	}
	raw, err := decodeRawMap(r, 1<<20)
	if err != nil {
		return err
	}
	if err := checkAllowedKeys(raw, map[string]bool{
		"requestId": true, "baseRevision": true, "databaseRevision": true,
		"title": true, "properties": true, "propertyFiles": true,
	}); err != nil {
		return err
	}
	reqID, baseRev, dbRev := strVal(raw["requestId"]), strVal(raw["baseRevision"]), strVal(raw["databaseRevision"])
	if reqID == "" {
		return fieldBadReq("requestId", "缺少 requestId。")
	}
	if baseRev == "" {
		return fieldBadReq("baseRevision", "缺少 baseRevision。")
	}
	if dbRev == "" {
		return fieldBadReq("databaseRevision", "缺少 databaseRevision。")
	}
	if raw["title"] == nil && raw["properties"] == nil && raw["propertyFiles"] == nil {
		return badReq("请提供条目修改。")
	}
	dbID, rowID := r.PathValue("id"), r.PathValue("rowId")
	type rowAuth struct {
		db  *LoadedDatabase
		row *LoadedPage
	}
	return s.RunMutation(w, r, actor, reqID, raw,
		func(b *collab.Batch) (any, error) {
			db, err := s.loadDatabaseQ(b.Tx, actor, dbID, true)
			if err != nil {
				return nil, err
			}
			row, err := s.ActivePageQ(b.Tx, actor, rowID, true)
			if err != nil {
				return nil, err
			}
			if row.Scope != db.Scope || row.Page.ParentID == nil || *row.Page.ParentID != db.Page.ID || row.Page.Kind != "document" {
				return nil, badReq("条目不属于此数据库。")
			}
			return &rowAuth{db: db, row: row}, nil
		},
		func(b *collab.Batch, target any) (Reply, error) {
			ra := target.(*rowAuth)
			tx := b.Tx
			if err := s.checkRevisionQ(tx, ra.db.Scope, ra.db.Page.ID, dbRev); err != nil {
				return Reply{}, err
			}
			if err := s.checkRevisionQ(tx, ra.db.Scope, rowID, baseRev); err != nil {
				return Reply{}, err
			}
			patch, normalized, err := s.buildRowPatchQ(tx, actor, ra.db, raw)
			if err != nil {
				return Reply{}, err
			}
			var peerWrites []store.Write
			if len(normalized) > 0 {
				peerWrites, err = s.relationPeerPageWritesQ(tx, actor, ra.db, rowID, ra.row.Page.Properties, normalized)
				if err != nil {
					return Reply{}, err
				}
			}
			wRow, err := s.pagePatchWriteQ(tx, actor, ra.db.Scope, rowID, patch)
			if err != nil {
				return Reply{}, err
			}
			if _, err := s.CheckpointTx(b, actor, rowID, "Agent 数据库修改前", false, false); err != nil {
				return Reply{}, err
			}
			prevRow, _ := s.deps.Store.RecordQ(tx, ra.db.Scope, "pages", rowID)
			allWrites := append([]store.Write{wRow}, peerWrites...)
			if _, err := s.applyWritesTx(b, actor, allWrites); err != nil {
				return Reply{}, err
			}
			nextRow, _ := s.deps.Store.RecordQ(tx, ra.db.Scope, "pages", rowID)
			dto, err := s.rowDTOQ(tx, actor, rowID, ra.db.Config)
			if err != nil {
				return Reply{}, err
			}
			recordTokenEventQ(tx, actor.TokenID, "edit", rowID, strVal(dto["title"]), nil)
			pids := []string{ra.db.Page.ID, rowID}
			for _, pw := range peerWrites {
				pids = append(pids, pw.ID)
			}
			return Reply{
				Status: 200, Body: dto, Scope: ra.db.Scope, PageIDs: pids,
				Mutations: []PageMutation{{Scope: ra.db.Scope, PageID: rowID, Previous: prevRow, Next: nextRow}},
			}, nil
		},
		nil,
	)
}

func (s *Service) HandleDeleteDatabaseRow(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.actor(r)
	if err != nil {
		return err
	}
	var input struct {
		RequestID        string `json:"requestId"`
		BaseRevision     string `json:"baseRevision"`
		DatabaseRevision string `json:"databaseRevision"`
	}
	if err := decodeBody(r, 64<<10, &input, true); err != nil {
		return err
	}
	if input.RequestID == "" {
		return fieldBadReq("requestId", "缺少 requestId。")
	}
	if input.BaseRevision == "" {
		return fieldBadReq("baseRevision", "缺少 baseRevision。")
	}
	if input.DatabaseRevision == "" {
		return fieldBadReq("databaseRevision", "缺少 databaseRevision。")
	}
	dbID, rowID := r.PathValue("id"), r.PathValue("rowId")
	type rowAuth struct {
		db  *LoadedDatabase
		row *LoadedPage
	}
	return s.RunMutation(w, r, actor, input.RequestID, input,
		func(b *collab.Batch) (any, error) {
			db, err := s.loadDatabaseQ(b.Tx, actor, dbID, true)
			if err != nil {
				return nil, err
			}
			row, err := s.ActivePageQ(b.Tx, actor, rowID, true)
			if err != nil {
				return nil, err
			}
			if row.Scope != db.Scope || row.Page.ParentID == nil || *row.Page.ParentID != db.Page.ID || row.Page.Kind != "document" {
				return nil, badReq("条目不属于此数据库。")
			}
			return &rowAuth{db: db, row: row}, nil
		},
		func(b *collab.Batch, target any) (Reply, error) {
			ra := target.(*rowAuth)
			tx := b.Tx
			if err := s.checkRevisionQ(tx, ra.db.Scope, ra.db.Page.ID, input.DatabaseRevision); err != nil {
				return Reply{}, err
			}
			if err := s.checkRevisionQ(tx, ra.db.Scope, rowID, input.BaseRevision); err != nil {
				return Reply{}, err
			}
			wRow, err := s.pagePatchWriteQ(tx, actor, ra.db.Scope, rowID, store.Row{"archived": true, "archived_at": httpx.NowISO()})
			if err != nil {
				return Reply{}, err
			}
			if _, err := s.applyWritesTx(b, actor, []store.Write{wRow}); err != nil {
				return Reply{}, err
			}
			recordTokenEventQ(tx, actor.TokenID, "delete", rowID, ra.row.Page.Title, nil)
			dto, err := s.rowDTOQ(tx, actor, rowID, ra.db.Config)
			if err != nil {
				return Reply{}, err
			}
			return Reply{Status: 200, Body: dto, Scope: ra.db.Scope, PageIDs: []string{ra.db.Page.ID, rowID}}, nil
		},
		nil,
	)
}
