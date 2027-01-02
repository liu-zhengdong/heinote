package collab_test

import (
	"encoding/json"
	"errors"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/collab"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/ot"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

type fixture struct {
	*collab.CollaborationStore
	db         *store.Store
	alice, bob collab.Actor
}

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}
func code(t *testing.T, err error, want string) {
	t.Helper()
	var e *httpx.APIError
	if !errors.As(err, &e) || e.Code != want {
		t.Fatalf("want %s, got %v", want, err)
	}
}

func (f *fixture) exec(t *testing.T, query string, args ...any) {
	t.Helper()
	_, err := f.db.DB.Exec(query, args...)
	must(t, err)
}

func setup(t *testing.T) *fixture {
	t.Helper()
	db, err := store.Open(t.TempDir())
	must(t, err)
	t.Cleanup(func() { must(t, db.Close()) })
	cs := collab.NewStore(db.DB, collab.StoreCallbacks{Transaction: db.Transaction, Revision: store.PageRevision,
		Validate: func(_ string, row ot.Record) error {
			if row["id"] == nil {
				return errors.New("missing id")
			}
			return nil
		}})
	f := &fixture{cs, db, collab.Actor{UserID: "a", Author: "甲"}, collab.Actor{UserID: "b", Author: "乙"}}
	f.exec(t, `INSERT INTO users(id,handle,display_name,password,site_role) VALUES ('a','a','甲','','admin'),('b','b','乙','','user');
 INSERT INTO spaces VALUES ('team','团队','a');
 INSERT INTO members VALUES ('team','a','owner'),('team','b','editor')`)
	for _, id := range []string{"p", "页😀"} {
		f.put(t, "team", "pages", id, ot.Record{"id": id, "kind": "document", "title_content": runs("页"), "share_space_id": "team"})
		f.put(t, "team", "blocks", ot.BlockRecordID(id, "x"), ot.Record{"id": "x", "page": id, "kind": "text", "order": 1024, "content": runs("中😀")})
	}
	return f
}

func runs(s string) ot.RichText { return ot.RichText{{"text": s}} }

func (f *fixture) put(t *testing.T, scope, collection, id string, value ot.Record) {
	t.Helper()
	data, err := json.Marshal(value)
	must(t, err)
	f.exec(t, "INSERT INTO records VALUES (?,?,?,?)", scope, collection, id, string(data))
}

func (f *fixture) snap(t *testing.T, id string) *collab.DocumentSnapshot {
	t.Helper()
	snap, err := f.Snapshot(f.alice, "team", id)
	must(t, err)
	return snap
}

func content(s *collab.DocumentSnapshot) string {
	state := ot.PageStateFromRecords(s.PageID, s.Records.Page, s.Records.Blocks)
	return ot.RichTextPlain(ot.ReadField(state, ot.BlockFieldKey(s.PageID, "x")))
}

func edit(id string, at int, text string) ot.PageOp {
	return ot.PageOp{"type": "text", "field": ot.BlockFieldKey(id, "x"), "ops": []ot.TextStep{{"retain": at}, {"insert": text}}}
}

func sub(s *collab.DocumentSnapshot, ops ...ot.PageOp) collab.PageOpSubmission {
	return collab.PageOpSubmission{Scope: s.Scope, PageID: s.PageID, Epoch: s.Epoch, BaseSeq: s.Seq, Ops: ops}
}

func (f *fixture) submit(a collab.Actor, requestID string, subs ...collab.PageOpSubmission) (out collab.AppliedPageOpsOutcome, err error) {
	err = f.Transaction(requestID, func(b *collab.Batch) error {
		var e error
		out, e = b.ApplyPageOps(a, subs)
		return e
	})
	return
}

