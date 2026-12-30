package mcp

import (
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"

	"github.com/liu-zhengdong/heinote/backend/internal/chatnet"
	"github.com/liu-zhengdong/heinote/backend/internal/db"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
)

const (
	maxRunnerConnsGlobal   = 200
	maxRunnerConnsPerUser  = 10
	maxAgentsPerDevice     = 32
	maxProfilesPerDevice   = 64
	maxProfilesPerUser     = 256
	defaultRunnerHeartbeat = 30 * time.Second
	delegatedTokenTTL      = 15 * time.Minute
	maxActiveRunsPerUser   = 16
	maxStreamingTextChars  = 32_000
	defaultRunnerMaxHop    = 6
	runnerSendQueueCap     = 64
)

var (
	reRunnerKey    = regexp.MustCompile(`^[A-Za-z0-9._-]+$`)
	reRunnerAvatar = regexp.MustCompile(`^preset:(?:claude|codex|gpt|gemini|cursor|deepseek)$`)
)

// RunnerChatDispatchInput mirrors server/agent-runners.ts RunnerChatDispatchInput.
type RunnerChatDispatchInput struct {
	CanonicalScope         string
	PageID                 string
	PageTitle              string
	PageKind               string
	Message                chatnet.ChatMessageDTO
	Source                 string
	SenderUserID           string
	SenderTokenID          string
	MentionedAgentTokenIDs []string
	ReplyToTokenID         string
	AgentHop               int
	SiteURLOverride        string
}

type reportedAgent struct {
	Key           string `json:"key"`
	Adapter       string `json:"adapter"`
	Name          string `json:"name"`
	Avatar        string `json:"avatar"`
	Protocol      string `json:"protocol"`
	SupportsSteer bool   `json:"supportsSteer"`
	Version       string `json:"version"`
}

type onlineAgent struct {
	id            string
	userID        string
	deviceID      string
	deviceName    string
	key           string
	adapter       string
	displayName   string
	avatar        string
	protocol      string
	supportsSteer bool
	sharedTrigger bool
	version       string
}

type runnerConn struct {
	id            string
	ws            *websocket.Conn
	userID        string
	ownerName     string
	tokenID       string
	tokenDeviceID string
	tokenAccess   string
	allowedScopes []string
	deviceID      string
	deviceName    string
	platform      string
	cliVersion    string
	connectedAt   string
	alive         bool
	agents        map[string]*onlineAgent
	sendCh        chan []byte
	cancel        context.CancelFunc
}

type delegatedRunToken struct {
	rawToken       string
	runID          string
	userID         string
	agentID        string
	displayName    string
	avatar         string
	canonicalScope string
	externalScope  string
	pageID         string
	access         string
	expiresAt      time.Time
	repliedInChat  bool
}

type activeRun struct {
	runID             string
	connID            string
	userID            string
	triggeredByUserID string
	agentID           string
	agentKey          string
	agentName         string
	agentAvatar       string
	deviceName        string
	supportsSteer     bool
	canonicalScope    string
	externalScope     string
	pageID            string
	triggerMessageID  string
	delegatedToken    string
	status            map[string]any
	repliedInChat     bool
	expiresAt         time.Time
}

// AgentRunnerHub manages local CLI WebSocket runners, ephemeral delegated tokens, and runs.
// Implements chatnet.RunnerBridge.
type AgentRunnerHub struct {
	svc         *Service
	maxAgentHop int
	heartbeat   time.Duration
	defaultSite string

	mu              sync.Mutex
	started         bool
	stopped         bool
	ctx             context.Context
	cancel          context.CancelFunc
	wg              sync.WaitGroup
	connections     map[string]*runnerConn
	agentToConn     map[string]string
	activeRuns      map[string]*activeRun
	delegatedTokens map[string]*delegatedRunToken
}

