package store

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/db"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
)

type planeTouch struct {
	putPages     map[string]bool
	deletedPages map[string]bool
	putBlocks    map[string]Row
	putVersions  map[string]Row
}

func (s *Store) assertPageLocationQ(q querier, scope, pageID string, actor *Actor) error {
	targetIsLib := s.KnowledgeBaseQ(q, scope) != nil
	rows, err := q.Query("SELECT r.scope, k.space_id FROM records r LEFT JOIN knowledge_bases k ON k.space_id=r.scope WHERE r.collection='pages' AND r.id=?", pageID)
	if err != nil {
		return err
	}
	type existingRow struct {
		scope   string
		kbSpace sql.NullString
	}
	var existing []existingRow
	for rows.Next() {
		var r existingRow
		if rows.Scan(&r.scope, &r.kbSpace) == nil {
			existing = append(existing, r)
		}
	}
	rows.Close()

	for _, e := range existing {
		if e.scope != scope && (targetIsLib || e.kbSpace.Valid) {
			return httpx.Fail(403, "页面不能迁入或迁出团队知识库。", "knowledge_base_boundary")
		}
	}
	if actor == nil || len(existing) == 0 {
		return nil
	}
	for _, e := range existing {
		if e.scope == scope {
			return nil
		}
	}
	var spaceScopes []string
	seenSpace := make(map[string]bool)
	for _, e := range existing {
		if e.scope != "user:"+actor.User.ID && !strings.HasPrefix(e.scope, "user:") && !seenSpace[e.scope] {
			seenSpace[e.scope] = true
			spaceScopes = append(spaceScopes, e.scope)
		}
	}
	memberSpaces, _ := MemberSpacesQ(q, actor.User.ID, spaceScopes)
	var visible []string
	for _, e := range existing {
		if e.scope == "user:"+actor.User.ID || memberSpaces[e.scope] {
			visible = append(visible, e.scope)
		}
	}
	if len(visible) == 0 {
		return nil
	}
	if !s.OwnsScopeQ(q, *actor, scope) {
		return httpx.Fail(403, "只有空间所有者可以跨空间移动页面。", "owner_required")
	}
	for _, vs := range visible {
		if !s.OwnsScopeQ(q, *actor, vs) {
			return httpx.Fail(403, "只有空间所有者可以跨空间移动页面。", "owner_required")
		}
	}
	return nil
}

func (s *Store) canManageSpaceVersionsQ(q querier, actor Actor, scope string) bool {
	if scope == "user:"+actor.User.ID {
		return true
	}
	if strings.HasPrefix(scope, "user:") {
		return false
	}
	role, err := s.RoleQ(q, actor, scope)
	return err == nil && (role == "owner" || role == "admin")
}

func (s *Store) assertCanModifyVersionRecordQ(q querier, actor Actor, scope string, current Row) error {
	pinned, _ := current["pinned"].(bool)
	if !pinned || s.canManageSpaceVersionsQ(q, actor, scope) {
		return nil
	}
	pageID, _ := current["page"].(string)
	verID, _ := current["version"].(string)
	rows, err := q.Query(
		"SELECT value FROM records WHERE scope=? AND collection='versions' AND json_extract(value,'$.page')=? AND json_extract(value,'$.version')=?",
		scope, pageID, verID,
	)
	if err != nil {
		return err
	}
	type partItem struct {
		part    int
		payload string
	}
	var parts []partItem
	for rows.Next() {
		var raw string
		if rows.Scan(&raw) == nil {
			var m Row
			if json.Unmarshal([]byte(raw), &m) == nil {
				p, _ := m["payload"].(string)
				parts = append(parts, partItem{part: intFromAny(m["part"]), payload: p})
			}
		}
	}
	rows.Close()
	sort.Slice(parts, func(i, j int) bool { return parts[i].part < parts[j].part })
	var sb strings.Builder
	for _, p := range parts {
		sb.WriteString(p.payload)
	}
	var full struct {
		AuthorID string `json:"author_id"`
	}
	if json.Unmarshal([]byte(sb.String()), &full) != nil || full.AuthorID != actor.User.ID {
		return httpx.Fail(403, "只能删除自己保存的版本，或由空间管理员删除。", "forbidden")
	}
	return nil
}

