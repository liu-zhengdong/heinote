package federation

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
)

const linksPath = "/api/v1/mount-links"
const pointerPath = "/api/remote-mounts"
const remoteOrigin = "https://peer.example"

func mountPair(t *testing.T, opts ...func(*Deps)) (*fixture, *fixture) {
	t.Helper()
	peer := newFixture(t, func(d *Deps) { d.PublicURL = remoteOrigin })
	peer.exec(t, "UPDATE users SET display_name='小黑',handle='xiaohei' WHERE id='b'")
	host := newFixture(t, append(opts, func(d *Deps) { d.PublicURL = "https://notes.example" })...)
	return host, peer
}

func mountReply(t *testing.T, host *fixture, req *http.Request, want int) *httptest.ResponseRecorder {
	t.Helper()
	rec := httptest.NewRecorder()
	if done, _ := host.MountCORS(rec, req); !done {
		host.Mux.ServeHTTP(rec, req)
	}
	if rec.Code != want {
		t.Fatalf("%s %s got %d, want %d: %s", req.Method, req.URL.Path, rec.Code, want, rec.Body.String())
	}
	return rec
}

func decodeMount(t *testing.T, rec *httptest.ResponseRecorder) row {
	t.Helper()
	var data row
	check(t, json.Unmarshal(rec.Body.Bytes(), &data))
	return data
}

func mountCall(t *testing.T, f *fixture, token, method, path string, want int) row {
	t.Helper()
	req := httptest.NewRequest(method, path, nil)
	req.Header.Set("Origin", remoteOrigin)
	req.Header.Set("Authorization", "Bearer "+token)
	rec := mountReply(t, f, req, want)
	if IsMountAccessiblePath(path, method) && rec.Header().Get("Access-Control-Allow-Origin") != remoteOrigin {
		t.Fatal("mount response unreadable by peer")
	}
	return decodeMount(t, rec)
}

// The only transport between the two stores is the browser-shaped handoff.
// Exercise the issuer's actual signing route and the host's nonce cookie.
func handshake(t *testing.T, host, peer *fixture, token string) row {
	t.Helper()
	return handshakeStatus(t, host, peer, token, 200)
}

func handshakeStatus(t *testing.T, host, peer *fixture, token string, want int) row {
	t.Helper()
	input, err := json.Marshal(row{"linkToken": token, "peerUrl": peer.PublicURL + "/", "note": " 加入协作 "})
	check(t, err)
	start := mountReply(t, host, httptest.NewRequest("POST", "/api/mount/start", bytes.NewReader(input)), 200)
	u, err := url.Parse(decodeMount(t, start)["redirectUrl"].(string))
	check(t, err)
	q := u.Query()
	if u.Scheme+"://"+u.Host != peer.PublicURL || q.Get("mode") != "mount" || q.Get("return_to") != host.PublicURL+"/?mount_callback=1" {
		t.Fatal("invalid handoff")
	}
	signed := peer.request(t, "b", "POST", "/api/auth/peer/sign", row{"aud": q.Get("aud"), "nonce": q.Get("nonce"), "returnTo": q.Get("return_to")}, 200)
	input, err = json.Marshal(row{"assertion": signed["assertion"]})
	check(t, err)
	complete := func(bound bool, want int) row {
		req := httptest.NewRequest("POST", "/api/mount/complete", bytes.NewReader(input))
		if bound {
			req.AddCookie(start.Result().Cookies()[0])
		}
		return decodeMount(t, mountReply(t, host, req, want))
	}
	complete(false, 403)
	out := complete(true, want)
	if complete(true, 403)["code"] != "invalid_request" {
		t.Fatal("challenge not consumed")
	}
	return out
}

