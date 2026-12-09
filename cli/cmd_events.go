package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"strings"
	"sync"
	"syscall"
	"time"
)

type sseFrame struct {
	ID    string
	Event string
	Data  string
}

type sseFatalError struct {
	Status int
	Body   string
}

func (e *sseFatalError) Error() string {
	return fmt.Sprintf("HTTP %d: %s", e.Status, strings.TrimSpace(e.Body))
}

func normalizeEventList(raw string) string {
	if strings.TrimSpace(raw) == "" {
		return ""
	}
	var out []string
	for _, part := range strings.Split(raw, ",") {
		if p := strings.TrimSpace(part); p != "" {
			out = append(out, p)
		}
	}
	return strings.Join(out, ",")
}

func buildEventsURL(baseURL, events string, sharedTrigger, once bool, after string) string {
	q := url.Values{}
	if ev := normalizeEventList(events); ev != "" {
		q.Set("events", ev)
	}
	if !sharedTrigger {
		q.Set("sharedTrigger", "0")
	}
	if once {
		q.Set("once", "1")
	}
	if strings.TrimSpace(after) != "" {
		q.Set("after", strings.TrimSpace(after))
	}
	target := strings.TrimRight(baseURL, "/") + "/api/v1/events"
	if len(q) > 0 {
		target += "?" + q.Encode()
	}
	return target
}

func readSSEStream(r io.Reader, onFrame func(sseFrame) bool) error {
	scanner := bufio.NewScanner(r)
	scanner.Buffer(make([]byte, 64*1024), 2*1024*1024)
	var cur sseFrame
	var dataLines []string

	flush := func() bool {
		if cur.Event == "" && cur.ID == "" && len(dataLines) == 0 {
			return true
		}
		cur.Data = strings.Join(dataLines, "\n")
		frame := cur
		cur = sseFrame{}
		dataLines = nil
		if frame.Data == "" {
			return true
		}
		return onFrame(frame)
	}

	for scanner.Scan() {
		line := strings.TrimRight(scanner.Text(), "\r")
		if line == "" {
			if !flush() {
				return nil
			}
			continue
		}
		if strings.HasPrefix(line, ":") {
			continue
		}
		field, val, hasColon := strings.Cut(line, ":")
		if !hasColon {
			continue
		}
		val = strings.TrimPrefix(val, " ")
		switch field {
		case "event":
			cur.Event = val
		case "id":
			cur.ID = val
		case "data":
			dataLines = append(dataLines, val)
		}
	}
	if err := scanner.Err(); err != nil {
		return err
	}
	flush()
	return nil
}