func (s *Store) eventPageOfQ(q querier, scope, recordID string, deleted bool, prior Row) (eventPage string, isRow bool) {
	page := prior
	if !deleted {
		page, _ = s.recordQ(q, scope, "pages", recordID)
	}
	if page != nil {
		if parentID, ok := page["parent_id"].(string); ok && parentID != "" {
			if parent, _ := s.recordQ(q, scope, "pages", parentID); parent != nil && parent["kind"] == "database" {
				return parentID, true
			}
		}
	}
	return recordID, false
}

func (s *Store) hasPendingPurgeQ(q querier, scope string) bool {
	var ok int
	_ = q.QueryRow("SELECT EXISTS(SELECT 1 FROM purge_queue WHERE scope=? LIMIT 1)", scope).Scan(&ok)
	return ok == 1
}

func (s *Store) validatePlaneQ(q querier, actor *Actor, scope string, pt *planeTouch) error {
	kb := s.KnowledgeBaseQ(q, scope)
	cache := make(map[string]Row)
	getPage := func(pageID string) Row {
		if r, ok := cache[pageID]; ok {
			return r
		}
		r, _ := s.recordQ(q, scope, "pages", pageID)
		cache[pageID] = r
		return r
	}
	if kb != nil {
		home := getPage(kb.HomePageID)
		if home == nil || home["parent_id"] != nil || home["share_space_id"] != scope {
			return httpx.Fail(403, "知识库首页不能删除、归档或移动。", "knowledge_base_home")
		}
		if arch, _ := home["archived"].(bool); arch {
			return httpx.Fail(403, "知识库首页不能删除、归档或移动。", "knowledge_base_home")
		}
		if shelved, _ := home["shelved"].(bool); shelved {
			return httpx.Fail(403, "知识库首页不能删除、归档或移动。", "knowledge_base_home")
		}
	}

	for pageID := range pt.putPages {
		page := getPage(pageID)
		if page == nil {
			continue
		}
		if kb != nil && pageID != kb.HomePageID {
			if _, has := page["share_space_id"]; has {
				return httpx.Fail(400, "知识库页面必须继承首页的空间。", "knowledge_base_boundary")
			}
		}
		seen := map[string]bool{pageID: true}
		cur := page
		reachedShareRoot := cur["share_space_id"] == scope
		for {
			parentID, ok := cur["parent_id"].(string)
			if !ok || parentID == "" {
				break
			}
			if seen[parentID] {
				return httpx.Fail(400, "页面不能形成循环。")
			}
			seen[parentID] = true
			parent := getPage(parentID)
			if parent == nil {
				if cur["share_space_id"] == scope {
					break
				}
				return httpx.Fail(400, "父页面必须位于同一空间。")
			}
			cur = parent
			if cur["share_space_id"] == scope {
				reachedShareRoot = true
			}
		}
		if kb != nil && !seen[kb.HomePageID] {
			return httpx.Fail(400, "知识库页面必须位于首页下。", "knowledge_base_boundary")
		}
		if !strings.HasPrefix(scope, "user:") && !reachedShareRoot {
			return httpx.Fail(400, "空间页面必须属于已分享的页面树。")
		}
		if actor != nil && scope == "user:"+actor.User.ID {
			if ssid, ok := page["share_space_id"].(string); ok && ssid != "" {
				if _, err := s.RoleQ(q, *actor, ssid); err != nil {
					return err
				}
			}
		}
	}

	if len(pt.deletedPages) > 0 {
		delList := make([]string, 0, len(pt.deletedPages))
		for id := range pt.deletedPages {
			delList = append(delList, id)
		}
		inClause, idArgs := db.InPlaceholders(delList)
		args := append([]any{scope}, idArgs...)
		rows, err := q.Query("SELECT value FROM records WHERE scope=? AND collection='pages' AND json_extract(value,'$.parent_id') IN ("+inClause+")", args...)
		if err == nil {
			for rows.Next() {
				var raw string
				if rows.Scan(&raw) == nil {
					var child Row
					_ = json.Unmarshal([]byte(raw), &child)
					if child["share_space_id"] != scope {
						rows.Close()
						return httpx.Fail(400, "父页面必须位于同一空间。")
					}
				}
			}
			rows.Close()
		}
		var stray int
		_ = q.QueryRow("SELECT EXISTS(SELECT 1 FROM records WHERE scope=? AND collection IN ('blocks','versions') AND json_extract(value,'$.page') IN ("+inClause+") LIMIT 1)", args...).Scan(&stray)
		if stray == 1 {
			return httpx.Fail(400, "记录必须属于当前空间的页面。")
		}
	}

	for rid, val := range pt.putBlocks {
		pageID, _ := val["page"].(string)
		if getPage(pageID) == nil {
			return httpx.Fail(400, "记录必须属于当前空间的页面。")
		}
		parsedPage, parsedBlock, ok := ParseBlockRecordID(rid)
		blockID, _ := val["id"].(string)
		if !ok || parsedPage != pageID || parsedBlock != blockID {
			return httpx.Fail(400, "段落 ID 与页面不一致。")
		}
	}
	for rid, val := range pt.putVersions {
		pageID, _ := val["page"].(string)
		if getPage(pageID) == nil {
			return httpx.Fail(400, "记录必须属于当前空间的页面。")
		}
		parsedPage, parsedVer, parsedPart, ok := ParseHistoryID(rid)
		verID, _ := val["version"].(string)
		partNum := intFromAny(val["part"])
		if !ok || parsedPage != pageID || parsedVer != verID || parsedPart != partNum {
			return httpx.Fail(400, "历史 ID 与页面不一致。")
		}
	}
	return nil
}

