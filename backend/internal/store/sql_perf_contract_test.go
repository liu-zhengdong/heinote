package store

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"encoding/json"
	"fmt"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/collab"
	"github.com/liu-zhengdong/heinote/backend/internal/db"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/search"
	"modernc.org/sqlite"
)

type executedSQL struct {
	SQL  string
	Args []any
}

type queryLog struct {
	mu      sync.Mutex
	queries []executedSQL
	paused  bool
}

func (l *queryLog) record(query string, args []driver.NamedValue) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.paused {
		return
	}
	vals := make([]any, len(args))
	for i, a := range args {
		vals[i] = a.Value
	}
	l.queries = append(l.queries, executedSQL{SQL: query, Args: vals})
}

func (l *queryLog) reset() {
	l.mu.Lock()
	l.queries = nil
	l.mu.Unlock()
}

func (l *queryLog) snapshot() []executedSQL {
	l.mu.Lock()
	defer l.mu.Unlock()
	out := make([]executedSQL, len(l.queries))
	copy(out, l.queries)
	return out
}

func (l *queryLog) explain(t *testing.T, sqlDB *sql.DB, query string, args []any) string {
	t.Helper()
	l.mu.Lock()
	l.paused = true
	l.mu.Unlock()
	defer func() {
		l.mu.Lock()
		l.paused = false
		l.mu.Unlock()
	}()

	rows, err := sqlDB.Query("EXPLAIN QUERY PLAN "+query, args...)
	if err != nil {
		t.Fatalf("EXPLAIN QUERY PLAN failed for %q: %v", query, err)
	}
	defer rows.Close()

	var details []string
	for rows.Next() {
		var id, parent, notused int
		var detail string
		if err := rows.Scan(&id, &parent, &notused, &detail); err != nil {
			t.Fatalf("scan explain row: %v", err)
		}
		details = append(details, detail)
	}
	return strings.Join(details, "\n")
}

var (
	perfDriverOnce sync.Once
	perfLogs       sync.Map // key -> *queryLog
	perfLogSeq     atomic.Int64
)

type countingDriver struct{ base sqlite.Driver }

func (d *countingDriver) Open(name string) (driver.Conn, error) {
	idx := strings.IndexByte(name, '|')
	if idx <= 0 {
		return d.base.Open(name)
	}
	key, dsn := name[:idx], name[idx+1:]
	raw, err := d.base.Open(dsn)
	if err != nil {
		return nil, err
	}
	v, _ := perfLogs.Load(key)
	log, _ := v.(*queryLog)
	return &countingConn{Conn: raw, log: log}, nil
}

type countingConn struct {
	driver.Conn
	log *queryLog
}

func (c *countingConn) Prepare(query string) (driver.Stmt, error) {
	st, err := c.Conn.Prepare(query)
	if err != nil {
		return nil, err
	}
	return &countingStmt{Stmt: st, query: query, log: c.log}, nil
}

func (c *countingConn) PrepareContext(ctx context.Context, query string) (driver.Stmt, error) {
	var st driver.Stmt
	var err error
	if pc, ok := c.Conn.(driver.ConnPrepareContext); ok {
		st, err = pc.PrepareContext(ctx, query)
	} else {
		st, err = c.Conn.Prepare(query)
	}
	if err != nil {
		return nil, err
	}
	return &countingStmt{Stmt: st, query: query, log: c.log}, nil
}

func (c *countingConn) BeginTx(ctx context.Context, opts driver.TxOptions) (driver.Tx, error) {
	if bt, ok := c.Conn.(driver.ConnBeginTx); ok {
		return bt.BeginTx(ctx, opts)
	}
	return c.Conn.Begin() //nolint:staticcheck // fallback for drivers without BeginTx
}

func (c *countingConn) ExecContext(ctx context.Context, query string, args []driver.NamedValue) (driver.Result, error) {
	ec, ok := c.Conn.(driver.ExecerContext)
	if !ok {
		return nil, driver.ErrSkip
	}
	res, err := ec.ExecContext(ctx, query, args)
	if err != driver.ErrSkip && c.log != nil {
		c.log.record(query, args)
	}
	return res, err
}