func subscribeEventsLoop(
	ctx context.Context,
	baseURL string,
	token string,
	events string,
	sharedTrigger bool,
	once bool,
	initialAfter string,
	onReady func(data string),
	onEvent func(frame sseFrame) bool,
) error {
	httpClient := &http.Client{Timeout: 0}
	backoffs := []time.Duration{
		1 * time.Second,
		2 * time.Second,
		5 * time.Second,
		10 * time.Second,
		30 * time.Second,
	}
	attempt := 0
	lastID := strings.TrimSpace(initialAfter)

	for {
		if ctx.Err() != nil {
			return nil
		}
		reqURL := buildEventsURL(baseURL, events, sharedTrigger, once, "")
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, reqURL, nil)
		if err != nil {
			return err
		}
		req.Header.Set("Authorization", "Bearer "+token)
		req.Header.Set("Accept", "text/event-stream")
		req.Header.Set("Cache-Control", "no-cache")
		req.Header.Set("User-Agent", "heinote-cli/"+Version)
		if lastID != "" {
			req.Header.Set("Last-Event-ID", lastID)
		}

		resp, err := httpClient.Do(req)
		if err != nil {
			if ctx.Err() != nil {
				return nil
			}
			wait := backoffs[minInt(attempt, len(backoffs)-1)]
			attempt++
			logStatus("# SSE 连接失败（%v），%s 后重试…", err, wait)
			if !sleepCtx(ctx, wait) {
				return nil
			}
			continue
		}

		if resp.StatusCode != http.StatusOK {
			raw, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
			resp.Body.Close()
			if resp.StatusCode == http.StatusUnauthorized ||
				resp.StatusCode == http.StatusForbidden ||
				resp.StatusCode == http.StatusBadRequest ||
				resp.StatusCode == http.StatusNotFound {
				return &sseFatalError{Status: resp.StatusCode, Body: string(raw)}
			}
			wait := backoffs[minInt(attempt, len(backoffs)-1)]
			attempt++
			logStatus("# SSE 服务返回 HTTP %d，%s 后重试…", resp.StatusCode, wait)
			if !sleepCtx(ctx, wait) {
				return nil
			}
			continue
		}

		stopNow := false
		readErr := readSSEStream(resp.Body, func(frame sseFrame) bool {
			if frame.Event == "ready" {
				attempt = 0
				if onReady != nil {
					onReady(frame.Data)
				}
				return true
			}
			if frame.ID != "" {
				lastID = frame.ID
			}
			keepGoing := onEvent(frame)
			if !keepGoing || once {
				stopNow = true
				return false
			}
			return true
		})
		resp.Body.Close()

		if stopNow || ctx.Err() != nil {
			return nil
		}
		if readErr != nil && !errors.Is(readErr, context.Canceled) {
			logStatus("# SSE 流中断（%v），准备重连…", readErr)
		}
		wait := backoffs[minInt(attempt, len(backoffs)-1)]
		attempt++
		if !sleepCtx(ctx, wait) {
			return nil
		}
	}
}

func minInt(a, b int) int {
	if a < b {
		return a
	}
	return b
}

func sleepCtx(ctx context.Context, d time.Duration) bool {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-t.C:
		return true
	}
}

func cmdListen(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, []flagSpec{
		{name: "events"},
		{name: "no-shared-trigger", isBool: true},
		{name: "once", isBool: true},
		{name: "after"},
	})
	if err != nil {
		die(err.Error(), 2)
	}
	events := a.str("events")
	sharedTrigger := !a.flag("no-shared-trigger")
	once := a.flag("once")
	after := a.str("after")

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	out := bufio.NewWriter(os.Stdout)
	err = subscribeEventsLoop(
		ctx,
		c.URL,
		c.Token,
		events,
		sharedTrigger,
		once,
		after,
		func(data string) {
			logStatus("# 已连接小黑实时事件流（%s/api/v1/events）", c.URL)
		},
		func(frame sseFrame) bool {
			// Emit one compact JSON line per event to stdout for shell / daemon pipelines.
			var parsed any
			if jsonErr := json.Unmarshal([]byte(frame.Data), &parsed); jsonErr == nil {
				if m, ok := parsed.(map[string]any); ok && frame.ID != "" {
					m["eventId"] = frame.ID
				}
				encoded, _ := json.Marshal(parsed)
				out.Write(encoded)
				out.WriteByte('\n')
			} else {
				out.WriteString(frame.Data)
				out.WriteByte('\n')
			}
			_ = out.Flush()
			return !once
		},
	)
	if err != nil {
		die(err.Error(), 1)
	}
}

// ── Claude Code MCP stdio Channel (`heinote channel`) ──────────────────────

type rpcEnvelope struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method,omitempty"`
	Params  json.RawMessage `json:"params,omitempty"`
}

type channelServer struct {
	client     *Client
	serverName string
	out        *bufio.Writer
	mu         sync.Mutex
	ready      bool
	pending    []map[string]any
}

func (s *channelServer) writeJSON(msg map[string]any) {
	s.mu.Lock()
	defer s.mu.Unlock()
	raw, err := json.Marshal(msg)
	if err != nil {
		return
	}
	s.out.Write(raw)
	s.out.WriteByte('\n')
	_ = s.out.Flush()
}

func (s *channelServer) writeResult(id json.RawMessage, result any) {
	s.writeJSON(map[string]any{
		"jsonrpc": "2.0",
		"id":      id,
		"result":  result,
	})
}

