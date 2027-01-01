package store

import (
	"fmt"
	"testing"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/collab"
	"github.com/liu-zhengdong/heinote/backend/internal/search"
)

type benchFixture struct {
	st        *Store
	userID    string
	scope     string
	hotPageID string
	actor     collab.Actor
	scopeCtx  search.ScopeContext
}

func setupBenchFixture(b *testing.B) *benchFixture {
	b.Helper()
	st, err := Open(b.TempDir())
	if err != nil {
		b.Fatalf("store.Open: %v", err)
	}
	b.Cleanup(func() { _ = st.Close() })

	now := time.Now().UTC().Format(time.RFC3339Nano)
	const userID = "bench-user"
	const scope = "user:" + userID
	const hotPageID = "bench-hot-page"

	if _, err := st.DB.Exec(
		"INSERT INTO users(id,handle,display_name,password,site_role,created_at) VALUES(?,?,?,?,?,?)",
		userID, "bench", "Bench User", "unused", "admin", now,
	); err != nil {
		b.Fatalf("insert user: %v", err)
	}

	tx, err := st.DB.Begin()
	if err != nil {
		b.Fatalf("begin seed tx: %v", err)
	}
	for i := 0; i < 300; i++ {
		pageID := hotPageID
		if i > 0 {
			pageID = fmt.Sprintf("bench-page-%04d", i)
		}
		kind := "document"
		if i%10 == 0 {
			kind = "memo"
		}
		if err := st.putQ(tx, scope, "pages", pageID, Row{
			"id":            pageID,
			"title_content": []any{Row{"text": fmt.Sprintf("Benchmark Note %d Architecture Spec", i)}},
			"icon":          "",
			"kind":          kind,
			"created_at":    now,
			"updated_at":    now,
			"created_by":    "Bench User",
			"updated_by":    "Bench User",
		}); err != nil {
			_ = tx.Rollback()
			b.Fatalf("seed page %d: %v", i, err)
		}
		blockID := fmt.Sprintf("%d_%s_b0", len(pageID), pageID)
		if err := st.putQ(tx, scope, "blocks", blockID, Row{
			"id":      "b0",
			"page":    pageID,
			"kind":    "text",
			"order":   1024,
			"content": []any{Row{"text": fmt.Sprintf("Paragraph %d discussing sqlite_trigram_query and semantic collaboration.", i)}},
		}); err != nil {
			_ = tx.Rollback()
			b.Fatalf("seed block %s: %v", blockID, err)
		}
	}
	for j := 1; j <= 200; j++ {
		bareID := fmt.Sprintf("b%04d", j)
		blockID := fmt.Sprintf("%d_%s_%s", len(hotPageID), hotPageID, bareID)
		if err := st.putQ(tx, scope, "blocks", blockID, Row{
			"id":      bareID,
			"page":    hotPageID,
			"kind":    "text",
			"order":   (j + 1) * 1024,
			"content": []any{Row{"text": fmt.Sprintf("Hot page block %d with rich markdown content and sqlite_trigram_query token.", j)}},
		}); err != nil {
			_ = tx.Rollback()
			b.Fatalf("seed hot block %s: %v", blockID, err)
		}
	}
	if err := tx.Commit(); err != nil {
		b.Fatalf("commit seed tx: %v", err)
	}

	if err := st.Search.Sync([]string{scope}, scope); err != nil {
		b.Fatalf("search sync: %v", err)
	}
	scopeCtx, err := search.LoadScopeContext(st.DB, userID, nil, "")
	if err != nil {
		b.Fatalf("load scope ctx: %v", err)
	}

	return &benchFixture{
		st:        st,
		userID:    userID,
		scope:     scope,
		hotPageID: hotPageID,
		actor:     collab.Actor{UserID: userID},
		scopeCtx:  scopeCtx,
	}
}

func BenchmarkSQLiteListPages300(b *testing.B) {
	f := setupBenchFixture(b)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		raw, err := f.st.RecordsRawJSON(f.scope, "pages", "memo", "todo")
		if err != nil {
			b.Fatal(err)
		}
		if len(raw) < 1000 {
			b.Fatalf("unexpected raw length: %d", len(raw))
		}
	}
}

func BenchmarkSQLiteLoadPageBlocks200(b *testing.B) {
	f := setupBenchFixture(b)
	pages := []string{f.hotPageID}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		raw, err := f.st.RecordsColdPagesRawJSON(f.scope, "blocks", pages)
		if err != nil {
			b.Fatal(err)
		}
		if len(raw) < 10000 {
			b.Fatalf("unexpected raw blocks length: %d", len(raw))
		}
	}
}

func BenchmarkFTS5Search300Pages(b *testing.B) {
	f := setupBenchFixture(b)
	scopes := []string{f.scope}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		hits, err := f.st.Search.FindBlockMatches(scopes, "sqlite_trigram_query")
		if err != nil {
			b.Fatal(err)
		}
		if len(hits.TextKeys) < 200 {
			b.Fatalf("unexpected fts hits: %d", len(hits.TextKeys))
		}
	}
}

func BenchmarkSearchPages300(b *testing.B) {
	f := setupBenchFixture(b)
	opts := search.Options{Query: "sqlite_trigram_query", Limit: 50}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		res, err := search.SearchPages(f.st.DB, f.st.Search, f.scopeCtx, opts)
		if err != nil {
			b.Fatal(err)
		}
		if res.Total < 200 {
			b.Fatalf("unexpected total hits: %d", res.Total)
		}
	}
}

func BenchmarkCollabSnapshot200Blocks(b *testing.B) {
	f := setupBenchFixture(b)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		snap, err := f.st.Collab.Snapshot(f.actor, "personal", f.hotPageID)
		if err != nil {
			b.Fatal(err)
		}
		if len(snap.Records.Blocks) < 200 {
			b.Fatalf("unexpected snapshot blocks: %d", len(snap.Records.Blocks))
		}
	}
}