func (c *countingConn) QueryContext(ctx context.Context, query string, args []driver.NamedValue) (driver.Rows, error) {
	qc, ok := c.Conn.(driver.QueryerContext)
	if !ok {
		return nil, driver.ErrSkip
	}
	rows, err := qc.QueryContext(ctx, query, args)
	if err != driver.ErrSkip && c.log != nil {
		c.log.record(query, args)
	}
	return rows, err
}

type countingStmt struct {
	driver.Stmt
	query string
	log   *queryLog
}

func (s *countingStmt) ExecContext(ctx context.Context, args []driver.NamedValue) (driver.Result, error) {
	if s.log != nil {
		s.log.record(s.query, args)
	}
	if ec, ok := s.Stmt.(driver.StmtExecContext); ok {
		return ec.ExecContext(ctx, args)
	}
	vals := make([]driver.Value, len(args))
	for i, a := range args {
		vals[i] = a.Value
	}
	return s.Stmt.Exec(vals) //nolint:staticcheck // fallback for drivers without StmtExecContext
}

func (s *countingStmt) QueryContext(ctx context.Context, args []driver.NamedValue) (driver.Rows, error) {
	if s.log != nil {
		s.log.record(s.query, args)
	}
	if qc, ok := s.Stmt.(driver.StmtQueryContext); ok {
		return qc.QueryContext(ctx, args)
	}
	vals := make([]driver.Value, len(args))
	for i, a := range args {
		vals[i] = a.Value
	}
	return s.Stmt.Query(vals) //nolint:staticcheck // fallback for drivers without StmtQueryContext
}

type scaleFixture struct {
	store         *Store
	actor         Actor
	scope         string
	hotPageID     string
	parentPageID  string
	samplePageIDs []string
	qlog          *queryLog
}

func openCountedStore(t *testing.T) (*Store, *queryLog) {
	t.Helper()
	perfDriverOnce.Do(func() {
		sql.Register("sqlite-perf-contract", &countingDriver{})
	})
	dir := t.TempDir()
	if err := db.MigrateDatabase(dir); err != nil {
		t.Fatalf("MigrateDatabase: %v", err)
	}
	key := fmt.Sprintf("log-%d", perfLogSeq.Add(1))
	qlog := &queryLog{paused: true}
	perfLogs.Store(key, qlog)
	t.Cleanup(func() { perfLogs.Delete(key) })

	dbPath := filepath.Join(dir, "notes.sqlite")
	dsn := fmt.Sprintf("file:%s?_pragma=journal_mode(WAL)&_pragma=foreign_keys(1)&_pragma=busy_timeout(5000)", dbPath)
	sqlDB, err := sql.Open("sqlite-perf-contract", key+"|"+dsn)
	if err != nil {
		t.Fatalf("sql.Open counted: %v", err)
	}
	sqlDB.SetMaxOpenConns(1)
	sqlDB.SetMaxIdleConns(1)
	if err := db.InitSchema(sqlDB); err != nil {
		_ = sqlDB.Close()
		t.Fatalf("InitSchema: %v", err)
	}
	fs, err := NewFileStore(sqlDB, dir)
	if err != nil {
		_ = sqlDB.Close()
		t.Fatalf("NewFileStore: %v", err)
	}
	st := &Store{
		DB:       sqlDB,
		DataDir:  dir,
		DBEpoch:  "perf-epoch",
		Files:    fs,
		presence: make(map[string]map[string]presenceEntry),
	}
	st.Collab = collab.NewStore(sqlDB, collab.StoreCallbacks{
		Transaction: st.Transaction,
		Revision:    PageRevision,
		Validate:    validateStrictFields,
	})
	st.Search = search.NewIndex(sqlDB)
	t.Cleanup(func() { _ = st.Close() })
	return st, qlog
}