func newAgentRunnerHub(svc *Service) *AgentRunnerHub {
	maxHop := svc.deps.MaxAgentHop
	if maxHop <= 0 {
		maxHop = defaultRunnerMaxHop
	}
	hb := svc.deps.Heartbeat
	if hb <= 0 {
		hb = defaultRunnerHeartbeat
	}
	ctx, cancel := context.WithCancel(context.Background())
	return &AgentRunnerHub{
		svc:             svc,
		maxAgentHop:     maxHop,
		heartbeat:       hb,
		defaultSite:     strings.TrimRight(svc.deps.PublicURL, "/"),
		ctx:             ctx,
		cancel:          cancel,
		connections:     make(map[string]*runnerConn),
		agentToConn:     make(map[string]string),
		activeRuns:      make(map[string]*activeRun),
		delegatedTokens: make(map[string]*delegatedRunToken),
	}
}

func stableRunnerAgentID(userID, deviceID, agentKey string) string {
	return "ra_" + httpx.SHA256Hex(userID + "\x00" + deviceID + "\x00" + agentKey)[:16]
}

func normalizeRunnerAvatar(adapter, name, requested string) string {
	raw := strings.TrimSpace(requested)
	if raw == "initial" || reRunnerAvatar.MatchString(raw) {
		return raw
	}
	if p := presetForName(adapter); p != "" {
		return "preset:" + p
	}
	if p := presetForName(name); p != "" {
		return "preset:" + p
	}
	return "initial"
}

func scopeMatchesAllowed(ownerUserID, canonicalScope string, allowed []string) bool {
	if allowed == nil {
		return true
	}
	if canonicalScope == "user:"+ownerUserID {
		return slices.Contains(allowed, "personal")
	}
	return slices.Contains(allowed, canonicalScope)
}

func (h *AgentRunnerHub) Start() {
	h.mu.Lock()
	if h.started || h.stopped {
		h.mu.Unlock()
		return
	}
	h.started = true
	h.wg.Add(1)
	h.mu.Unlock()
	go h.heartbeatLoop()
}

func (h *AgentRunnerHub) Stop() {
	h.mu.Lock()
	if h.stopped {
		h.mu.Unlock()
		return
	}
	h.stopped = true
	cancel := h.cancel
	connIDs := make([]string, 0, len(h.connections))
	for id := range h.connections {
		connIDs = append(connIDs, id)
	}
	h.mu.Unlock()

	cancel()
	for _, id := range connIDs {
		h.disconnectConnection(id, true)
	}
	h.mu.Lock()
	clear(h.delegatedTokens)
	clear(h.activeRuns)
	h.mu.Unlock()
	h.wg.Wait()
}

func (h *AgentRunnerHub) heartbeatLoop() {
	defer h.wg.Done()
	ticker := time.NewTicker(h.heartbeat)
	defer ticker.Stop()
	for {
		select {
		case <-h.ctx.Done():
			return
		case <-ticker.C:
			h.tick()
		}
	}
}

func (h *AgentRunnerHub) tick() {
	now := h.svc.deps.Now()
	var deadConns []string
	var pingConns []*runnerConn
	var expiredRuns []*activeRun

	h.mu.Lock()
	for _, c := range h.connections {
		if !c.alive {
			deadConns = append(deadConns, c.id)
			continue
		}
		c.alive = false
		pingConns = append(pingConns, c)
	}
	for k, entry := range h.delegatedTokens {
		if now.After(entry.expiresAt) {
			delete(h.delegatedTokens, k)
		}
	}
	for _, r := range h.activeRuns {
		if now.After(r.expiresAt) {
			expiredRuns = append(expiredRuns, r)
		}
	}
	h.mu.Unlock()

	for _, id := range deadConns {
		h.disconnectConnection(id, true)
	}
	for _, c := range pingConns {
		h.sendJSON(c, map[string]any{"type": "ping"})
	}
	for _, run := range expiredRuns {
		h.finishRun(run.runID, "", false, "本机 Agent 执行超时，已自动结束。", false)
	}
}

type upgradeAuth struct {
	userID        string
	ownerName     string
	tokenID       string
	tokenDeviceID string
	tokenAccess   string
	allowedScopes []string
}

