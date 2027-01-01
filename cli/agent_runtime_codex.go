package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// ── 3. Codex CLI Native `codex app-server --stdio` Runner ───────────────────

type codexHandle struct {
	events       <-chan agentEvent
	conn         *jsonrpcConn
	mu           sync.Mutex
	threadID     string
	activeTurnID string
}

func (h *codexHandle) Events() <-chan agentEvent { return h.events }

func (h *codexHandle) Steer(ctx context.Context, text string) error {
	h.mu.Lock()
	tid := h.threadID
	turnID := h.activeTurnID
	h.mu.Unlock()
	if tid == "" || turnID == "" {
		return errAgentSteerClosed
	}
	steerCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	_, err := h.conn.Call(steerCtx, "turn/steer", map[string]any{
		"threadId":       tid,
		"expectedTurnId": turnID,
		"input":          []map[string]any{{"type": "text", "text": text}},
	})
	return err
}

func buildCodexAppServerArgs(req agentRunRequest) []string {
	args := []string{"app-server", "--stdio"}
	if req.MCPURL != "" && req.DelegatedToken != "" {
		// Use a dedicated MCP server name (`heinote_space`) so we never collide with a user's
		// pre-existing stdio `[mcp_servers.heinote]` entry in ~/.codex/config.toml.
		// Token is sourced from HEINOTE_TOKEN env var (never leaked in CLI argv).
		override := fmt.Sprintf(
			"mcp_servers.%s={url=%s, bearer_token_env_var=\"HEINOTE_TOKEN\", enabled=true}",
			injectedHeiNoteMCPServerName,
			strconv.Quote(req.MCPURL),
		)
		args = append(args, "-c", override)
	}
	if req.AllowLocalTools {
		args = append(args, "-c", "sandbox_workspace_write.network_access=true")
	}
	return args
}

func buildCodexSandboxPolicy(allowLocalTools bool) map[string]any {
	if allowLocalTools {
		return map[string]any{
			"type":          "workspaceWrite",
			"networkAccess": true,
		}
	}
	return map[string]any{
		"type":          "readOnly",
		"networkAccess": true,
	}
}

func isSafeHeiNoteCommand(cmd string) bool {
	trimmed := strings.TrimSpace(cmd)
	if trimmed == "" {
		return false
	}
	if strings.ContainsAny(trimmed, ";&|`\n\r<>") {
		return false
	}
	fields := strings.Fields(trimmed)
	if len(fields) == 0 {
		return false
	}
	exe := strings.ReplaceAll(strings.Trim(fields[0], `"'`), "\\", "/")
	base := strings.ToLower(filepath.Base(exe))
	return base == "heinote" || base == "heinote.exe"
}

func buildCodexApprovalResponse(_ string, params json.RawMessage, allowLocalTools bool) map[string]any {
	if allowLocalTools {
		return map[string]any{"decision": "accept"}
	}
	var p struct {
		Command    string `json:"command"`
		ServerName string `json:"serverName"`
		Server     string `json:"server"`
	}
	_ = json.Unmarshal(params, &p)
	srv := strings.ToLower(strings.TrimSpace(p.ServerName))
	if srv == "" {
		srv = strings.ToLower(strings.TrimSpace(p.Server))
	}
	if srv == injectedHeiNoteMCPServerName || srv == "heinote" || isSafeHeiNoteCommand(p.Command) {
		return map[string]any{"decision": "accept"}
	}
	return map[string]any{"decision": "decline"}
}

func handleCodexNotification(
	handle *codexHandle,
	method string,
	params json.RawMessage,
	sawTurnDone *atomic.Bool,
	emit func(agentEvent),
) bool {
	switch method {
	case "turn/started":
		var ts struct {
			ThreadID string `json:"threadId"`
			Turn     struct {
				ID string `json:"id"`
			} `json:"turn"`
		}
		if json.Unmarshal(params, &ts) == nil && ts.Turn.ID != "" {
			handle.mu.Lock()
			if ts.ThreadID != "" {
				handle.threadID = ts.ThreadID
			}
			handle.activeTurnID = ts.Turn.ID
			handle.mu.Unlock()
		}
	case "item/agentMessage/delta":
		var d struct {
			Delta string `json:"delta"`
		}
		if json.Unmarshal(params, &d) == nil && d.Delta != "" {
			emit(agentEvent{Kind: evTextDelta, Text: d.Delta})
		}
	case "item/reasoning/summaryTextDelta", "item/reasoning/textDelta":
		var d struct {
			Delta string `json:"delta"`
		}
		if json.Unmarshal(params, &d) == nil && d.Delta != "" {
			emit(agentEvent{Kind: evThinking, Text: d.Delta})
		}
	case "item/started":
		var it struct {
			Item struct {
				Type    string `json:"type"`
				Command string `json:"command"`
				Tool    string `json:"tool"`
			} `json:"item"`
		}
		if json.Unmarshal(params, &it) == nil {
			name := it.Item.Tool
			if name == "" {
				name = it.Item.Type
			}
			if name != "" && name != "agentMessage" && name != "reasoning" {
				emit(agentEvent{Kind: evToolUse, ToolName: name})
			}
		}
	case "turn/completed":
		sawTurnDone.Store(true)
		handle.mu.Lock()
		handle.activeTurnID = ""
		handle.mu.Unlock()
		var tc struct {
			Turn struct {
				Status string `json:"status"`
				Error  *struct {
					Message string `json:"message"`
				} `json:"error"`
			} `json:"turn"`
		}
		if json.Unmarshal(params, &tc) == nil && tc.Turn.Status == "failed" {
			msg := "Codex 执行失败"
			if tc.Turn.Error != nil && tc.Turn.Error.Message != "" {
				msg = tc.Turn.Error.Message
			}
			emit(agentEvent{Kind: evError, Err: msg})
		}
		return true
	}
	return false
}

