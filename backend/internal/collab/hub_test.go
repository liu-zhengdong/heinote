package collab_test

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
	"github.com/liu-zhengdong/heinote/backend/internal/collab"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/ot"
)

type sockets struct {
	*fixture
	*collab.CollabHub
	server *httptest.Server
}

const peerOrigin = "https://peer.example"

func startHub(t *testing.T) *sockets {
	f := setup(t)
	for _, user := range []string{"a", "b"} {
		f.exec(t, "INSERT INTO sessions(hash,user_id,expires) VALUES(?,?,?)", httpx.SHA256Hex(user), user, time.Now().Add(time.Hour).UnixMilli())
	}
	var consumed atomic.Bool
	h := collab.NewHub(f.CollaborationStore, collab.HubConfig{Version: "1.2.3", BuildID: "build",
		ConsumeMountTicket: func(ticket string) (string, string, bool) {
			return "grant", peerOrigin, ticket == "single" && consumed.CompareAndSwap(false, true)
		}})
	server := httptest.NewServer(httpx.WithSecurity(httpx.SecurityConfig{}, h))
	t.Cleanup(func() { h.Close(); server.Close() })
	return &sockets{f, h, server}
}

type feed struct {
	*websocket.Conn
	t *testing.T
}
type message struct {
	Type, Scope, PageID, Version, BuildID, RequestID, SpaceID, Path string
	Scopes                                                          []string
	List                                                            []struct {
		UserID string
		State  ot.Record
	}
	Snapshot  *collab.DocumentSnapshot
	Documents []collab.DocumentEvent
}

func (s *sockets) dial(t *testing.T, cookie, origin, query string, want int) feed {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	header := http.Header{}
	if cookie != "" {
		header.Set("Cookie", cookie)
	}
	if origin != "" {
		header.Set("Origin", origin)
	}
	conn, response, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(s.server.URL, "http")+"/api/collaboration"+query,
		&websocket.DialOptions{HTTPHeader: header})
	if conn != nil {
		t.Cleanup(func() { conn.CloseNow() })
	}
	if response == nil || response.StatusCode != want || (err == nil) != (want == 101) {
		t.Fatalf("handshake: %v %v", response, err)
	}
	return feed{conn, t}
}

func (s *sockets) browser(t *testing.T, user string) feed {
	t.Helper()
	c := s.dial(t, "notes_session="+user, s.server.URL, "", 101)
	if v := c.read("server_version"); v.Version != "1.2.3" || v.BuildID != "build" {
		t.Fatal(v)
	}
	return c
}

func (c feed) send(value ot.Record) {
	c.t.Helper()
	ctx, cancel := context.WithTimeout(c.t.Context(), 2*time.Second)
	defer cancel()
	must(c.t, wsjson.Write(ctx, c.Conn, value))
}
func (c feed) read(kind string) message {
	c.t.Helper()
	ctx, cancel := context.WithTimeout(c.t.Context(), 2*time.Second)
	defer cancel()
	var msg message
	must(c.t, wsjson.Read(ctx, c.Conn, &msg))
	if msg.Type != kind {
		c.t.Fatalf("wanted %s, got %+v", kind, msg)
	}
	return msg
}
func (c feed) closed() {
	c.t.Helper()
	ctx, cancel := context.WithTimeout(c.t.Context(), 2*time.Second)
	defer cancel()
	_, data, err := c.Read(ctx)
	if websocket.CloseStatus(err) != websocket.StatusPolicyViolation {
		c.t.Fatalf("expected 1008, got %s %v", data, err)
	}
}
func (c feed) subscribe(id string) *collab.DocumentSnapshot {
	c.t.Helper()
	c.send(ot.Record{"type": "subscribe", "scope": "team", "pageId": id})
	return c.read("document").Snapshot
}

