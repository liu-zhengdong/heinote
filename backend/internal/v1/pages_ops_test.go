package v1_test

import (
	"archive/zip"
	"bytes"
	"fmt"
	"slices"
	"strings"
	"testing"
)

func TestSpacesChildPageDualNotificationMarkdownAndPatch(t *testing.T) {
	t.Parallel()
	env := newTestEnv(t)

	// 1. GET /api/v1/spaces lists personal + shared + kb.
	code, spaces := env.doJSONSlice("alice", "GET", "/api/v1/spaces", nil)
	mustStatus(t, code, 200, spaces)
	if len(spaces) < 3 {
		t.Fatalf("expected >=3 spaces, got %d: %v", len(spaces), spaces)
	}

	// 2. Seed an image attachment in alice's personal scope and create parent page using markdown.
	personalScope := "user:" + env.alice.User.ID
	png1x1 := []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n', 0, 0, 0, 13, 'I', 'H', 'D', 'R'}
	env.seedFile(personalScope, "files/agent/demo.png", "image/png", png1x1)

	code, parent := env.doJSON("alice", "POST", "/api/v1/pages", map[string]any{
		"title":    "父文档",
		"markdown": "# 标题一\n\n正文段落 ![配图](/api/v1/files/personal?path=files/agent/demo.png)",
	})
	mustStatus(t, code, 201, parent)
	parentID := strField(parent, "id")
	parentEpoch := strField(mapField(parent, "collaboration"), "epoch")
	if parentID == "" || parentEpoch == "" {
		t.Fatalf("missing id or epoch: %v", parent)
	}

	// 3. Create child document page under parent -> verify single CommitNotification carries
	// BOTH space_delta (RawScopes) AND parent page op (create_block with page mention),
	// and parent epoch is NOT reset!
	env.clearCommits()
	code, child := env.doJSON("alice", "POST", "/api/v1/pages", map[string]any{
		"title":    "子文档",
		"parentId": parentID,
		"text":     "子页正文",
	})
	mustStatus(t, code, 201, child)
	childID := strField(child, "id")

	commits := env.popCommits()
	if len(commits) != 1 {
		t.Fatalf("expected 1 atomic commit notification, got %d: %+v", len(commits), commits)
	}
	cn := commits[0]
	if !slices.Contains(cn.RawScopes, personalScope) {
		t.Fatalf("expected space_delta RawScopes to include %s, got %+v", personalScope, cn.RawScopes)
	}
	foundParentOp := false
	for _, ev := range cn.Events {
		if ev.PageID == parentID && ev.Type == "op" && ev.Epoch == parentEpoch && len(ev.Ops) == 1 && ev.Ops[0]["type"] == "create_block" {
			foundParentOp = true
		}
	}
	if !foundParentOp {
		t.Fatalf("expected parent page create_block op in same commit without epoch reset; events=%+v", cn.Events)
	}

	// Verify parent markdown export contains child page link and image.
	code, md := env.doJSON("alice", "GET", "/api/v1/pages/"+parentID+"/markdown", nil)
	mustStatus(t, code, 200, md)
	mdText := strField(md, "markdown")
	if !strings.Contains(mdText, "标题一") || !strings.Contains(mdText, "子文档") {
		t.Fatalf("unexpected exported markdown: %q", mdText)
	}

	// 4. GET /api/v1/pages?summary=1 returns summary items (JSON array).
	code, list := env.doJSONSlice("alice", "GET", "/api/v1/pages?summary=1", nil)
	mustStatus(t, code, 200, list)
	if len(list) < 2 {
		t.Fatalf("expected >=2 pages in summary list, got %v", list)
	}

	// 5. PATCH page: stale baseRevision -> 409, fresh baseRevision -> 200.
	code, errResp := env.doJSON("alice", "PATCH", "/api/v1/pages/"+childID, map[string]any{
		"baseRevision": "stale-rev",
		"title":        "新标题",
	})
	mustStatus(t, code, 409, errResp)

	childRev := strField(child, "revision")
	code, patched := env.doJSON("alice", "PATCH", "/api/v1/pages/"+childID, map[string]any{
		"baseRevision": childRev,
		"title":        "改后子文档",
		"text":         "改后正文",
	})
	mustStatus(t, code, 200, patched)
	if strField(patched, "title") != "改后子文档" {
		t.Fatalf("unexpected patched title: %v", patched)
	}

	// 6. Typst page raw export.
	code, typstPage := env.doJSON("alice", "POST", "/api/v1/pages", map[string]any{
		"kind":  "typst",
		"title": "论文草稿",
		"text":  "= Hello Typst\nBody text.",
	})
	mustStatus(t, code, 201, typstPage)
	code, raw := env.doJSON("alice", "GET", "/api/v1/pages/"+strField(typstPage, "id")+"/raw", nil)
	mustStatus(t, code, 200, raw)
	if !strings.Contains(strField(raw, "content"), "Hello Typst") || strField(raw, "mode") != "typst" {
		t.Fatalf("unexpected typst raw export: %v", raw)
	}

	// 7. App page draft + enable (with idempotent replay & conflict).
	code, appPage := env.doJSON("alice", "POST", "/api/v1/pages", map[string]any{
		"kind":  "app",
		"title": "小工具",
	})
	mustStatus(t, code, 201, appPage)
	appID := strField(appPage, "id")
	code, appPatched := env.doJSON("alice", "PATCH", "/api/v1/pages/"+appID, map[string]any{
		"baseRevision": strField(appPage, "revision"),
		"app":          map[string]any{"draft": "<h1>Hi</h1>"},
	})
	mustStatus(t, code, 200, appPatched)

	enBody := map[string]any{"requestId": "en-req-1", "baseRevision": strField(appPatched, "revision")}
	code, en1 := env.doJSON("alice", "POST", "/api/v1/pages/"+appID+"/enable", enBody)
	mustStatus(t, code, 200, en1)
	code, enReplay := env.doJSON("alice", "POST", "/api/v1/pages/"+appID+"/enable", enBody)
	mustStatus(t, code, 200, enReplay)
	if strField(enReplay, "revision") != strField(en1, "revision") {
		t.Fatalf("expected idempotent replay, got %v vs %v", enReplay, en1)
	}
	code, enConflict := env.doJSON("alice", "POST", "/api/v1/pages/"+appID+"/enable", map[string]any{
		"requestId": "en-req-1", "baseRevision": "different-rev",
	})
	mustStatus(t, code, 409, enConflict)
}

