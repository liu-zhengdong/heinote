package core

import (
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
	"unicode/utf16"
)

func jsonUnmarshal(raw []byte, dst any) error {
	return json.Unmarshal(raw, dst)
}

/* ── Page-scoped Record IDs (src/platform/record-ids.ts) ──────────────────── */

func pageScopedID(pageID, rest string) string {
	return fmt.Sprintf("%d_%s_%s", utf16Len(pageID), pageID, rest)
}

func parsePageScopedID(id string) (pageID, rest string, ok bool) {
	idx := strings.IndexByte(id, '_')
	if idx <= 0 {
		return "", "", false
	}
	n, err := strconv.Atoi(id[:idx])
	if err != nil || n < 0 {
		return "", "", false
	}
	units := utf16.Encode([]rune(id))
	start := idx + 1 // prefix is ASCII digits + '_'
	if start+n >= len(units) || units[start+n] != '_' {
		return "", "", false
	}
	pageID = string(utf16.Decode(units[start : start+n]))
	rest = string(utf16.Decode(units[start+n+1:]))
	if rest == "" {
		return "", "", false
	}
	return pageID, rest, true
}

func BlockRecordID(pageID, blockID string) string { return pageScopedID(pageID, blockID) }

func ParseBlockRecordID(id string) (pageID, blockID string, ok bool) {
	return parsePageScopedID(id)
}

func HistoryID(pageID, versionID string, part int) string {
	if part == 0 {
		return pageScopedID(pageID, versionID)
	}
	return pageScopedID(pageID, fmt.Sprintf("%s.part.%d", versionID, part))
}

func ParseHistoryID(id string) (pageID, versionID string, part int, ok bool) {
	pid, rest, valid := parsePageScopedID(id)
	if !valid {
		return "", "", 0, false
	}
	if idx := strings.LastIndex(rest, ".part."); idx > 0 {
		pStr := rest[idx+6:]
		if pStr != "" {
			allDigits := true
			for i := 0; i < len(pStr); i++ {
				if pStr[i] < '0' || pStr[i] > '9' {
					allDigits = false
					break
				}
			}
			if allDigits {
				p, err := strconv.Atoi(pStr)
				if err == nil {
					return pid, rest[:idx], p, true
				}
			}
		}
	}
	return pid, rest, 0, true
}

func EventID(pageID, eventID string) string {
	return pageScopedID(pageID, "event."+eventID)
}

func ParseEventID(id string) (pageID, eventID string, ok bool) {
	pid, rest, valid := parsePageScopedID(id)
	if !valid || !strings.HasPrefix(rest, "event.") {
		return "", "", false
	}
	return pid, rest[6:], true
}

func PageOfRecordID(id string) string {
	pid, _, ok := parsePageScopedID(id)
	if !ok {
		return ""
	}
	return pid
}

/* ── Page & Version Normalization (block-tree.ts + workspace-state.ts) ────── */

func normalizePageKind(raw any) string {
	s, _ := raw.(string)
	switch s {
	case "database", "app", "canvas", "typst", "slides", "memo", "todo":
		return s
	default:
		return "document"
	}
}

