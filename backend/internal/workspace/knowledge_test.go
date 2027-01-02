package workspace

import (
	"reflect"
	"testing"

	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
)

func TestKnowledgeBoundariesAndReplay(t *testing.T) {
	t.Parallel()
	f := setupWorkspace(t)
	const path = "/api/knowledge-bases"
	key := httpx.NewUUID()
	post := row{"requestId": key, "name": "  资料库  "}
	f.exec(t, "UPDATE users SET team_creation_limit=1")
	first := f.request(t, "a", "POST", path, post, 201)
	id := first["spaceId"].(string)
	home := first["knowledgeBase"].(row)["homePageId"].(string)
	var digest string
	workspaceCheck(t, f.Store.DB.QueryRow("SELECT digest FROM requests WHERE user_id='a' AND request_id=?", "knowledge:"+key).Scan(&digest))
	want := httpx.SHA256Hex(`{"method":"POST","path":"/api/knowledge-bases","input":{"requestId":"` + key + `","name":"资料库","description":""}}`)
	if digest != want || first["role"] != "owner" || first["name"] != "资料库" {
		t.Fatal(digest, first)
	}
	got := f.request(t, "a", "GET", path+"/operations/"+key, nil, 200)
	if !reflect.DeepEqual(first, got["result"]) || !reflect.DeepEqual(first, f.request(t, "a", "POST", path, post, 201)) {
		t.Fatal("lost idempotency")
	}
	f.request(t, "b", "GET", path+"/operations/"+key, nil, 404)
	f.request(t, "a", "POST", path, row{"requestId": key, "name": "改变"}, 409)
	for _, bad := range []row{{"name": "空"}, {"name": " ", "requestId": key}, {"name": "越权", "requestId": key, "role": "owner"}, {"name": "名字", "requestId": "1234"}} {
		f.request(t, "a", "POST", path, bad, 400)
	}
	if m := f.request(t, "a", "POST", path, row{"requestId": httpx.NewUUID(), "name": "额外"}, 403); m["code"] != "team_limit" {
		t.Fatal(m)
	}
	f.exec(t, "INSERT INTO members VALUES (?,'b','editor'),(?,'c','viewer')", id, id)
	library := path + "/" + id
	patch := row{"requestId": httpx.NewUUID(), "revision": 1, "sort": "modified-asc"}
	f.request(t, "c", "PATCH", library, patch, 403)
	f.request(t, "b", "PATCH", library, row{"requestId": httpx.NewUUID(), "revision": 1, "description": "无权"}, 403)
	f.request(t, "b", "PATCH", library, patch, 200)
	f.request(t, "a", "PATCH", library, patch, 409)
	f.request(t, "a", "POST", "/api/pages/"+home+"/purge", row{"scope": id}, 403)
	f.request(t, "a", "POST", "/api/pages/"+home+"/transfer", row{"action": "move", "targetParentId": nil}, 400)
	f.exec(t, `INSERT INTO records VALUES ('user:a','pages','doc','{"id":"doc","kind":"document"}')`)
	if m := f.request(t, "a", "POST", "/api/pages/doc/transfer", row{"action": "move", "targetParentId": home}, 403); m["code"] != "knowledge_base_boundary" {
		t.Fatal(m)
	}
	f.request(t, "a", "POST", library+"/archive", row{"requestId": httpx.NewUUID(), "revision": 2, "archived": true}, 200)
	f.request(t, "a", "PATCH", library, row{"requestId": httpx.NewUUID(), "revision": 3, "sort": "manual"}, 403)
	f.exec(t, "UPDATE users SET team_creation_limit=0 WHERE id='b'")
	give := row{"requestId": httpx.NewUUID(), "revision": 3, "userId": "b"}
	if out := f.request(t, "a", "POST", library+"/transfer", give, 403); out["code"] != "team_limit" {
		t.Fatal(out)
	}
	f.exec(t, "UPDATE users SET team_creation_limit=1 WHERE id='b'")
	out := f.request(t, "a", "POST", library+"/transfer", give, 200)
	if out["role"] != "admin" || out["knowledgeBase"].(row)["revision"] != float64(4) {
		t.Fatal(out)
	}
	f.request(t, "b", "POST", library+"/archive", row{"requestId": httpx.NewUUID(), "revision": 4, "archived": false}, 200)
}