func TestVersionsPinnedLimitAndRestore(t *testing.T) {
	t.Parallel()
	env := newTestEnv(t)

	// Create page in shared space so bob (editor, non-admin) can test delete permission.
	code, page := env.doJSON("alice", "POST", "/api/v1/pages", map[string]any{
		"spaceId": env.sharedID,
		"title":   "版本测试页",
		"text":    "初始内容 v1",
	})
	mustStatus(t, code, 201, page)
	pageID := strField(page, "id")
	origEpoch := strField(mapField(page, "collaboration"), "epoch")

	// Create unpinned checkpoint (returns 200 + version object directly).
	code, cpUnpinned := env.doJSON("alice", "POST", "/api/v1/pages/"+pageID+"/checkpoint", map[string]any{
		"summary": "自动节点",
	})
	mustStatus(t, code, 200, cpUnpinned)
	unpinnedID := strField(cpUnpinned, "id")

	// Deleting unpinned version fails 400.
	code, delErr := env.doJSON("alice", "DELETE", "/api/v1/pages/"+pageID+"/versions/"+unpinnedID, nil)
	mustStatus(t, code, 400, delErr)

	// Create 10 pinned checkpoints (PinnedVersionLimit = 10) -> all succeed.
	var pinnedIDs []string
	for i := 1; i <= 10; i++ {
		code, cp := env.doJSON("alice", "POST", "/api/v1/pages/"+pageID+"/checkpoint", map[string]any{
			"summary": fmt.Sprintf("固定快照 %d", i),
			"pinned":  true,
		})
		mustStatus(t, code, 200, cp)
		pinnedIDs = append(pinnedIDs, strField(cp, "id"))
	}

	// 11th pinned checkpoint -> 409 pinned_limit_reached.
	code, limitErr := env.doJSON("alice", "POST", "/api/v1/pages/"+pageID+"/checkpoint", map[string]any{
		"summary": "第 11 个固定快照",
		"pinned":  true,
	})
	mustStatus(t, code, 409, limitErr)
	if strField(limitErr, "code") != "pinned_limit_reached" {
		t.Fatalf("expected pinned_limit_reached, got %v", limitErr)
	}

	// Non-author non-admin (bob) cannot delete alice's pinned version -> 403.
	code, forb := env.doJSON("bob", "DELETE", "/api/v1/pages/"+pageID+"/versions/"+pinnedIDs[0], nil)
	mustStatus(t, code, 403, forb)

	// Author (alice) deletes one pinned version -> 200; now 11th pinned succeeds.
	code, delOK := env.doJSON("alice", "DELETE", "/api/v1/pages/"+pageID+"/versions/"+pinnedIDs[0], nil)
	mustStatus(t, code, 200, delOK)
	code, cp11 := env.doJSON("alice", "POST", "/api/v1/pages/"+pageID+"/checkpoint", map[string]any{
		"summary": "补位固定快照",
		"pinned":  true,
	})
	mustStatus(t, code, 200, cp11)

	// Modify page content, then restore back to unpinnedID ("初始内容 v1").
	code, patched := env.doJSON("alice", "PATCH", "/api/v1/pages/"+pageID, map[string]any{
		"baseRevision": strField(page, "revision"),
		"text":         "被改写的内容 v2",
	})
	mustStatus(t, code, 200, patched)
	patchedRev := strField(patched, "revision")

	// Stale baseRevision on restore -> 409.
	code, restStale := env.doJSON("alice", "POST", "/api/v1/pages/"+pageID+"/restore", map[string]any{
		"versionId":    unpinnedID,
		"baseRevision": "wrong-rev",
	})
	mustStatus(t, code, 409, restStale)

	code, restored := env.doJSON("alice", "POST", "/api/v1/pages/"+pageID+"/restore", map[string]any{
		"versionId":    unpinnedID,
		"baseRevision": patchedRev,
	})
	mustStatus(t, code, 200, restored)
	if !strings.Contains(strField(restored, "text"), "初始内容 v1") {
		t.Fatalf("expected restored text '初始内容 v1', got %v", restored)
	}
	if strField(mapField(restored, "collaboration"), "epoch") == origEpoch {
		t.Fatalf("expected epoch rotation after patch/restore")
	}

	// Verify versions list includes a "恢复前" version with restored=true.
	code, vList := env.doJSONSlice("alice", "GET", "/api/v1/pages/"+pageID+"/versions", nil)
	mustStatus(t, code, 200, vList)
	foundRestoredMark := false
	for _, item := range vList {
		vm, _ := item.(map[string]any)
		if vm["restored"] == true && strField(vm, "summary") == "恢复前" {
			foundRestoredMark = true
		}
	}
	if !foundRestoredMark {
		t.Fatalf("expected '恢复前' restored checkpoint in versions list: %v", vList)
	}
}