// NormalizePageFields matches src/core/block-tree.ts normalizePageFields.
func NormalizePageFields(raw map[string]any, overridePageID string) *NotePage {
	if raw == nil {
		return nil
	}
	id := overridePageID
	if id == "" {
		var ok bool
		id, ok = raw["id"].(string)
		if !ok {
			return nil
		}
	}
	kind := normalizePageKind(raw["kind"])

	// Re-encode clean map into NotePage struct, then apply strict normalizations.
	clean := make(map[string]any, len(raw))
	for k, v := range raw {
		if k == "block_tree" || k == "title_content" || k == "source_file" ||
			k == "canvas" || k == "slides" || k == "pinned" || k == "tags" ||
			k == "completed_at" || k == "linked_page_ids" || k == "todo_order" || k == "color" {
			continue
		}
		clean[k] = v
	}
	clean["id"] = id
	clean["kind"] = kind
	if overridePageID != "" {
		if pid, ok := raw["parent_id"].(string); ok {
			clean["parent_id"] = pid
		} else {
			clean["parent_id"] = nil
		}
	}

	b, err := MarshalJSONNoEscape(clean)
	if err != nil {
		return nil
	}
	var page NotePage
	if err := json.Unmarshal(b, &page); err != nil {
		return nil
	}
	page.ID = id
	page.Kind = kind
	if overridePageID != "" {
		if pid, ok := raw["parent_id"].(string); ok {
			page.ParentID = strPtr(pid)
		} else {
			page.ParentID = nil
		}
	}
	if kind == "canvas" {
		page.Canvas = NormalizeCanvasConfig(raw["canvas"])
	}
	if kind == "slides" {
		page.Slides = NormalizeSlidesConfig(raw["slides"])
	}
	if p, ok := raw["pinned"].(bool); ok {
		page.Pinned = boolPtr(p)
	}
	if arr, ok := raw["tags"].([]any); ok {
		tags := make([]string, 0, len(arr))
		for _, item := range arr {
			if s, ok := item.(string); ok && s != "" {
				tags = append(tags, s)
			}
		}
		page.Tags = tags
	}
	if ca, ok := raw["completed_at"].(string); ok && ca != "" {
		page.CompletedAt = ca
	}
	if arr, ok := raw["linked_page_ids"].([]any); ok {
		seen := make(map[string]struct{})
		ids := make([]string, 0, len(arr))
		for _, item := range arr {
			if s, ok := item.(string); ok && s != "" {
				if _, dup := seen[s]; !dup {
					seen[s] = struct{}{}
					ids = append(ids, s)
				}
			}
		}
		page.LinkedPageIDs = ids
	}
	if to, ok := asFiniteFloat(raw["todo_order"]); ok {
		page.TodoOrder = floatPtr(to)
	}
	if c, ok := raw["color"].(string); ok {
		page.Color = NormalizeTodoColor(c)
	}
	if sf, ok := raw["source_file"].(map[string]any); ok {
		name, ok1 := sf["name"].(string)
		sfKind, _ := sf["kind"].(string)
		trimmed := strings.TrimSpace(name)
		if ok1 && trimmed != "" && (sfKind == "code" || sfKind == "text") {
			page.SourceFile = &SourceFileMeta{
				Name: utf16Slice(trimmed, 0, 500),
				Kind: sfKind,
			}
		}
	}
	if overridePageID == "" && raw["title_content"] != nil {
		page.TitleContent = NormalizeInlineContentAny(raw["title_content"])
	}
	return &page
}

// NormalizePage matches src/core/block-tree.ts normalizePage.
func NormalizePage(raw map[string]any, ensureParagraph bool) *NotePage {
	page := NormalizePageFields(raw, "")
	if page == nil {
		return nil
	}
	tree := NormalizeBlockTree(raw["block_tree"])
	if ensureParagraph && page.Kind != "canvas" && page.Kind != "slides" && len(tree.ByID) == 0 {
		blkID := "block_" + page.ID + "_root"
		if page.Kind == "typst" {
			tree.ByID[blkID] = CreateTypstSourceBlock(blkID, "", "main.typ", BlockOrderStep)
		} else {
			tree.ByID[blkID] = CreateBlock(blkID, "text", CreateBlockOptions{})
		}
	}
	page.BlockTree = &tree
	return page
}

// NormalizeVersion matches src/core/workspace-state.ts normalizeVersion.
func NormalizeVersion(raw map[string]any) *PageVersion {
	if raw == nil {
		return nil
	}
	id, ok := raw["id"].(string)
	if !ok || id == "" {
		return nil
	}
	snapRaw, ok := raw["snapshot"].(map[string]any)
	if !ok {
		return nil
	}
	snap := NormalizePage(snapRaw, true)
	if snap == nil {
		return nil
	}
	v := &PageVersion{
		ID:       id,
		Snapshot: *snap,
	}
	if s, ok := raw["page_id"].(string); ok {
		v.PageID = s
	}
	if s, ok := raw["author_id"].(string); ok {
		v.AuthorID = s
	}
	if s, ok := raw["author_name"].(string); ok {
		v.AuthorName = s
	}
	if s, ok := raw["author_avatar_url"].(string); ok {
		v.AuthorAvatarURL = strPtr(s)
	}
	if s, ok := raw["summary"].(string); ok {
		v.Summary = s
	}
	if s, ok := raw["created_at"].(string); ok {
		v.CreatedAt = s
	}
	if b, ok := raw["restored"].(bool); ok && b {
		v.Restored = true
	}
	if b, ok := raw["pinned"].(bool); ok && b {
		v.Pinned = true
	}
	return v
}