func seedScaleFixture(t *testing.T, count int) *scaleFixture {
	t.Helper()
	st, qlog := openCountedStore(t)
	now := time.Now().UTC().Format(time.RFC3339Nano)
	userID := fmt.Sprintf("u-%d", count)
	displayName := fmt.Sprintf("User %d", count)
	if _, err := st.DB.Exec(
		"INSERT INTO users(id,handle,display_name,password,site_role,created_at) VALUES(?,?,?,?,?,?)",
		userID, fmt.Sprintf("user_%d", count), displayName, "not-used", "admin", now,
	); err != nil {
		t.Fatalf("insert user: %v", err)
	}
	actor := Actor{
		User: User{ID: userID, Handle: fmt.Sprintf("user_%d", count), DisplayName: displayName, SiteRole: "admin"},
	}
	scope := "user:" + userID
	parentPageID := fmt.Sprintf("parent-%d", count)
	hotPageID := fmt.Sprintf("hot-%d", count)
	samplePageIDs := make([]string, 0, 5)

	st.QuotaSuspended = true
	err := st.Transaction(func(tx *sql.Tx) error {
		if err := st.putQ(tx, scope, "pages", parentPageID, Row{
			"id": parentPageID, "title_content": []any{Row{"text": "Parent Root"}},
			"icon": "", "kind": "document",
			"created_at": now, "updated_at": now, "created_by": displayName, "updated_by": displayName,
		}); err != nil {
			return err
		}
		for i := 0; i < count; i++ {
			pageID := fmt.Sprintf("page-%d-%04d", count, i)
			if i == 0 {
				pageID = hotPageID
			}
			if i < 5 {
				samplePageIDs = append(samplePageIDs, pageID)
			}
			kind := "document"
			if i%5 == 0 {
				kind = "memo"
			} else if i%7 == 0 {
				kind = "todo"
			}
			var parentVal any
			if i%2 == 0 {
				parentVal = parentPageID
			}
			var completedVal any
			if kind == "todo" && i%14 == 0 {
				completedVal = now
			}
			if err := st.putQ(tx, scope, "pages", pageID, Row{
				"id": pageID, "title_content": []any{Row{"text": fmt.Sprintf("Scale Note %d needle_token", i)}},
				"icon": "", "kind": kind, "parent_id": parentVal, "completed_at": completedVal,
				"created_at": now, "updated_at": now, "created_by": displayName, "updated_by": displayName,
			}); err != nil {
				return err
			}
			bid := fmt.Sprintf("%d_%s_b0", len(pageID), pageID)
			if err := st.putQ(tx, scope, "blocks", bid, Row{
				"id": bid, "page": pageID, "kind": "text", "order": 1024,
				"content": []any{Row{"text": fmt.Sprintf("Body paragraph %d with unique_scale_marker and shared_fts_keyword", i)}},
			}); err != nil {
				return err
			}
		}
		for b := 1; b <= count; b++ {
			bid := fmt.Sprintf("%d_%s_b%04d", len(hotPageID), hotPageID, b)
			if err := st.putQ(tx, scope, "blocks", bid, Row{
				"id": bid, "page": hotPageID, "kind": "text", "order": (b + 1) * 1024,
				"content": []any{Row{"text": fmt.Sprintf("Hot page block %d containing shared_fts_keyword", b)}},
			}); err != nil {
				return err
			}
		}
		return nil
	})
	st.QuotaSuspended = false
	if err != nil {
		t.Fatalf("seed fixture: %v", err)
	}
	if err := st.Search.Sync([]string{scope}); err != nil {
		t.Fatalf("search sync: %v", err)
	}
	qlog.mu.Lock()
	qlog.paused = false
	qlog.queries = nil
	qlog.mu.Unlock()

	return &scaleFixture{
		store:         st,
		actor:         actor,
		scope:         scope,
		hotPageID:     hotPageID,
		parentPageID:  parentPageID,
		samplePageIDs: samplePageIDs,
		qlog:          qlog,
	}
}