func (h *AgentRunnerHub) authenticateUpgrade(r *http.Request) *upgradeAuth {
	rawToken := ""
	authz := strings.TrimSpace(r.Header.Get("Authorization"))
	if len(authz) > 7 && strings.EqualFold(authz[:7], "Bearer ") {
		rawToken = strings.TrimSpace(authz[7:])
	} else {
		rawToken = strings.TrimSpace(r.URL.Query().Get("token"))
	}
	if rawToken == "" {
		return nil
	}
	var out *upgradeAuth
	_ = h.svc.deps.Store.WithLock(func() error {
		var (
			tokID, userID, access string
			devID, scopesJSON     sql.NullString
			uHandle, uDisplay     string
			uDisabled, isOAuth    int
		)
		err := h.svc.deps.Store.DB.QueryRow(`
			SELECT t.id, t.user_id, t.access, t.device_id, t.allowed_scopes,
			       u.handle, u.display_name, COALESCE(u.disabled,0),
			       EXISTS(SELECT 1 FROM oauth_grants g WHERE g.token_id = t.id)
			FROM tokens t JOIN users u ON u.id = t.user_id
			WHERE t.hash=?`, httpx.SHA256Hex(rawToken)).Scan(
			&tokID, &userID, &access, &devID, &scopesJSON, &uHandle, &uDisplay, &uDisabled, &isOAuth,
		)
		if err != nil || uDisabled != 0 || isOAuth == 1 {
			return nil
		}
		if access != "read" {
			access = "write"
		}
		out = &upgradeAuth{
			userID: userID, ownerName: nonEmptyOr(uDisplay, uHandle),
			tokenID: tokID, tokenDeviceID: devID.String,
			tokenAccess: access, allowedScopes: parseAllowedScopes(scopesJSON),
		}
		return nil
	})
	return out
}

// HandleUpgrade accepts WebSocket connections on `/api/v1/runner/ws` (or `/api/v1/runners/ws`).
func (h *AgentRunnerHub) HandleUpgrade(w http.ResponseWriter, r *http.Request) bool {
	if r.URL.Path != "/api/v1/runner/ws" && r.URL.Path != "/api/v1/runners/ws" {
		return false
	}
	auth := h.authenticateUpgrade(r)
	if auth == nil {
		w.WriteHeader(http.StatusUnauthorized)
		return true
	}
	h.mu.Lock()
	if h.stopped || len(h.connections) >= maxRunnerConnsGlobal {
		h.mu.Unlock()
		w.WriteHeader(http.StatusServiceUnavailable)
		return true
	}
	userConns := 0
	for _, c := range h.connections {
		if c.userID == auth.userID {
			userConns++
		}
	}
	if userConns >= maxRunnerConnsPerUser {
		h.mu.Unlock()
		w.WriteHeader(http.StatusTooManyRequests)
		return true
	}
	h.mu.Unlock()

	ws, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
	if err != nil {
		return true
	}
	ws.SetReadLimit(4 << 20)
	connCtx, cancel := context.WithCancel(h.ctx)
	conn := &runnerConn{
		id: "rc_" + strings.ReplaceAll(httpx.NewUUID(), "-", "")[:16],
		ws: ws, userID: auth.userID, ownerName: auth.ownerName,
		tokenID: auth.tokenID, tokenDeviceID: auth.tokenDeviceID,
		tokenAccess: auth.tokenAccess, allowedScopes: auth.allowedScopes,
		connectedAt: httpx.NowISO(), alive: true,
		agents: make(map[string]*onlineAgent),
		sendCh: make(chan []byte, runnerSendQueueCap),
		cancel: cancel,
	}
	h.mu.Lock()
	h.connections[conn.id] = conn
	h.mu.Unlock()

	go h.writePump(connCtx, conn)
	h.readPump(connCtx, conn)
	return true
}

func (h *AgentRunnerHub) sendJSON(conn *runnerConn, payload any) {
	b, err := json.Marshal(payload)
	if err != nil {
		return
	}
	select {
	case conn.sendCh <- b:
	default:
	}
}

func (h *AgentRunnerHub) writePump(ctx context.Context, conn *runnerConn) {
	for {
		select {
		case <-ctx.Done():
			return
		case data := <-conn.sendCh:
			wctx, cancel := context.WithTimeout(ctx, 10*time.Second)
			err := conn.ws.Write(wctx, websocket.MessageText, data)
			cancel()
			if err != nil {
				h.disconnectConnection(conn.id, true)
				return
			}
		}
	}
}

