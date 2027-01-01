package collab

import (
	"context"
	"encoding/json"
	"net/http"
	"sync"
	"time"

	"github.com/coder/websocket"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
)

const (
	maxSockets       = 500
	maxUserSockets   = 25
	maxSubscriptions = 100
	maxMessageSize   = 32768
	heartbeat        = 30 * time.Second
)

type subscription struct {
	canEdit bool
	epoch   string
	seq     int64
}

type client struct {
	id                  string
	conn                *websocket.Conn
	creds               credentials
	local, authRequests bool
	pages               map[documentKey]subscription
	spaces              map[string]bool
	out                 chan []byte
	done                chan struct{}
	expired             bool
}

// Subscription changes, permission rechecks and commit fanout share one
// ordering. All network writes happen on per-client writers, outside mu.
type CollabHub struct {
	store                        *CollaborationStore
	cfg                          HubConfig
	mu                           sync.Mutex
	closed                       bool
	clients                      map[*client]bool
	connections                  int // includes reserved handshakes
	perUser                      map[string]int
	presence                     map[presenceKey]presenceEntry
	stopCommits, stopPermissions func()
}

func NewHub(s *CollaborationStore, cfg HubConfig) *CollabHub {
	h := &CollabHub{store: s, cfg: cfg, clients: map[*client]bool{}, perUser: map[string]int{}, presence: map[presenceKey]presenceEntry{}}
	h.stopCommits = s.OnCommit(h.broadcast)
	h.stopPermissions = s.OnPermissionChange(h.Revalidate)
	return h
}

func (h *CollabHub) reserve(user string) int {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closed || h.connections >= maxSockets {
		return http.StatusServiceUnavailable
	}
	if h.perUser[user] >= maxUserSockets {
		return http.StatusTooManyRequests
	}
	h.connections++
	h.perUser[user]++
	return 0
}

func (h *CollabHub) release(user string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.connections--
	h.perUser[user]--
	if h.perUser[user] == 0 {
		delete(h.perUser, user)
	}
}

func (h *CollabHub) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != "/api/collaboration" {
		http.NotFound(w, r)
		return
	}
	creds, ok := h.authenticate(r)
	if !ok {
		http.Error(w, "Forbidden", http.StatusForbidden)
		return
	}
	if status := h.reserve(creds.userID); status != 0 {
		http.Error(w, http.StatusText(status), status)
		return
	}
	defer h.release(creds.userID)
	local := httpx.IsLocalMachineAddress(r.RemoteAddr, "")
	// authenticate has checked the full Origin against the exact server or
	// mount origin. The default same-host check alone cannot handle peer mounts.
	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
	if err != nil {
		return
	}
	var shareInfo *httpx.ShareOriginResolution
	if creds.grantID == "" && h.cfg.ShareOrigin != nil {
		res := h.cfg.ShareOrigin(r)
		shareInfo = &res
	}
	conn.SetReadLimit(maxMessageSize)
	c := &client{id: httpx.NewUUID(), conn: conn, creds: creds, local: local,
		pages: map[documentKey]subscription{}, spaces: map[string]bool{}, out: make(chan []byte, 32), done: make(chan struct{})}
	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		conn.CloseNow()
		return
	}
	h.clients[c] = true
	if creds.grantID == "" && (h.cfg.Version != "" || h.cfg.BuildID != "" || shareInfo != nil) {
		msg := frame{"type": "server_version", "version": h.cfg.Version, "buildId": h.cfg.BuildID}
		if shareInfo != nil {
			msg["shareOrigin"] = shareInfo.ShareOrigin
			msg["shareOriginSource"] = shareInfo.ShareOriginSource
			msg["lanOrigins"] = shareInfo.LanOrigins
		}
		h.send(c, msg)
	}
	h.mu.Unlock()
	go h.writeLoop(c)
	defer func() {
		h.mu.Lock()
		h.disconnect(c, false)
		h.removePresence(func(_ presenceKey, v presenceEntry) bool { return v.socketID == c.id })
		h.mu.Unlock()
	}()
	start, count := time.Now(), 0
	for {
		_, data, err := conn.Read(context.Background())
		if err != nil {
			return
		}
		if time.Since(start) >= 2*time.Second {
			start, count = time.Now(), 0
		}
		count++
		h.handleMessage(c, data, count > 60)
	}
}

func (h *CollabHub) disconnect(c *client, expired bool) {
	if !h.clients[c] {
		return
	}
	delete(h.clients, c)
	c.expired = expired
	close(c.done)
}

func (h *CollabHub) send(c *client, value any) bool {
	if !h.clients[c] {
		return false
	}
	data, err := json.Marshal(value)
	if err != nil {
		return false
	}
	select {
	case c.out <- data:
		return true
	default:
		// Slow peers reconnect using their durable cursor. Never silently drop
		// one operation and keep delivering subsequent operations over a gap.
		h.disconnect(c, false)
		return false
	}
}

func (h *CollabHub) writeLoop(c *client) {
	ticker := time.NewTicker(heartbeat)
	defer ticker.Stop()
	defer c.conn.CloseNow()
	for {
		select {
		case <-c.done:
			if c.expired {
				c.conn.Close(websocket.StatusPolicyViolation, "Session expired")
			}
			return
		case data := <-c.out:
			select {
			case <-c.done:
				continue
			default:
			}
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			err := c.conn.Write(ctx, websocket.MessageText, data)
			cancel()
			if err != nil {
				return
			}
		case <-ticker.C:
			h.mu.Lock()
			if h.clients[c] {
				h.refresh(c)
			}
			active := h.clients[c]
			h.mu.Unlock()
			if !active {
				continue
			}
			ctx, cancel := context.WithTimeout(context.Background(), heartbeat)
			err := c.conn.Ping(ctx)
			cancel()
			if err != nil {
				return
			}
		}
	}
}

type Stats struct {
	Connections int `json:"connections"`
	OnlineUsers int `json:"onlineUsers"`
}

func (h *CollabHub) Stats() Stats {
	h.mu.Lock()
	defer h.mu.Unlock()
	users := map[string]bool{}
	for c := range h.clients {
		users[c.creds.userID] = true
	}
	return Stats{Connections: len(h.clients), OnlineUsers: len(users)}
}

func (h *CollabHub) Close() {
	h.stopCommits()
	h.stopPermissions()
	h.mu.Lock()
	h.closed = true
	var sockets []*websocket.Conn
	for c := range h.clients {
		h.disconnect(c, false)
		sockets = append(sockets, c.conn)
	}
	clear(h.presence)
	h.mu.Unlock()
	for _, conn := range sockets {
		conn.CloseNow()
	}
}