/* ── Preferences defaults (workspace-state.ts + graph-settings.ts) ────────── */

func DefaultGraphSettings() GraphSettings {
	return GraphSettings{
		Search:        "",
		Rows:          true,
		Orphans:       true,
		Depth:         1,
		Groups:        []GraphGroup{},
		Arrows:        false,
		TextFade:      0,
		NodeSize:      1,
		LinkThickness: 1,
		CenterForce:   0.5,
		RepelForce:    10,
		LinkForce:     1,
		LinkDistance:  250,
		Open: GraphOpenSections{
			Filters: true,
			Groups:  false,
			Display: false,
			Forces:  false,
		},
	}
}

func DefaultPreferences() WorkspacePreferences {
	return WorkspacePreferences{
		Theme:            "system",
		DefaultFullWidth: false,
		SidebarWidth:     216,
		SidebarCollapsed: false,
		DatabaseViews:    map[string]string{},
		Favorites:        []string{},
		SidebarView:      "files",
		SidebarSort:      "manual",
		Graph:            DefaultGraphSettings(),
		PinnedMemoTags:   []string{},
		TodoColorLabels:  map[string]string{},
	}
}

func normalizeTodoColorLabels(raw any) map[string]string {
	out := make(map[string]string)
	m, ok := raw.(map[string]any)
	if !ok {
		return out
	}
	for k, v := range m {
		if !IsColorName(k) {
			continue
		}
		s, ok := v.(string)
		if !ok {
			continue
		}
		trimmed := strings.TrimSpace(s)
		if trimmed == "" {
			continue
		}
		out[k] = utf16Slice(trimmed, 0, 24)
	}
	return out
}

// ReadPreferences merges a stored workspace_settings/preferences record with defaults.
func ReadPreferences(raw Row) WorkspacePreferences {
	prefs := DefaultPreferences()
	if raw == nil {
		return prefs
	}
	clean := make(Row, len(raw))
	for k, v := range raw {
		if k == "roots" || k == "pinned_memo_tags" || k == "todo_color_labels" {
			continue
		}
		clean[k] = v
	}
	if b, err := MarshalJSONNoEscape(clean); err == nil {
		_ = json.Unmarshal(b, &prefs)
	}
	if prefs.DatabaseViews == nil {
		prefs.DatabaseViews = map[string]string{}
	}
	if prefs.Favorites == nil {
		prefs.Favorites = []string{}
	}
	if prefs.Graph.Groups == nil {
		prefs.Graph.Groups = []GraphGroup{}
	}
	if arr, ok := raw["pinned_memo_tags"].([]any); ok {
		tags := make([]string, 0, len(arr))
		for _, item := range arr {
			if s, ok := item.(string); ok && s != "" {
				tags = append(tags, s)
			}
		}
		prefs.PinnedMemoTags = tags
	}
	prefs.TodoColorLabels = normalizeTodoColorLabels(raw["todo_color_labels"])
	return prefs
}

/* ── Record Conversion & MergePatch (src/platform/records.ts) ─────────────── */

// RecordRef identifies one record in a plane.
type RecordRef struct {
	Collection string `json:"collection"`
	ID         string `json:"id"`
}

// PageOfRef returns the owning page ID of ref (empty for workspace_settings).
func PageOfRef(ref RecordRef) string {
	switch ref.Collection {
	case "pages":
		return ref.ID
	case "blocks":
		pid, _, ok := ParseBlockRecordID(ref.ID)
		if ok {
			return pid
		}
	case "versions":
		pid, _, _, ok := ParseHistoryID(ref.ID)
		if ok {
			return pid
		}
	case "page_events":
		pid, _, ok := ParseEventID(ref.ID)
		if ok {
			return pid
		}
	}
	return ""
}