func TestPageOperationsOTMergeAndConflicts(t *testing.T) {
	t.Parallel()
	env := newTestEnv(t)

	code, page := env.doJSON("alice", "POST", "/api/v1/pages", map[string]any{
		"title": "OT 测试",
		"text":  "世界",
	})
	mustStatus(t, code, 201, page)
	pageID := strField(page, "id")
	epoch := strField(mapField(page, "collaboration"), "epoch")
	byID := mapField(mapField(mapField(page, "page"), "block_tree"), "by_id")
	var blockID string
	for k := range byID {
		blockID = k
	}

	// Concurrent OT merge:
	// Edit 1 inserts "甲" at index 0 with baseSeq=0 -> "甲世界" (seq=1).
	code, r1 := env.doJSON("alice", "POST", "/api/v1/pages/"+pageID+"/operations", map[string]any{
		"requestId": "ot-1",
		"epoch":     epoch,
		"baseSeq":   0,
		"operations": []any{
			map[string]any{"type": "insert_text", "blockId": blockID, "index": 0, "text": "甲"},
		},
	})
	mustStatus(t, code, 200, r1)
	if strField(r1, "text") != "甲世界" {
		t.Fatalf("expected '甲世界', got %q", strField(r1, "text"))
	}

	// Edit 2 concurrently inserts "乙" at index 2 (end of "世界") from stale baseSeq=0 (without baseRevision)!
	// OT transforms retain(2) past insert("甲") -> retain(3), producing "甲世界乙"!
	code, r2 := env.doJSON("alice", "POST", "/api/v1/pages/"+pageID+"/operations", map[string]any{
		"requestId": "ot-2",
		"epoch":     epoch,
		"baseSeq":   0,
		"operations": []any{
			map[string]any{"type": "insert_text", "blockId": blockID, "index": 2, "text": "乙"},
		},
	})
	mustStatus(t, code, 200, r2)
	if strField(r2, "text") != "甲世界乙" {
		t.Fatalf("expected concurrent OT merge '甲世界乙', got %q", strField(r2, "text"))
	}

	// Idempotent requestId replay returns 200 with cached response; different body returns 409.
	code, r2Replay := env.doJSON("alice", "POST", "/api/v1/pages/"+pageID+"/operations", map[string]any{
		"requestId": "ot-2",
		"epoch":     epoch,
		"baseSeq":   0,
		"operations": []any{
			map[string]any{"type": "insert_text", "blockId": blockID, "index": 2, "text": "乙"},
		},
	})
	mustStatus(t, code, 200, r2Replay)
	if strField(r2Replay, "text") != "甲世界乙" {
		t.Fatalf("unexpected replay: %v", r2Replay)
	}
	code, r2Conf := env.doJSON("alice", "POST", "/api/v1/pages/"+pageID+"/operations", map[string]any{
		"requestId": "ot-2",
		"epoch":     epoch,
		"baseSeq":   0,
		"operations": []any{
			map[string]any{"type": "insert_text", "blockId": blockID, "index": 0, "text": "丙"},
		},
	})
	mustStatus(t, code, 409, r2Conf)

	// Stale epoch -> 409 generation_conflict.
	code, epochErr := env.doJSON("alice", "POST", "/api/v1/pages/"+pageID+"/operations", map[string]any{
		"requestId":  "ot-bad-epoch",
		"epoch":      "wrong-epoch",
		"operations": []any{map[string]any{"type": "insert_text", "blockId": blockID, "index": "end", "text": "!"}},
	})
	mustStatus(t, code, 409, epochErr)
	if strField(epochErr, "code") != "generation_conflict" {
		t.Fatalf("expected generation_conflict, got %v", epochErr)
	}

	// Stale baseRevision -> 409 conflict.
	code, revErr := env.doJSON("alice", "POST", "/api/v1/pages/"+pageID+"/operations", map[string]any{
		"requestId":    "ot-bad-rev",
		"epoch":        epoch,
		"baseRevision": "stale-rev",
		"operations":   []any{map[string]any{"type": "insert_text", "blockId": blockID, "index": 0, "text": "!"}},
	})
	mustStatus(t, code, 409, revErr)

	// Insert emoji "😀" then reject splitting its UTF-16 surrogate pair!
	code, rEmoji := env.doJSON("alice", "POST", "/api/v1/pages/"+pageID+"/operations", map[string]any{
		"requestId":    "ot-emoji",
		"epoch":        epoch,
		"baseRevision": strField(r2, "revision"),
		"operations": []any{
			map[string]any{"type": "insert_text", "blockId": blockID, "index": 0, "text": "😀"},
		},
	})
	mustStatus(t, code, 200, rEmoji)
	code, splitErr := env.doJSON("alice", "POST", "/api/v1/pages/"+pageID+"/operations", map[string]any{
		"requestId":    "ot-surrogate-split",
		"epoch":        epoch,
		"baseRevision": strField(rEmoji, "revision"),
		"operations": []any{
			map[string]any{"type": "insert_text", "blockId": blockID, "index": 1, "text": "x"},
		},
	})
	mustStatus(t, code, 400, splitErr)

	// Structural ops: insert_block, format_text, update_block, move_block, insert_blocks, delete_block.
	code, rStruct := env.doJSON("alice", "POST", "/api/v1/pages/"+pageID+"/operations", map[string]any{
		"requestId":    "ot-struct",
		"epoch":        epoch,
		"baseRevision": strField(rEmoji, "revision"),
		"operations": []any{
			map[string]any{"type": "format_text", "blockId": blockID, "index": 2, "length": 2, "marks": map[string]any{"bold": true}},
			map[string]any{"type": "insert_block", "id": "blk-child-1", "kind": "bullet", "text": "条目 A"},
			map[string]any{"type": "insert_block", "id": "blk-grand-1", "kind": "text", "parentId": "blk-child-1", "text": "孙段落"},
			map[string]any{"type": "update_block", "blockId": "blk-child-1", "color": "blue"},
			map[string]any{"type": "insert_blocks", "afterId": "blk-child-1", "markdown": "## 小节\n\n- 要点"},
			map[string]any{"type": "delete_block", "blockId": "blk-child-1"},
		},
	})
	mustStatus(t, code, 200, rStruct)
	afterByID := mapField(mapField(mapField(rStruct, "page"), "block_tree"), "by_id")
	if _, exists := afterByID["blk-child-1"]; exists {
		t.Fatalf("expected blk-child-1 deleted")
	}
	if _, exists := afterByID["blk-grand-1"]; exists {
		t.Fatalf("expected cascade deletion of blk-grand-1")
	}
	if !strings.Contains(strField(rStruct, "text"), "小节") {
		t.Fatalf("expected inserted markdown blocks, got %q", strField(rStruct, "text"))
	}
}

