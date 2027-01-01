package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"strings"
	"sync"
)

// ── 2. Claude Code Native Bidirectional stream-json Runner ──────────────────

type claudeStreamHandle struct {
	events <-chan agentEvent
	mu     sync.Mutex
	stdin  io.WriteCloser
	closed bool
}

func (h *claudeStreamHandle) Events() <-chan agentEvent { return h.events }

func (h *claudeStreamHandle) steerWithAttachments(ctx context.Context, text string, attachments []agentAttachment) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	frame, err := marshalClaudeUserFrame(text, attachments)
	if err != nil {
		return err
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closed || h.stdin == nil {
		return errAgentSteerClosed
	}
	_, err = h.stdin.Write(frame)
	return err
}

func (h *claudeStreamHandle) Steer(ctx context.Context, text string) error {
	return h.steerWithAttachments(ctx, text, nil)
}

func (h *claudeStreamHandle) closeStdin() {
	h.mu.Lock()
	if !h.closed {
		h.closed = true
		if h.stdin != nil {
			_ = h.stdin.Close()
		}
	}
	h.mu.Unlock()
}

func writeClaudeMCPConfigFile(mcpURL, token string) (string, func(), error) {
	if mcpURL == "" || token == "" {
		return "", func() {}, nil
	}
	payload, err := json.Marshal(map[string]any{
		"mcpServers": map[string]any{
			injectedHeiNoteMCPServerName: map[string]any{
				"type": "http",
				"url":  mcpURL,
				"headers": map[string]string{
					"Authorization": "Bearer " + token,
				},
			},
		},
	})
	if err != nil {
		return "", func() {}, err
	}
	f, err := os.CreateTemp("", "heinote-claude-mcp-*.json")
	if err != nil {
		return "", func() {}, err
	}
	path := f.Name()
	_ = f.Chmod(0o600)
	if _, err := f.Write(payload); err != nil {
		_ = f.Close()
		_ = os.Remove(path)
		return "", func() {}, err
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(path)
		return "", func() {}, err
	}
	return path, func() { _ = os.Remove(path) }, nil
}

func buildClaudeStreamArgs(req agentRunRequest, mcpConfigPath string) []string {
	args := []string{
		"-p",
		"--input-format", "stream-json",
		"--output-format", "stream-json",
		"--include-partial-messages",
		"--verbose",
	}
	if mcpConfigPath != "" {
		args = append(args, "--mcp-config", mcpConfigPath)
	}
	if req.AllowLocalTools {
		args = append(args, "--permission-mode", "bypassPermissions")
	} else if mcpConfigPath != "" {
		args = append(args, "--allowedTools", "mcp__"+injectedHeiNoteMCPServerName+"__*")
	}
	if req.SessionID != "" {
		args = append(args, "--resume", req.SessionID)
	}
	if strings.TrimSpace(req.SystemPrompt) != "" && req.SessionID == "" {
		args = append(args, "--append-system-prompt", req.SystemPrompt)
	}
	return args
}

type claudeStreamFrame struct {
	Type      string `json:"type"`
	Subtype   string `json:"subtype"`
	SessionID string `json:"session_id"`
	Result    string `json:"result"`
	IsError   bool   `json:"is_error"`
	Event     *struct {
		Type  string `json:"type"`
		Delta *struct {
			Type     string `json:"type"`
			Text     string `json:"text"`
			Thinking string `json:"thinking"`
		} `json:"delta"`
		ContentBlock *struct {
			Type string `json:"type"`
			Name string `json:"name"`
		} `json:"content_block"`
	} `json:"event"`
	Message *struct {
		Content []struct {
			Type string `json:"type"`
			Text string `json:"text"`
			Name string `json:"name"`
		} `json:"content"`
	} `json:"message"`
}