func intFromAny(v any) int {
	switch n := v.(type) {
	case float64:
		return int(n)
	case int:
		return n
	case int64:
		return int(n)
	case json.Number:
		i, _ := strconv.Atoi(n.String())
		return i
	}
	return -1
}

func (s *Store) recordPageEventQ(q querier, actor Actor, scope, pageID string, labels, targets []string) {
	author := actor.AsAuthor()
	dedup := func(in []string) []string {
		seen := make(map[string]bool)
		out := make([]string, 0, len(in))
		for _, x := range in {
			if x != "" && !seen[x] {
				seen[x] = true
				out = append(out, x)
			}
		}
		return out
	}
	labels = dedup(labels)
	targets = dedup(targets)

	var latestID, latestRaw string
	err := q.QueryRow(
		"SELECT id, value FROM records WHERE scope=? AND collection='page_events' AND json_extract(value,'$.page')=? ORDER BY json_extract(value,'$.created_at') DESC LIMIT 1",
		scope, pageID,
	).Scan(&latestID, &latestRaw)
	if err == nil {
		var prev Row
		if json.Unmarshal([]byte(latestRaw), &prev) == nil {
			prevAuthorID, _ := prev["author_id"].(string)
			prevAuthorName, _ := prev["author_name"].(string)
			prevCreated, _ := prev["created_at"].(string)
			if t, tErr := time.Parse(time.RFC3339Nano, prevCreated); tErr == nil && prevAuthorID == actor.User.ID && prevAuthorName == author && time.Since(t) < 5*time.Minute {
				prevLabel, _ := prev["label"].(string)
				mergedLabels := dedup(append(strings.Split(prevLabel, "、"), labels...))
				labelStr := "多处编辑"
				if len(mergedLabels) <= 3 {
					labelStr = strings.Join(mergedLabels, "、")
				}
				var prevTargets []string
				if rawT, ok := prev["targets"].([]any); ok {
					for _, x := range rawT {
						if xs, ok := x.(string); ok {
							prevTargets = append(prevTargets, xs)
						}
					}
				}
				mergedTargets := dedup(append(prevTargets, targets...))
				if len(mergedTargets) > 50 {
					mergedTargets = mergedTargets[:50]
				}
				prev["label"] = labelStr
				prev["targets"] = mergedTargets
				prev["merged"] = intFromAny(prev["merged"]) + 1
				_ = s.putQ(q, scope, "page_events", latestID, prev)
				return
			}
		}
	}

	evID := httpx.NewUUID()
	labelStr := "编辑了页面"
	if len(labels) > 0 {
		if len(labels) > 3 {
			labels = labels[:3]
		}
		labelStr = strings.Join(labels, "、")
	}
	if len(targets) > 50 {
		targets = targets[:50]
	}
	ev := Row{
		"page":        pageID,
		"event":       evID,
		"created_at":  httpx.NowISO(),
		"author_id":   actor.User.ID,
		"author_name": author,
		"label":       labelStr,
		"targets":     targets,
		"merged":      1,
	}
	if actor.Avatar != "" {
		ev["author_avatar_url"] = actor.Avatar
	}
	_ = s.putQ(q, scope, "page_events", EventID(pageID, evID), ev)
}