func TestSocketAtomicFanoutAndRawReset(t *testing.T) {
	t.Parallel()
	s := startHub(t)
	c := s.browser(t, "b")
	c.send(ot.Record{"type": "subscribe_space", "scope": "team"})
	c.read("presence")
	first, second := c.subscribe("p"), c.subscribe("页😀")
	left := sub(first, edit("p", 0, "甲"))
	right := sub(second, edit("页😀", 0, "乙"))
	right.Epoch = "stale"
	_, err := s.submit(s.alice, "rollback", left, right)
	code(t, err, "epoch_conflict")
	right.Epoch = second.Epoch
	out, err := s.submit(s.alice, "two pages", left, right)
	must(t, err)
	msg := c.read("commit")
	if msg.RequestID != "two pages" || len(msg.Documents) != 2 || len(msg.Scopes) != 1 {
		t.Fatal(msg)
	}
	for i, d := range msg.Documents {
		if d.Type != "op" || d.Seq != 1 || d.Revision != out.Results[i].Revision || d.Revision != s.snap(t, d.PageID).Revision {
			t.Fatal(d)
		}
	}
	// Reading the rejection is also a barrier: no rollback or redundant delta
	// may be queued ahead of it.
	c.send(ot.Record{"type": "update", "scope": "team", "pageId": "p", "ops": left.Ops})
	c.read("error")
	c.send(ot.Record{"type": "unsubscribe", "scope": "team", "pageId": "页😀"})
	c.send(ot.Record{"type": "subscribe_auth_requests"})
	c.read("auth_requests_subscribed")
	must(t, s.Transaction("child", func(b *collab.Batch) error {
		if _, err := b.AppendServerOps(s.alice, "team", "p", []ot.PageOp{edit("p", 0, "新")}); err != nil {
			return err
		}
		if _, err := b.Tx.Exec(`INSERT INTO records VALUES ('team','pages','child','{"id":"child","parent_id":"p","kind":"document"}')`); err != nil {
			return err
		}
		return b.HandleRawPageMutation("team", "child", "created")
	}))
	c.read("commit")
	c.read("space_delta")
	must(t, s.Transaction("restore", func(b *collab.Batch) error {
		if _, err := b.Tx.Exec(`UPDATE records SET value=json_set(value,'$.content',json('[{"text":"恢复"}]'))
   WHERE scope='team' AND id='1_p_x' AND collection='blocks'`); err != nil {
			return err
		}
		return b.HandleRawPageMutation("team", "p", "updated")
	}))
	d := c.read("commit").Documents[0]
	snap := s.snap(t, "p")
	if d.Type != "reset" || d.Seq != 0 || d.Epoch == first.Epoch || d.Generation != snap.Epoch || d.Revision != snap.Revision || content(snap) != "恢复" {
		t.Fatal(d, snap)
	}
	c.read("space_delta")
	_, err = s.submit(s.alice, "unwatched", sub(s.snap(t, "页😀"), edit("页😀", 0, "新")))
	must(t, err)
	c.read("space_delta")
}

func TestPresenceAndLiveRevocation(t *testing.T) {
	t.Parallel()
	s := startHub(t)
	s.dial(t, "notes_session=b", "https://foreign.invalid", "", 403)
	s.dial(t, "", s.server.URL, "", 403)
	a, b := s.browser(t, "a"), s.browser(t, "b")
	if stats := s.Stats(); stats.Connections != 2 || stats.OnlineUsers != 2 {
		t.Fatal(stats)
	}
	a.send(ot.Record{"type": "subscribe_space", "scope": "team"})
	a.read("presence")
	b.subscribe("p")
	b.send(ot.Record{"type": "presence", "spaceId": "team", "clientId": "tab", "state": ot.Record{"status": "editing"}})
	if m := a.read("presence"); len(m.List) != 1 || m.List[0].UserID != "b" || m.List[0].State["status"] != "editing" {
		t.Fatal(m)
	}
	if len(s.ListPresence("team")) != 1 {
		t.Fatal("missing HTTP presence")
	}
	s.exec(t, "UPDATE members SET role='viewer' WHERE user_id='b'")
	filter := collab.PermissionChangeFilter{Scope: "team", UserID: "b"}
	s.NotifyPermissionChange(filter)
	if b.read("document").Snapshot.CanEdit {
		t.Fatal("downgrade left editing enabled")
	}
	b.read("spaces_changed")
	if len(a.read("presence").List) != 0 {
		t.Fatal("stale presence")
	}
	a.read("spaces_changed")
	s.exec(t, "DELETE FROM members WHERE user_id='b'")
	s.NotifyPermissionChange(filter)
	if b.read("revoked").PageID != "p" {
		t.Fatal("wrong page revoked")
	}
	b.read("spaces_changed")
	_, err := s.submit(s.alice, "later", sub(s.snap(t, "p"), edit("p", 0, "新")))
	must(t, err)
	s.NotifyChat("team", ot.Record{"type": "chat"})
	b.send(ot.Record{"type": "subscribe", "scope": "team", "pageId": "p"})
	b.read("error")
	s.exec(t, "DELETE FROM sessions WHERE user_id='b'")
	s.NotifyPermissionChange(collab.PermissionChangeFilter{SessionHash: httpx.SHA256Hex("b")})
	b.closed()
	if s.Stats().Connections != 1 {
		t.Fatal("revoked client still registered")
	}
}

