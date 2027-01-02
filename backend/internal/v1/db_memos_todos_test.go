package v1_test

import (
	"strings"
	"testing"
)

func TestDatabasesBidirectionalRelationFormulaAndRowEvents(t *testing.T) {
	t.Parallel()
	env := newTestEnv(t)

	// 1. Create "项目" database and "任务" database (with number, status, formula columns).
	code, projDB := env.doJSON("alice", "POST", "/api/v1/databases", map[string]any{
		"requestId": "db-proj-1",
		"title":     "项目库",
	})
	mustStatus(t, code, 201, projDB)
	projID := strField(projDB, "id")

	code, taskDB := env.doJSON("alice", "POST", "/api/v1/databases", map[string]any{
		"requestId": "db-task-1",
		"title":     "任务库",
		"database": map[string]any{
			"properties": []any{
				map[string]any{"id": "price", "name": "单价", "type": "number"},
				map[string]any{"id": "qty", "name": "数量", "type": "number"},
				map[string]any{"id": "total", "name": "总价", "type": "formula", "formula": `prop("price") * prop("qty")`},
				map[string]any{
					"id": "state", "name": "状态", "type": "status",
					"status_options": []any{
						map[string]any{"id": "s1", "name": "待办", "group": "todo", "color": "gray"},
						map[string]any{"id": "s2", "name": "完成", "group": "complete", "color": "green"},
					},
				},
			},
		},
	})
	mustStatus(t, code, 201, taskDB)
	taskID := strField(taskDB, "id")
	taskRev := strField(taskDB, "revision")

	// 2. Add two-way relation on taskDB pointing to projDB -> mirror property auto-added on projDB!
	code, taskWithRel := env.doJSON("alice", "POST", "/api/v1/databases/"+taskID+"/properties", map[string]any{
		"requestId":    "prop-rel-1",
		"baseRevision": taskRev,
		"property": map[string]any{
			"id":                     "project",
			"name":                   "所属项目",
			"type":                   "relation",
			"relation_database":      projID,
			"relation_two_way":       true,
			"relation_backlink_name": "关联任务",
		},
	})
	mustStatus(t, code, 201, taskWithRel)
	taskRev = strField(taskWithRel, "revision")

	code, projSummary := env.doJSON("alice", "GET", "/api/v1/databases/"+projID, nil)
	mustStatus(t, code, 200, projSummary)
	var mirrorPropID string
	for _, p := range sliceField(mapField(mapField(projSummary, "page"), "database"), "properties") {
		pm, _ := p.(map[string]any)
		if strField(pm, "type") == "relation" && strField(pm, "relation_origin") == "project" {
			mirrorPropID = strField(pm, "id")
			if strField(pm, "name") != "关联任务" {
				t.Fatalf("expected mirror name '关联任务', got %v", pm)
			}
		}
	}
	if mirrorPropID == "" {
		t.Fatalf("expected auto-created mirror relation property on project DB: %v", projSummary)
	}

	// 3. Create project row P1 and task rows T1, T2 linking to P1 -> verify mirror sync on P1!
	code, rowP1 := env.doJSON("alice", "POST", "/api/v1/databases/"+projID+"/rows", map[string]any{
		"requestId":    "row-p1",
		"baseRevision": strField(projSummary, "revision"),
		"title":        "小黑切 Go",
	})
	mustStatus(t, code, 201, rowP1)
	p1ID := strField(rowP1, "id")

	code, rowT1 := env.doJSON("alice", "POST", "/api/v1/databases/"+taskID+"/rows", map[string]any{
		"requestId":    "row-t1",
		"baseRevision": taskRev,
		"title":        "实现 v1 包",
		"properties": map[string]any{
			"price":   12,
			"qty":     3,
			"state":   "待办",
			"project": `["` + p1ID + `"]`,
		},
	})
	mustStatus(t, code, 201, rowT1)
	t1ID := strField(rowT1, "id")

	code, rowT2 := env.doJSON("alice", "POST", "/api/v1/databases/"+taskID+"/rows", map[string]any{
		"requestId":    "row-t2",
		"baseRevision": taskRev,
		"title":        "压测验证",
		"properties": map[string]any{
			"price": 50,
			"qty":   2,
			"state": "完成",
		},
	})
	mustStatus(t, code, 201, rowT2)

	// Verify P1 mirror property automatically includes T1!
	code, p1Page := env.doJSON("alice", "GET", "/api/v1/pages/"+p1ID, nil)
	mustStatus(t, code, 200, p1Page)
	p1Props := mapField(mapField(p1Page, "page"), "properties")
	if !strings.Contains(strField(p1Props, mirrorPropID), t1ID) {
		t.Fatalf("expected P1 mirror property %s to include %s, got %v", mirrorPropID, t1ID, p1Props)
	}

	// 4. Query with formula evaluation, sort & pagination.
	code, qRes := env.doJSON("alice", "POST", "/api/v1/databases/"+taskID+"/query", map[string]any{
		"sorts":  []any{map[string]any{"property_id": "total", "direction": "desc"}},
		"limit":  1,
		"offset": 0,
	})
	mustStatus(t, code, 200, qRes)
	if qRes["total"] != float64(2) || qRes["hasMore"] != true || qRes["nextOffset"] != float64(1) {
		t.Fatalf("unexpected query pagination: %v", qRes)
	}
	firstRow := sliceField(qRes, "rows")[0].(map[string]any)
	if strField(mapField(firstRow, "values"), "total") != "100" {
		t.Fatalf("expected highest total=100 first, got %v", firstRow)
	}

	// 5. Add & update a board view grouped by status.
	code, taskWithView := env.doJSON("alice", "POST", "/api/v1/databases/"+taskID+"/views", map[string]any{
		"requestId":    "view-board-1",
		"baseRevision": taskRev,
		"view":         map[string]any{"id": "board1", "name": "看板", "kind": "board", "group_by": "state"},
	})
	mustStatus(t, code, 201, taskWithView)
	taskRev = strField(taskWithView, "revision")

	code, taskUpdView := env.doJSON("alice", "PATCH", "/api/v1/databases/"+taskID+"/views/board1", map[string]any{
		"requestId":    "view-board-2",
		"baseRevision": taskRev,
		"view":         map[string]any{"name": "任务看板"},
	})
	mustStatus(t, code, 200, taskUpdView)
	taskRev = strField(taskUpdView, "revision")

	// 6. Rename status option "待办" -> "进行中" and verify row T1's value remapped!
	code, taskRenamed := env.doJSON("alice", "PATCH", "/api/v1/databases/"+taskID+"/properties/state", map[string]any{
		"requestId":    "prop-status-remap",
		"baseRevision": taskRev,
		"property": map[string]any{
			"status_options": []any{
				map[string]any{"id": "s1", "name": "进行中", "group": "todo", "color": "blue"},
				map[string]any{"id": "s2", "name": "完成", "group": "complete", "color": "green"},
			},
		},
	})
	mustStatus(t, code, 200, taskRenamed)
	taskRev = strField(taskRenamed, "revision")

	code, t1AfterRemap := env.doJSON("alice", "GET", "/api/v1/pages/"+t1ID, nil)
	mustStatus(t, code, 200, t1AfterRemap)
	if strField(mapField(mapField(t1AfterRemap, "page"), "properties"), "state") != "进行中" {
		t.Fatalf("expected T1 status remapped to '进行中', got %v", t1AfterRemap)
	}

	// 7. Update row T1 title + delete row T1, then verify row timeline events routed to parent DB!
	code, t1Upd := env.doJSON("alice", "PATCH", "/api/v1/databases/"+taskID+"/rows/"+t1ID, map[string]any{
		"requestId":        "row-t1-upd",
		"baseRevision":     strField(t1AfterRemap, "revision"),
		"databaseRevision": taskRev,
		"title":            "实现 v1 包（已完成）",
	})
	mustStatus(t, code, 200, t1Upd)

	code, t1Del := env.doJSON("alice", "DELETE", "/api/v1/databases/"+taskID+"/rows/"+t1ID, map[string]any{
		"requestId":        "row-t1-del",
		"baseRevision":     strField(t1Upd, "revision"),
		"databaseRevision": taskRev,
	})
	mustStatus(t, code, 200, t1Del)

	code, dbEvents := env.doJSONSlice("alice", "GET", "/api/v1/pages/"+taskID+"/events", nil)
	mustStatus(t, code, 200, dbEvents)
	var allLabels []string
	targetsSeen := map[string]bool{}
	for _, ev := range dbEvents {
		em, _ := ev.(map[string]any)
		allLabels = append(allLabels, strField(em, "label"))
		for _, tid := range sliceField(em, "targets") {
			if ts, ok := tid.(string); ok {
				targetsSeen[ts] = true
			}
		}
	}
	joinedLabels := strings.Join(allLabels, " | ")
	if !targetsSeen[t1ID] || !targetsSeen[strField(rowT2, "id")] {
		t.Fatalf("expected row IDs %s and %s routed to parent DB %s timeline targets, got %v", t1ID, strField(rowT2, "id"), taskID, targetsSeen)
	}
	if !strings.Contains(joinedLabels, "修改了行名") {
		t.Fatalf("expected row event labels on DB timeline, got %q", joinedLabels)
	}
	// Verify T2's own timeline does NOT contain row-level events (those routed to DB), only block-level events.
	code, t2Events := env.doJSONSlice("alice", "GET", "/api/v1/pages/"+strField(rowT2, "id")+"/events", nil)
	mustStatus(t, code, 200, t2Events)
	for _, ev := range t2Events {
		em, _ := ev.(map[string]any)
		if lbl := strField(em, "label"); strings.Contains(lbl, "行") {
			t.Fatalf("expected row-level events routed to DB, not row %s: %v", strField(rowT2, "id"), em)
		}
	}

	// 8. Also verify read-only token cannot mutate pages/memos/todos -> 403.
	code, roPage := env.doJSON("alice-readonly", "POST", "/api/v1/pages", map[string]any{"title": "禁写"})
	mustStatus(t, code, 403, roPage)
	code, roMemo := env.doJSON("alice-readonly", "POST", "/api/v1/memos", map[string]any{"text": "禁写"})
	mustStatus(t, code, 403, roMemo)
	code, roTodo := env.doJSON("alice-readonly", "POST", "/api/v1/todos", map[string]any{"title": "禁写"})
	mustStatus(t, code, 403, roTodo)

	// 9. Turn off two-way relation -> mirror property removed from projDB.
	code, taskOneWay := env.doJSON("alice", "PATCH", "/api/v1/databases/"+taskID+"/properties/project", map[string]any{
		"requestId":    "prop-rel-oneway",
		"baseRevision": taskRev,
		"property":     map[string]any{"relation_two_way": false},
	})
	mustStatus(t, code, 200, taskOneWay)
	code, projAfter := env.doJSON("alice", "GET", "/api/v1/databases/"+projID, nil)
	mustStatus(t, code, 200, projAfter)
	for _, p := range sliceField(mapField(mapField(projAfter, "page"), "database"), "properties") {
		pm, _ := p.(map[string]any)
		if strField(pm, "id") == mirrorPropID {
			t.Fatalf("expected mirror property %s removed after disabling two-way", mirrorPropID)
		}
	}
}

