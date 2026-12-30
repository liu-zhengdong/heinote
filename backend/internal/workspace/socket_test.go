package workspace

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
)

type workspaceSocket struct {
	conn *websocket.Conn
	t    *testing.T
}

func (f *workspaceFixture) socket(t *testing.T, user string) *workspaceSocket {
	t.Helper()
	token := httpx.RandomSecret()
	f.exec(t, "INSERT INTO sessions(hash,user_id,expires) VALUES(?,?,?)", httpx.SHA256Hex(token), user, time.Now().Add(time.Hour).UnixMilli())
	server := httptest.NewServer(f.Mux)
	t.Cleanup(server.Close)
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	conn, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(server.URL, "http")+"/api/collaboration", &websocket.DialOptions{HTTPHeader: http.Header{"Cookie": {"notes_session=" + token}, "Origin": {server.URL}}})
	workspaceCheck(t, err)
	t.Cleanup(func() { conn.CloseNow() })
	c := &workspaceSocket{conn, t}
	// Barrier: wait until the server registered the socket before starting writes.
	c.send(row{"type": "subscribe_auth_requests"})
	c.read("auth_requests_subscribed")
	return c
}
func (c *workspaceSocket) send(v row) {
	c.t.Helper()
	ctx, cancel := context.WithTimeout(c.t.Context(), 3*time.Second)
	defer cancel()
	workspaceCheck(c.t, wsjson.Write(ctx, c.conn, v))
}
func (c *workspaceSocket) read(kind string) row {
	c.t.Helper()
	ctx, cancel := context.WithTimeout(c.t.Context(), 3*time.Second)
	defer cancel()
	var m row
	workspaceCheck(c.t, wsjson.Read(ctx, c.conn, &m))
	if m["type"] != kind {
		c.t.Fatalf("expected %s, got %+v", kind, m)
	}
	return m
}