// PlaneRecords holds raw records per collection for one scope/plane.
type PlaneRecords struct {
	Pages             map[string]Row
	Blocks            map[string]Row
	Versions          map[string]Row
	PageEvents        map[string]Row
	WorkspaceSettings map[string]Row
}

// EmptyPlane returns an initialized empty PlaneRecords.
func EmptyPlane() PlaneRecords {
	return PlaneRecords{
		Pages:             map[string]Row{},
		Blocks:            map[string]Row{},
		Versions:          map[string]Row{},
		PageEvents:        map[string]Row{},
		WorkspaceSettings: map[string]Row{},
	}
}

// RecordWrite mirrors src/platform/records.ts RecordWrite.
type RecordWrite struct {
	Action     string `json:"action"` // "put" | "patch" | "delete"
	Collection string `json:"collection"`
	ID         string `json:"id"`
	Value      Row    `json:"value,omitempty"`
	Patch      Row    `json:"patch,omitempty"`
}

// StoredTableRecord converts SimpleTable cells to stored rich-text runs.
func StoredTableRecord(table SimpleTable) Row {
	b, _ := MarshalJSONNoEscape(table)
	var out Row
	_ = json.Unmarshal(b, &out)
	rowsOut := make(map[string]any, len(table.Rows))
	for rid, r := range table.Rows {
		cellsOut := make(map[string]any, len(r.Cells))
		for cid, ic := range r.Cells {
			cellsOut[cid] = StoredRuns(ic)
		}
		rowsOut[rid] = map[string]any{
			"order": r.Order,
			"cells": cellsOut,
		}
	}
	out["rows"] = rowsOut
	return out
}

func tableOfRecord(value any) any {
	m, ok := value.(map[string]any)
	if !ok {
		return value
	}
	rowsRaw, ok := m["rows"].(map[string]any)
	if !ok {
		return value
	}
	out := make(map[string]any, len(m))
	for k, v := range m {
		out[k] = v
	}
	rowsOut := make(map[string]any, len(rowsRaw))
	for rid, rawRow := range rowsRaw {
		rm, ok := rawRow.(map[string]any)
		if !ok {
			rowsOut[rid] = rawRow
			continue
		}
		cm, ok := rm["cells"].(map[string]any)
		if !ok {
			rowsOut[rid] = rawRow
			continue
		}
		rowCopy := make(map[string]any, len(rm))
		for k, v := range rm {
			rowCopy[k] = v
		}
		cellsOut := make(map[string]any, len(cm))
		for cid, cell := range cm {
			cellsOut[cid] = ContentOfRuns(cell)
		}
		rowCopy["cells"] = cellsOut
		rowsOut[rid] = rowCopy
	}
	out["rows"] = rowsOut
	return out
}

// StoredBlockRecord matches src/platform/records.ts storedBlock (without `page` field).
func StoredBlockRecord(block Block) Row {
	b, _ := MarshalJSONNoEscape(block)
	var out Row
	_ = json.Unmarshal(b, &out)
	if block.Kind == "page" {
		out["kind"] = "text"
		out["content"] = StoredRuns(InlineFromText(block.Name, nil))
		delete(out, "name")
	} else {
		out["content"] = StoredRuns(block.Content)
	}
	if block.ParentID == nil {
		delete(out, "parent_id")
	}
	if block.Table != nil {
		out["table"] = StoredTableRecord(*block.Table)
	}
	// Strip nil values.
	for k, v := range out {
		if v == nil {
			delete(out, k)
		}
	}
	// Re-roundtrip so nested structs become canonical map[string]any / []any.
	raw, _ := MarshalJSONNoEscape(out)
	var canonical Row
	_ = json.Unmarshal(raw, &canonical)
	return canonical
}

