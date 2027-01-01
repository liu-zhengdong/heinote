package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

var (
	errAgentSessionExpired   = errors.New("agent session expired or cannot be resumed")
	errAgentSteerUnsupported = errors.New("agent does not support mid-turn steer")
	errAgentSteerClosed      = errors.New("agent turn already finished")
)

type agentEventKind string

const (
	evSessionInit agentEventKind = "session_init"
	evThinking    agentEventKind = "thinking"
	evToolUse     agentEventKind = "tool_use"
	evTextDelta   agentEventKind = "text_delta"
	evError       agentEventKind = "error"
	evDone        agentEventKind = "done"
)

type agentEvent struct {
	Kind      agentEventKind
	SessionID string
	Text      string
	ToolName  string
	Err       string
}

type agentAttachment struct {
	Name     string
	MimeType string
	Path     string
	IsImage  bool
}

type agentRunRequest struct {
	Agent           DiscoveredAgent
	Prompt          string
	SystemPrompt    string
	SessionID       string
	WorkDir         string
	SiteURL         string
	MCPURL          string
	DelegatedToken  string
	AllowLocalTools bool
	Attachments     []agentAttachment
}

const (
	maxInlineImageBytes          = 4 * 1024 * 1024
	injectedHeiNoteMCPServerName = "heinote_space"
)

func isSupportedInlineImageMIME(mime string) bool {
	switch strings.ToLower(strings.TrimSpace(mime)) {
	case "image/png", "image/jpeg", "image/gif", "image/webp":
		return true
	default:
		return false
	}
}

func readInlineImageBase64(att agentAttachment) (string, string, bool) {
	if !att.IsImage || att.Path == "" || !isSupportedInlineImageMIME(att.MimeType) {
		return "", "", false
	}
	st, err := os.Stat(att.Path)
	if err != nil || st.IsDir() || st.Size() == 0 || st.Size() > maxInlineImageBytes {
		return "", "", false
	}
	raw, err := os.ReadFile(att.Path)
	if err != nil {
		return "", "", false
	}
	return strings.ToLower(strings.TrimSpace(att.MimeType)), base64.StdEncoding.EncodeToString(raw), true
}

func buildACPPromptBlocks(text string, attachments []agentAttachment) []map[string]any {
	blocks := make([]map[string]any, 0, 1+len(attachments))
	for _, att := range attachments {
		if mime, data, ok := readInlineImageBase64(att); ok {
			blocks = append(blocks, map[string]any{
				"type":     "image",
				"mimeType": mime,
				"data":     data,
			})
		}
	}
	blocks = append(blocks, map[string]any{
		"type": "text",
		"text": text,
	})
	return blocks
}

func marshalClaudeUserFrame(text string, attachments []agentAttachment) ([]byte, error) {
	var blocks []map[string]any
	for _, att := range attachments {
		if mime, data, ok := readInlineImageBase64(att); ok {
			blocks = append(blocks, map[string]any{
				"type": "image",
				"source": map[string]any{
					"type":       "base64",
					"media_type": mime,
					"data":       data,
				},
			})
		}
	}
	var content any = text
	if len(blocks) > 0 {
		blocks = append(blocks, map[string]any{"type": "text", "text": text})
		content = blocks
	}
	b, err := json.Marshal(map[string]any{
		"type": "user",
		"message": map[string]any{
			"role":    "user",
			"content": content,
		},
	})
	if err != nil {
		return nil, err
	}
	return append(b, '\n'), nil
}

func buildCodexUserInput(text string, attachments []agentAttachment) []map[string]any {
	items := make([]map[string]any, 0, 1+len(attachments))
	for _, att := range attachments {
		if att.IsImage && att.Path != "" && isSupportedInlineImageMIME(att.MimeType) {
			items = append(items, map[string]any{
				"type": "localImage",
				"path": att.Path,
			})
		}
	}
	items = append(items, map[string]any{
		"type": "text",
		"text": text,
	})
	return items
}