func TestConcurrentCommitAndLog(t *testing.T) {
	t.Parallel()
	f := setup(t)
	const id = "页😀"
	base := f.snap(t, id)
	var n int
	must(t, f.db.DB.QueryRow("SELECT count(*) FROM collaboration_pages").Scan(&n))
	if n != 0 || base.Seq != 0 || base.Epoch != "1" {
		t.Fatal("snapshot allocated a cursor")
	}
	var commits []collab.CommitNotification
	stop := f.OnCommit(func(n collab.CommitNotification) { commits = append(commits, n) })
	defer stop()
	var group sync.WaitGroup
	for i, a := range []collab.Actor{f.alice, f.bob} {
		group.Go(func() {
			out, err := f.submit(a, fmt.Sprint(i), sub(base, edit(id, i*3, a.Author)))
			if err != nil || len(out.Touches) != 1 || out.Touches[0].Labels[0] != "编辑了正文" || out.Touches[0].Targets[0] != "x" || !out.TouchedScopes["team"] {
				t.Errorf("unexpected commit %+v %v", out, err)
			}
		})
	}
	group.Wait()
	snap := f.snap(t, id)
	if content(snap) != "甲中😀乙" || snap.Seq != 2 || len(commits) != 2 || commits[0].Events[0].Seq != 1 || commits[1].Events[0].Revision != snap.Revision {
		t.Fatalf("state %v events %v", snap, commits)
	}
	gap, err := f.OpsSince(f.bob, "team", id, 0, base.Epoch)
	must(t, err)
	if gap.Reset || len(gap.Ops) != 2 {
		t.Fatalf("gap %+v", gap)
	}
	state := ot.PageStateFromRecords(id, base.Records.Page, base.Records.Blocks)
	for i, item := range gap.Ops {
		if item.ActorID == "" || item.RequestID != commits[i].RequestID || item.Seq != int64(i+1) {
			t.Fatal(item)
		}
		for _, op := range item.Ops {
			ot.ApplyPageOp(state, op, ot.Replay)
		}
	}
	if ot.RichTextPlain(ot.ReadField(state, ot.BlockFieldKey(id, "x"))) != content(snap) {
		t.Fatal("log replay differs")
	}
}

func TestAtomicRejectionAndAuthorization(t *testing.T) {
	t.Parallel()
	f := setup(t)
	base := f.snap(t, "p")
	other := f.snap(t, "页😀")
	f.OnCommit(func(collab.CommitNotification) { t.Error("unexpected commit") })
	f.OnPermissionChange(func(collab.PermissionChangeFilter) { t.Error("permission change escaped rollback") })
	stale := sub(other, edit(other.PageID, 0, "x"))
	stale.Epoch = "old"
	_, err := f.submit(f.alice, "rollback", sub(base, edit("p", 0, "x")), stale)
	code(t, err, "epoch_conflict")
	for _, op := range []ot.PageOp{edit("p", 2, "bad"), edit("页😀", 0, "bad"), edit("p", 4, "bad")} {
		_, err = f.submit(f.alice, "bad", sub(base, op))
		code(t, err, "bad_request")
	}
	for _, patch := range []ot.Record{{"share_space_id": "other"}, {"archived": true}, {"shelved": true}} {
		_, err = f.submit(f.bob, "bad", sub(base, ot.PageOp{"type": "set_page_fields", "patch": patch}))
		code(t, err, "owner_required")
	}
	_, err = f.submit(f.alice, "bad", sub(base, ot.PageOp{"type": "set_page_fields", "patch": ot.Record{"purging": true}}))
	code(t, err, "forbidden")
	_, err = f.submit(f.bob, "bad", sub(base, ot.PageOp{"type": "set_page_fields", "patch": ot.Record{"archived": 1}}))
	code(t, err, "bad_request")
	err = f.Transaction("later failure", func(b *collab.Batch) error {
		b.NotifyPermissionChange(collab.PermissionChangeFilter{UserID: "b"})
		if _, err := b.ApplyPageOps(f.alice, []collab.PageOpSubmission{sub(base, edit("p", 0, "x"))}); err != nil {
			return err
		}
		return httpx.Fail(409, "abort", "abort")
	})
	code(t, err, "abort")
	if snap := f.snap(t, "p"); snap.Revision != base.Revision || snap.Seq != 0 {
		t.Fatal("partial writes")
	}
	f.exec(t, "UPDATE members SET role='viewer' WHERE user_id='b'")
	_, err = f.submit(f.bob, "bad", sub(base, edit("p", 0, "x")))
	code(t, err, "read_only")
	f.put(t, "user:a", "pages", "p", base.Records.Page)
	_, err = f.Snapshot(f.alice, "personal", "p")
	code(t, err, "not_found")
	f.exec(t, `UPDATE records SET value=json_set(value,'$.purging',1) WHERE collection='pages' AND id='p';
 UPDATE records SET value=json_set(value,'$.parent_id','p') WHERE collection='pages' AND id='页😀'`)
	for _, id := range []string{"p", "页😀"} {
		_, err = f.Snapshot(f.alice, "team", id)
		code(t, err, "not_found")
	}
}

