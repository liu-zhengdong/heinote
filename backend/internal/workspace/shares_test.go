package workspace

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func sharedExample(t *testing.T) (*workspaceFixture, string, string) {
	t.Helper()
	f := setupWorkspace(t)
	f.exec(t, `INSERT INTO records(scope,collection,id,value) VALUES
        ('user:a','pages','p','{"id":"p","title_content":[{"text":"总览"}],"kind":"document","cover_image":{"path":"files/cover.txt","owner":"a","name":"cover.txt","type":"text/plain","size":4}}'),
        ('user:a','pages','app','{"id":"app","kind":"app","parent_id":"p","app":{"draft":"private","enabled":"live","databases":[{"id":"db","read":true}]}}'),
        ('user:a','pages','canvas','{"id":"canvas","kind":"canvas","parent_id":"p","canvas":{"projection":{"root_page_id":"p","annotations":{"outside":"private"}}}}'),
        ('user:a','blocks','6_canvas_card','{"id":"card","page":"canvas","kind":"canvas_card","order":1,"content":[],"excerpt":{"page_id":"outside","block_id":"secret","quote":"shown"}}'),
        ('user:a','pages','hidden','{"id":"hidden","parent_id":"p","archived":true}'),
        ('user:a','pages','grandchild','{"id":"grandchild","parent_id":"hidden"}'),
        ('user:a','pages','outside','{"id":"outside"}')`)
	hash, size, err := f.Store.Files.WriteBlob(strings.NewReader("data"), 4)
	if err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{"files/cover.txt", "files/private.txt", "chat/file.txt"} {
		if err = f.Store.Files.IndexFile(f.Store.DB, "user:a", path, "text/plain", size, hash); err != nil {
			t.Fatal(err)
		}
	}
	link := f.request(t, "a", "POST", "/api/shares", row{"pageId": "p", "slug": " Hei-Note ", "isSiteHome": true}, 201)
	if link["allowJoin"] != true || link["url"] != "/s/hei-note" || link["isSiteHome"] != true {
		t.Fatal(link)
	}
	return f, "/api/shares/" + link["id"].(string), "/api/public/" + link["token"].(string)
}

func shareGet(t *testing.T, f *workspaceFixture, user, path string, want int) *httptest.ResponseRecorder {
	t.Helper()
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, path, nil)
	if user != "" {
		req.Header.Set("X-User", user)
	}
	f.Mux.ServeHTTP(rec, req)
	if rec.Code != want {
		t.Fatalf("GET %s: wanted %d, got %d %s", path, want, rec.Code, rec.Body.String())
	}
	return rec
}

func TestPublishedTreeAndFiles(t *testing.T) {
	t.Parallel()
	f, link, public := sharedExample(t)
	for _, slug := range []string{"api", "a", "a--b", "ab-", strings.Repeat("a", 49)} {
		f.request(t, "a", "PATCH", link, row{"slug": slug}, 400)
	}
	f.request(t, "a", "POST", "/api/shares", row{"pageId": "p", "slug": "hei-note"}, 409)
	f.request(t, "b", "PATCH", link, row{"allowJoin": false}, 404)
	r := shareGet(t, f, "", "/api/public/HEI-NOTE", 200)
	for _, hidden := range []string{"private", "databases", "hidden", "grandchild", "outside", "secret"} {
		if strings.Contains(r.Body.String(), hidden) {
			t.Fatalf("exposed %s: %s", hidden, r.Body.String())
		}
	}
	var doc struct {
		Title  string
		Pages  []row
		Viewer row
	}
	if err := json.Unmarshal(r.Body.Bytes(), &doc); err != nil {
		t.Fatal(err)
	}
	if doc.Title != "总览" || len(doc.Pages) != 3 || !strings.Contains(r.Body.String(), "live") || !strings.Contains(r.Body.String(), "shown") || doc.Viewer["user"] != nil {
		t.Fatal(r.Body)
	}
	cover := public + "/files?path=files%2Fcover.txt"
	res := shareGet(t, f, "", cover, 200)
	if res.Body.String() != "data" || !strings.Contains(res.Header().Get("Cache-Control"), "max-age=3600") {
		t.Fatal(res.Header(), res.Body)
	}
	shareGet(t, f, "", public+"/files?path=files%2Fprivate.txt", 404)
	f.exec(t, `INSERT INTO page_messages(id,scope,page_id,author_user_id,author_name,attachments_json,created_at)
        VALUES ('m','user:a','p','a','A','[{"name":"doc","path":"chat/file.txt","owner":"a"}]','now')`)
	chatPath := public + "/files?path=chat%2Ffile.txt"
	shareGet(t, f, "", chatPath, 200)
	f.request(t, "a", "PATCH", link, row{"presentation": "site", "slug": nil, "chatMode": "hidden"}, 200)
	shareGet(t, f, "", "/api/public/hei-note", 404)
	shareGet(t, f, "", chatPath, 404)
	if data := f.request(t, "b", "GET", public, nil, 200)["share"].(row); data["allowJoin"] != false || len(data["chatCounts"].(row)) != 0 {
		t.Fatal(data)
	}
	f.request(t, "b", "POST", public+"/join-requests", row{}, 403)
	f.exec(t, `UPDATE records SET value=json_set(value,'$.cover_image.owner','b') WHERE id='p'`)
	shareGet(t, f, "", cover, 403)
	f.request(t, "a", "DELETE", link, nil, 200)
	shareGet(t, f, "", public, 404)
}