func TestSQLPerfO1QueryCountAndIndexedPlans(t *testing.T) {
	t.Parallel()
	small := seedScaleFixture(t, 20)
	large := seedScaleFixture(t, 200)

	type probe struct {
		name            string
		maxQueries      int
		expectRowGrowth bool
		mustContainPlan []string
		forbidPlan      []string
		run             func(f *scaleFixture) (int, error)
	}

	probes := []probe{
		{
			name:            "BlocksOfQ (single page via records_page expression index)",
			maxQueries:      1,
			expectRowGrowth: true,
			mustContainPlan: []string{"records_page"},
			forbidPlan:      []string{"SCAN records"},
			run: func(f *scaleFixture) (int, error) {
				rows, err := f.store.BlocksOfQ(f.store.DB, f.scope, f.hotPageID)
				return len(rows), err
			},
		},
		{
			name:            "RecordsSincePages cold load (PK + records_page index)",
			maxQueries:      4,
			expectRowGrowth: true,
			mustContainPlan: []string{"records_page"},
			forbidPlan:      []string{"SCAN records"},
			run: func(f *scaleFixture) (int, error) {
				d, err := f.store.RecordsSincePages(f.scope, "blocks", []string{f.hotPageID}, 0)
				return len(d.Rows), err
			},
		},
		{
			name:            "RecordsColdPagesRawJSON cold load (zero JSON churn + index)",
			maxQueries:      2,
			expectRowGrowth: true,
			mustContainPlan: []string{"records_page"},
			forbidPlan:      []string{"SCAN records"},
			run: func(f *scaleFixture) (int, error) {
				raw, err := f.store.RecordsColdPagesRawJSON(f.scope, "blocks", []string{f.hotPageID})
				return len(raw), err
			},
		},
		{
			name:            "RecordsByIDs (batched IN lookup via PK)",
			maxQueries:      1,
			expectRowGrowth: false,
			forbidPlan:      []string{"SCAN records"},
			run: func(f *scaleFixture) (int, error) {
				rows, err := f.store.RecordsByIDs(f.scope, "pages", f.samplePageIDs)
				return len(rows), err
			},
		},
		{
			name:            "RecordsQ pages (metadata list without scanning blocks)",
			maxQueries:      1,
			expectRowGrowth: true,
			forbidPlan:      []string{"SCAN records"},
			run: func(f *scaleFixture) (int, error) {
				rows, err := f.store.RecordsQ(f.store.DB, f.scope, "pages")
				return len(rows), err
			},
		},
		{
			name:            "Search.PagesInScopes (indexed scope scan)",
			maxQueries:      1,
			expectRowGrowth: true,
			mustContainPlan: []string{"search_pages"},
			forbidPlan:      []string{"SCAN search_pages"},
			run: func(f *scaleFixture) (int, error) {
				rows, err := f.store.Search.PagesInScopes([]string{f.scope})
				return len(rows), err
			},
		},
		{
			name:            "Search.FindBlockMatches (FTS5 trigram index)",
			maxQueries:      1,
			expectRowGrowth: true,
			mustContainPlan: []string{"search_blocks_fts"},
			forbidPlan:      []string{"SCAN search_blocks"},
			run: func(f *scaleFixture) (int, error) {
				m, err := f.store.Search.FindBlockMatches([]string{f.scope}, "shared_fts_keyword")
				return len(m.TextKeys), err
			},
		},
		{
			name:            "CollabSnapshot (page snapshot via bounded ops window)",
			maxQueries:      10,
			expectRowGrowth: true,
			forbidPlan:      []string{"SCAN records", "USE TEMP B-TREE FOR ORDER BY"},
			run: func(f *scaleFixture) (int, error) {
				snap, err := f.store.CollabSnapshot(f.actor, "personal", f.hotPageID)
				if err != nil {
					return 0, err
				}
				return len(snap.Records.Blocks), nil
			},
		},
	}

	for _, p := range probes {
		small.qlog.reset()
		smallRows, err := p.run(small)
		if err != nil {
			t.Fatalf("[%s] small run failed: %v", p.name, err)
		}
		smallQueries := small.qlog.snapshot()

		large.qlog.reset()
		largeRows, err := p.run(large)
		if err != nil {
			t.Fatalf("[%s] large run failed: %v", p.name, err)
		}
		largeQueries := large.qlog.snapshot()

		if smallRows == 0 || largeRows == 0 {
			t.Fatalf("[%s] returned 0 rows (small=%d, large=%d)", p.name, smallRows, largeRows)
		}
		if p.expectRowGrowth && largeRows <= smallRows {
			t.Fatalf("[%s] expected largeRows (%d) > smallRows (%d)", p.name, largeRows, smallRows)
		}
		if len(largeQueries) != len(smallQueries) {
			t.Fatalf("[%s] N+1 scale regression: 20x ran %d queries, 200x ran %d queries", p.name, len(smallQueries), len(largeQueries))
		}
		if len(largeQueries) < 1 || len(largeQueries) > p.maxQueries {
			t.Fatalf("[%s] query count %d exceeded budget %d", p.name, len(largeQueries), p.maxQueries)
		}

		var combinedPlans []string
		for _, q := range largeQueries {
			if !strings.HasPrefix(strings.ToUpper(strings.TrimSpace(q.SQL)), "SELECT") {
				continue
			}
			plan := large.qlog.explain(t, large.store.DB, q.SQL, q.Args)
			combinedPlans = append(combinedPlans, fmt.Sprintf("SQL: %s\nPLAN:\n%s", strings.TrimSpace(q.SQL), plan))
			for _, bad := range p.forbidPlan {
				if strings.Contains(strings.ToUpper(plan), strings.ToUpper(bad)) {
					t.Fatalf("[%s] forbidden query plan %q:\nSQL: %s\nPLAN:\n%s", p.name, bad, q.SQL, plan)
				}
			}
		}
		allPlans := strings.Join(combinedPlans, "\n---\n")
		for _, expected := range p.mustContainPlan {
			if !strings.Contains(allPlans, expected) {
				t.Fatalf("[%s] expected plan to reference %q, got:\n%s", p.name, expected, allPlans)
			}
		}
	}
}