type agentRunHandle interface {
	Events() <-chan agentEvent
	Steer(ctx context.Context, text string) error
}

// sanitizeAgentEnv strips nested-CLI guard vars (e.g. CLAUDECODE), avoids
// clobbering system NO_PROXY, and injects the per-run HeiNote scoped credentials.
func sanitizeAgentEnv(req agentRunRequest) []string {
	stripKeys := map[string]bool{
		"CLAUDECODE":          true,
		"CLAUDE_CODE_SESSION": true,
		"HEINOTE_TOKEN":       true,
		"HEINOTE_URL":         true,
		"HEINOTE_AGENT":       true,
		"HEINOTE_INSTANCE":    true,
	}
	raw := os.Environ()
	env := make([]string, 0, len(raw)+4)
	for _, kv := range raw {
		eq := strings.IndexByte(kv, '=')
		if eq <= 0 {
			continue
		}
		k := kv[:eq]
		v := kv[eq+1:]
		if stripKeys[strings.ToUpper(k)] {
			continue
		}
		if strings.EqualFold(k, "NO_PROXY") && strings.TrimSpace(v) == "" {
			continue
		}
		env = append(env, kv)
	}
	if req.SiteURL != "" {
		env = append(env, "HEINOTE_URL="+req.SiteURL)
	}
	if req.DelegatedToken != "" {
		env = append(env, "HEINOTE_TOKEN="+req.DelegatedToken)
	}
	return env
}

func ensureWorkDir(dir string) string {
	d := strings.TrimSpace(dir)
	if d == "" {
		d = filepath.Join(configDirPath(), "agent-workdir")
	}
	if abs, err := filepath.Abs(d); err == nil {
		d = abs
	}
	_ = os.MkdirAll(d, 0o700)
	return d
}

func launchLocalAgent(ctx context.Context, req agentRunRequest) (agentRunHandle, error) {
	switch req.Agent.Protocol {
	case protoClaudeStreamJSON:
		return runClaudeStreamJSON(ctx, req)
	case protoCodexAppServer:
		return runCodexAppServer(ctx, req)
	default:
		return runACPAgent(ctx, req)
	}
}

// ── 1. Unified ACP (Agent Client Protocol) Runner ───────────────────────────

type acpHandle struct {
	ctx     context.Context
	events  <-chan agentEvent
	conn    *jsonrpcConn
	sessID  string
	mu      sync.Mutex
	closed  bool
	pending int
	first   error
	allDone chan struct{}
}

func (h *acpHandle) Events() <-chan agentEvent { return h.events }

func (h *acpHandle) Steer(_ context.Context, _ string) error {
	return errAgentSteerUnsupported
}

func buildACPPermissionResponse(params json.RawMessage, allowLocalTools bool) map[string]any {
	var p struct {
		ToolCall struct {
			Title string `json:"title"`
			Kind  string `json:"kind"`
		} `json:"toolCall"`
		Options []struct {
			OptionID string `json:"optionId"`
			Kind     string `json:"kind"`
		} `json:"options"`
	}
	_ = json.Unmarshal(params, &p)

	titleLower := strings.ToLower(p.ToolCall.Title + " " + p.ToolCall.Kind)
	isSafeHeiNoteOrRead := strings.Contains(titleLower, "heinote") ||
		strings.Contains(titleLower, "read") ||
		strings.Contains(titleLower, "search") ||
		strings.Contains(titleLower, "list") ||
		strings.Contains(titleLower, "fetch")

	shouldAllow := allowLocalTools || isSafeHeiNoteOrRead
	chosen := ""
	if shouldAllow {
		for _, opt := range p.Options {
			if opt.Kind == "allow_once" || opt.Kind == "allow_always" {
				chosen = opt.OptionID
				break
			}
		}
		if chosen == "" && len(p.Options) > 0 {
			chosen = p.Options[0].OptionID
		}
	} else {
		for _, opt := range p.Options {
			if opt.Kind == "reject_once" || opt.Kind == "reject_always" {
				chosen = opt.OptionID
				break
			}
		}
	}

	if chosen != "" {
		return map[string]any{
			"outcome": map[string]any{
				"outcome":  "selected",
				"optionId": chosen,
			},
		}
	}
	return map[string]any{
		"outcome": map[string]any{"outcome": "cancelled"},
	}
}

