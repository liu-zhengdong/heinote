package main

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/url"
	"os"
	"os/signal"
	"strings"
	"sync"
	"syscall"
	"time"
)

// ── Standard MCP + Claude Code stdio Channel (`heinote channel`) ───────────

const (
	maxInboxEntries  = 50
	inboxResourceURI = "heinote://inbox"
)

type rpcEnvelope struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method,omitempty"`
	Params  json.RawMessage `json:"params,omitempty"`
}

type inboxEntry struct {
	EventID    string          `json:"eventId,omitempty"`
	Event      string          `json:"event"`
	ReceivedAt string          `json:"receivedAt"`
	Summary    string          `json:"summary"`
	Payload    json.RawMessage `json:"payload"`
}

type channelEventPayload struct {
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
		Database struct {
			ID    string `json:"id"`
			Title string `json:"title"`
			URL   string `json:"url"`
		} `json:"database"`
		Row struct {
			ID              string            `json:"id"`
			Title           string            `json:"title"`
			URL             string            `json:"url"`
			NamedProperties map[string]string `json:"namedProperties"`
		} `json:"row"`
		ChangedProperties []struct {
			ID          string `json:"id"`
			Name        string `json:"name"`
			Before      string `json:"before"`
			After       string `json:"after"`
			BeforeLabel string `json:"beforeLabel"`
			AfterLabel  string `json:"afterLabel"`
		} `json:"changedProperties"`
		Memo struct {
			ID       string   `json:"id"`
			ParentID string   `json:"parentId"`
			Text     string   `json:"text"`
			Tags     []string `json:"tags"`
			URL      string   `json:"url"`
		} `json:"memo"`
		Todo struct {
			ID          string `json:"id"`
			Title       string `json:"title"`
			Completed   bool   `json:"completed"`
			CompletedAt string `json:"completedAt"`
			URL         string `json:"url"`
		} `json:"todo"`
		Actor struct {
			Name    string `json:"name"`
			IsAgent bool   `json:"isAgent"`
		} `json:"actor"`
	} `json:"data"`
}