func (s *Store) pruneEventsQ(q querier, scope, pageID string) {
	rows, err := q.Query("SELECT id, json_extract(value,'$.created_at') FROM records WHERE scope=? AND collection='page_events' AND json_extract(value,'$.page')=?", scope, pageID)
	if err != nil {
		return
	}
	type item struct{ id, created string }
	var items []item
	for rows.Next() {
		var it item
		if rows.Scan(&it.id, &it.created) == nil {
			items = append(items, it)
		}
	}
	rows.Close()
	sort.Slice(items, func(i, j int) bool { return items[i].created > items[j].created })
	cutoff := time.Now().Add(-HistoryAge)
	for idx, it := range items {
		t, err := time.Parse(time.RFC3339Nano, it.created)
		if idx >= EventsLimit || (err == nil && t.Before(cutoff)) {
			_, _ = q.Exec("DELETE FROM records WHERE scope=? AND collection='page_events' AND id=?", scope, it.id)
		}
	}
}

func (s *Store) pruneHistoryPageQ(q querier, scope, pageID string) {
	rows, err := q.Query("SELECT id, value FROM records WHERE scope=? AND collection='versions' AND json_extract(value,'$.page')=?", scope, pageID)
	if err != nil {
		return
	}
	type verGroup struct {
		ids     []string
		created string
		bytes   int
		pinned  bool
	}
	groups := make(map[string]*verGroup)
	for rows.Next() {
		var rid, raw string
		if rows.Scan(&rid, &raw) != nil {
			continue
		}
		var m Row
		if json.Unmarshal([]byte(raw), &m) != nil {
			continue
		}
		ver, _ := m["version"].(string)
		g, ok := groups[ver]
		if !ok {
			created, _ := m["created_at"].(string)
			g = &verGroup{created: created}
			groups[ver] = g
		}
		g.ids = append(g.ids, rid)
		g.bytes += len(raw)
		if p, _ := m["pinned"].(bool); p {
			g.pinned = true
		}
	}
	rows.Close()

	var unpinned []*verGroup
	for _, g := range groups {
		if !g.pinned {
			unpinned = append(unpinned, g)
		}
	}
	sort.Slice(unpinned, func(i, j int) bool { return unpinned[i].created > unpinned[j].created })
	cutoff := time.Now().Add(-HistoryAge)
	totalBytes := 0
	for idx, g := range unpinned {
		totalBytes += g.bytes
		t, err := time.Parse(time.RFC3339Nano, g.created)
		if idx >= HistoryLimit || totalBytes > HistoryBudgetBytes || (err == nil && t.Before(cutoff)) {
			for _, rid := range g.ids {
				_, _ = q.Exec("DELETE FROM records WHERE scope=? AND collection='versions' AND id=?", scope, rid)
			}
		}
	}
}

func checkPinnedVersionLimitsQ(q querier, touched map[string]map[string]bool) error {
	for scope, pageSet := range touched {
		if len(pageSet) == 0 {
			continue
		}
		pageIDs := make([]string, 0, len(pageSet))
		for pageID := range pageSet {
			pageIDs = append(pageIDs, pageID)
		}
		if err := db.QueryInChunks(
			q,
			"SELECT json_extract(value,'$.page'), COUNT(DISTINCT json_extract(value,'$.version')) FROM records WHERE scope=? AND collection='versions' AND json_extract(value,'$.pinned')=1 AND json_extract(value,'$.page') IN (",
			") GROUP BY json_extract(value,'$.page')",
			[]any{scope},
			pageIDs,
			nil,
			func(rows *sql.Rows) error {
				var pid string
				var count int
				if rows.Scan(&pid, &count) == nil && count > PinnedVersionLimit {
					return httpx.Fail(409, fmt.Sprintf("每页最多手动保存 %d 个固定版本，请先删除旧的固定版本。", PinnedVersionLimit), "pinned_limit_reached")
				}
				return nil
			},
		); err != nil {
			return err
		}
	}
	return nil
}