func (h *AgentRunnerHub) readPump(ctx context.Context, conn *runnerConn) {
	defer h.disconnectConnection(conn.id, true)
	for {
		_, data, err := conn.ws.Read(ctx)
		if err != nil {
			return
		}
		h.mu.Lock()
		conn.alive = true
		h.mu.Unlock()
		var frame map[string]any
		if json.Unmarshal(data, &frame) != nil {
			h.sendJSON(conn, map[string]any{"type": "error", "code": "invalid_json", "message": "消息不是合法 JSON。"})
			continue
		}
		h.handleClientFrame(conn, data, strVal(frame["type"]))
	}
}

func (h *AgentRunnerHub) handleClientFrame(conn *runnerConn, raw []byte, msgType string) {
	switch msgType {
	case "pong":
		return
	case "hello":
		var msg struct {
			DeviceID   string          `json:"deviceId"`
			DeviceName string          `json:"deviceName"`
			Platform   string          `json:"platform"`
			CLIVersion string          `json:"cliVersion"`
			Agents     []reportedAgent `json:"agents"`
		}
		if json.Unmarshal(raw, &msg) != nil || !reRunnerKey.MatchString(strings.TrimSpace(msg.DeviceID)) || strings.TrimSpace(msg.DeviceName) == "" || len(msg.Agents) > maxAgentsPerDevice {
			h.sendJSON(conn, map[string]any{"type": "error", "code": "invalid_message", "message": "协议帧格式无效。"})
			return
		}
		devID := strings.TrimSpace(msg.DeviceID)
		if conn.tokenDeviceID != "" && conn.tokenDeviceID != devID {
			if data, err := json.Marshal(map[string]any{
				"type": "error", "code": "device_mismatch", "message": "该设备授权令牌已绑定其他电脑，不能在此设备上线。",
			}); err == nil {
				wctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
				_ = conn.ws.Write(wctx, websocket.MessageText, data)
				cancel()
			}
			h.disconnectConnection(conn.id, true)
			return
		}
		var staleIDs []string
		h.mu.Lock()
		for _, ex := range h.connections {
			if ex.id != conn.id && ex.userID == conn.userID && ex.deviceID == devID {
				staleIDs = append(staleIDs, ex.id)
			}
		}
		conn.deviceID = devID
		conn.deviceName = strings.TrimSpace(msg.DeviceName)
		conn.platform = strings.TrimSpace(msg.Platform)
		conn.cliVersion = strings.TrimSpace(msg.CLIVersion)
		h.mu.Unlock()
		for _, sid := range staleIDs {
			h.disconnectConnection(sid, true)
		}
		registered := h.syncConnectionAgents(conn, msg.Agents)
		outAgents := make([]map[string]any, 0, len(registered))
		for _, a := range registered {
			outAgents = append(outAgents, map[string]any{
				"key": a.key, "id": a.id, "displayName": a.displayName,
				"avatar": a.avatar, "sharedTrigger": a.sharedTrigger,
			})
		}
		h.sendJSON(conn, map[string]any{
			"type": "welcome", "connectionId": conn.id, "deviceId": devID,
			"userId": conn.userID, "agents": outAgents,
		})
		h.broadcastAgentsChanged(conn.userID)

	case "agents_update":
		h.mu.Lock()
		devID := conn.deviceID
		h.mu.Unlock()
		if devID == "" {
			h.sendJSON(conn, map[string]any{"type": "error", "code": "hello_required", "message": "请先发送 hello 注册设备。"})
			return
		}
		var msg struct {
			Agents []reportedAgent `json:"agents"`
		}
		if json.Unmarshal(raw, &msg) != nil || len(msg.Agents) > maxAgentsPerDevice {
			h.sendJSON(conn, map[string]any{"type": "error", "code": "invalid_message", "message": "协议帧格式无效。"})
			return
		}
		h.syncConnectionAgents(conn, msg.Agents)
		h.broadcastAgentsChanged(conn.userID)

	case "run_status":
		var msg struct {
			RunID     string  `json:"runId"`
			Phase     string  `json:"phase"`
			Detail    *string `json:"detail"`
			ToolName  *string `json:"toolName"`
			TextDelta string  `json:"textDelta"`
			Text      *string `json:"text"`
		}
		if json.Unmarshal(raw, &msg) != nil || msg.RunID == "" {
			return
		}
		var statusCopy map[string]any
		var scope, userID string
		h.mu.Lock()
		run := h.activeRuns[msg.RunID]
		if run != nil && run.connID == conn.id {
			nextText := strVal(run.status["text"])
			if msg.Text != nil {
				nextText = sliceRunes(*msg.Text, maxStreamingTextChars)
			} else if msg.TextDelta != "" {
				nextText = sliceRunes(nextText+msg.TextDelta, maxStreamingTextChars)
			}
			run.status["phase"] = msg.Phase
			if msg.Detail != nil {
				run.status["detail"] = *msg.Detail
			}
			if msg.ToolName != nil {
				run.status["toolName"] = *msg.ToolName
			}
			if nextText != "" {
				run.status["text"] = nextText
			}
			run.status["updatedAt"] = httpx.NowISO()
			statusCopy = cloneMap(run.status)
			scope, userID = run.canonicalScope, run.userID
		}
		h.mu.Unlock()
		if statusCopy != nil {
			h.emitRunStatus(scope, userID, statusCopy)
		}

	case "run_done":
		var msg struct {
			RunID       string `json:"runId"`
			FinalText   string `json:"finalText"`
			SelfReplied bool   `json:"selfReplied"`
			Error       string `json:"error"`
			Cancelled   bool   `json:"cancelled"`
		}
		if json.Unmarshal(raw, &msg) != nil || msg.RunID == "" {
			return
		}
		h.mu.Lock()
		run := h.activeRuns[msg.RunID]
		ok := run != nil && run.connID == conn.id
		h.mu.Unlock()
		if ok {
			h.finishRun(msg.RunID, msg.FinalText, msg.SelfReplied, msg.Error, msg.Cancelled)
		}
	default:
		h.sendJSON(conn, map[string]any{"type": "error", "code": "invalid_message", "message": "协议帧格式无效。"})
	}
}