// BlockOfRecord matches src/platform/records.ts blockOfRecord.
func BlockOfRecord(blockID string, value Row) *Block {
	if value == nil {
		return nil
	}
	cand := make(map[string]any, len(value)+2)
	for k, v := range value {
		cand[k] = v
	}
	cand["id"] = blockID
	cand["content"] = ContentOfRuns(value["content"])
	if tbl, ok := value["table"]; ok {
		cand["table"] = tableOfRecord(tbl)
	}
	return NormalizeStoredBlock(cand)
}

// PageRecordOf matches src/platform/records.ts pageRecord.
func PageRecordOf(page NotePage) Row {
	b, _ := MarshalJSONNoEscape(page)
	var out Row
	_ = json.Unmarshal(b, &out)
	delete(out, "block_tree")
	delete(out, "title")
	if page.ParentID == nil {
		delete(out, "parent_id")
	}
	out["title_content"] = StoredRuns(PageTitleContent(page.Title, page.TitleContent))
	for k, v := range out {
		if v == nil {
			delete(out, k)
		}
	}
	raw, _ := MarshalJSONNoEscape(out)
	var canonical Row
	_ = json.Unmarshal(raw, &canonical)
	return canonical
}

// PageFieldsOfRecord matches src/platform/records.ts pageFieldsOfRecord.
func PageFieldsOfRecord(pageID string, value Row) *NotePage {
	if value == nil {
		return nil
	}
	out := NormalizePageFields(value, pageID)
	if out == nil {
		return nil
	}
	runs := TitleRuns(ContentOfRuns(value["title_content"]))
	out.Title = InlinePlainText(runs)
	if TitleHasLinks(runs) {
		out.TitleContent = runs
	} else {
		out.TitleContent = nil
	}
	return out
}

func patchableValue(v any) bool {
	if v == nil {
		return true
	}
	switch x := v.(type) {
	case map[string]any:
		for _, item := range x {
			if item == nil || !patchableValue(item) {
				return false
			}
		}
		return true
	default:
		return true
	}
}

func canonicalJSONString(v any) string {
	b, _ := MarshalJSONNoEscape(v)
	return string(b)
}

// MergePatch matches src/platform/records.ts mergePatch.
// Returns (nil, false) when a JSON Merge Patch cannot express the change (null inside object).
func MergePatch(before, after Row) (Row, bool) {
	patch := make(Row)
	for k := range before {
		if _, exists := after[k]; !exists {
			patch[k] = nil
		}
	}
	for k, val := range after {
		old, hasOld := before[k]
		if hasOld && canonicalJSONString(old) == canonicalJSONString(val) {
			continue
		}
		oldMap, oldIsMap := old.(map[string]any)
		valMap, valIsMap := val.(map[string]any)
		if hasOld && oldIsMap && valIsMap {
			inner, ok := MergePatch(oldMap, valMap)
			if !ok {
				return nil, false
			}
			patch[k] = inner
		} else {
			if !patchableValue(val) {
				return nil, false
			}
			patch[k] = val
		}
	}
	return patch, true
}

// WriteFor matches src/platform/records.ts writeFor.
func WriteFor(ref RecordRef, before, after Row) *RecordWrite {
	if after == nil {
		if before != nil {
			return &RecordWrite{Action: "delete", Collection: ref.Collection, ID: ref.ID}
		}
		return nil
	}
	if before == nil {
		return &RecordWrite{Action: "put", Collection: ref.Collection, ID: ref.ID, Value: after}
	}
	base := before
	if ref.Collection == "blocks" {
		_, hasAt := before["edited_at"]
		_, hasBy := before["edited_by"]
		if hasAt || hasBy {
			base = make(Row, len(before))
			for k, v := range before {
				if k == "edited_at" || k == "edited_by" {
					continue
				}
				base[k] = v
			}
		}
	}
	patch, ok := MergePatch(base, after)
	if !ok {
		return &RecordWrite{Action: "put", Collection: ref.Collection, ID: ref.ID, Value: after}
	}
	if len(patch) == 0 {
		return nil
	}
	return &RecordWrite{Action: "patch", Collection: ref.Collection, ID: ref.ID, Patch: patch}
}