func TestMountKnowledgeAndLiveRevocation(t *testing.T) {
	t.Parallel()
	host, peer := mountPair(t)
	kb := host.request(t, "a", "POST", "/api/knowledge-bases", row{"name": "研发", "requestId": httpx.NewUUID()}, 201)
	id := kb["spaceId"].(string)
	page := kb["knowledgeBase"].(row)["homePageId"].(string)
	link := host.request(t, "a", "POST", linksPath, row{"spaceId": id, "requireApproval": false}, 201)["link"].(row)
	if link["rootPageId"] != page || link["spaceKind"] != "knowledge_base" {
		t.Fatal("incorrect root")
	}
	token := link["token"].(string)
	preview := host.request(t, "", "GET", "/api/public/mount/"+token, nil, 200)
	if preview["spaceName"] != "研发" || preview["requireApproval"] != false || preview["pages"] != nil {
		t.Fatal(preview)
	}
	out := handshake(t, host, peer, token)
	if !strings.HasPrefix(out["redirectUrl"].(string), remoteOrigin+"/?mount_complete=1#grant=") {
		t.Fatal("wrong handoff destination")
	}
	bearer := out["mount"].(row)["mountToken"].(string)
	pre := httptest.NewRequest("OPTIONS", "/api/records/batch", nil)
	pre.Header.Set("Origin", remoteOrigin)
	pre.Header.Set("Access-Control-Request-Method", "POST")
	if mountReply(t, host, pre, 204).Header().Get("Access-Control-Allow-Origin") != remoteOrigin {
		t.Fatal("missing CORS")
	}
	denied := httptest.NewRequest("GET", "/api/mount/bootstrap", nil)
	denied.Header.Set("Origin", "https://unknown.example")
	denied.Header.Set("Authorization", "Bearer "+bearer)
	blocked := mountReply(t, host, denied, 403)
	if blocked.Header().Get("Access-Control-Allow-Origin") != "" || decodeMount(t, blocked)["code"] != "origin_mismatch" {
		t.Fatal("wrong origin accepted")
	}
	for _, p := range []string{linksPath, "/api/admin/overview", "/api/v1/memos", "/api/v1/remote-mounts", "/api/files/personal?path=files/f", "/api/files/other?path=files/f"} {
		mountCall(t, host, bearer, "GET", p, 403)
	}
	boot := mountCall(t, host, bearer, "GET", "/api/mount/bootstrap", 200)
	if boot["space"].(row)["spaceId"] != id || boot["rootPageId"] != page {
		t.Fatal("wrong bootstrap target")
	}
	path := "/api/files/" + id + "?path=files/hello.txt"
	put := httptest.NewRequest("PUT", path, strings.NewReader("hello"))
	put.Header.Set("Origin", remoteOrigin)
	put.Header.Set("Authorization", "Bearer "+bearer)
	mountReply(t, host, put, 200)
	ticket := boot["wsTicket"].(string)
	media := boot["mediaTicket"].(string)
	mountReply(t, host, httptest.NewRequest("GET", path+"&mount_ticket="+ticket, nil), 401)
	for range 2 {
		get := httptest.NewRequest("GET", path+"&mount_ticket="+media, nil)
		get.Header.Set("Origin", remoteOrigin)
		if reply := mountReply(t, host, get, 200); reply.Body.String() != "hello" || reply.Header().Get("Access-Control-Allow-Origin") != remoteOrigin {
			t.Fatal("media mismatch")
		}
	}
	server := httptest.NewServer(host.Mux)
	defer server.Close()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	c, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(server.URL, "http")+"/api/collaboration?mount_ticket="+ticket, &websocket.DialOptions{HTTPHeader: http.Header{"Origin": {remoteOrigin}}})
	check(t, err)
	defer c.CloseNow()
	check(t, wsjson.Write(ctx, c, row{"type": "subscribe", "scope": id, "pageId": page}))
	var snap row
	for snap["type"] != "document" {
		snap = nil
		check(t, wsjson.Read(ctx, c, &snap))
	}
	if snap["snapshot"].(row)["canEdit"] != true {
		t.Fatal("missing editor rights")
	}
	info := host.request(t, "a", "GET", linksPath+"?space="+id, nil, 200)
	grant := info["grants"].([]any)[0].(row)["id"].(string)
	host.request(t, "a", "DELETE", "/api/mount-links/grants/"+grant, nil, 200)
	if _, _, err = c.Read(ctx); websocket.CloseStatus(err) != websocket.StatusPolicyViolation {
		t.Fatalf("expected 1008, got %v", err)
	}
	if got := mountCall(t, host, bearer, "GET", "/api/mount/bootstrap", 401); got["code"] != "mount_revoked" {
		t.Fatal(got)
	}
	mountReply(t, host, httptest.NewRequest("GET", path+"&mount_ticket="+media, nil), 401)
}