func TestSQLPerfExpressionIndexesActive(t *testing.T) {
	t.Parallel()
	f := seedScaleFixture(t, 40)
	checks := []struct {
		label string
		sql   string
		args  []any
		index string
	}{
		{
			label: "children by parent_id",
			sql:   "SELECT id,value FROM records WHERE scope=? AND collection='pages' AND json_extract(value,'$.parent_id')=?",
			args:  []any{f.scope, f.parentPageID},
			index: "records_parent",
		},
		{
			label: "memos ordered by created_at",
			sql:   "SELECT id,value FROM records WHERE scope=? AND collection='pages' AND json_extract(value,'$.kind')='memo' ORDER BY json_extract(value,'$.created_at') DESC LIMIT 20",
			args:  []any{f.scope},
			index: "records_memo_kind",
		},
		{
			label: "todos filtered by completed_at",
			sql:   "SELECT id,value FROM records WHERE scope=? AND collection='pages' AND json_extract(value,'$.kind')='todo' AND json_extract(value,'$.completed_at') IS NULL",
			args:  []any{f.scope},
			index: "records_todo_completed",
		},
	}

	for _, c := range checks {
		plan := f.qlog.explain(t, f.store.DB, c.sql, c.args)
		if !strings.Contains(plan, c.index) {
			t.Fatalf("[%s] expected index %q, got:\n%s", c.label, c.index, plan)
		}
		if strings.Contains(strings.ToUpper(plan), "USE TEMP B-TREE FOR ORDER BY") {
			t.Fatalf("[%s] unexpected temp B-tree sort:\n%s", c.label, plan)
		}
	}
}