func (s *channelServer) writeError(id json.RawMessage, code int, message string) {
	s.writeJSON(map[string]any{
		"jsonrpc": "2.0",
		"id":      id,
		"error": map[string]any{
			"code":    code,
			"message": message,
		},
	})
}

func (s *channelServer) pushChannelNotification(notif map[string]any) {
	s.mu.Lock()
	if !s.ready {
		s.pending = append(s.pending, notif)
		s.mu.Unlock()
		return
	}
	raw, err := json.Marshal(notif)
	if err == nil {
		s.out.Write(raw)
		s.out.WriteByte('\n')
		_ = s.out.Flush()
	}
	s.mu.Unlock()
}

func (s *channelServer) markReadyAndFlush() {
	s.mu.Lock()
	s.ready = true
	queued := s.pending
	s.pending = nil
	for _, notif := range queued {
		if raw, err := json.Marshal(notif); err == nil {
			s.out.Write(raw)
			s.out.WriteByte('\n')
		}
	}
	_ = s.out.Flush()
	s.mu.Unlock()
}

func formatChannelNotification(frame sseFrame) map[string]any {
	var payload struct {
		Event      string `json:"event"`
		DeliveryID string `json:"deliveryId"`
		OccurredAt string `json:"occurredAt"`
		SiteURL    string `json:"siteUrl"`
		Data       struct {
			Trigger   string `json:"trigger"`
			Scope     string `json:"scope"`
			SpaceName string `json:"spaceName"`
			Page      struct {
				ID    string `json:"id"`
				Title string `json:"title"`
				Kind  string `json:"kind"`
				URL   string `json:"url"`
			} `json:"page"`
			Message struct {
				ID        string `json:"id"`
				Body      string `json:"body"`
				PlainText string `json:"plainText"`
				CreatedAt string `json:"createdAt"`
				Author    struct {
					Name    string `json:"name"`
					IsAgent bool   `json:"isAgent"`
				} `json:"author"`
				Quote *struct {
					BlockID string `json:"blockId"`
					Preview string `json:"preview"`
				} `json:"quote"`
			} `json:"message"`
		} `json:"data"`
	}
	if err := json.Unmarshal([]byte(frame.Data), &payload); err != nil {
		return map[string]any{
			"jsonrpc": "2.0",
			"method":  "notifications/claude/channel",
			"params": map[string]any{
				"content": frame.Data,
				"meta": map[string]string{
					"event": frame.Event,
				},
			},
		}
	}

	verb := "发送了新消息"
	switch payload.Data.Trigger {
	case "mention":
		verb = "@了你"
	case "reply":
		verb = "回复了你"
	}

	var b strings.Builder
	fmt.Fprintf(&b, "[小黑笔记 · %s / %s] %s %s：\n",
		payload.Data.SpaceName,
		payload.Data.Page.Title,
		payload.Data.Message.Author.Name,
		verb,
	)
	if payload.Data.Message.Quote != nil && payload.Data.Message.Quote.Preview != "" {
		fmt.Fprintf(&b, "> 引用：%s\n", payload.Data.Message.Quote.Preview)
	}
	bodyText := payload.Data.Message.PlainText
	if bodyText == "" {
		bodyText = payload.Data.Message.Body
	}
	b.WriteString(bodyText)
	fmt.Fprintf(&b, "\n\n(page_id=%s, message_id=%s", payload.Data.Page.ID, payload.Data.Message.ID)
	if payload.Data.Page.URL != "" {
		fmt.Fprintf(&b, ", url=%s", payload.Data.Page.URL)
	}
	b.WriteString(")")

	meta := map[string]string{
		"event":       payload.Event,
		"trigger":     payload.Data.Trigger,
		"delivery_id": payload.DeliveryID,
		"scope":       payload.Data.Scope,
		"space_name":  payload.Data.SpaceName,
		"page_id":     payload.Data.Page.ID,
		"page_title":  payload.Data.Page.Title,
		"message_id":  payload.Data.Message.ID,
		"author":      payload.Data.Message.Author.Name,
		"url":         payload.Data.Page.URL,
	}
	if frame.ID != "" {
		meta["event_id"] = frame.ID
	}

	return map[string]any{
		"jsonrpc": "2.0",
		"method":  "notifications/claude/channel",
		"params": map[string]any{
			"content": b.String(),
			"meta":    meta,
		},
	}
}