type channelServer struct {
	client          *Client
	serverName      string
	out             *bufio.Writer
	mu              sync.Mutex
	ready           bool
	pending         []map[string]any
	inbox           []inboxEntry
	subscribedInbox bool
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

func (s *channelServer) pushNotificationLocked(notif map[string]any) {
	if !s.ready {
		s.pending = append(s.pending, notif)
		return
	}
	if raw, err := json.Marshal(notif); err == nil {
		s.out.Write(raw)
		s.out.WriteByte('\n')
		_ = s.out.Flush()
	}
}

func (s *channelServer) handleIncomingEvent(frame sseFrame) {
	compactJSON, _ := compactEventJSON(frame)
	notif, summary := formatChannelNotificationWithSummary(frame)

	eventType := frame.Event
	if eventType == "" {
		var tmp struct {
			Event string `json:"event"`
		}
		if json.Unmarshal(compactJSON, &tmp) == nil && tmp.Event != "" {
			eventType = tmp.Event
		}
	}

	entry := inboxEntry{
		EventID:    frame.ID,
		Event:      eventType,
		ReceivedAt: time.Now().UTC().Format(time.RFC3339),
		Summary:    summary,
		Payload:    append(json.RawMessage(nil), compactJSON...),
	}

	s.mu.Lock()
	s.inbox = append(s.inbox, entry)
	if len(s.inbox) > maxInboxEntries {
		s.inbox = s.inbox[len(s.inbox)-maxInboxEntries:]
	}
	s.pushNotificationLocked(notif)
	if s.subscribedInbox {
		s.pushNotificationLocked(map[string]any{
			"jsonrpc": "2.0",
			"method":  "notifications/resources/updated",
			"params": map[string]any{
				"uri": inboxResourceURI,
			},
		})
	}
	s.mu.Unlock()
}

func (s *channelServer) snapshotInbox(limit int) []inboxEntry {
	s.mu.Lock()
	defer s.mu.Unlock()
	if limit <= 0 || limit > len(s.inbox) {
		limit = len(s.inbox)
	}
	start := len(s.inbox) - limit
	out := make([]inboxEntry, limit)
	copy(out, s.inbox[start:])
	return out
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
	notif, _ := formatChannelNotificationWithSummary(frame)
	return notif
}

func channelActorName(name string) string {
	if name == "" {
		return "成员"
	}
	return name
}

func formatChannelRowEvent(b *strings.Builder, eventType string, p *channelEventPayload, meta map[string]string) string {
	action := "新增了记录"
	if eventType == "database.row.updated" {
		action = "更新了记录"
	}
	actorName := channelActorName(p.Data.Actor.Name)
	summary := fmt.Sprintf("[%s / %s] %s%s「%s」", p.Data.SpaceName, p.Data.Database.Title, actorName, action, p.Data.Row.Title)
	fmt.Fprintf(b, "[小黑笔记 · %s / 数据库「%s」] %s%s「%s」",
		p.Data.SpaceName, p.Data.Database.Title, actorName, action, p.Data.Row.Title)
	if len(p.Data.ChangedProperties) > 0 {
		b.WriteString("\n属性变更：")
		for _, prop := range p.Data.ChangedProperties {
			before := prop.BeforeLabel
			if before == "" {
				before = prop.Before
			}
			after := prop.AfterLabel
			if after == "" {
				after = prop.After
			}
			if eventType == "database.row.created" {
				fmt.Fprintf(b, "\n- %s: %s", prop.Name, after)
			} else {
				fmt.Fprintf(b, "\n- %s: %s → %s", prop.Name, before, after)
			}
		}
	}
	fmt.Fprintf(b, "\n\n(database_id=%s, row_id=%s", p.Data.Database.ID, p.Data.Row.ID)
	if p.Data.Row.URL != "" {
		fmt.Fprintf(b, ", url=%s", p.Data.Row.URL)
	}
	b.WriteString(")")
	meta["database_id"] = p.Data.Database.ID
	meta["database_title"] = p.Data.Database.Title
	meta["row_id"] = p.Data.Row.ID
	meta["page_id"] = p.Data.Row.ID
	meta["page_title"] = p.Data.Row.Title
	meta["author"] = actorName
	meta["url"] = p.Data.Row.URL
	return summary
}

func formatChannelMemoEvent(b *strings.Builder, p *channelEventPayload, meta map[string]string) string {
	actorName := channelActorName(p.Data.Actor.Name)
	summary := fmt.Sprintf("[闪念] %s 记录了新闪念", actorName)
	fmt.Fprintf(b, "[小黑笔记 · 闪念] %s 记录了新闪念：\n%s", actorName, p.Data.Memo.Text)
	if len(p.Data.Memo.Tags) > 0 {
		fmt.Fprintf(b, "\n标签：#%s", strings.Join(p.Data.Memo.Tags, " #"))
		meta["tags"] = strings.Join(p.Data.Memo.Tags, ",")
	}
	fmt.Fprintf(b, "\n\n(memo_id=%s", p.Data.Memo.ID)
	if p.Data.Memo.URL != "" {
		fmt.Fprintf(b, ", url=%s", p.Data.Memo.URL)
	}
	b.WriteString(")")
	meta["memo_id"] = p.Data.Memo.ID
	meta["page_id"] = p.Data.Memo.ID
	meta["author"] = actorName
	meta["url"] = p.Data.Memo.URL
	return summary
}

func formatChannelTodoEvent(b *strings.Builder, eventType string, p *channelEventPayload, meta map[string]string) string {
	actorName := channelActorName(p.Data.Actor.Name)
	verb := "新建了待办"
	if eventType == "todo.completed" {
		verb = "完成了待办"
	}
	summary := fmt.Sprintf("[待办] %s%s「%s」", actorName, verb, p.Data.Todo.Title)
	fmt.Fprintf(b, "[小黑笔记 · 待办] %s%s：%s\n\n(todo_id=%s", actorName, verb, p.Data.Todo.Title, p.Data.Todo.ID)
	if p.Data.Todo.URL != "" {
		fmt.Fprintf(b, ", url=%s", p.Data.Todo.URL)
	}
	b.WriteString(")")
	meta["todo_id"] = p.Data.Todo.ID
	meta["page_id"] = p.Data.Todo.ID
	meta["author"] = actorName
	meta["url"] = p.Data.Todo.URL
	return summary
}

func formatChannelChatEvent(b *strings.Builder, p *channelEventPayload, meta map[string]string) string {
	verb := "发送了新消息"
	switch p.Data.Trigger {
	case "mention":
		verb = "@了你"
	case "reply":
		verb = "回复了你"
	}
	summary := fmt.Sprintf("[%s / %s] %s %s", p.Data.SpaceName, p.Data.Page.Title, p.Data.Message.Author.Name, verb)
	fmt.Fprintf(b, "[小黑笔记 · %s / %s] %s %s：\n",
		p.Data.SpaceName,
		p.Data.Page.Title,
		p.Data.Message.Author.Name,
		verb,
	)
	if p.Data.Message.Quote != nil && p.Data.Message.Quote.Preview != "" {
		fmt.Fprintf(b, "> 引用：%s\n", p.Data.Message.Quote.Preview)
	}
	bodyText := p.Data.Message.PlainText
	if bodyText == "" {
		bodyText = p.Data.Message.Body
	}
	b.WriteString(bodyText)
	fmt.Fprintf(b, "\n\n(page_id=%s, message_id=%s", p.Data.Page.ID, p.Data.Message.ID)
	if p.Data.Page.URL != "" {
		fmt.Fprintf(b, ", url=%s", p.Data.Page.URL)
	}
	b.WriteString(")")

	meta["trigger"] = p.Data.Trigger
	meta["page_id"] = p.Data.Page.ID
	meta["page_title"] = p.Data.Page.Title
	meta["message_id"] = p.Data.Message.ID
	meta["author"] = p.Data.Message.Author.Name
	meta["url"] = p.Data.Page.URL
	return summary
}

func formatChannelNotificationWithSummary(frame sseFrame) (map[string]any, string) {
	var payload channelEventPayload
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
		}, frame.Event
	}

	eventType := payload.Event
	if eventType == "" {
		eventType = frame.Event
	}

	meta := map[string]string{
		"event":       eventType,
		"delivery_id": payload.DeliveryID,
		"scope":       payload.Data.Scope,
		"space_name":  payload.Data.SpaceName,
	}
	if frame.ID != "" {
		meta["event_id"] = frame.ID
	}

	var b strings.Builder
	var summary string
	switch eventType {
	case "database.row.created", "database.row.updated":
		summary = formatChannelRowEvent(&b, eventType, &payload, meta)
	case "memo.created":
		summary = formatChannelMemoEvent(&b, &payload, meta)
	case "todo.created", "todo.completed":
		summary = formatChannelTodoEvent(&b, eventType, &payload, meta)
	default:
		summary = formatChannelChatEvent(&b, &payload, meta)
	}

	return map[string]any{
		"jsonrpc": "2.0",
		"method":  "notifications/claude/channel",
		"params": map[string]any{
			"content": b.String(),
			"meta":    meta,
		},
	}, summary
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
		{
			"name":        "list_inbox",
			"description": "List recent incoming HeiNote events buffered in heinote://inbox (mentions, database rows, memos, todos).",
			"inputSchema": map[string]any{
				"type": "object",
				"properties": map[string]any{
					"limit": map[string]any{
						"type":        "integer",
						"description": "Maximum number of recent events to return (default 20, max 50).",
					},
				},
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

	case "list_inbox":
		limit := 20
		if f, ok := args["limit"].(float64); ok && int(f) > 0 {
			limit = int(f)
			if limit > maxInboxEntries {
				limit = maxInboxEntries
			}
		}
		items := s.snapshotInbox(limit)
		raw, _ := json.Marshal(map[string]any{
			"uri":    inboxResourceURI,
			"count":  len(items),
			"events": items,
		})
		return toolText(string(raw), false)

	default:
		return toolText("unknown tool: "+name, true)
	}
}