func dispatchClaudeStreamFrame(
	trimmed []byte,
	handle *claudeStreamHandle,
	sawDelta, sawError *bool,
	emit func(agentEvent),
) {
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return
	}
	var frame claudeStreamFrame
	if json.Unmarshal(trimmed, &frame) != nil {
		return
	}
	switch frame.Type {
	case "system":
		if frame.SessionID != "" {
			emit(agentEvent{Kind: evSessionInit, SessionID: frame.SessionID})
		}
	case "stream_event":
		if frame.Event != nil {
			if frame.Event.Delta != nil {
				if frame.Event.Delta.Type == "text_delta" && frame.Event.Delta.Text != "" {
					*sawDelta = true
					emit(agentEvent{Kind: evTextDelta, Text: frame.Event.Delta.Text})
				} else if frame.Event.Delta.Type == "thinking_delta" && frame.Event.Delta.Thinking != "" {
					emit(agentEvent{Kind: evThinking, Text: frame.Event.Delta.Thinking})
				}
			}
			if frame.Event.Type == "content_block_start" && frame.Event.ContentBlock != nil && frame.Event.ContentBlock.Type == "tool_use" {
				emit(agentEvent{Kind: evToolUse, ToolName: frame.Event.ContentBlock.Name})
			}
		}
	case "assistant":
		if !*sawDelta && frame.Message != nil {
			for _, blk := range frame.Message.Content {
				if blk.Type == "text" && blk.Text != "" {
					emit(agentEvent{Kind: evTextDelta, Text: blk.Text})
				} else if blk.Type == "tool_use" && blk.Name != "" {
					emit(agentEvent{Kind: evToolUse, ToolName: blk.Name})
				}
			}
		}
	case "result":
		if frame.SessionID != "" {
			emit(agentEvent{Kind: evSessionInit, SessionID: frame.SessionID})
		}
		if frame.IsError {
			*sawError = true
			msg := strings.TrimSpace(frame.Result)
			if msg == "" {
				msg = "Claude Code 执行返回错误"
			}
			emit(agentEvent{Kind: evError, Err: msg})
		} else if !*sawDelta && strings.TrimSpace(frame.Result) != "" {
			emit(agentEvent{Kind: evTextDelta, Text: frame.Result})
		}
		// Close stdin cleanly so Claude exits promptly once turn finishes.
		handle.closeStdin()
	}
}

func runClaudeStreamJSON(ctx context.Context, req agentRunRequest) (agentRunHandle, error) {
	cwd := ensureWorkDir(req.WorkDir)
	env := sanitizeAgentEnv(req)

	mcpConfigPath, cleanupMCP, err := writeClaudeMCPConfigFile(req.MCPURL, req.DelegatedToken)
	if err != nil {
		// Non-fatal: fall back to env vars if temp file creation fails.
		mcpConfigPath = ""
		cleanupMCP = func() {}
	}
	args := buildClaudeStreamArgs(req, mcpConfigPath)

	cmd := exec.Command(req.Agent.BinaryPath, args...)
	configureAgentCmd(cmd)
	cmd.Dir = cwd
	cmd.Env = env

	stdin, err := cmd.StdinPipe()
	if err != nil {
		cleanupMCP()
		return nil, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		_ = stdin.Close()
		cleanupMCP()
		return nil, err
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		_ = stdin.Close()
		cleanupMCP()
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		cleanupMCP()
		return nil, err
	}

	eventsCh := make(chan agentEvent, 64)
	handle := &claudeStreamHandle{events: eventsCh, stdin: stdin}

	// Send initial prompt frame immediately (with inline base64 images if present).
	if err := handle.steerWithAttachments(ctx, req.Prompt, req.Attachments); err != nil {
		handle.closeStdin()
		killAgentProcessTree(cmd)
		cleanupMCP()
		return nil, err
	}

	var stderrBuf bytes.Buffer
	var stderrMu sync.Mutex
	go func() {
		raw, _ := io.ReadAll(io.LimitReader(stderr, 8192))
		stderrMu.Lock()
		stderrBuf.Write(raw)
		stderrMu.Unlock()
	}()

	stopWatch := make(chan struct{})
	go func() {
		select {
		case <-ctx.Done():
			handle.closeStdin()
			killAgentProcessTree(cmd)
		case <-stopWatch:
		}
	}()

	go func() {
		defer close(eventsCh)
		defer close(stopWatch)
		defer cleanupMCP()

		emit := func(ev agentEvent) {
			select {
			case eventsCh <- ev:
			case <-ctx.Done():
			}
		}

		br := bufio.NewReaderSize(stdout, 64*1024)
		sawDelta := false
		sawError := false
		for {
			line, rerr := readLineUnlimited(br)
			if len(line) > 0 {
				dispatchClaudeStreamFrame(bytes.TrimSpace(line), handle, &sawDelta, &sawError, emit)
			}
			if rerr != nil {
				break
			}
		}

		waitErr := cmd.Wait()
		if ctx.Err() != nil {
			emit(agentEvent{Kind: evError, Err: "已取消执行"})
		} else if waitErr != nil && !sawError {
			stderrMu.Lock()
			tail := strings.TrimSpace(stderrBuf.String())
			stderrMu.Unlock()
			msg := waitErr.Error()
			if tail != "" {
				msg += ": " + tail
			}
			emit(agentEvent{Kind: evError, Err: msg})
		}
		emit(agentEvent{Kind: evDone})
	}()

	return handle, nil
}
