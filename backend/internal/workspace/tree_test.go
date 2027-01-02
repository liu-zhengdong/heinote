package workspace

import (
	"net/http"
	"testing"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/collab"
	"github.com/liu-zhengdong/heinote/backend/internal/ot"
)

func (f *workspaceFixture) count(t *testing.T, query string, args ...any) int {
	t.Helper()
	var n int
	workspaceCheck(t, f.Store.DB.QueryRow(query, args...).Scan(&n))
	return n
}

func TestShareMoveAndStop(t *testing.T) {
	t.Parallel()
	f, _, public := sharedExample(t)
	f.exec(t, `INSERT INTO spaces VALUES('group1','group1','a');
 INSERT INTO members VALUES('group1','a','owner'),('group1','b','editor');
 INSERT INTO records VALUES
  ('user:a','blocks','1_p_x','{"page":"p","id":"x","kind":"text","content":[{"text":"原文"}],"order":1}'),
  ('user:a','blocks','3_app_b','{"page":"app","id":"b","file":{"owner":"a","path":"files/gone","name":"gone","preview":"files/private.txt"}}'),
  ('user:a','blocks','7_outside_b','{"page":"outside","id":"b","file":{"owner":"a","path":"files/private.txt","name":"private"}}'),
  ('user:a','versions','1_p_v','{"page":"p","version":"v","payload":"{}"}'),
  ('user:a','page_events','1_p_event.e','{"page":"p","event":"e"}');
 INSERT INTO page_messages(id,scope,page_id,author_user_id,author_name,created_at,attachments_json)
  VALUES('msg','user:a','p','a','甲','2026','[{"path":"chat/file.txt"}]');
 INSERT INTO page_chat_reads(user_id,scope,page_id,last_read_at) VALUES('a','user:a','p','2026')`)
	const endpoint = "/api/pages/p/transfer"
	share := row{"action": "share", "spaceId": "group1"}
	if r := f.request(t, "a", "POST", endpoint, share, 200); r["movedPages"] != float64(5) {
		t.Fatal(r)
	}
	if f.count(t, "SELECT count(*) FROM records WHERE collection='pages' AND scope='group1'") != 5 ||
		f.count(t, "SELECT count(*) FROM records WHERE collection='pages' AND scope='user:a' AND id IN ('p','outside')") != 2 {
		t.Fatal("partial transfer")
	}
	if r := f.request(t, "a", "POST", endpoint, share, 200); r["movedPages"] != float64(0) {
		t.Fatal(r)
	}
	if f.count(t, `SELECT count(*) FROM page_messages WHERE scope='group1' AND json_extract(attachments_json,'$[0].space')='group1'`) != 1 {
		t.Fatal("chat attachment was not transferred")
	}
	f.request(t, "a", "POST", "/api/pages/outside/transfer", row{"action": "move", "targetParentId": "p"}, 200)
	if f.count(t, "SELECT count(*) FROM files WHERE scope='group1' AND path='files/private.txt'") != 0 ||
		f.count(t, "SELECT count(*) FROM files WHERE scope='group1' AND path='files/cover.txt'") != 1 {
		t.Fatal("expected only the explicitly shared cover, not a dangling preview or a moved personal attachment")
	}
	f.request(t, "a", "POST", endpoint, row{"action": "move", "targetParentId": "outside"}, 400)
	ws := f.socket(t, "b")
	ws.send(row{"type": "subscribe", "scope": "group1", "pageId": "p"})
	snap := ws.read("document")["snapshot"].(row)
	who := collab.Actor{UserID: "b", Author: "B"}
	workspaceCheck(t, f.Store.Collab.Transaction("peer", func(b *collab.Batch) error {
		_, err := b.AppendServerOps(who, "group1", "p", []ot.PageOp{{"type": "text", "field": ot.BlockFieldKey("p", "x"), "ops": []ot.TextStep{{"insert": "协作"}}}})
		return err
	}))
	ws.read("commit")
	f.request(t, "a", "POST", endpoint, row{"action": "move", "targetParentId": nil, "sidebarOrder": 2}, 200)
	current, err := f.Store.Collab.Snapshot(who, "group1", "p")
	workspaceCheck(t, err)
	if current.Epoch != snap["epoch"] || current.Seq != 1 {
		t.Fatal("reordering reset the collaborative document")
	}
	stop := row{"action": "stop-share"}
	f.request(t, "b", "POST", endpoint, stop, 403)
	if r := f.request(t, "a", "POST", endpoint, stop, 200); r["movedPages"] != float64(6) || r["targetScope"] != "personal" {
		t.Fatal(r)
	}
	if r := ws.read("revoked"); r["pageId"] != "p" {
		t.Fatal(r)
	}
	ws.send(row{"type": "subscribe", "scope": "group1", "pageId": "p"})
	ws.read("error")
	f.request(t, "", "GET", public, nil, 404)
	if f.count(t, "SELECT count(*) FROM site_settings WHERE key='publicHomeShareId'") != 0 {
		t.Fatal("site home still points to the revoked link")
	}
	restored, err := f.Store.Collab.Snapshot(collab.Actor{UserID: "a"}, "personal", "p")
	workspaceCheck(t, err)
	if restored.Seq != 0 || restored.Epoch == snap["epoch"] || ot.RichTextPlain(ot.Runs(restored.Records.Blocks[0].Value["content"])) != "协作原文" {
		t.Fatal(restored)
	}
	for _, table := range []string{"records", "collaboration_pages", "collaboration_ops", "page_messages", "page_chat_reads"} {
		if f.count(t, "SELECT count(*) FROM "+table+" WHERE scope='group1'") != 0 {
			t.Fatal(table)
		}
	}
}

