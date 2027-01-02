package search

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"

	"github.com/liu-zhengdong/heinote/backend/internal/core"
	"github.com/liu-zhengdong/heinote/backend/internal/db"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
)

func openTestDB(t *testing.T) (*sql.DB, *Index) {
	t.Helper()
	sqlDB, err := db.Open(t.TempDir())
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	if err := db.InitSchema(sqlDB); err != nil {
		sqlDB.Close()
		t.Fatalf("db.InitSchema: %v", err)
	}
	t.Cleanup(func() { _ = sqlDB.Close() })
	return sqlDB, NewIndex(sqlDB)
}

func seedUser(t *testing.T, sqlDB *sql.DB, id, handle, displayName string) {
	t.Helper()
	_, err := sqlDB.Exec(
		"INSERT INTO users(id, handle, display_name, password, site_role) VALUES(?,?,?,'x','member')",
		id, handle, displayName,
	)
	if err != nil {
		t.Fatalf("seedUser %s: %v", id, err)
	}
}

func seedSpace(t *testing.T, sqlDB *sql.DB, spaceID, name, ownerID string, members []string, isKB, archivedKB bool) {
	t.Helper()
	if _, err := sqlDB.Exec("INSERT INTO spaces(id, name, owner_id) VALUES(?,?,?)", spaceID, name, ownerID); err != nil {
		t.Fatalf("seedSpace: %v", err)
	}
	for _, uid := range members {
		if _, err := sqlDB.Exec("INSERT OR IGNORE INTO members(space_id, user_id, role) VALUES(?,?,'owner')", spaceID, uid); err != nil {
			t.Fatalf("seedMember: %v", err)
		}
	}
	if isKB {
		arch := 0
		if archivedKB {
			arch = 1
		}
		if _, err := sqlDB.Exec(
			"INSERT INTO knowledge_bases(space_id, home_page_id, description, archived, sort, revision, created_at) VALUES(?,?,'',?,'manual',1,'2026-01-01T00:00:00Z')",
			spaceID, "home-"+spaceID, arch,
		); err != nil {
			t.Fatalf("seedKB: %v", err)
		}
	}
}

func putRecord(t *testing.T, sqlDB *sql.DB, scope, collection, id string, value map[string]any) {
	t.Helper()
	raw, err := json.Marshal(value)
	if err != nil {
		t.Fatalf("marshal record: %v", err)
	}
	_, err = sqlDB.Exec(
		"INSERT INTO records(scope, collection, id, value) VALUES(?,?,?,?) ON CONFLICT(scope, collection, id) DO UPDATE SET value=excluded.value",
		scope, collection, id, string(raw),
	)
	if err != nil {
		t.Fatalf("putRecord %s/%s/%s: %v", scope, collection, id, err)
	}
}

func deleteRecord(t *testing.T, sqlDB *sql.DB, scope, collection, id string) {
	t.Helper()
	if _, err := sqlDB.Exec("DELETE FROM records WHERE scope=? AND collection=? AND id=?", scope, collection, id); err != nil {
		t.Fatalf("deleteRecord: %v", err)
	}
}

func putPage(t *testing.T, sqlDB *sql.DB, scope, pageID, title string, extra map[string]any) {
	t.Helper()
	rec := map[string]any{
		"kind":       "document",
		"title":      title,
		"created_at": "2026-01-01T00:00:00Z",
		"updated_at": "2026-01-01T00:00:00Z",
	}
	for k, v := range extra {
		rec[k] = v
	}
	putRecord(t, sqlDB, scope, "pages", pageID, rec)
}

func putTextBlock(t *testing.T, sqlDB *sql.DB, scope, pageID, blockID, text string, extra map[string]any) {
	t.Helper()
	rec := map[string]any{
		"page":    pageID,
		"kind":    "text",
		"order":   "a0",
		"content": []any{map[string]any{"text": text}},
	}
	for k, v := range extra {
		rec[k] = v
	}
	putRecord(t, sqlDB, scope, "blocks", core.BlockRecordID(pageID, blockID), rec)
}

func hitIDs(res SearchResult) []string {
	out := make([]string, len(res.Hits))
	for i, h := range res.Hits {
		out[i], _ = h["id"].(string)
	}
	return out
}