func TestCopyOrganizeMoveConvertFromPagesAndSlides(t *testing.T) {
	t.Parallel()
	env := newTestEnv(t)
	personalScope := "user:" + env.alice.User.ID
	env.seedFile(personalScope, "files/agent/att.png", "image/png", []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'})

	// Build source tree (srcRoot -> srcChild) + attachment.
	code, srcRoot := env.doJSON("alice", "POST", "/api/v1/pages", map[string]any{
		"title":    "源目录",
		"markdown": "简介 ![图](/api/v1/files/personal?path=files/agent/att.png)",
	})
	mustStatus(t, code, 201, srcRoot)
	srcRootID := strField(srcRoot, "id")

	code, srcChild := env.doJSON("alice", "POST", "/api/v1/pages", map[string]any{
		"title":    "源子页",
		"parentId": srcRootID,
		"text":     "子页内容",
	})
	mustStatus(t, code, 201, srcChild)

	// 1. Copy subtree into shared space.
	code, copied := env.doJSON("alice", "POST", "/api/v1/pages/"+srcRootID+"/copy", map[string]any{
		"requestId": "copy-1",
		"spaceId":   env.sharedID,
	})
	mustStatus(t, code, 201, copied)
	copiedID := strField(copied, "id")
	if copiedID == srcRootID || strField(copied, "scope") != env.sharedID {
		t.Fatalf("unexpected copy result: %v", copied)
	}
	// Verify file row was cloned into shared space.
	sharedFiles, err := env.store.Files.List(env.sharedID)
	if err != nil || len(sharedFiles) == 0 {
		t.Fatalf("expected cloned file in shared space, got %v err=%v", sharedFiles, err)
	}

	// 2. Lifecycle: trash -> untrash -> shelve -> unarchive; KB home rejected.
	code, kbTrashErr := env.doJSON("alice", "POST", "/api/v1/pages/trash", map[string]any{
		"requestId": "trash-kb-home",
		"pageIds":   []string{env.kbHomeID},
	})
	mustStatus(t, code, 400, kbTrashErr)

	code, trashed := env.doJSON("alice", "POST", "/api/v1/pages/trash", map[string]any{
		"requestId": "trash-1",
		"pageIds":   []string{srcRootID},
	})
	mustStatus(t, code, 200, trashed)

	// Untrashing child while parent is still in trash -> 409.
	code, untrashChildErr := env.doJSON("alice", "POST", "/api/v1/pages/untrash", map[string]any{
		"requestId": "untrash-child",
		"pageIds":   []string{strField(srcChild, "id")},
	})
	mustStatus(t, code, 409, untrashChildErr)

	code, untrashed := env.doJSON("alice", "POST", "/api/v1/pages/untrash", map[string]any{
		"requestId": "untrash-root",
		"pageIds":   []string{srcRootID},
	})
	mustStatus(t, code, 200, untrashed)

	code, shelved := env.doJSON("alice", "POST", "/api/v1/pages/archive", map[string]any{
		"requestId": "archive-1",
		"pageIds":   []string{srcRootID},
		"shelved":   true,
	})
	mustStatus(t, code, 200, shelved)
	code, unshelved := env.doJSON("alice", "POST", "/api/v1/pages/archive", map[string]any{
		"requestId": "unarchive-1",
		"pageIds":   []string{strField(srcChild, "id")},
		"shelved":   false,
	})
	mustStatus(t, code, 200, unshelved)

	// 3. Move: cross-space move + KB boundary 403 + cycle 400.
	code, kbMoveErr := env.doJSON("alice", "POST", "/api/v1/pages/"+srcRootID+"/move", map[string]any{
		"requestId": "move-into-kb",
		"parentId":  env.kbHomeID,
	})
	mustStatus(t, code, 403, kbMoveErr)

	code, cycleErr := env.doJSON("alice", "POST", "/api/v1/pages/"+srcRootID+"/move", map[string]any{
		"requestId": "move-cycle",
		"parentId":  strField(srcChild, "id"),
	})
	mustStatus(t, code, 400, cycleErr)

	code, destParent := env.doJSON("alice", "POST", "/api/v1/pages", map[string]any{
		"spaceId": env.sharedID,
		"title":   "共享接收父页",
	})
	mustStatus(t, code, 201, destParent)
	code, moved := env.doJSON("alice", "POST", "/api/v1/pages/"+srcRootID+"/move", map[string]any{
		"requestId": "move-cross",
		"parentId":  strField(destParent, "id"),
	})
	mustStatus(t, code, 200, moved)
	if strField(moved, "targetScope") != env.sharedID {
		t.Fatalf("expected targetScope=%s, got %v", env.sharedID, moved)
	}

	// 4. Convert document -> database (preserving body as row) and back to document.
	code, convSrc := env.doJSON("alice", "POST", "/api/v1/pages", map[string]any{
		"title": "转库测试",
		"text":  "原正文保留",
	})
	mustStatus(t, code, 201, convSrc)
	convID := strField(convSrc, "id")
	code, convToDB := env.doJSON("alice", "POST", "/api/v1/pages/"+convID+"/convert", map[string]any{
		"requestId":  "conv-1",
		"targetKind": "database",
	})
	mustStatus(t, code, 200, convToDB)
	if strField(convToDB, "kind") != "database" || strField(convToDB, "preservedBodyRowId") == "" {
		t.Fatalf("expected preservedBodyRowId when converting doc with body: %v", convToDB)
	}
	code, convToDoc := env.doJSON("alice", "POST", "/api/v1/pages/"+convID+"/convert", map[string]any{
		"requestId":  "conv-2",
		"targetKind": "document",
	})
	mustStatus(t, code, 200, convToDoc)
	if strField(convToDoc, "kind") != "document" {
		t.Fatalf("expected kind=document, got %v", convToDoc)
	}

	// 5. POST /api/v1/databases/from-pages aggregates pages into a new database.
	code, fp1 := env.doJSON("alice", "POST", "/api/v1/pages", map[string]any{"title": "聚合页 A"})
	mustStatus(t, code, 201, fp1)
	code, fp2 := env.doJSON("alice", "POST", "/api/v1/pages", map[string]any{"title": "聚合页 B"})
	mustStatus(t, code, 201, fp2)
	code, agg := env.doJSON("alice", "POST", "/api/v1/databases/from-pages", map[string]any{
		"requestId": "agg-1",
		"title":     "聚合库",
		"pageIds":   []string{strField(fp1, "id"), strField(fp2, "id")},
	})
	mustStatus(t, code, 201, agg)
	if agg["rowCount"] != float64(2) {
		t.Fatalf("expected rowCount=2, got %v", agg)
	}

	// 6. Slides: create with deck, mutate, SVG & PPTX export.
	code, deck := env.doJSON("alice", "POST", "/api/v1/pages", map[string]any{
		"kind":  "slides",
		"title": "季度复盘",
		"deck": []any{
			map[string]any{"title": "封面页", "layout": "cover", "subtitle": "2026 Q4", "notes": "开场演讲备注"},
			map[string]any{"title": "数据表", "layout": "table", "columns": []string{"指标", "数值"}, "rows": [][]string{{"内存", "18MB"}}},
		},
	})
	mustStatus(t, code, 201, deck)
	deckID := strField(deck, "id")

	code, slGet := env.doJSON("alice", "GET", "/api/v1/pages/"+deckID+"/slides", nil)
	mustStatus(t, code, 200, slGet)
	if len(sliceField(slGet, "slides")) != 2 {
		t.Fatalf("expected 2 slides, got %v", slGet)
	}

	code, slMut := env.doJSON("alice", "POST", "/api/v1/pages/"+deckID+"/slides", map[string]any{
		"baseRevision": strField(deck, "revision"),
		"operations": []any{
			map[string]any{"type": "set_deck_config", "config": map[string]any{"theme": "brief"}},
			map[string]any{"type": "add_slide", "slide": map[string]any{"title": "总结", "layout": "title-body", "body": "一切顺利"}},
			map[string]any{"type": "update_slide", "slide": 1, "title": "新封面"},
			map[string]any{"type": "relayout_slide", "slide": 3, "layout": "two-col"},
			map[string]any{"type": "duplicate_slide", "slide": 3},
			map[string]any{"type": "move_slide", "slide": 4, "toIndex": 2},
			map[string]any{"type": "upsert_element", "slide": 1, "element": map[string]any{"id": "el-badge", "kind": "shape", "shape": "rect", "text": "DRAFT"}},
			map[string]any{"type": "delete_element", "slide": 1, "elementId": "el-badge"},
			map[string]any{"type": "delete_slide", "slide": 2},
		},
	})
	mustStatus(t, code, 200, slMut)
	if len(sliceField(slMut, "slides")) != 3 {
		t.Fatalf("expected 3 slides after mutations, got %v", slMut)
	}

	// SVG export.
	svgRec := env.doRaw("alice", "GET", "/api/v1/pages/"+deckID+"/slides/1/svg", nil)
	mustStatus(t, svgRec.Code, 200, svgRec.Body.String())
	if !strings.Contains(svgRec.Body.String(), "<svg") || !strings.Contains(svgRec.Body.String(), "封面页") {
		t.Fatalf("unexpected SVG body: %s", svgRec.Body.String())
	}

	// PPTX export: verify valid ZIP archive with required OOXML parts.
	pptxRec := env.doRaw("alice", "GET", "/api/v1/pages/"+deckID+"/slides/pptx", nil)
	mustStatus(t, pptxRec.Code, 200, "")
	zr, err := zip.NewReader(bytes.NewReader(pptxRec.Body.Bytes()), int64(pptxRec.Body.Len()))
	if err != nil {
		t.Fatalf("PPTX is not a valid ZIP: %v", err)
	}
	parts := map[string]bool{}
	for _, f := range zr.File {
		parts[f.Name] = true
	}
	for _, reqPart := range []string{"[Content_Types].xml", "ppt/presentation.xml", "ppt/slides/slide1.xml", "ppt/notesSlides/notesSlide1.xml"} {
		if !parts[reqPart] {
			t.Fatalf("PPTX missing required part %s; got %v", reqPart, parts)
		}
	}
}