func (h *AgentRunnerHub) syncConnectionAgents(conn *runnerConn, reported []reportedAgent) []*onlineAgent {
	nowISO := httpx.NowISO()
	type validItem struct {
		item    reportedAgent
		key     string
		proto   string
		agentID string
	}
	valid := make([]validItem, 0, len(reported))
	agentIDs := make([]string, 0, len(reported))
	seenID := make(map[string]bool, len(reported))
	for _, item := range reported {
		key := strings.TrimSpace(item.Key)
		if !reRunnerKey.MatchString(key) || strings.TrimSpace(item.Adapter) == "" || strings.TrimSpace(item.Name) == "" {
			continue
		}
		proto := nonEmptyOr(strings.TrimSpace(item.Protocol), "acp")
		agentID := stableRunnerAgentID(conn.userID, conn.deviceID, key)
		valid = append(valid, validItem{item: item, key: key, proto: proto, agentID: agentID})
		if !seenID[agentID] {
			seenID[agentID] = true
			agentIDs = append(agentIDs, agentID)
		}
	}
	out := make([]*onlineAgent, 0, len(valid))

	_ = h.svc.deps.Store.Transaction(func(tx *sql.Tx) error {
		type existingRow struct {
			name   string
			avatar string
			shared int
		}
		existing := make(map[string]existingRow, len(agentIDs))
		if err := db.QueryInChunks(
			tx,
			"SELECT id, display_name, avatar, shared_trigger FROM runner_agents WHERE id IN (",
			")",
			nil,
			agentIDs,
			nil,
			func(rows *sql.Rows) error {
				var id, name, av string
				var shared int
				if err := rows.Scan(&id, &name, &av, &shared); err != nil {
					return err
				}
				existing[id] = existingRow{name: name, avatar: av, shared: shared}
				return nil
			},
		); err != nil {
			return err
		}
		for _, v := range valid {
			displayName := strings.TrimSpace(v.item.Name)
			av := normalizeRunnerAvatar(v.item.Adapter, displayName, v.item.Avatar)
			shared := false
			if ex, ok := existing[v.agentID]; ok {
				if ex.name != "" {
					displayName = ex.name
				}
				if ex.avatar != "" {
					av = ex.avatar
				}
				shared = ex.shared == 1
				_, _ = tx.Exec("UPDATE runner_agents SET device_name=?, adapter=?, protocol=?, last_seen_at=? WHERE id=?",
					conn.deviceName, v.item.Adapter, v.proto, nowISO, v.agentID)
			} else {
				_, _ = tx.Exec(`
					INSERT INTO runner_agents(id, user_id, device_id, device_name, agent_key, adapter, display_name, avatar, protocol, shared_trigger, created_at, last_seen_at)
					VALUES(?,?,?,?,?,?,?,?,?,0,?,?)`,
					v.agentID, conn.userID, conn.deviceID, conn.deviceName, v.key, v.item.Adapter, displayName, av, v.proto, nowISO, nowISO)
				existing[v.agentID] = existingRow{name: displayName, avatar: av, shared: 0}
			}
			out = append(out, &onlineAgent{
				id: v.agentID, userID: conn.userID, deviceID: conn.deviceID, deviceName: conn.deviceName,
				key: v.key, adapter: v.item.Adapter, displayName: displayName, avatar: av,
				protocol: v.proto, supportsSteer: v.item.SupportsSteer, sharedTrigger: shared, version: v.item.Version,
			})
		}
		return nil
	})

	h.mu.Lock()
	for _, old := range conn.agents {
		if h.agentToConn[old.id] == conn.id {
			delete(h.agentToConn, old.id)
		}
	}
	clear(conn.agents)
	for _, a := range out {
		conn.agents[a.key] = a
		h.agentToConn[a.id] = conn.id
	}
	h.mu.Unlock()
	return out
}