func TestSQLPerfBlockMatchesBitmaskAndRawJSONParity(t *testing.T) {
	t.Parallel()
	f := seedScaleFixture(t, 5)
	st, scope := f.store, f.scope
	now := time.Now().UTC().Format(time.RFC3339Nano)

	st.QuotaSuspended = true
	err := st.Transaction(func(tx *sql.Tx) error {
		for _, pid := range []string{"p-both", "p-file-only", `p-quote"\中文`} {
			if err := st.putQ(tx, scope, "pages", pid, Row{
				"id": pid, "title_content": []any{Row{"text": pid}},
				"icon": "", "kind": "document",
				"created_at": now, "updated_at": now, "created_by": "User", "updated_by": "User",
			}); err != nil {
				return err
			}
		}
		blocks := []struct {
			id  string
			row Row
		}{
			{"6_p-both_t1", Row{"id": "6_p-both_t1", "page": "p-both", "kind": "text", "order": 1024, "content": []any{Row{"text": "first zx_tok hit"}}}},
			{"6_p-both_t2", Row{"id": "6_p-both_t2", "page": "p-both", "kind": "text", "order": 2048, "content": []any{Row{"text": "second zx_tok hit"}}}},
			{"6_p-both_f1", Row{"id": "6_p-both_f1", "page": "p-both", "kind": "file", "order": 3072, "content": []any{}, "file": Row{"name": "report_zx_tok.pdf"}}},
			{"11_p-file-only_f1", Row{"id": "11_p-file-only_f1", "page": "p-file-only", "kind": "file", "order": 1024, "content": []any{}, "file": Row{"name": "only_zx_tok.png"}}},
		}
		for _, b := range blocks {
			if err := st.putQ(tx, scope, "blocks", b.id, b.row); err != nil {
				return err
			}
		}
		return nil
	})
	st.QuotaSuspended = false
	if err != nil {
		t.Fatalf("seed contract records: %v", err)
	}
	if err := st.Search.Sync([]string{scope}); err != nil {
		t.Fatalf("sync search: %v", err)
	}

	sortedKeys := func(m map[string]struct{}) []string {
		out := make([]string, 0, len(m))
		for k := range m {
			out = append(out, k)
		}
		sort.Strings(out)
		return out
	}
	bothKey := scope + "\x00p-both"
	fileKey := scope + "\x00p-file-only"
	wantBothAndFile := []string{bothKey, fileKey}
	sort.Strings(wantBothAndFile)

	for _, q := range []string{"zx_tok", "zx"} {
		res, err := st.Search.FindBlockMatches([]string{scope}, q)
		if err != nil {
			t.Fatalf("FindBlockMatches(%q): %v", q, err)
		}
		if got := sortedKeys(res.TextKeys); !reflect.DeepEqual(got, []string{bothKey}) {
			t.Fatalf("textKeys(%q) = %v, want [%s]", q, got, bothKey)
		}
		if got := sortedKeys(res.FileKeys); !reflect.DeepEqual(got, wantBothAndFile) {
			t.Fatalf("fileKeys(%q) = %v, want %v", q, got, wantBothAndFile)
		}
		noFiles, err := st.Search.FindBlockMatchedPageKeys([]string{scope}, q, false)
		if err != nil {
			t.Fatalf("FindBlockMatchedPageKeys(%q, false): %v", q, err)
		}
		if got := sortedKeys(noFiles); !reflect.DeepEqual(got, []string{bothKey}) {
			t.Fatalf("noFiles(%q) = %v, want [%s]", q, got, bothKey)
		}
		withFiles, err := st.Search.FindBlockMatchedPageKeys([]string{scope}, q, true)
		if err != nil {
			t.Fatalf("FindBlockMatchedPageKeys(%q, true): %v", q, err)
		}
		if got := sortedKeys(withFiles); !reflect.DeepEqual(got, wantBothAndFile) {
			t.Fatalf("withFiles(%q) = %v, want %v", q, got, wantBothAndFile)
		}
	}

	emptyRaw, err := st.RecordsRawJSON(scope, "versions")
	if err != nil || emptyRaw != "[]" {
		t.Fatalf("RecordsRawJSON(versions) = %q, err=%v; want []", emptyRaw, err)
	}
	rawPages, err := st.RecordsRawJSON(scope, "pages", "memo", "todo")
	if err != nil {
		t.Fatalf("RecordsRawJSON(pages): %v", err)
	}
	typedPages, err := st.RecordsQ(st.DB, scope, "pages", "memo", "todo")
	if err != nil {
		t.Fatalf("RecordsQ(pages): %v", err)
	}
	var parsedFromRaw []RecordRow
	if err := json.Unmarshal([]byte(rawPages), &parsedFromRaw); err != nil {
		t.Fatalf("unmarshal RecordsRawJSON: %v", err)
	}
	if !reflect.DeepEqual(parsedFromRaw, typedPages) {
		t.Fatalf("RecordsRawJSON mismatch with RecordsQ:\nraw=%d rows, typed=%d rows", len(parsedFromRaw), len(typedPages))
	}

	rawBlocks, err := st.RecordsColdPagesRawJSON(scope, "blocks", []string{"p-both"})
	if err != nil {
		t.Fatalf("RecordsColdPagesRawJSON: %v", err)
	}
	typedDelta, err := st.RecordsSincePages(scope, "blocks", []string{"p-both"}, 0)
	if err != nil {
		t.Fatalf("RecordsSincePages: %v", err)
	}
	var parsedDelta RecordsDelta
	if err := json.Unmarshal([]byte(rawBlocks), &parsedDelta); err != nil {
		t.Fatalf("unmarshal RecordsColdPagesRawJSON: %v", err)
	}
	sort.Slice(parsedDelta.Rows, func(i, j int) bool { return parsedDelta.Rows[i].ID < parsedDelta.Rows[j].ID })
	sort.Slice(typedDelta.Rows, func(i, j int) bool { return typedDelta.Rows[i].ID < typedDelta.Rows[j].ID })
	if !reflect.DeepEqual(parsedDelta, typedDelta) {
		t.Fatalf("RecordsColdPagesRawJSON mismatch with RecordsSincePages:\ngot=%+v\nwant=%+v", parsedDelta, typedDelta)
	}
}