func TestMountPromotionApprovalAndPointer(t *testing.T) {
	t.Parallel()
	host, peer := mountPair(t)
	host.exec(t, `INSERT INTO records VALUES
 ('user:a','pages','db','{"id":"db","kind":"database","title_content":[{"text":"工作表"}],"database":{"title_name":"标题","properties":[],"views":[]}}'),
 ('user:a','pages','entry','{"id":"entry","kind":"document","parent_id":"db"}')`)
	if host.request(t, "a", "GET", linksPath+"?page=db", nil, 200)["link"] != nil {
		t.Fatal("already promoted")
	}
	created := host.request(t, "a", "POST", linksPath, row{"pageId": "db"}, 201)
	id := created["spaceId"].(string)
	l := created["link"].(row)
	if created["promoted"] != true || l["spaceKind"] != "database" || l["rootPageId"] != "db" {
		t.Fatal("promotion failed")
	}
	for _, key := range []string{"db", "entry"} {
		if v, err := host.Store.RecordQ(host.Store.DB, id, "pages", key); err != nil || v == nil {
			t.Fatal("missing migrated page", key)
		}
	}
	next := host.request(t, "a", "POST", linksPath, row{"spaceId": id, "rotateToken": true}, 201)["link"].(row)
	if next["token"] == l["token"] || l["id"] != next["id"] {
		t.Fatal("rotation failed")
	}
	host.request(t, "", "GET", "/api/public/mount/"+l["token"].(string), nil, 404)
	token := next["token"].(string)
	first := handshake(t, host, peer, token)
	if first["status"] != "pending" || first["mount"] != nil || handshake(t, host, peer, token)["requestId"] != first["requestId"] {
		t.Fatal("pending request duplicated")
	}
	const requests = "/api/mount-links/join-requests"
	list := host.request(t, "a", "GET", requests, nil, 200)["requests"].([]any)
	if len(list) != 1 || list[0].(row)["requester"].(row)["displayName"] != "小黑" || list[0].(row)["note"] != "加入协作" {
		t.Fatal(list)
	}
	resolve := requests + "/" + first["requestId"].(string) + "/resolve"
	host.request(t, "b", "POST", resolve, row{"decision": "approve"}, 403)
	host.request(t, "a", "POST", resolve, row{"decision": "approve", "role": "viewer"}, 200)
	host.request(t, "a", "POST", resolve, row{"decision": "reject"}, 409)
	data := handshake(t, host, peer, token)["mount"].(row)
	if data["remoteRole"] != "viewer" || data["remoteSpaceId"] != id {
		t.Fatal("approved role was not preserved")
	}
	delete(data, "v")
	bearer := data["mountToken"].(string)
	mountCall(t, host, bearer, "PUT", "/api/files/"+id+"?path=files/test", 403)
	saved := peer.request(t, "b", "POST", pointerPath, data, 201)["mount"].(row)
	if saved["mountToken"] != bearer || peer.request(t, "b", "POST", pointerPath, data, 201)["mount"].(row)["id"] != saved["id"] {
		t.Fatal("non-idempotent remote pointer")
	}
	path := pointerPath + "/" + saved["id"].(string)
	peer.request(t, "a", "DELETE", path, nil, 404)
	patched := peer.request(t, "b", "PATCH", path, row{"remoteRootPageId": nil, "allowAgent": true}, 200)["mount"].(row)
	if patched["remoteRootPageId"] != nil || patched["allowAgent"] != true {
		t.Fatal("PATCH lost explicit null")
	}
	meta := peer.request(t, "b", "GET", "/api/v1/remote-mounts", nil, 200)["mounts"].([]any)
	if len(meta) != 1 || meta[0].(row)["mountToken"] != nil {
		t.Fatal("private credentials in agent API")
	}
	peer.request(t, "b", "DELETE", path, nil, 200)
	mountCall(t, host, bearer, "POST", "/api/mount/revoke", 200)
	mountCall(t, host, bearer, "GET", "/api/mount/bootstrap", 401)
	if handshake(t, host, peer, token)["status"] != "pending" {
		t.Fatal("leaving retained membership")
	}
}