func (s *channelServer) toolList() []map[string]any {
	return []map[string]any{
		{
			"name":        "reply_page_chat",
			"description": "Reply to a HeiNote page chat room on behalf of this Agent token.",
			"inputSchema": map[string]any{
				"type": "object",
				"properties": map[string]any{
					"page_id": map[string]any{
						"type":        "string",
						"description": "Target HeiNote page ID (from the channel event meta.page_id).",
					},
					"body": map[string]any{
						"type":        "string",
						"description": "Reply message text (Markdown supported).",
					},
					"reply_to_id": map[string]any{
						"type":        "string",
						"description": "Optional message ID to reply to (from meta.message_id).",
					},
				},
				"required": []string{"page_id", "body"},
			},
		},
		{
			"name":        "get_page_context",
			"description": "Read a HeiNote page's markdown and surrounding chat messages for context.",
			"inputSchema": map[string]any{
				"type": "object",
				"properties": map[string]any{
					"page_id": map[string]any{
						"type":        "string",
						"description": "Target HeiNote page ID.",
					},
					"around_message_id": map[string]any{
						"type":        "string",
						"description": "Optional chat message ID to fetch surrounding messages.",
					},
					"include_markdown": map[string]any{
						"type":        "boolean",
						"description": "Whether to include page markdown body (default true).",
					},
				},
				"required": []string{"page_id"},
			},
		},
	}
}

func (s *channelServer) callTool(name string, args map[string]any) map[string]any {
	strArg := func(k string) string {
		v, _ := args[k].(string)
		return strings.TrimSpace(v)
	}
	toolText := func(text string, isErr bool) map[string]any {
		res := map[string]any{
			"content": []map[string]any{
				{"type": "text", "text": text},
			},
		}
		if isErr {
			res["isError"] = true
		}
		return res
	}

	switch name {
	case "reply_page_chat":
		pageID := strArg("page_id")
		bodyText := strArg("body")
		if pageID == "" || bodyText == "" {
			return toolText("reply_page_chat requires non-empty page_id and body", true)
		}
		reqBody := map[string]any{"body": bodyText}
		if replyTo := strArg("reply_to_id"); replyTo != "" {
			reqBody["replyToId"] = replyTo
		}
		st, payload := s.client.request("POST", "/api/v1/pages/"+url.PathEscape(pageID)+"/messages", reqBody)
		raw, _ := json.Marshal(payload)
		return toolText(string(raw), st < 200 || st >= 300)

	case "get_page_context":
		pageID := strArg("page_id")
		if pageID == "" {
			return toolText("get_page_context requires non-empty page_id", true)
		}
		includeMd := true
		if v, ok := args["include_markdown"].(bool); ok {
			includeMd = v
		}
		out := map[string]any{"pageId": pageID}
		msgPath := "/api/v1/pages/" + url.PathEscape(pageID) + "/messages?limit=20"
		if around := strArg("around_message_id"); around != "" {
			msgPath = "/api/v1/pages/" + url.PathEscape(pageID) + "/messages?around=" + url.QueryEscape(around)
		}
		msgSt, msgPayload := s.client.request("GET", msgPath, nil)
		out["messagesStatus"] = msgSt
		out["messages"] = msgPayload
		if includeMd {
			mdSt, mdPayload := s.client.request("GET", "/api/v1/pages/"+url.PathEscape(pageID)+"/markdown", nil)
			out["markdownStatus"] = mdSt
			out["markdown"] = mdPayload
		}
		raw, _ := json.Marshal(out)
		return toolText(string(raw), msgSt < 200 || msgSt >= 300)

	default:
		return toolText("unknown tool: "+name, true)
	}
}