func openACPSession(ctx context.Context, conn *jsonrpcConn, req agentRunRequest, cwd string) (string, error) {
	initCtx, initCancel := context.WithTimeout(ctx, 20*time.Second)
	initRaw, err := conn.Call(initCtx, "initialize", map[string]any{
		"protocolVersion":    1,
		"clientCapabilities": map[string]any{},
		"clientInfo": map[string]any{
			"name":    "heinote",
			"version": Version,
		},
	})
	initCancel()
	if err != nil {
		return "", fmt.Errorf("acp initialize: %w", err)
	}

	var initResp struct {
		AgentCapabilities struct {
			LoadSession         bool `json:"loadSession"`
			SessionCapabilities struct {
				Resume any `json:"resume"`
			} `json:"sessionCapabilities"`
		} `json:"agentCapabilities"`
	}
	_ = json.Unmarshal(initRaw, &initResp)

	// Inject HeiNote MCP server with ephemeral scoped Bearer token so the agent can
	// read/edit pages in the current space with zero manual MCP setup.
	mcpServers := []any{}
	if req.MCPURL != "" && req.DelegatedToken != "" {
		mcpServers = append(mcpServers, map[string]any{
			"name": "heinote",
			"type": "http",
			"url":  req.MCPURL,
			"headers": []map[string]string{
				{"name": "Authorization", "value": "Bearer " + req.DelegatedToken},
			},
		})
	}

	var sessResp struct {
		SessionID string `json:"sessionId"`
	}
	sessCtx, sessCancel := context.WithTimeout(ctx, 20*time.Second)
	defer sessCancel()
	if req.SessionID != "" {
		method := "session/load"
		if !initResp.AgentCapabilities.LoadSession && initResp.AgentCapabilities.SessionCapabilities.Resume != nil {
			method = "session/resume"
		}
		raw, loadErr := conn.Call(sessCtx, method, map[string]any{
			"sessionId":  req.SessionID,
			"cwd":        cwd,
			"mcpServers": mcpServers,
		})
		if loadErr != nil {
			if ctx.Err() != nil {
				return "", ctx.Err()
			}
			return "", fmt.Errorf("%w: %v", errAgentSessionExpired, loadErr)
		}
		_ = json.Unmarshal(raw, &sessResp)
		if sessResp.SessionID == "" {
			sessResp.SessionID = req.SessionID
		}
	} else {
		raw, newErr := conn.Call(sessCtx, "session/new", map[string]any{
			"cwd":        cwd,
			"mcpServers": mcpServers,
		})
		if newErr != nil {
			return "", fmt.Errorf("acp session/new: %w", newErr)
		}
		_ = json.Unmarshal(raw, &sessResp)
	}
	if sessResp.SessionID == "" {
		return "", errors.New("acp session/new 未返回 sessionId")
	}
	return sessResp.SessionID, nil
}