func TestFoldSearchAndTrigramDetection(t *testing.T) {
	t.Parallel()
	cases := []struct {
		in   string
		want string
	}{
		{"Hello WORLD", "hello world"},
		{"ＡＢＣ１２３　テスト", "abc123 テスト"},
		{"ｶﾞｷﾞｸﾞｹﾞｺﾞ ﾊﾟﾋﾟﾌﾟﾍﾟﾎﾟ", "ガギグゲゴ パピプペポ"},
		{"か\u3099き\u3099", "がぎ"},
		{"e\u0301clair", "éclair"},
	}
	for _, tc := range cases {
		if got := FoldSearch(tc.in); got != tc.want {
			t.Errorf("FoldSearch(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
	if CanUseTrigram("猫咖") {
		t.Error("2-char Chinese query must not use trigram")
	}
	if CanUseTrigram("🚀🎉") {
		t.Error("2-rune emoji query must not use trigram")
	}
	if !CanUseTrigram("笔记检") {
		t.Error("3-char Chinese query must use trigram")
	}
	if !CanUseTrigram("🚀🎉🔥") {
		t.Error("3-rune emoji query must use trigram")
	}
	if got := FTSPhrase(`a"b`); got != `"a""b"` {
		t.Errorf("FTSPhrase escaping = %q", got)
	}
}

func TestColdRebuildIncrementalCatchUpAndCompactionSelfHeal(t *testing.T) {
	t.Parallel()
	sqlDB, idx := openTestDB(t)
	seedUser(t, sqlDB, "u1", "alice", "Alice")
	scope := "user:u1"

	putPage(t, sqlDB, scope, "p1", "设计文档", map[string]any{"updated_at": "2026-01-01T01:00:00Z"})
	putTextBlock(t, sqlDB, scope, "p1", "b1", "初版量子检索引擎说明", nil)

	ctx, err := LoadScopeContext(sqlDB, "u1", nil, "")
	if err != nil {
		t.Fatalf("LoadScopeContext: %v", err)
	}

	// 1) Cold build triggered automatically on first search.
	res, err := SearchPages(sqlDB, idx, ctx, Options{Query: "量子检索"})
	if err != nil {
		t.Fatalf("cold search: %v", err)
	}
	if len(res.Hits) != 1 || res.Hits[0]["id"] != "p1" || res.Hits[0]["blockId"] != "b1" {
		t.Fatalf("cold search hits = %+v", res.Hits)
	}

	// 2) Incremental update via record_changes trigger.
	putTextBlock(t, sqlDB, scope, "p1", "b1", "升级版星云索引架构", nil)
	oldRes, err := SearchPages(sqlDB, idx, ctx, Options{Query: "量子检索"})
	if err != nil || len(oldRes.Hits) != 0 {
		t.Fatalf("expected 0 hits for replaced text, got %+v (err=%v)", oldRes.Hits, err)
	}
	newRes, err := SearchPages(sqlDB, idx, ctx, Options{Query: "星云索引"})
	if err != nil || len(newRes.Hits) != 1 || newRes.Hits[0]["id"] != "p1" {
		t.Fatalf("expected p1 for updated text, got %+v (err=%v)", newRes.Hits, err)
	}

	// 3) Out-of-band wipe of search_meta triggers automatic full rebuild.
	if _, err := sqlDB.Exec("DELETE FROM search_meta; DELETE FROM search_pages; DELETE FROM search_blocks;"); err != nil {
		t.Fatalf("wipe search tables: %v", err)
	}
	rebuiltRes, err := SearchPages(sqlDB, idx, ctx, Options{Query: "星云索引"})
	if err != nil || len(rebuiltRes.Hits) != 1 || rebuiltRes.Hits[0]["id"] != "p1" {
		t.Fatalf("expected auto cold rebuild to restore p1, got %+v (err=%v)", rebuiltRes.Hits, err)
	}

	// 4) Compaction self-heal: advance pruned_before past search_cursors.seq.
	if _, err := sqlDB.Exec("UPDATE record_seq SET pruned_before = seq + 5, seq = seq + 10 WHERE scope=? AND collection='blocks'", scope); err != nil {
		t.Fatalf("bump pruned_before: %v", err)
	}
	if _, err := sqlDB.Exec("DELETE FROM search_blocks WHERE scope=?", scope); err != nil {
		t.Fatalf("clear search_blocks: %v", err)
	}
	healedRes, err := SearchPages(sqlDB, idx, ctx, Options{Query: "星云索引"})
	if err != nil || len(healedRes.Hits) != 1 || healedRes.Hits[0]["id"] != "p1" {
		t.Fatalf("expected pruned_before self-heal to restore p1, got %+v (err=%v)", healedRes.Hits, err)
	}

	// 5) Incremental delete removes hits cleanly.
	deleteRecord(t, sqlDB, scope, "blocks", core.BlockRecordID("p1", "b1"))
	deleteRecord(t, sqlDB, scope, "pages", "p1")
	delRes, err := SearchPages(sqlDB, idx, ctx, Options{Query: "星云索引"})
	if err != nil || len(delRes.Hits) != 0 {
		t.Fatalf("expected 0 hits after delete, got %+v (err=%v)", delRes.Hits, err)
	}
}

func TestShortChineseTrigramPunctuationAndNFKC(t *testing.T) {
	t.Parallel()
	sqlDB, idx := openTestDB(t)
	seedUser(t, sqlDB, "u1", "alice", "Alice")
	scope := "user:u1"

	putPage(t, sqlDB, scope, "p_zh", "日常记录", nil)
	putTextBlock(t, sqlDB, scope, "p_zh", "b1", "今天在猫咖写完笔记检索模块 🚀🎉🔥", nil)

	putPage(t, sqlDB, scope, "p_nfkc", "兼容测试", nil)
	putTextBlock(t, sqlDB, scope, "p_nfkc", "b2", `原文：ＡＢＣ ｶﾞｯｺｳ "quoted-word" a-b/c:d`, nil)

	ctx, err := LoadScopeContext(sqlDB, "u1", nil, "")
	if err != nil {
		t.Fatalf("LoadScopeContext: %v", err)
	}

	queries := []struct {
		q      string
		wantID string
	}{
		{"猫", "p_zh"},      // 1-char Chinese fallback
		{"猫咖", "p_zh"},     // 2-char Chinese fallback
		{"笔记检索", "p_zh"},   // >=3-char FTS5 trigram
		{"🚀🎉", "p_zh"},     // 2-rune emoji fallback
		{"🚀🎉🔥", "p_zh"},    // 3-rune emoji trigram
		{"abc", "p_nfkc"},  // fullwidth -> ASCII NFKC fold
		{"がっこう", "p_nfkc"}, // halfwidth katakana? wait: ｶﾞｯｺｳ folds to ガッコウ
		{"ガッコウ", "p_nfkc"}, // halfwidth katakana -> fullwidth NFKC fold
		{`"quoted-word"`, "p_nfkc"},
		{"a-b/c:d", "p_nfkc"},
	}
	for _, tc := range queries {
		if tc.q == "がっこう" {
			continue // Hiragana vs Katakana do not fold into each other
		}
		res, err := SearchPages(sqlDB, idx, ctx, Options{Query: tc.q})
		if err != nil {
			t.Fatalf("SearchPages(%q): %v", tc.q, err)
		}
		if len(res.Hits) != 1 || res.Hits[0]["id"] != tc.wantID {
			t.Fatalf("SearchPages(%q) = %v, want [%s]", tc.q, hitIDs(res), tc.wantID)
		}
		if tc.q == "abc" {
			ex, _ := res.Hits[0]["excerpt"].(string)
			if !strings.Contains(ex, "ＡＢＣ") {
				t.Errorf("expected excerpt to preserve original fullwidth text, got %q", ex)
			}
		}
	}
}

func TestRenamedPageCascadesToBlocksChatTodosAndBacklinks(t *testing.T) {
	t.Parallel()
	sqlDB, idx := openTestDB(t)
	seedUser(t, sqlDB, "u1", "alice", "爱丽丝")
	scope := "user:u1"

	putPage(t, sqlDB, scope, "p_target", "旧方案架构", map[string]any{"updated_at": "2026-01-01T01:00:00Z"})
	putPage(t, sqlDB, scope, "p_ref", "引用页", map[string]any{"updated_at": "2026-01-01T02:00:00Z"})
	putRecord(t, sqlDB, scope, "blocks", core.BlockRecordID("p_ref", "b1"), map[string]any{
		"page":  "p_ref",
		"kind":  "text",
		"order": "a0",
		"content": []any{
			map[string]any{"text": "参见 "},
			map[string]any{"embed": map[string]any{"mention": map[string]any{"kind": "page", "page_id": "p_target"}}},
		},
	})
	putPage(t, sqlDB, scope, "p_chat", "讨论页", map[string]any{"updated_at": "2026-01-01T03:00:00Z"})
	if _, err := sqlDB.Exec(
		"INSERT INTO page_messages(id, scope, page_id, author_user_id, author_name, body, created_at) VALUES('m1',?,?,'u1','fallback',?,'2026-01-01T04:00:00Z')",
		scope, "p_chat", "请看 [[page:p_target]] 细节",
	); err != nil {
		t.Fatalf("insert page_messages: %v", err)
	}
	putPage(t, sqlDB, scope, "p_todo", "待办事项", map[string]any{
		"kind":            "todo",
		"linked_page_ids": []any{"p_target"},
		"updated_at":      "2026-01-01T05:00:00Z",
	})

	ctx, _ := LoadScopeContext(sqlDB, "u1", nil, "")

	// Before rename: all 4 pages match "旧方案架构".
	before, err := SearchPages(sqlDB, idx, ctx, Options{Query: "旧方案架构"})
	if err != nil {
		t.Fatalf("search before rename: %v", err)
	}
	if len(before.Hits) != 4 {
		t.Fatalf("before rename expected 4 hits, got %v", hitIDs(before))
	}

	// Verify backlinks via FindPageIDsMentioning.
	backlinks, err := idx.FindPageIDsMentioning(scope, "p_target")
	if err != nil {
		t.Fatalf("FindPageIDsMentioning: %v", err)
	}
	if _, ok := backlinks["p_ref"]; !ok || len(backlinks) != 1 {
		t.Fatalf("expected backlinks={p_ref}, got %v", backlinks)
	}

	// Rename p_target -> "新星云引擎" and verify cascade refresh.
	putPage(t, sqlDB, scope, "p_target", "新星云引擎", map[string]any{"updated_at": "2026-01-02T00:00:00Z"})

	stale, err := SearchPages(sqlDB, idx, ctx, Options{Query: "旧方案架构"})
	if err != nil {
		t.Fatalf("search stale after rename: %v", err)
	}
	if len(stale.Hits) != 0 {
		t.Fatalf("expected 0 stale hits after rename, got %v", hitIDs(stale))
	}

	fresh, err := SearchPages(sqlDB, idx, ctx, Options{Query: "新星云引擎"})
	if err != nil {
		t.Fatalf("search fresh after rename: %v", err)
	}
	if len(fresh.Hits) != 4 {
		t.Fatalf("after rename expected 4 hits, got %v", hitIDs(fresh))
	}
	// Verify chat hit resolved current author display_name "爱丽丝".
	foundChat := false
	for _, h := range fresh.Hits {
		if h["id"] == "p_chat" {
			foundChat = true
			if h["chatMatch"] != true || h["chatMessageId"] != "m1" {
				t.Errorf("unexpected chat hit metadata: %+v", h)
			}
			ex, _ := h["excerpt"].(string)
			if !strings.HasPrefix(ex, "爱丽丝: ") {
				t.Errorf("expected author display name in chat excerpt, got %q", ex)
			}
		}
	}
	if !foundChat {
		t.Fatal("expected p_chat in fresh hits")
	}

	// Update and delete chat message via SQLite triggers.
	if _, err := sqlDB.Exec("UPDATE page_messages SET body='已替换为银河索引', quote_preview='引用片段银河' WHERE id='m1'"); err != nil {
		t.Fatalf("update chat: %v", err)
	}
	chatUpdated, err := SearchPages(sqlDB, idx, ctx, Options{Query: "银河索引"})
	if err != nil || len(chatUpdated.Hits) != 1 || chatUpdated.Hits[0]["id"] != "p_chat" {
		t.Fatalf("expected p_chat after chat update, got %v (err=%v)", hitIDs(chatUpdated), err)
	}
	if _, err := sqlDB.Exec("DELETE FROM page_messages WHERE id='m1'"); err != nil {
		t.Fatalf("delete chat: %v", err)
	}
	chatDeleted, err := SearchPages(sqlDB, idx, ctx, Options{Query: "银河索引"})
	if err != nil || len(chatDeleted.Hits) != 0 {
		t.Fatalf("expected 0 hits after chat delete, got %v (err=%v)", hitIDs(chatDeleted), err)
	}
}

func TestRankingMemosTodosTablesPaginationAndArchiveFilters(t *testing.T) {
	t.Parallel()
	sqlDB, idx := openTestDB(t)
	seedUser(t, sqlDB, "u1", "alice", "Alice")
	seedUser(t, sqlDB, "u2", "bob", "Bob")
	scope := "user:u1"
	kbActive := "kb_active"
	kbArchived := "kb_arch"
	seedSpace(t, sqlDB, kbActive, "研发库", "u1", []string{"u1"}, true, false)
	seedSpace(t, sqlDB, kbArchived, "历史库", "u1", []string{"u1"}, true, true)

	// 4-tier ranking pages for query "alpha".
	putPage(t, sqlDB, scope, "p_prefix_old", "Alpha 旧文档", map[string]any{"updated_at": "2026-01-01T00:00:00Z"})
	putPage(t, sqlDB, scope, "p_prefix_new", "Alpha 新文档", map[string]any{"updated_at": "2026-01-05T00:00:00Z"})
	putPage(t, sqlDB, scope, "p_contains", "关于 Alpha 说明", map[string]any{"updated_at": "2026-01-09T00:00:00Z"})
	putPage(t, sqlDB, scope, "p_body", "普通正文页", map[string]any{"updated_at": "2026-01-10T00:00:00Z"})
	putRecord(t, sqlDB, scope, "blocks", core.BlockRecordID("p_body", "tbl1"), map[string]any{
		"page":  "p_body",
		"kind":  "table",
		"order": "a0",
		"table": map[string]any{
			"columns": []any{map[string]any{"id": "c1"}},
			"rows": map[string]any{
				"r1": map[string]any{
					"order": 1,
					"cells": map[string]any{"c1": []any{map[string]any{"text": "表格单元格 Alpha 数据"}}},
				},
			},
		},
	})
	putPage(t, sqlDB, scope, "p_chat_only", "仅聊天命中", map[string]any{"updated_at": "2026-01-11T00:00:00Z"})
	_, _ = sqlDB.Exec(
		"INSERT INTO page_messages(id, scope, page_id, author_user_id, author_name, body, created_at) VALUES('m_alpha',?,?,'u1','Alice','讨论 Alpha 方案','2026-01-11T00:00:00Z')",
		scope, "p_chat_only",
	)

	// Trashed page + child (must be excluded).
	putPage(t, sqlDB, scope, "p_trash", "Alpha 回收站", map[string]any{"archived": true})
	putPage(t, sqlDB, scope, "p_trash_child", "Alpha 回收站子页", map[string]any{"parent_id": "p_trash"})

	// Shelved subtree + archived KB page (counted in archivedTotal).
	putPage(t, sqlDB, scope, "p_shelved", "Alpha 搁置父页", map[string]any{"shelved": true, "updated_at": "2026-01-02T00:00:00Z"})
	putPage(t, sqlDB, scope, "p_shelved_child", "Alpha 搁置子页", map[string]any{"parent_id": "p_shelved", "updated_at": "2026-01-03T00:00:00Z"})
	putPage(t, sqlDB, kbArchived, "p_kb_arch", "Alpha 归档知识库", map[string]any{"share_space_id": kbArchived, "updated_at": "2026-01-04T00:00:00Z"})
	putPage(t, sqlDB, kbActive, "p_kb_act", "Alpha 活跃知识库", map[string]any{"share_space_id": kbActive, "updated_at": "2026-01-06T00:00:00Z"})

	// Memo + memo comment + tag search.
	putPage(t, sqlDB, scope, "m_root", "", map[string]any{"kind": "memo", "tags": []any{"灵感Tag"}, "updated_at": "2026-01-01T00:00:00Z"})
	putTextBlock(t, sqlDB, scope, "m_root", "mb1", "闪念记录第一行 #灵感Tag", nil)
	putPage(t, sqlDB, scope, "m_comment", "", map[string]any{"kind": "memo", "parent_id": "m_root", "updated_at": "2026-01-02T00:00:00Z"})
	putTextBlock(t, sqlDB, scope, "m_comment", "mc1", "批注补充说明独有词", nil)

	// Todo with file attachment + private invisible page in u2's scope.
	putPage(t, sqlDB, "user:u2", "p_secret", "SecretProject", nil)
	putPage(t, sqlDB, scope, "t_file", "整理附件", map[string]any{
		"kind":            "todo",
		"completed_at":    "2026-01-08T00:00:00Z",
		"linked_page_ids": []any{"p_secret"},
		"updated_at":      "2026-01-08T00:00:00Z",
	})
	putRecord(t, sqlDB, scope, "blocks", core.BlockRecordID("t_file", "fb1"), map[string]any{
		"page":  "t_file",
		"kind":  "file",
		"order": "a0",
		"file": map[string]any{
			"path":  "files/quarterly-budget-report.pdf",
			"owner": "u1",
			"name":  "quarterly-budget-report.pdf",
			"size":  1024,
			"type":  "application/pdf",
		},
	})

	ctx, err := LoadScopeContext(sqlDB, "u1", nil, "")
	if err != nil {
		t.Fatalf("LoadScopeContext: %v", err)
	}

	// Empty query -> 400.
	_, err = SearchPages(sqlDB, idx, ctx, Options{Query: "   "})
	var httpErr *httpx.APIError
	if !errors.As(err, &httpErr) || httpErr.Status != 400 {
		t.Fatalf("expected 400 for empty query, got %v", err)
	}

	// Default exclude archived: verify ranking order & archivedTotal=3.
	res, err := SearchPages(sqlDB, idx, ctx, Options{Query: "alpha"})
	if err != nil {
		t.Fatalf("SearchPages alpha: %v", err)
	}
	wantOrder := []string{"p_kb_act", "p_prefix_new", "p_prefix_old", "p_contains", "p_body", "p_chat_only"}
	gotOrder := hitIDs(res)
	if strings.Join(gotOrder, ",") != strings.Join(wantOrder, ",") {
		t.Fatalf("ranking order = %v, want %v", gotOrder, wantOrder)
	}
	if res.ArchivedTotal != 3 {
		t.Fatalf("ArchivedTotal = %d, want 3", res.ArchivedTotal)
	}

	// Pagination check.
	page1, err := SearchPages(sqlDB, idx, ctx, Options{Query: "alpha", Limit: 2, Offset: 0})
	if err != nil || len(page1.Hits) != 2 || !page1.HasMore || page1.NextOffset == nil || *page1.NextOffset != 2 {
		t.Fatalf("pagination page1 unexpected: %+v err=%v", page1, err)
	}
	page3, err := SearchPages(sqlDB, idx, ctx, Options{Query: "alpha", Limit: 2, Offset: 4})
	if err != nil || len(page3.Hits) != 2 || page3.HasMore || page3.NextOffset != nil {
		t.Fatalf("pagination page3 unexpected: %+v err=%v", page3, err)
	}

	// include_archived=only & include_archived=true.
	onlyArch, err := SearchPages(sqlDB, idx, ctx, Options{Query: "alpha", IncludeArchived: "only"})
	if err != nil || onlyArch.Total != 3 {
		t.Fatalf("include_archived=only got total=%d hits=%v err=%v", onlyArch.Total, hitIDs(onlyArch), err)
	}
	for _, h := range onlyArch.Hits {
		if h["archived"] != true {
			t.Errorf("expected archived=true on hit %+v", h)
		}
	}
	withArch, err := SearchPages(sqlDB, idx, ctx, Options{Query: "alpha", IncludeArchived: "true"})
	if err != nil || withArch.Total != 9 {
		t.Fatalf("include_archived=true got total=%d err=%v", withArch.Total, err)
	}

	// Memo tag + memo comment search.
	tagRes, err := SearchPages(sqlDB, idx, ctx, Options{Query: "#灵感tag"})
	if err != nil || len(tagRes.Hits) != 1 || tagRes.Hits[0]["id"] != "m_root" {
		t.Fatalf("memo tag search = %+v err=%v", tagRes.Hits, err)
	}
	commentRes, err := SearchPages(sqlDB, idx, ctx, Options{Query: "批注补充"})
	if err != nil || len(commentRes.Hits) != 1 || commentRes.Hits[0]["memoComment"] != true || commentRes.Hits[0]["memoParentId"] != "m_root" {
		t.Fatalf("memo comment search = %+v err=%v", commentRes.Hits, err)
	}

	// Todo file attachment search.
	fileRes, err := SearchPages(sqlDB, idx, ctx, Options{Query: "budget-report"})
	if err != nil || len(fileRes.Hits) != 1 || fileRes.Hits[0]["id"] != "t_file" || fileRes.Hits[0]["completed"] != true {
		t.Fatalf("todo file search = %+v err=%v", fileRes.Hits, err)
	}

	// Scope privacy isolation: u1 must never see u2's SecretProject even via linked_page_ids.
	leakRes, err := SearchPages(sqlDB, idx, ctx, Options{Query: "SecretProject"})
	if err != nil || len(leakRes.Hits) != 0 {
		t.Fatalf("expected 0 hits for invisible user's page, got %+v err=%v", leakRes.Hits, err)
	}

	// WantedScope filter restricts results to kbActive only.
	kbCtx, _ := LoadScopeContext(sqlDB, "u1", nil, kbActive)
	kbRes, err := SearchPages(sqlDB, idx, kbCtx, Options{Query: "alpha"})
	if err != nil || len(kbRes.Hits) != 1 || kbRes.Hits[0]["id"] != "p_kb_act" || kbRes.Hits[0]["spaceId"] != kbActive {
		t.Fatalf("space-scoped search = %+v err=%v", kbRes.Hits, err)
	}
}

func explainPlan(t *testing.T, sqlDB *sql.DB, query string, args ...any) string {
	t.Helper()
	rows, err := sqlDB.Query("EXPLAIN QUERY PLAN "+query, args...)
	if err != nil {
		t.Fatalf("EXPLAIN QUERY PLAN failed: %v\nSQL: %s", err, query)
	}
	defer rows.Close()
	var lines []string
	for rows.Next() {
		var id, parent, notused int
		var detail string
		if err := rows.Scan(&id, &parent, &notused, &detail); err != nil {
			t.Fatalf("scan explain: %v", err)
		}
		lines = append(lines, detail)
	}
	return strings.Join(lines, " | ")
}

func TestExplainQueryPlanUsesFTS5AndIndexes(t *testing.T) {
	t.Parallel()
	sqlDB, idx := openTestDB(t)
	seedUser(t, sqlDB, "u1", "alice", "Alice")
	scope := "user:u1"

	for i := 0; i < 60; i++ {
		pid := fmt.Sprintf("page-%03d", i)
		putPage(t, sqlDB, scope, pid, fmt.Sprintf("文档标题%03d", i), nil)
		for j := 0; j < 4; j++ {
			putTextBlock(t, sqlDB, scope, pid, fmt.Sprintf("b%d", j), fmt.Sprintf("段落正文内容 笔记检索基准测试 %03d-%d", i, j), nil)
		}
	}
	_, _ = sqlDB.Exec(
		"INSERT INTO page_messages(id, scope, page_id, author_user_id, author_name, body, created_at) VALUES('cm1',?,'page-001','u1','Alice','聊天室检索性能验证','2026-01-01T00:00:00Z')",
		scope,
	)
	if err := idx.RebuildAll(); err != nil {
		t.Fatalf("RebuildAll: %v", err)
	}

	// 1) PagesInScopes must use search_pages PK index (no full table SCAN).
	pagesPlan := explainPlan(t, sqlDB, "SELECT page_id FROM search_pages WHERE scope IN (?)", scope)
	if strings.Contains(pagesPlan, "SCAN search_pages") {
		t.Errorf("PagesInScopes must not full-scan search_pages: %s", pagesPlan)
	}

	// 2) FindBlockMatches >=3 chars must use search_blocks_fts VIRTUAL TABLE INDEX.
	blocksPlan := explainPlan(t, sqlDB, `
		SELECT DISTINCT sb.scope, sb.page_id
		FROM search_blocks_fts
		JOIN search_blocks sb ON sb.rowid = search_blocks_fts.rowid
		WHERE search_blocks_fts.folded_text MATCH ?
		  AND sb.scope IN (?)
	`, FTSPhrase(FoldSearch("笔记检索")), scope)
	if !strings.Contains(blocksPlan, "search_blocks_fts VIRTUAL TABLE INDEX") || strings.Contains(blocksPlan, "SCAN sb") || !strings.Contains(blocksPlan, "SEARCH sb USING INTEGER PRIMARY KEY") {
		t.Errorf("FindBlockMatches >=3 chars must use FTS5 index without scanning search_blocks: %s", blocksPlan)
	}

	// 3) FindChatCandidates >=3 chars must use search_chat_fts VIRTUAL TABLE INDEX.
	chatPlan := explainPlan(t, sqlDB, `
		SELECT sc.message_id, sc.scope, sc.page_id, sc.created_at
		FROM search_chat_fts
		JOIN search_chat sc ON sc.rowid = search_chat_fts.rowid
		WHERE search_chat_fts.folded_text MATCH ?
		  AND sc.scope IN (?)
		ORDER BY sc.created_at DESC
	`, FTSPhrase(FoldSearch("性能验证")), scope)
	if !strings.Contains(chatPlan, "search_chat_fts VIRTUAL TABLE INDEX") || strings.Contains(chatPlan, "SCAN sc") || !strings.Contains(chatPlan, "SEARCH sc USING INTEGER PRIMARY KEY") {
		t.Errorf("FindChatCandidates >=3 chars must use FTS5 index without scanning search_chat: %s", chatPlan)
	}

	// 4) Lazy block loading must hit records_page expression index (no SCAN records).
	treePlan := explainPlan(t, sqlDB,
		"SELECT id, value FROM records WHERE scope=? AND collection='blocks' AND json_extract(value, '$.page')=?",
		scope, "page-001",
	)
	if !strings.Contains(treePlan, "records_page") || strings.Contains(treePlan, "SCAN records") {
		t.Errorf("loadPageBlockTree must use records_page index: %s", treePlan)
	}
}

func TestUnnamedPagesMultiPlaneAndConcurrentReads(t *testing.T) {
	t.Parallel()
	sqlDB, idx := openTestDB(t)
	seedUser(t, sqlDB, "u1", "alice", "Alice")
	scope := "user:u1"
	shared := "space_team"
	seedSpace(t, sqlDB, shared, "团队空间", "u1", []string{"u1"}, false, false)

	// Unnamed page whose first line starts with "星河" -> ranked 0 (prefix).
	putPage(t, sqlDB, scope, "p_unnamed", "", map[string]any{"updated_at": "2026-01-03T00:00:00Z"})
	putTextBlock(t, sqlDB, scope, "p_unnamed", "b1", "星河第一行自动标题", nil)

	// Empty unnamed page -> matches "untitled".
	putPage(t, sqlDB, scope, "p_empty", "", map[string]any{"updated_at": "2026-01-01T00:00:00Z"})

	// Unhomed orphan page (parent_id points to non-existent page and not shared) -> filtered out by withoutUnhomed.
	putPage(t, sqlDB, scope, "p_orphan", "星河孤儿页", map[string]any{"parent_id": "missing_parent"})

	// Shared space root + child page (admitted via share_space_id frontier).
	putPage(t, sqlDB, shared, "p_shared_root", "星河共享根", map[string]any{"share_space_id": shared, "updated_at": "2026-01-02T00:00:00Z"})
	putPage(t, sqlDB, shared, "p_shared_child", "星河共享子页", map[string]any{"parent_id": "p_shared_root", "updated_at": "2026-01-04T00:00:00Z"})

	ctx, err := LoadScopeContext(sqlDB, "u1", nil, "")
	if err != nil {
		t.Fatalf("LoadScopeContext: %v", err)
	}

	res, err := SearchPages(sqlDB, idx, ctx, Options{Query: "星河"})
	if err != nil {
		t.Fatalf("SearchPages 星河: %v", err)
	}
	got := hitIDs(res)
	want := []string{"p_shared_child", "p_unnamed", "p_shared_root"}
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("multi-plane unnamed search = %v, want %v (orphan must be excluded)", got, want)
	}
	if res.Hits[0]["crumb"] != "星河共享根" || res.Hits[0]["space"] != "团队空间" {
		t.Errorf("expected shared child crumb/space, got %+v", res.Hits[0])
	}

	untitled, err := SearchPages(sqlDB, idx, ctx, Options{Query: "untitl"})
	if err != nil || len(untitled.Hits) != 1 || untitled.Hits[0]["id"] != "p_empty" || untitled.Hits[0]["title"] != "Untitled" {
		t.Fatalf("untitled search = %+v (err=%v)", untitled.Hits, err)
	}

	// Concurrent reads + Sync + RebuildAll under -race.
	errCh := make(chan error, 8)
	for g := 0; g < 6; g++ {
		go func(i int) {
			if i == 0 {
				errCh <- idx.RebuildAll()
				return
			}
			r, e := SearchPages(sqlDB, idx, ctx, Options{Query: "星河"})
			if e != nil {
				errCh <- e
				return
			}
			if len(r.Hits) != 3 {
				errCh <- fmt.Errorf("concurrent search got %d hits, want 3", len(r.Hits))
				return
			}
			errCh <- nil
		}(g)
	}
	for g := 0; g < 6; g++ {
		if e := <-errCh; e != nil {
			t.Fatalf("concurrent search error: %v", e)
		}
	}
}