func TestJoinApprovalPromotesOnlyOnce(t *testing.T) {
	t.Parallel()
	f, _, public := sharedExample(t)
	owner, visitor := f.socket(t, "a"), f.socket(t, "b")
	path := public + "/join-requests"
	f.request(t, "", "POST", path, row{}, 401)
	a := f.request(t, "b", "POST", path, row{"note": "第一次"}, 201)
	if ev := owner.read("join_requests"); ev["event"].(row)["kind"] != "created" || len(ev["pending"].([]any)) != 1 {
		t.Fatal(ev)
	}
	b := f.request(t, "b", "POST", path, row{"note": " 更新 "}, 200)
	if ev := owner.read("join_requests"); ev["event"].(row)["kind"] != "updated" || len(ev["pending"].([]any)) != 1 {
		t.Fatal(ev)
	}
	if b["created"] != false || b["request"].(row)["id"] != a["request"].(row)["id"] || b["request"].(row)["note"] != "更新" {
		t.Fatal(b)
	}
	c := f.request(t, "c", "POST", path, row{}, 201)
	list := shareGet(t, f, "a", "/api/shares/join-requests?pageId=p", 200)
	var pending []row
	if err := json.Unmarshal(list.Body.Bytes(), &pending); err != nil || len(pending) != 2 || pending[0]["pageTitle"] != "总览" {
		t.Fatal(list.Body)
	}
	var space string
	for i, j := range []row{a, c} {
		role := []string{"editor", "viewer"}[i]
		target := "/api/shares/join-requests/" + j["request"].(row)["id"].(string) + "/resolve"
		input := row{"decision": "approve", "role": role}
		f.request(t, "c", "POST", target, input, 404)
		out := f.request(t, "a", "POST", target, input, 200)
		if i == 0 {
			space = out["spaceId"].(string)
			visitor.read("spaces_changed")
			if ev := visitor.read("join_request_resolved")["detail"].(row); ev["decision"] != "approve" || ev["spaceId"] != space || ev["role"] != role {
				t.Fatal(ev)
			}
		}
		if out["spaceId"] != space || out["promoted"] != (i == 0) {
			t.Fatal(out)
		}
		f.request(t, "a", "POST", target, input, 409)
		member := []string{"b", "c"}[i]
		if data := f.request(t, member, "GET", public, nil, 200)["viewer"].(row); data["membership"] != role || data["joinRequest"] != nil {
			t.Fatal(data)
		}
		if data := f.request(t, member, "POST", path, row{}, 200); data["status"] != "already_member" || data["role"] != role {
			t.Fatal(data)
		}
		if res := shareGet(t, f, "", public+"/files?path=files%2Fcover.txt", 200); res.Body.String() != "data" {
			t.Fatal(res.Body)
		}
	}
	// An editor can refer to a path, but a shared page cannot serve the
	// publisher's personal bytes even with the correct owner ID.
	f.exec(t, `UPDATE records SET value=json_remove(value,'$.cover_image.space') WHERE scope=? AND id='p'`, space)
	shareGet(t, f, "", public+"/files?path=files%2Fcover.txt", 403)
}

func TestJoinRevocation(t *testing.T) {
	t.Parallel()
	f, link, public := sharedExample(t)
	path := public + "/join-requests"
	for _, decision := range []string{"cancel", "reject", "archive", "delete"} {
		j := f.request(t, "b", "POST", path, row{}, 201)["request"].(row)
		id := j["id"].(string)
		target := "/api/shares/join-requests/" + id + "/resolve"
		want := "revoked"
		switch decision {
		case "cancel":
			f.request(t, "b", "DELETE", path+"/mine", nil, 200)
			want = "cancelled"
		case "reject":
			f.request(t, "a", "POST", target, row{"decision": "reject"}, 200)
			if v := f.request(t, "b", "GET", public, nil, 200)["viewer"].(row); v["joinRequest"].(row)["status"] != "rejected" {
				t.Fatal(v)
			}
			want = "rejected"
		case "archive":
			f.exec(t, `UPDATE records SET value=json_set(value,'$.archived',json('true')) WHERE id='p'`)
			shareGet(t, f, "", public, 404)
			f.request(t, "a", "POST", target, row{"decision": "approve"}, 409)
			f.exec(t, `UPDATE records SET value=json_remove(value,'$.archived') WHERE id='p'`)
		case "delete":
			f.request(t, "a", "DELETE", link, nil, 200)
		}
		var status string
		if err := f.Store.DB.QueryRow("SELECT status FROM share_join_requests WHERE id=?", id).Scan(&status); err != nil || status != want {
			t.Fatal(decision, status, err)
		}
	}
}

func TestJoinPromotionRollback(t *testing.T) {
	t.Parallel()
	f, _, public := sharedExample(t)
	j := f.request(t, "b", "POST", public+"/join-requests", row{}, 201)["request"].(row)
	target := "/api/shares/join-requests/" + j["id"].(string) + "/resolve"
	// The final membership insert happens after moving the page and cover.
	f.exec(t, `CREATE TRIGGER fail_join BEFORE INSERT ON members WHEN NEW.user_id='b'
        BEGIN SELECT RAISE(ABORT,'membership write failed'); END`)
	f.request(t, "a", "POST", target, row{"decision": "approve"}, 500)
	var spaces, changed int
	workspaceCheck(t, f.Store.DB.QueryRow(`SELECT (SELECT count(*) FROM spaces),
        (SELECT count(*) FROM files WHERE scope!='user:a')+(SELECT count(*) FROM shares WHERE scope!='user:a')`).Scan(&spaces, &changed))
	if spaces != 0 || changed != 0 {
		t.Fatalf("partial promotion left %d spaces and %d migrated rows", spaces, changed)
	}
	if viewer := f.request(t, "b", "GET", public, nil, 200)["viewer"].(row); viewer["joinRequest"].(row)["id"] != j["id"] {
		t.Fatal(viewer)
	}
	f.exec(t, "DROP TRIGGER fail_join")
	f.request(t, "a", "POST", target, row{"decision": "approve"}, 200)
}