func TestMemosPersonalRestrictionTagsSearchAndPromote(t *testing.T) {
	t.Parallel()
	env := newTestEnv(t)

	// 1. Personal-space-only restriction rejects shared space with 400.
	code, badList := env.doJSON("alice", "GET", "/api/v1/memos?space="+env.sharedID, nil)
	mustStatus(t, code, 400, badList)
	code, badCreate := env.doJSON("alice", "POST", "/api/v1/memos", map[string]any{
		"space": env.sharedID, "text": "越界闪念",
	})
	mustStatus(t, code, 400, badCreate)
	code, badTags := env.doJSON("alice", "GET", "/api/v1/memos/tags?space="+env.sharedID, nil)
	mustStatus(t, code, 400, badTags)

	// 2. Create memo with nested tag + comment + untagged memo.
	code, m1 := env.doJSON("alice", "POST", "/api/v1/memos", map[string]any{
		"text":   "今天把后端切 Go 了 #work/go #daily 速度起飞",
		"pinned": true,
	})
	mustStatus(t, code, 201, m1)
	m1ID := strField(m1, "id")

	code, c1 := env.doJSON("alice", "POST", "/api/v1/memos", map[string]any{
		"parentId": m1ID,
		"text":     "实测内存降了 86%",
	})
	mustStatus(t, code, 201, c1)

	code, m2 := env.doJSON("alice", "POST", "/api/v1/memos", map[string]any{
		"text": "一条无标签闪念",
	})
	mustStatus(t, code, 201, m2)
	m2ID := strField(m2, "id")

	// 3. List with tag prefix, filter=commented, and FTS5 query q.
	code, byTag := env.doJSON("alice", "GET", "/api/v1/memos?tag=work", nil)
	mustStatus(t, code, 200, byTag)
	if len(sliceField(byTag, "memos")) != 1 {
		t.Fatalf("expected 1 memo matching tag=work, got %v", byTag)
	}
	code, byQ := env.doJSON("alice", "GET", "/api/v1/memos?q=速度起飞", nil)
	mustStatus(t, code, 200, byQ)
	if len(sliceField(byQ, "memos")) != 1 || strField(sliceField(byQ, "memos")[0].(map[string]any), "id") != m1ID {
		t.Fatalf("expected FTS5 search hit m1, got %v", byQ)
	}

	// 4. Tag pin, rename (#work/go -> #eng/golang), delete (#daily).
	code, pinRes := env.doJSON("alice", "PUT", "/api/v1/memos/tags/pinned", map[string]any{
		"tags": []string{"work/go"},
	})
	mustStatus(t, code, 200, pinRes)
	code, renRes := env.doJSON("alice", "POST", "/api/v1/memos/tags/rename", map[string]any{
		"from": "work/go", "to": "eng/golang",
	})
	mustStatus(t, code, 200, renRes)
	if renRes["updated"] != float64(1) {
		t.Fatalf("expected updated=1, got %v", renRes)
	}
	code, delTag := env.doJSON("alice", "POST", "/api/v1/memos/tags/delete", map[string]any{
		"tag": "daily",
	})
	mustStatus(t, code, 200, delTag)

	// 5. Promote m1 (including comment) into a document page.
	code, prom := env.doJSON("alice", "POST", "/api/v1/memos/"+m1ID+"/promote", map[string]any{
		"title": "Go 迁移备忘录",
	})
	mustStatus(t, code, 200, prom)
	promID := strField(mapField(prom, "page"), "id")
	code, promMD := env.doJSON("alice", "GET", "/api/v1/pages/"+promID+"/markdown", nil)
	mustStatus(t, code, 200, promMD)
	if !strings.Contains(strField(promMD, "markdown"), "实测内存降了 86%") {
		t.Fatalf("expected promoted page to contain memo comment, got %v", promMD)
	}

	// 6. Soft trash -> restore -> soft trash -> permanent delete on m2.
	code, tr := env.doJSON("alice", "DELETE", "/api/v1/memos/"+m2ID, nil)
	mustStatus(t, code, 200, tr)
	code, rst := env.doJSON("alice", "POST", "/api/v1/memos/"+m2ID+"/restore", nil)
	mustStatus(t, code, 200, rst)
	code, tr2 := env.doJSON("alice", "DELETE", "/api/v1/memos/"+m2ID, nil)
	mustStatus(t, code, 200, tr2)
	code, perm := env.doJSON("alice", "DELETE", "/api/v1/memos/"+m2ID+"?permanent=true", nil)
	mustStatus(t, code, 200, perm)
}