func TestResolveSessionThrottlesActivityWrites(t *testing.T) {
	t.Parallel()
	st, err := Open(t.TempDir())
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	const userID = "u-throttle"
	const rawToken = "sess-raw-token-123"
	tokenHash := httpx.SHA256Hex(rawToken)
	now := httpx.NowISO()
	expires := time.Now().Add(24 * time.Hour).UnixMilli()

	if _, err := st.DB.Exec(
		"INSERT INTO users(id,handle,display_name,password,site_role,created_at) VALUES(?,?,?,?,?,?)",
		userID, "throttle", "Throttle User", "pw", "user", now,
	); err != nil {
		t.Fatalf("insert user: %v", err)
	}
	if _, err := st.DB.Exec(
		"INSERT INTO sessions(hash,user_id,expires,created_at) VALUES(?,?,?,?)",
		tokenHash, userID, expires, now,
	); err != nil {
		t.Fatalf("insert session: %v", err)
	}
	if _, err := st.DB.Exec(
		"INSERT INTO avatars(user_id,path) VALUES(?,?)",
		userID, "avatars/u-throttle.webp",
	); err != nil {
		t.Fatalf("insert avatar: %v", err)
	}

	u1, h1 := st.ResolveSessionByRawToken(rawToken)
	if u1 == nil || h1 != tokenHash || u1.AvatarURL == nil || *u1.AvatarURL == "" {
		t.Fatalf("first resolve failed: user=%+v hash=%q", u1, h1)
	}
	var hitsAfterFirst int
	if err := st.DB.QueryRow("SELECT web_hits FROM user_daily_activity WHERE user_id=?", userID).Scan(&hitsAfterFirst); err != nil {
		t.Fatalf("query activity after first resolve: %v", err)
	}
	if hitsAfterFirst != 1 {
		t.Fatalf("expected web_hits=1 after first resolve, got %d", hitsAfterFirst)
	}

	// Repeated reads within the throttle window must not issue redundant SQLite writes.
	for i := 0; i < 10; i++ {
		u, _ := st.ResolveSessionByRawToken(rawToken)
		if u == nil || u.AvatarURL == nil || *u.AvatarURL != *u1.AvatarURL {
			t.Fatalf("repeat resolve %d returned unexpected user: %+v", i, u)
		}
	}
	var hitsAfterRepeat int
	if err := st.DB.QueryRow("SELECT web_hits FROM user_daily_activity WHERE user_id=?", userID).Scan(&hitsAfterRepeat); err != nil {
		t.Fatalf("query activity after repeat resolves: %v", err)
	}
	if hitsAfterRepeat != 1 {
		t.Fatalf("expected throttled web_hits=1 after repeat resolves, got %d", hitsAfterRepeat)
	}
}