func TestPurgeChunksAndRestart(t *testing.T) {
	t.Parallel()
	f := setupWorkspace(t, func(d *Deps) { d.PurgeChunkSize = 2; d.PurgeDelay = time.Millisecond })
	f.exec(t, `INSERT INTO records VALUES
 ('user:a','pages','folder','{"id":"folder","archived":true}'),
 ('user:a','pages','child','{"id":"child","parent_id":"folder"}'),
 ('user:a','pages','leaf1','{"id":"leaf1","parent_id":"child"}'),
 ('user:a','pages','leaf2','{"id":"leaf2","parent_id":"child"}'),
 ('user:a','pages','leaf3','{"id":"leaf3","parent_id":"child"}'),
 ('user:a','pages','live','{"id":"live"}'),
 ('user:a','blocks','5_leaf1_b','{"page":"leaf1","id":"b"}'),
 ('user:a','page_events','6_folder_event.e','{"page":"folder"}'),
 ('user:a','versions','5_leaf3_v','{"page":"leaf3","version":"v"}');
 UPDATE users SET storage_limit=1 WHERE id='a'`)
	ws := f.socket(t, "a")
	ws.send(row{"type": "subscribe", "scope": "personal", "pageId": "leaf1"})
	ws.read("document")
	f.request(t, "a", "POST", "/api/pages/live/purge", nil, 409)
	const url = "/api/pages/folder/purge"
	f.request(t, "b", "POST", url, row{}, 404)
	for _, n := range []float64{1, 0} {
		if out := f.request(t, "a", "POST", url, row{"scope": "personal"}, 202); out["queued"] != n {
			t.Fatal(out)
		}
	}
	if ev := ws.read("revoked"); ev["pageId"] != "leaf1" {
		t.Fatal(ev)
	}
	n, more, err := f.PurgeStep()
	workspaceCheck(t, err)
	if n != 2 || !more || f.count(t, "SELECT count(*) FROM records WHERE id IN ('folder','child')") != 2 {
		t.Fatal("intermediate orphan", n, more)
	}
	// A new Service has no in-memory plan, only the durable SQLite queue.
	fresh := Register(http.NewServeMux(), f.Deps)
	fresh.Start()
	defer fresh.Stop()
	for end := time.Now().Add(3 * time.Second); fresh.PendingPurges() > 0 && time.Now().Before(end); {
		time.Sleep(time.Millisecond * 5)
	}
	fresh.Stop()
	if fresh.PendingPurges() != 0 || f.count(t, "SELECT count(*) FROM records WHERE id!='live'") != 0 {
		t.Fatal("unfinished purge")
	}
}

func TestNestedSharePurge(t *testing.T) {
	t.Parallel()
	f := setupWorkspace(t)
	f.exec(t, `INSERT INTO spaces VALUES('g','g','a'); INSERT INTO members VALUES('g','a','owner'),('g','b','editor');
 INSERT INTO records VALUES ('user:a','pages','folder','{"id":"folder","archived":true}'),
 ('user:a','pages','link','{"id":"link","parent_id":"folder","share_space_id":"g"}'),
 ('g','pages','link','{"id":"link","parent_id":"folder","share_space_id":"g"}')`)
	out := f.request(t, "a", "POST", "/api/pages/folder/purge", row{"scope": "personal"}, 202)
	if out["queued"] != float64(2) || f.count(t, "SELECT count(*) FROM members WHERE role='editor'") != 0 {
		t.Fatal(out)
	}
	for i := 0; i < 2; i++ {
		_, _, err := f.PurgeStep()
		workspaceCheck(t, err)
	}
	if f.count(t, "SELECT count(*) FROM records") != 0 {
		t.Fatal("shared branch survived")
	}
}