func TestEpochAndPrunedReplay(t *testing.T) {
	t.Parallel()
	for _, conflict := range []string{"epoch_conflict", "seq_pruned"} {
		t.Run(conflict, func(t *testing.T) {
			f := setup(t)
			base := f.snap(t, "p")
			key := ot.BlockFieldKey("p", "x")
			pending := sub(base, edit("p", 3, "离线"))
			pending.FallbackFields = map[string]collab.FallbackField{key: {Base: runs("中😀"), Next: runs("中😀离线")}}
			wire, err := json.Marshal(pending)
			must(t, err)
			var decoded collab.PageOpSubmission
			must(t, json.Unmarshal(wire, &decoded))
			if decoded.BaseSeq != 0 || decoded.PageID != "p" {
				t.Fatal("invalid submission")
			}
			if conflict == "epoch_conflict" {
				must(t, f.Transaction("", func(b *collab.Batch) error { return b.HandleRawPageMutation("team", "p", "updated") }))
			}
			_, err = f.submit(f.alice, "online", sub(f.snap(t, "p"), edit("p", 0, "在线")))
			must(t, err)
			if conflict == "seq_pruned" {
				n, err := f.PruneCollaborationOps(&collab.PruneOptions{})
				must(t, err)
				if n != 1 {
					t.Fatal(n)
				}
			}
			_, err = f.submit(f.bob, "stale", decoded)
			code(t, err, conflict)
			gap, err := f.OpsSince(f.bob, "team", "p", 0, base.Epoch)
			must(t, err)
			if !gap.Reset || len(gap.Ops) != 0 {
				t.Fatal(gap)
			}
			must(t, f.Transaction("retry", func(b *collab.Batch) error {
				_, err := b.ReplayPageOps(f.bob, []collab.PageOpSubmission{decoded})
				return err
			}))
			if got := content(f.snap(t, "p")); got != "在线中😀离线" {
				t.Fatal(got)
			}
			pending.Ops = append(pending.Ops, ot.PageOp{"type": "delete_blocks", "blockIds": []string{"x"}})
			err = f.Transaction("unsafe", func(b *collab.Batch) error {
				_, err := b.ReplayPageOps(f.bob, []collab.PageOpSubmission{pending})
				return err
			})
			code(t, err, conflict)
		})
	}
}

func TestOrphansAndPruning(t *testing.T) {
	t.Parallel()
	f := setup(t)
	f.put(t, "team", "blocks", "1_p_t", ot.Record{"id": "t", "page": "p", "kind": "table", "order": 2048, "content": []any{},
		"table": ot.Record{"columns": []ot.Record{{"id": "c"}}, "rows": ot.Record{"r": ot.Record{}}}})
	base := f.snap(t, "p")
	_, err := f.submit(f.alice, "delete", sub(base,
		ot.PageOp{"type": "delete_blocks", "blockIds": []string{"x"}},
		ot.PageOp{"type": "set_block_fields", "blockId": "t", "patch": ot.Record{}, "removedTableRows": []string{"r"}}))
	must(t, err)
	cell := ot.CellFieldKey("p", "t", "r", "c")
	var events int
	f.OnCommit(func(collab.CommitNotification) { events++ })
	out, err := f.submit(f.bob, "draft", sub(base, edit("p", 0, "段落"), ot.PageOp{"type": "text", "field": cell, "ops": []ot.TextStep{{"insert": "单元格"}}}))
	must(t, err)
	r := out.Results[0]
	if r.Seq != 1 || len(r.Ops) != 0 || len(r.Orphaned) != 2 || ot.RichTextPlain(r.Orphaned[1].Content) != "单元格" || events != 0 {
		t.Fatal(r)
	}
	for range 6 {
		_, err = f.submit(f.alice, "", sub(f.snap(t, "p"), ot.PageOp{"type": "text", "field": ot.TitleFieldKey("p"), "ops": []ot.TextStep{{"insert": "字"}}}))
		must(t, err)
	}
	opts := collab.PruneOptions{MaxOpsPerPage: 2, HardMaxOpsPerPage: 4, MinRetention: time.Hour, BatchSize: 2}
	n, err := f.PruneCollaborationOps(&opts)
	must(t, err)
	if n != 3 {
		t.Fatal(n)
	}
	opts.MinRetention = 0
	n, err = f.PruneCollaborationOps(&opts)
	must(t, err)
	gap, err := f.OpsSince(f.alice, "team", "p", 5, "1")
	must(t, err)
	if n != 2 || gap.Reset || gap.PrunedBefore != 5 || len(gap.Ops) != 2 {
		t.Fatal(n, gap)
	}
	// Once the deletion itself has been pruned there is no transform target.
	// Recover the whole local field, including the original text.
	pending := sub(base, edit("p", 3, "补记"))
	pending.FallbackFields = map[string]collab.FallbackField{ot.BlockFieldKey("p", "x"): {Base: runs("中😀"), Next: runs("中😀补记")}}
	must(t, f.Transaction("replay", func(b *collab.Batch) error {
		out, err = b.ReplayPageOps(f.bob, []collab.PageOpSubmission{pending})
		return err
	}))
	if r := out.Results[0]; r.Seq != gap.Seq || len(r.Orphaned) != 1 || ot.RichTextPlain(r.Orphaned[0].Content) != "中😀补记" {
		t.Fatal(r)
	}
}