func TestMountTicketsAndLinkRevocation(t *testing.T) {
	t.Parallel()
	now := time.Now()
	host, peer := mountPair(t, func(d *Deps) { d.Now = func() time.Time { return now } })
	host.exec(t, "INSERT INTO spaces VALUES('team','Team','a'); INSERT INTO members VALUES('team','a','owner')")
	post := func(body row) row { return host.request(t, "a", "POST", linksPath, body, 201)["link"].(row) }
	link := post(row{"spaceId": "team", "requireApproval": false})
	token := link["token"].(string)
	bearer := handshake(t, host, peer, token)["mount"].(row)["mountToken"].(string)
	get := func() row { return mountCall(t, host, bearer, "POST", "/api/mount/ticket", 200) }
	bundle := get()
	var wg sync.WaitGroup
	var successes atomic.Int32
	for range 12 {
		wg.Go(func() {
			if _, _, ok := host.ConsumeMountTicket(bundle["wsTicket"].(string)); ok {
				successes.Add(1)
			}
		})
	}
	wg.Wait()
	if successes.Load() != 1 {
		t.Fatal("ws ticket consumed", successes.Load())
	}
	if _, _, ok := host.ConsumeMountTicket(bundle["mediaTicket"].(string)); ok {
		t.Fatal("media is not a websocket ticket")
	}
	renewed := get()
	now = now.Add(2 * time.Minute)
	if _, _, ok := host.ConsumeMountTicket(renewed["wsTicket"].(string)); ok {
		t.Fatal("expired websocket ticket")
	}
	req := httptest.NewRequest("GET", "/api/files/team?mount_ticket="+bundle["mediaTicket"].(string), nil)
	if a, err := host.ResolveMountActor(req); err != nil || a == nil || a.TokenAccess != "read" {
		t.Fatal("media should be read-only", err)
	}
	now = now.Add(13 * time.Minute)
	if _, err := host.ResolveMountActor(req); err == nil {
		t.Fatal("expired media ticket")
	}
	host.request(t, "a", "DELETE", linksPath+"/"+link["id"].(string)+"?revokeGrants=1", nil, 200)
	mountCall(t, host, bearer, "POST", "/api/mount/ticket", 401)
}
func TestMountReplacementRollback(t *testing.T) {
	t.Parallel()
	host, peer := mountPair(t)
	host.exec(t, "INSERT INTO spaces VALUES('team','Team','a'); INSERT INTO members VALUES('team','a','owner')")
	l := host.request(t, "a", "POST", linksPath, row{"spaceId": "team", "requireApproval": false}, 201)["link"].(row)
	token := l["token"].(string)
	old := handshake(t, host, peer, token)["mount"].(row)
	bearer := old["mountToken"].(string)
	before := mountCall(t, host, bearer, "POST", "/api/mount/ticket", 200)
	host.exec(t, `CREATE TRIGGER interrupt_grant BEFORE INSERT ON mount_grants BEGIN SELECT RAISE(ABORT,'write failed'); END`)
	handshakeStatus(t, host, peer, token, 500)
	if _, _, ok := host.ConsumeMountTicket(before["wsTicket"].(string)); !ok {
		t.Fatal("rollback invalidated a live ticket")
	}
	after := mountCall(t, host, bearer, "POST", "/api/mount/ticket", 200)
	host.exec(t, "DROP TRIGGER interrupt_grant")
	fresh := handshake(t, host, peer, token)["mount"].(row)
	if fresh["remoteUserId"] != old["remoteUserId"] || fresh["mountToken"] == bearer {
		t.Fatal("regrant must preserve the member and rotate the grant")
	}
	if _, _, ok := host.ConsumeMountTicket(after["wsTicket"].(string)); ok {
		t.Fatal("superseded ticket still valid")
	}
	mountCall(t, host, bearer, "GET", "/api/mount/bootstrap", 401)
	check(t, host.RevokeGrantsForMember("team", fresh["remoteUserId"].(string)))
	mountCall(t, host, fresh["mountToken"].(string), "GET", "/api/mount/bootstrap", 401)
}