func (s *channelServer) handleRPC(line string) {
	line = strings.TrimSpace(line)
	if line == "" {
		return
	}
	var env rpcEnvelope
	if err := json.Unmarshal([]byte(line), &env); err != nil {
		s.writeError(nil, -32700, "Parse error: "+err.Error())
		return
	}
	hasID := len(env.ID) > 0 && string(env.ID) != "null"

	switch env.Method {
	case "initialize":
		protoVersion := "2025-03-26"
		var initParams struct {
			ProtocolVersion string `json:"protocolVersion"`
		}
		if len(env.Params) > 0 && json.Unmarshal(env.Params, &initParams) == nil && initParams.ProtocolVersion != "" {
			protoVersion = initParams.ProtocolVersion
		}
		s.writeResult(env.ID, map[string]any{
			"protocolVersion": protoVersion,
			"capabilities": map[string]any{
				"experimental": map[string]any{
					"claude/channel": map[string]any{},
				},
				"tools": map[string]any{},
			},
			"serverInfo": map[string]any{
				"name":    s.serverName,
				"version": Version,
			},
			"instructions": "Incoming HeiNote page chat mentions/messages arrive as <channel source=\"" + s.serverName + "\" ...>. Use reply_page_chat to respond in the same page chat (pass meta.page_id and optionally meta.message_id as reply_to_id), and get_page_context to inspect surrounding messages or page markdown.",
		})
		s.markReadyAndFlush()

	case "notifications/initialized", "notifications/cancelled":
		// Notification, no response required.

	case "ping":
		if hasID {
			s.writeResult(env.ID, map[string]any{})
		}

	case "tools/list":
		if hasID {
			s.writeResult(env.ID, map[string]any{"tools": s.toolList()})
		}

	case "tools/call":
		if !hasID {
			return
		}
		var callParams struct {
			Name      string         `json:"name"`
			Arguments map[string]any `json:"arguments"`
		}
		if err := json.Unmarshal(env.Params, &callParams); err != nil {
			s.writeError(env.ID, -32602, "Invalid params: "+err.Error())
			return
		}
		if callParams.Arguments == nil {
			callParams.Arguments = map[string]any{}
		}
		s.writeResult(env.ID, s.callTool(callParams.Name, callParams.Arguments))

	default:
		if hasID {
			s.writeError(env.ID, -32601, "Method not found: "+env.Method)
		}
	}
}

func runChannelLoop(ctx context.Context, c *Client, serverName, events string, sharedTrigger bool, in io.Reader, out io.Writer) error {
	srv := &channelServer{
		client:     c,
		serverName: serverName,
		out:        bufio.NewWriter(out),
	}

	sseCtx, cancelSSE := context.WithCancel(ctx)
	defer cancelSSE()

	sseErrCh := make(chan error, 1)
	go func() {
		sseErrCh <- subscribeEventsLoop(
			sseCtx,
			c.URL,
			c.Token,
			events,
			sharedTrigger,
			false,
			"",
			func(_ string) {
				fmt.Fprintf(os.Stderr, "# heinote channel (%s) connected to %s/api/v1/events\n", serverName, c.URL)
			},
			func(frame sseFrame) bool {
				srv.pushChannelNotification(formatChannelNotification(frame))
				return true
			},
		)
	}()

	stdinDone := make(chan struct{})
	go func() {
		defer close(stdinDone)
		scanner := bufio.NewScanner(in)
		scanner.Buffer(make([]byte, 64*1024), 4*1024*1024)
		for scanner.Scan() {
			srv.handleRPC(scanner.Text())
		}
	}()

	select {
	case <-ctx.Done():
		cancelSSE()
		return nil
	case <-stdinDone:
		cancelSSE()
		return nil
	case err := <-sseErrCh:
		cancelSSE()
		return err
	}
}

func cmdChannel(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, []flagSpec{
		{name: "events"},
		{name: "no-shared-trigger", isBool: true},
		{name: "name"},
	})
	if err != nil {
		die(err.Error(), 2)
	}
	events := a.str("events")
	sharedTrigger := !a.flag("no-shared-trigger")
	serverName := a.strDefault("name", "heinote")

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	if err := runChannelLoop(ctx, c, serverName, events, sharedTrigger, os.Stdin, os.Stdout); err != nil {
		die(err.Error(), 1)
	}
}