func runACPAgent(ctx context.Context, req agentRunRequest) (agentRunHandle, error) {
	cwd := ensureWorkDir(req.WorkDir)
	env := sanitizeAgentEnv(req)

	eventsCh := make(chan agentEvent, 64)
	var (
		activeSessionID string
		sessionMu       sync.RWMutex
		readyForUpdates atomic.Bool
		connRef         atomic.Pointer[jsonrpcConn]
	)

	emit := func(ev agentEvent) {
		select {
		case eventsCh <- ev:
		case <-ctx.Done():
		}
	}

	conn, err := startJSONRPCConn(ctx, req.Agent.BinaryPath, req.Agent.Args, cwd, env, jsonrpcHandlers{
		OnServerRequest: func(id json.RawMessage, method string, params json.RawMessage) {
			c := connRef.Load()
			if c == nil {
				return
			}
			if method == "session/request_permission" {
				_ = c.ReplyResult(id, buildACPPermissionResponse(params, req.AllowLocalTools))
				return
			}
			_ = c.ReplyError(id, -32601, fmt.Sprintf("unsupported client method: %s", method))
		},
		OnNotification: func(method string, params json.RawMessage) bool {
			// Some ACP servers emit permission prompts as notifications without id.
			if method == "session/request_permission" || method != "session/update" {
				return false
			}
			// Guard against historical replay emitted during session/load before prompt starts.
			if !readyForUpdates.Load() {
				return false
			}
			sessionMu.RLock()
			wantSID := activeSessionID
			sessionMu.RUnlock()
			handleACPUpdate(params, wantSID, emit)
			return false
		},
	})
	if err != nil {
		return nil, err
	}
	connRef.Store(conn)

	sessionID, err := openACPSession(ctx, conn, req, cwd)
	if err != nil {
		conn.Close()
		conn.WaitReader()
		return nil, err
	}

	sessionMu.Lock()
	activeSessionID = sessionID
	sessionMu.Unlock()
	emit(agentEvent{Kind: evSessionInit, SessionID: sessionID})

	// Open update gate right before sending prompt (after any session/load replay).
	readyForUpdates.Store(true)

	fullPrompt := req.Prompt
	if strings.TrimSpace(req.SystemPrompt) != "" && req.SessionID == "" {
		fullPrompt = "<system>\n" + req.SystemPrompt + "\n</system>\n\n" + req.Prompt
	}

	h := &acpHandle{
		ctx:     ctx,
		events:  eventsCh,
		conn:    conn,
		sessID:  sessionID,
		allDone: make(chan struct{}),
	}

	go func() {
		defer close(eventsCh)
		defer func() {
			conn.Close()
			conn.WaitReader()
		}()

		ch, cleanup, startErr := conn.StartCall("session/prompt", map[string]any{
			"sessionId": sessionID,
			"prompt":    buildACPPromptBlocks(fullPrompt, req.Attachments),
		})
		if startErr != nil {
			emit(agentEvent{Kind: evError, Err: startErr.Error()})
			emit(agentEvent{Kind: evDone})
			return
		}

		select {
		case res := <-ch:
			if res.Err != "" {
				emit(agentEvent{Kind: evError, Err: res.Err})
			}
		case <-ctx.Done():
			cleanup()
			_ = conn.Notify("session/cancel", map[string]any{"sessionId": sessionID})
			emit(agentEvent{Kind: evError, Err: "已取消执行"})
		}
		emit(agentEvent{Kind: evDone})
	}()

	return h, nil
}

func handleACPUpdate(params json.RawMessage, wantSID string, emit func(agentEvent)) {
	var env struct {
		SessionID string `json:"sessionId"`
		Update    struct {
			SessionUpdate string `json:"sessionUpdate"`
			Title         string `json:"title"`
			Kind          string `json:"kind"`
			Content       *struct {
				Type string `json:"type"`
				Text string `json:"text"`
			} `json:"content"`
		} `json:"update"`
	}
	if err := json.Unmarshal(params, &env); err != nil {
		return
	}
	if wantSID != "" && env.SessionID != "" && env.SessionID != wantSID {
		return
	}
	u := env.Update
	switch u.SessionUpdate {
	case "agent_message_chunk":
		if u.Content != nil && u.Content.Text != "" {
			emit(agentEvent{Kind: evTextDelta, Text: u.Content.Text})
		}
	case "agent_thought_chunk":
		if u.Content != nil && u.Content.Text != "" {
			emit(agentEvent{Kind: evThinking, Text: u.Content.Text})
		}
	case "tool_call", "tool_call_update":
		name := strings.TrimSpace(u.Title)
		if name == "" {
			name = strings.TrimSpace(u.Kind)
		}
		if name != "" {
			emit(agentEvent{Kind: evToolUse, ToolName: name})
		}
	}
}