func (h *AgentRunnerHub) disconnectConnection(connID string, closeSocket bool) {
	h.mu.Lock()
	conn, ok := h.connections[connID]
	if !ok {
		h.mu.Unlock()
		return
	}
	delete(h.connections, connID)
	for _, a := range conn.agents {
		if h.agentToConn[a.id] == connID {
			delete(h.agentToConn, a.id)
		}
	}
	var affectedRuns []string
	for rid, run := range h.activeRuns {
		if run.connID == connID {
			affectedRuns = append(affectedRuns, rid)
		}
	}
	hasDev := conn.deviceID != ""
	userID := conn.userID
	h.mu.Unlock()

	conn.cancel()
	if closeSocket {
		_ = conn.ws.Close(websocket.StatusNormalClosure, "")
	}
	for _, rid := range affectedRuns {
		h.finishRun(rid, "", false, "本机 Agent 中转客户端已断开连接。", false)
	}
	if hasDev {
		h.broadcastAgentsChanged(userID)
	}
}

func (h *AgentRunnerHub) DisconnectByToken(tokenID string) int {
	h.mu.Lock()
	var ids []string
	for _, c := range h.connections {
		if c.tokenID == tokenID {
			ids = append(ids, c.id)
		}
	}
	h.mu.Unlock()
	for _, id := range ids {
		h.disconnectConnection(id, true)
	}
	return len(ids)
}

func (h *AgentRunnerHub) broadcastAgentsChanged(userID string) {
	if h.svc.deps.Hub == nil {
		return
	}
	ev := map[string]any{"type": "chat_event", "action": "agents_changed", "scope": "all", "pageId": ""}
	h.svc.deps.Hub.NotifyUser(userID, ev)
	h.svc.deps.Hub.NotifyChat("user:"+userID, ev, userID)
}

func (h *AgentRunnerHub) emitRunStatus(canonicalScope, ownerUserID string, status map[string]any) {
	if h.svc.deps.Hub == nil {
		return
	}
	h.svc.deps.Hub.NotifyChat(canonicalScope, map[string]any{
		"type": "chat_event", "action": "agent_run",
		"scope": status["scope"], "pageId": status["pageId"], "run": status,
	}, ownerUserID)
}