func (s *channelServer) handleRPCInitialize(env rpcEnvelope) {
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
			"resources": map[string]any{
				"subscribe": true,
			},
		},
		"serverInfo": map[string]any{
			"name":    s.serverName,
			"version": Version,
		},
		"instructions": "Incoming HeiNote events arrive as <channel source=\"" + s.serverName + "\" ...> notifications and are also buffered in the MCP resource heinote://inbox (subscribe via resources/subscribe or read via resources/read / list_inbox). Use reply_page_chat to reply in a page chat room and get_page_context to inspect page markdown and messages.",
	})
	s.markReadyAndFlush()
}

func (s *channelServer) handleRPCResourcesRead(env rpcEnvelope) {
	var readParams struct {
		URI string `json:"uri"`
	}
	if err := json.Unmarshal(env.Params, &readParams); err != nil {
		s.writeError(env.ID, -32602, "Invalid params: "+err.Error())
		return
	}
	if readParams.URI != inboxResourceURI {
		s.writeError(env.ID, -32602, "Unknown resource URI: "+readParams.URI)
		return
	}
	items := s.snapshotInbox(maxInboxEntries)
	raw, _ := json.Marshal(map[string]any{
		"uri":    inboxResourceURI,
		"count":  len(items),
		"events": items,
	})
	s.writeResult(env.ID, map[string]any{
		"contents": []map[string]any{
			{
				"uri":      inboxResourceURI,
				"mimeType": "application/json",
				"text":     string(raw),
			},
		},
	})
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
		s.handleRPCInitialize(env)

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

	case "resources/list":
		if hasID {
			s.writeResult(env.ID, map[string]any{
				"resources": []map[string]any{
					{
						"uri":         inboxResourceURI,
						"name":        "HeiNote Event Inbox",
						"description": "Recent incoming HeiNote events (chat mentions/messages, database row changes, memos, todos).",
						"mimeType":    "application/json",
					},
				},
			})
		}

	case "resources/read":
		if hasID {
			s.handleRPCResourcesRead(env)
		}

	case "resources/subscribe":
		var subParams struct {
			URI string `json:"uri"`
		}
		if err := json.Unmarshal(env.Params, &subParams); err != nil || subParams.URI != inboxResourceURI {
			if hasID {
				s.writeError(env.ID, -32602, "Unknown resource URI: "+subParams.URI)
			}
			return
		}
		s.mu.Lock()
		s.subscribedInbox = true
		s.mu.Unlock()
		if hasID {
			s.writeResult(env.ID, map[string]any{})
		}

	case "resources/unsubscribe":
		var subParams struct {
			URI string `json:"uri"`
		}
		if err := json.Unmarshal(env.Params, &subParams); err == nil && (subParams.URI == "" || subParams.URI == inboxResourceURI) {
			s.mu.Lock()
			s.subscribedInbox = false
			s.mu.Unlock()
		}
		if hasID {
			s.writeResult(env.ID, map[string]any{})
		}

	default:
		if hasID {
			s.writeError(env.ID, -32601, "Method not found: "+env.Method)
		}
	}
}