func TestTodosPersonalRestrictionFiltersAndLifecycle(t *testing.T) {
	t.Parallel()
	env := newTestEnv(t)

	// 1. Personal-space-only restriction rejects shared space with 400.
	code, badList := env.doJSON("alice", "GET", "/api/v1/todos?space="+env.sharedID, nil)
	mustStatus(t, code, 400, badList)
	code, badCreate := env.doJSON("alice", "POST", "/api/v1/todos", map[string]any{
		"space": env.sharedID, "title": "越界待办",
	})
	mustStatus(t, code, 400, badCreate)

	// Create a linked page first.
	code, lp := env.doJSON("alice", "POST", "/api/v1/pages", map[string]any{"title": "架构评审文档"})
	mustStatus(t, code, 201, lp)
	lpID := strField(lp, "id")

	// 2. Update color labels.
	code, colRes := env.doJSON("alice", "PUT", "/api/v1/todos/colors", map[string]any{
		"labels": map[string]any{"blue": "核心研发", "red": "紧急"},
	})
	mustStatus(t, code, 200, colRes)
	if strField(mapField(colRes, "colorLabels"), "blue") != "核心研发" {
		t.Fatalf("unexpected colorLabels: %v", colRes)
	}

	// 3. Create active todo + completed todo with explicit completedAt.
	code, t1 := env.doJSON("alice", "POST", "/api/v1/todos", map[string]any{
		"title":         "写完 v1 单元测试",
		"note":          "覆盖并发 OT 和双向关联",
		"color":         "blue",
		"pinned":        true,
		"linkedPageIds": []string{lpID},
	})
	mustStatus(t, code, 201, t1)
	t1ID := strField(t1, "id")

	code, t2 := env.doJSON("alice", "POST", "/api/v1/todos", map[string]any{
		"title":       "已完成的旧任务",
		"completed":   true,
		"completedAt": "2026-12-29T18:00:00.000Z", // 2026-12-30 02:00 in UTC+8 (tzOffset=-480)
	})
	mustStatus(t, code, 201, t2)
	t2ID := strField(t2, "id")

	// 4. Filter by pageId, color, q (FTS5), and date+tzOffset.
	code, byPage := env.doJSON("alice", "GET", "/api/v1/todos?pageId="+lpID, nil)
	mustStatus(t, code, 200, byPage)
	if len(sliceField(byPage, "todos")) != 1 || strField(sliceField(byPage, "todos")[0].(map[string]any), "id") != t1ID {
		t.Fatalf("expected t1 matched by pageId, got %v", byPage)
	}

	code, byColor := env.doJSON("alice", "GET", "/api/v1/todos?color=blue&status=active", nil)
	mustStatus(t, code, 200, byColor)
	if len(sliceField(byColor, "todos")) != 1 {
		t.Fatalf("expected 1 blue active todo, got %v", byColor)
	}

	code, byDate := env.doJSON("alice", "GET", "/api/v1/todos?date=2026-12-30&tzOffset=-480", nil)
	mustStatus(t, code, 200, byDate)
	if len(sliceField(byDate, "todos")) != 1 || strField(sliceField(byDate, "todos")[0].(map[string]any), "id") != t2ID {
		t.Fatalf("expected t2 matched on 2026-12-30 UTC+8, got %v", byDate)
	}

	code, byQ := env.doJSON("alice", "GET", "/api/v1/todos?q=双向关联", nil)
	mustStatus(t, code, 200, byQ)
	if len(sliceField(byQ, "todos")) != 1 {
		t.Fatalf("expected FTS5 match on todo note, got %v", byQ)
	}

	// 5. Update -> soft trash -> restore -> permanent delete.
	code, upd := env.doJSON("alice", "PATCH", "/api/v1/todos/"+t1ID, map[string]any{
		"completed": true,
		"color":     "red",
	})
	mustStatus(t, code, 200, upd)
	if strField(upd, "completedAt") == "" || strField(upd, "color") != "red" {
		t.Fatalf("unexpected updated todo: %v", upd)
	}

	code, tr := env.doJSON("alice", "DELETE", "/api/v1/todos/"+t1ID, nil)
	mustStatus(t, code, 200, tr)
	code, trashedList := env.doJSON("alice", "GET", "/api/v1/todos?status=trashed", nil)
	mustStatus(t, code, 200, trashedList)
	if len(sliceField(trashedList, "todos")) != 1 {
		t.Fatalf("expected 1 trashed todo, got %v", trashedList)
	}

	code, rst := env.doJSON("alice", "POST", "/api/v1/todos/"+t1ID+"/restore", nil)
	mustStatus(t, code, 200, rst)
	// Attempting permanent delete while active fails 400; trash first then permanent delete succeeds.
	code, permEarly := env.doJSON("alice", "DELETE", "/api/v1/todos/"+t1ID+"?permanent=true", nil)
	mustStatus(t, code, 400, permEarly)
	code, tr2 := env.doJSON("alice", "DELETE", "/api/v1/todos/"+t1ID, nil)
	mustStatus(t, code, 200, tr2)
	code, perm := env.doJSON("alice", "DELETE", "/api/v1/todos/"+t1ID+"?permanent=true", nil)
	mustStatus(t, code, 200, perm)
}