func TestEmbedAndMountIsolation(t *testing.T) {
	t.Parallel()
	s := startHub(t)
	s.exec(t, `INSERT INTO tokens(id,hash,user_id,name,access,created_at,embed,allowed_scopes)
  VALUES('token','hash','b','test','read','now',1,'["team"]')`)
	s.exec(t, "INSERT INTO sessions(hash,user_id,expires,token_id) VALUES(?,?,?,'token')", httpx.SHA256Hex("embedded"), "b", time.Now().Add(time.Hour).UnixMilli())
	s.exec(t, `INSERT INTO mount_grants(id,token_hash,space_id,user_id,peer_origin,peer_public_key_hash,created_at)
  VALUES('grant','mount','team','b',?,'key','now')`, peerOrigin)
	browser := s.browser(t, "b")
	embed := s.dial(t, "notes_embed=embedded; notes_session=a", s.server.URL, "", 101)
	embed.read("server_version")
	if embed.subscribe("p").CanEdit {
		t.Fatal("read-only embed became a writer")
	}
	s.dial(t, "notes_session=embedded", s.server.URL, "", 403)
	mount := s.dial(t, "", peerOrigin, "?mount_ticket=single", 101)
	if !mount.subscribe("p").CanEdit {
		t.Fatal("mount should have team editor access")
	}
	s.dial(t, "notes_session=b", peerOrigin, "?mount_ticket=single", 403)
	s.put(t, "user:b", "pages", "private", ot.Record{"id": "private"})
	for _, limited := range []feed{embed, mount} {
		limited.send(ot.Record{"type": "subscribe_auth_requests"})
		limited.read("error")
		limited.send(ot.Record{"type": "subscribe", "scope": "personal", "pageId": "private"})
		limited.read("error")
	}
	browser.send(ot.Record{"type": "subscribe_auth_requests"})
	browser.read("auth_requests_subscribed")
	s.NotifyAuthRequests("b", []string{"pending"})
	s.NotifyJoinRequests("b", []any{}, ot.Record{"kind": "created"})
	s.NotifyJoinResolved("b", ot.Record{"decision": "reject"})
	s.NotifyUser("b", ot.Record{"type": "private"})
	if s.NotifyDesktopNavigate("b", "/page") != 1 {
		t.Fatal("desktop recipients")
	}
	s.NotifyChat("user:b", ot.Record{"type": "private_chat"})
	for _, kind := range []string{"auth_requests", "join_requests", "join_request_resolved", "private", "desktop_navigate", "private_chat"} {
		browser.read(kind)
	}
	s.NotifyImportUpdate("team", "b")
	s.NotifyChat("team", ot.Record{"type": "team_chat"})
	for _, c := range []feed{browser, embed, mount} {
		c.read("import_update")
		c.read("team_chat")
	}
	s.exec(t, "UPDATE tokens SET embed=0 WHERE id='token'")
	s.NotifyPermissionChange(collab.PermissionChangeFilter{TokenID: "token"})
	embed.closed()
	s.exec(t, "UPDATE mount_grants SET revoked_at='now'")
	s.NotifyPermissionChange(collab.PermissionChangeFilter{Scope: "team"})
	mount.closed()
	if s.Stats().Connections != 1 {
		t.Fatal("revocation touched wrong clients")
	}
}

func TestStopSharing(t *testing.T) {
	t.Parallel()
	s := startHub(t)
	a, b := s.browser(t, "a"), s.browser(t, "b")
	base := b.subscribe("p")
	_, err := s.submit(s.bob, "last shared", sub(base, edit("p", 0, "共同修改")))
	must(t, err)
	b.read("commit")
	for _, c := range []feed{a, b} {
		c.send(ot.Record{"type": "subscribe_space", "scope": "personal"})
		c.send(ot.Record{"type": "subscribe_auth_requests"})
		c.read("auth_requests_subscribed")
	}
	must(t, s.Transaction("move", func(batch *collab.Batch) error {
		if _, err := batch.Tx.Exec(`UPDATE records SET scope='user:a', value=json_remove(value,'$.share_space_id') WHERE scope='team' AND (id='p' OR json_extract(value,'$.page')='p')`); err != nil {
			return err
		}
		return batch.MigrateScope("team", "user:a", []string{"p"})
	}))
	if b.read("revoked").PageID != "p" {
		t.Fatal("old subscription survived")
	}
	if m := a.read("space_delta"); len(m.Scopes) != 1 || m.Scopes[0] != "personal" {
		t.Fatal(m)
	}
	s.NotifyAuthRequests("b", []string{})
	b.read("auth_requests") // no personal delta for b
	_, err = s.Snapshot(s.bob, "team", "p")
	code(t, err, "not_found")
	a.send(ot.Record{"type": "subscribe", "scope": "personal", "pageId": "p"})
	moved := a.read("document").Snapshot
	if moved.Seq != 0 || moved.Epoch == base.Epoch || content(moved) != "共同修改中😀" {
		t.Fatal(moved)
	}
	var n int
	must(t, s.db.DB.QueryRow("SELECT count(*) FROM collaboration_ops WHERE page_id='p'").Scan(&n))
	if n != 0 {
		t.Fatal("stale log", n)
	}
	_, err = s.submit(s.alice, "private", sub(moved, edit("p", 0, "私有")))
	must(t, err)
	if d := a.read("commit").Documents[0]; d.Scope != "personal" || d.Seq != 1 || d.Epoch != moved.Epoch {
		t.Fatal(d)
	}
}