func openCodexThread(ctx context.Context, conn *jsonrpcConn, req agentRunRequest, cwd string) (string, error) {
	sandbox := "read-only"
	if req.AllowLocalTools {
		sandbox = "workspace-write"
	}
	threadCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()

	var (
		raw []byte
		err error
	)
	if req.SessionID != "" {
		raw, err = conn.Call(threadCtx, "thread/resume", map[string]any{
			"threadId":       req.SessionID,
			"cwd":            cwd,
			"sandbox":        sandbox,
			"approvalPolicy": "never",
		})
		if err != nil {
			return "", fmt.Errorf("%w: %v", errAgentSessionExpired, err)
		}
	} else {
		raw, err = conn.Call(threadCtx, "thread/start", map[string]any{
			"cwd":            cwd,
			"sandbox":        sandbox,
			"approvalPolicy": "never",
		})
		if err != nil {
			return "", fmt.Errorf("codex thread/start: %w", err)
		}
	}
	var resp struct {
		Thread struct {
			ID string `json:"id"`
		} `json:"thread"`
	}
	_ = json.Unmarshal(raw, &resp)
	threadID := resp.Thread.ID
	if threadID == "" && req.SessionID != "" {
		threadID = req.SessionID
	}
	if threadID == "" {
		return "", errors.New("codex 未返回 threadId")
	}
	return threadID, nil
}

func runCodexAppServer(ctx context.Context, req agentRunRequest) (agentRunHandle, error) {
	cwd := ensureWorkDir(req.WorkDir)
	env := sanitizeAgentEnv(req)

	eventsCh := make(chan agentEvent, 64)
	handle := &codexHandle{events: eventsCh}

	var (
		sawError    atomic.Bool
		sawTurnDone atomic.Bool
		connRef     atomic.Pointer[jsonrpcConn]
	)
	emit := func(ev agentEvent) {
		if ev.Kind == evError {
			sawError.Store(true)
		}
		select {
		case eventsCh <- ev:
		case <-ctx.Done():
		}
	}

	conn, err := startJSONRPCConn(ctx, req.Agent.BinaryPath, buildCodexAppServerArgs(req), cwd, env, jsonrpcHandlers{
		OnServerRequest: func(id json.RawMessage, method string, params json.RawMessage) {
			if c := connRef.Load(); c != nil {
				_ = c.ReplyResult(id, buildCodexApprovalResponse(method, params, req.AllowLocalTools))
			}
		},
		OnNotification: func(method string, params json.RawMessage) bool {
			return handleCodexNotification(handle, method, params, &sawTurnDone, emit)
		},
		OnExit: func(waitErr error) {
			defer close(eventsCh)
			if ctx.Err() != nil {
				emit(agentEvent{Kind: evError, Err: "已取消执行"})
				emit(agentEvent{Kind: evDone})
				return
			}
			if waitErr != nil && !sawError.Load() && !sawTurnDone.Load() {
				msg := waitErr.Error()
				if c := connRef.Load(); c != nil {
					if tail := c.StderrTail(); tail != "" {
						msg = msg + ": " + tail
					}
				}
				emit(agentEvent{Kind: evError, Err: msg})
			}
			emit(agentEvent{Kind: evDone})
		},
	})
	if err != nil {
		return nil, err
	}
	connRef.Store(conn)
	handle.conn = conn

	initCtx, initCancel := context.WithTimeout(ctx, 15*time.Second)
	_, err = conn.Call(initCtx, "initialize", map[string]any{
		"clientInfo": map[string]any{"name": "heinote", "version": Version},
	})
	initCancel()
	if err != nil {
		conn.Close()
		conn.WaitReader()
		return nil, fmt.Errorf("codex initialize: %w", err)
	}
	_ = conn.Notify("initialized", map[string]any{})

	threadID, err := openCodexThread(ctx, conn, req, cwd)
	if err != nil {
		conn.Close()
		conn.WaitReader()
		return nil, err
	}

	handle.mu.Lock()
	handle.threadID = threadID
	handle.mu.Unlock()
	emit(agentEvent{Kind: evSessionInit, SessionID: threadID})

	fullPrompt := req.Prompt
	if strings.TrimSpace(req.SystemPrompt) != "" && req.SessionID == "" {
		fullPrompt = "<system>\n" + req.SystemPrompt + "\n</system>\n\n" + req.Prompt
	}

	turnParams := map[string]any{
		"threadId":      threadID,
		"input":         buildCodexUserInput(fullPrompt, req.Attachments),
		"sandboxPolicy": buildCodexSandboxPolicy(req.AllowLocalTools),
	}
	turnCtx, turnCancel := context.WithTimeout(ctx, 15*time.Second)
	_, err = conn.Call(turnCtx, "turn/start", turnParams)
	turnCancel()
	if err != nil && ctx.Err() == nil && strings.Contains(strings.ToLower(err.Error()), "sandbox") {
		// Backward-compatibility fallback for older Codex CLI builds that reject readOnly.networkAccess.
		delete(turnParams, "sandboxPolicy")
		retryCtx, retryCancel := context.WithTimeout(ctx, 15*time.Second)
		_, err = conn.Call(retryCtx, "turn/start", turnParams)
		retryCancel()
	}
	if err != nil {
		conn.Close()
		conn.WaitReader()
		return nil, fmt.Errorf("codex turn/start: %w", err)
	}

	return handle, nil
}
