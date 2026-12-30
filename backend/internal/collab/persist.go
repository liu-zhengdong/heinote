package collab

import (
	"bytes"
	"encoding/json"
	"reflect"

	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/ot"
)

// The decoder returns []any and float64, while OT also produces []Record
// and int. Do not stamp a block when only its Go representation changed.
func equal(a, b any) bool {
	if reflect.DeepEqual(a, b) {
		return true
	}
	x, err := json.Marshal(a)
	if err != nil {
		return false
	}
	y, err := json.Marshal(b)
	return err == nil && bytes.Equal(x, y)
}

func (b *Batch) put(scope, collection, id string, row ot.Record) error {
	if err := b.store.callbacks.Validate(collection, row); err != nil {
		return err
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(row); err != nil {
		return err
	}
	_, err := b.Tx.Exec(`INSERT INTO records(scope,collection,id,value) VALUES(?,?,?,?)
 ON CONFLICT(scope,collection,id) DO UPDATE SET value=excluded.value`, scope, collection, id, string(bytes.TrimSuffix(buf.Bytes(), []byte("\n"))))
	return err
}

func checkPage(p access, id string, prev, next ot.Record) error {
	if next["id"] != id {
		return httpx.Fail(400, "页面 ID 不一致。", "bad_request")
	}
	for _, key := range []string{"purging", "archived", "shelved"} {
		if v, exists := next[key]; exists && !equal(prev[key], v) {
			if _, ok := v.(bool); !ok {
				return httpx.Fail(400, "页面状态必须是布尔值。", "bad_request")
			}
		}
	}
	if isPurging(prev) != isPurging(next) {
		return httpx.Fail(403, "不能直接修改删除状态。", "forbidden")
	}
	if !equal(prev["share_space_id"], next["share_space_id"]) {
		return httpx.Fail(403, "分享位置变更须通过页面迁移接口执行。", "owner_required")
	}
	if !p.knowledgeBase && prev["share_space_id"] == p.scope && p.role != "owner" {
		if (prev["archived"] == true) != (next["archived"] == true) || (prev["shelved"] == true) != (next["shelved"] == true) || !equal(prev["parent_id"], next["parent_id"]) {
			return httpx.Fail(403, "只有所有者可以移入、归档或恢复共享根页面。", "owner_required")
		}
	}
	return nil
}

func blockLabel(prev, next ot.Record) string {
	switch {
	case prev == nil:
		return "新增了段落"
	case !equal(prev["table"], next["table"]):
		return "编辑了表格"
	case !equal(prev["ink"], next["ink"]):
		return "编辑了手写墨迹"
	case !equal(prev["frame"], next["frame"]) && equal(prev["content"], next["content"]):
		return "调整了画布布局"
	default:
		return "编辑了正文"
	}
}

func (b *Batch) persist(p access, id, author, now string, before, after ot.Records) (PageOpTouch, error) {
	touch := PageOpTouch{Scope: p.scope, PageID: id}
	if err := checkPage(p, id, before.Page, after.Page); err != nil {
		return touch, err
	}
	previous := make(map[string]ot.Record, len(before.Blocks))
	remaining := make(map[string]bool, len(after.Blocks))
	for _, r := range before.Blocks {
		previous[r.ID] = r.Value
	}
	for _, r := range after.Blocks {
		remaining[r.ID] = true
	}

	for _, r := range before.Blocks {
		if remaining[r.ID] {
			continue
		}
		if _, err := b.Tx.Exec("DELETE FROM records WHERE scope=? AND collection='blocks' AND id=?", p.scope, r.ID); err != nil {
			return touch, err
		}
		_, bid, _ := ot.ParseBlockRecordID(r.ID)
		touch.Targets = append(touch.Targets, bid)
		touch.Labels = unique(touch.Labels, "删除了段落")
	}

	changed := false
	for _, r := range after.Blocks {
		prev := previous[r.ID]
		if equal(prev, r.Value) {
			continue
		}
		_, bid, ok := ot.ParseBlockRecordID(r.ID)
		if !ok || r.Value["page"] != id || r.Value["id"] != bid {
			return touch, httpx.Fail(400, "段落 ID 或页面不一致。", "bad_request")
		}
		changed = true
		r.Value["edited_at"], r.Value["edited_by"] = now, author
		if err := b.put(p.scope, "blocks", r.ID, r.Value); err != nil {
			return touch, err
		}
		touch.Targets = append(touch.Targets, bid)
		touch.Labels = unique(touch.Labels, blockLabel(prev, r.Value))
	}
	pageChanged := !equal(before.Page, after.Page)
	if pageChanged || changed {
		after.Page["updated_at"], after.Page["updated_by"] = now, author
		if err := b.put(p.scope, "pages", id, after.Page); err != nil {
			return touch, err
		}
	}
	if pageChanged {
		label := "修改了页面属性"
		if !equal(before.Page["title_content"], after.Page["title_content"]) {
			label = "修改了标题"
		}
		touch.Targets = unique(touch.Targets, id)
		touch.Labels = unique(touch.Labels, label)
	}
	return touch, nil
}