func runChannelLoop(ctx context.Context, c *Client, serverName string, opts eventStreamOptions, in io.Reader, out io.Writer) error {
	srv := &channelServer{
		client:     c,
		serverName: serverName,
		out:        bufio.NewWriter(out),
	}

	initialCursor := strings.TrimSpace(opts.After)
	if initialCursor == "" {
		initialCursor = readCursorFile(opts.CursorFile)
	}
	tracker := newCursorTracker(opts.CursorFile, initialCursor)

	sseCtx, cancelSSE := context.WithCancel(ctx)
	defer cancelSSE()

	sseErrCh := make(chan error, 1)
	go func() {
		sseErrCh <- subscribeEventsLoop(
			sseCtx,
			c.URL,
			c.Token,
			opts,
			func(_ string) {
				fmt.Fprintf(os.Stderr, "# heinote channel (%s) connected to %s/api/v1/events\n", serverName, c.URL)
			},
			func(frame sseFrame) bool {
				srv.handleIncomingEvent(frame)
				tracker.Advance(frame.ID)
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
	specs := append(commonEventFlagSpecs(),
		flagSpec{name: "name"},
	)
	a, err := parseFlags(rawArgs, specs)
	if err != nil {
		die(err.Error(), 2)
	}
	opts := parseStreamOptions(c, a, false)
	serverName := a.strDefault("name", "heinote")

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	if err := runChannelLoop(ctx, c, serverName, opts, os.Stdin, os.Stdout); err != nil {
		die(err.Error(), 1)
	}
}
