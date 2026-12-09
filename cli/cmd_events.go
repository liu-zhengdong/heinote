package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	defaultExecTimeoutSec = 120
	maxInboxEntries       = 50
	inboxResourceURI      = "heinote://inbox"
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

type eventStreamOptions struct {
	Events        string
	SharedTrigger bool
	Once          bool
	After         string
	Space         string
	Database      string
	Property      string
	Value         string
	HasValue      bool
	Tag           string
	CursorFile    string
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

func buildEventsURL(baseURL string, opts eventStreamOptions) string {
	q := url.Values{}
	if ev := normalizeEventList(opts.Events); ev != "" {
		q.Set("events", ev)
	}
	if !opts.SharedTrigger {
		q.Set("sharedTrigger", "0")
	}
	if opts.Once {
		q.Set("once", "1")
	}
	if strings.TrimSpace(opts.After) != "" {
		q.Set("after", strings.TrimSpace(opts.After))
	}
	if strings.TrimSpace(opts.Space) != "" {
		q.Set("space", strings.TrimSpace(opts.Space))
	}
	if strings.TrimSpace(opts.Database) != "" {
		q.Set("database", strings.TrimSpace(opts.Database))
	}
	if strings.TrimSpace(opts.Property) != "" {
		q.Set("property", strings.TrimSpace(opts.Property))
	}
	if opts.HasValue {
		q.Set("value", opts.Value)
	}
	if strings.TrimSpace(opts.Tag) != "" {
		q.Set("tag", strings.TrimSpace(opts.Tag))
	}
	target := strings.TrimRight(baseURL, "/") + "/api/v1/events"
	if len(q) > 0 {
		target += "?" + q.Encode()
	}
	return target
}

func readCursorFile(path string) string {
	if strings.TrimSpace(path) == "" {
		return ""
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(raw))
}

func writeCursorFileAtomic(path, cursor string) error {
	path = strings.TrimSpace(path)
	cursor = strings.TrimSpace(cursor)
	if path == "" || cursor == "" {
		return nil
	}
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".heinote-cursor-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	if _, err := tmp.WriteString(cursor + "\n"); err != nil {
		tmp.Close()
		_ = os.Remove(tmpName)
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	return os.Rename(tmpName, path)
}

type cursorTracker struct {
	path string
	mu   sync.Mutex
	max  int64
}

func newCursorTracker(path, initial string) *cursorTracker {
	t := &cursorTracker{path: strings.TrimSpace(path)}
	if n, err := strconv.ParseInt(strings.TrimSpace(initial), 10, 64); err == nil && n > 0 {
		t.max = n
	}
	return t
}

func (t *cursorTracker) Advance(idStr string) {
	if t == nil || t.path == "" {
		return
	}
	idStr = strings.TrimSpace(idStr)
	if idStr == "" {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if n, err := strconv.ParseInt(idStr, 10, 64); err == nil {
		if n <= t.max {
			return
		}
		t.max = n
	}
	if err := writeCursorFileAtomic(t.path, idStr); err != nil {
		logStatus("# 写入游标文件失败（%s）：%v", t.path, err)
	}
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
	opts eventStreamOptions,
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
	lastID := strings.TrimSpace(opts.After)
	if lastID == "" && strings.TrimSpace(opts.CursorFile) != "" {
		lastID = readCursorFile(opts.CursorFile)
	}

	reqOpts := opts
	reqOpts.After = ""

	for {
		if ctx.Err() != nil {
			return nil
		}
		reqURL := buildEventsURL(baseURL, reqOpts)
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
			if frame.Event == "truncated" {
				logStatus("# 离线积压事件超过重放上限，服务端已截断早期事件：%s", frame.Data)
				return true
			}
			if frame.ID != "" {
				lastID = frame.ID
			}
			keepGoing := onEvent(frame)
			if !keepGoing || opts.Once {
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

func compactEventJSON(frame sseFrame) ([]byte, map[string]any) {
	var parsed map[string]any
	if err := json.Unmarshal([]byte(frame.Data), &parsed); err != nil || parsed == nil {
		return []byte(frame.Data), nil
	}
	if frame.ID != "" {
		if _, exists := parsed["eventId"]; !exists {
			parsed["eventId"] = frame.ID
		}
	}
	encoded, err := json.Marshal(parsed)
	if err != nil {
		return []byte(frame.Data), parsed
	}
	return encoded, parsed
}

func nestedString(m map[string]any, keys ...string) string {
	cur := any(m)
	for _, k := range keys {
		obj, ok := cur.(map[string]any)
		if !ok || obj == nil {
			return ""
		}
		cur = obj[k]
	}
	if s, ok := cur.(string); ok {
		return s
	}
	return ""
}

func buildEventEnv(frame sseFrame, compactJSON []byte, parsed map[string]any) []string {
	eventType := frame.Event
	if s := nestedString(parsed, "event"); s != "" {
		eventType = s
	}
	deliveryID := nestedString(parsed, "deliveryId")
	scope := nestedString(parsed, "data", "scope")
	pageID := nestedString(parsed, "data", "page", "id")
	messageID := nestedString(parsed, "data", "message", "id")
	databaseID := nestedString(parsed, "data", "database", "id")
	rowID := nestedString(parsed, "data", "row", "id")
	memoID := nestedString(parsed, "data", "memo", "id")
	todoID := nestedString(parsed, "data", "todo", "id")
	if pageID == "" {
		if rowID != "" {
			pageID = rowID
		} else if memoID != "" {
			pageID = memoID
		} else if todoID != "" {
			pageID = todoID
		}
	}

	env := append([]string{}, os.Environ()...)
	set := func(k, v string) {
		if v != "" {
			env = append(env, k+"="+v)
		}
	}
	set("HEINOTE_EVENT", eventType)
	set("HEINOTE_EVENT_ID", frame.ID)
	set("HEINOTE_DELIVERY_ID", deliveryID)
	set("HEINOTE_SCOPE", scope)
	set("HEINOTE_PAGE_ID", pageID)
	set("HEINOTE_MESSAGE_ID", messageID)
	set("HEINOTE_DATABASE_ID", databaseID)
	set("HEINOTE_ROW_ID", rowID)
	set("HEINOTE_MEMO_ID", memoID)
	set("HEINOTE_TODO_ID", todoID)
	if len(compactJSON) <= 32*1024 {
		env = append(env, "HEINOTE_EVENT_JSON="+string(compactJSON))
	}
	return env
}

func runExecCommand(
	ctx context.Context,
	cmdLine string,
	timeout time.Duration,
	frame sseFrame,
	compactJSON []byte,
	parsed map[string]any,
	stdout io.Writer,
	stderr io.Writer,
) error {
	execCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	var cmd *exec.Cmd
	if runtime.GOOS == "windows" {
		cmd = exec.CommandContext(execCtx, "cmd", "/C", cmdLine)
	} else {
		cmd = exec.CommandContext(execCtx, "sh", "-c", cmdLine)
	}
	cmd.Stdin = bytes.NewReader(append(append([]byte{}, compactJSON...), '\n'))
	cmd.Stdout = stdout
	cmd.Stderr = stderr
	cmd.Env = buildEventEnv(frame, compactJSON, parsed)
	return cmd.Run()
}

func forwardEventHTTP(
	ctx context.Context,
	httpClient *http.Client,
	targetURL string,
	frame sseFrame,
	compactJSON []byte,
	parsed map[string]any,
) error {
	reqCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()

	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, targetURL, bytes.NewReader(compactJSON))
	if err != nil {
		return err
	}
	eventType := frame.Event
	if s := nestedString(parsed, "event"); s != "" {
		eventType = s
	}
	req.Header.Set("Content-Type", "application/json; charset=utf-8")
	req.Header.Set("User-Agent", "heinote-cli/"+Version)
	if eventType != "" {
		req.Header.Set("X-HeiNote-Event", eventType)
	}
	if frame.ID != "" {
		req.Header.Set("X-HeiNote-Event-Id", frame.ID)
	}
	if dlv := nestedString(parsed, "deliveryId"); dlv != "" {
		req.Header.Set("X-HeiNote-Delivery", dlv)
	}

	resp, err := httpClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		excerpt, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return fmt.Errorf("HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(excerpt)))
	}
	return nil
}

type listenConfig struct {
	Stream      eventStreamOptions
	ExecCmd     string
	ForwardURL  string
	Concurrency int
	ExecTimeout time.Duration
}

func runListenLoop(ctx context.Context, c *Client, cfg listenConfig, stdout, stderr io.Writer) error {
	if cfg.Concurrency <= 0 {
		cfg.Concurrency = 1
	}
	if cfg.ExecTimeout <= 0 {
		cfg.ExecTimeout = defaultExecTimeoutSec * time.Second
	}
	initialCursor := strings.TrimSpace(cfg.Stream.After)
	if initialCursor == "" {
		initialCursor = readCursorFile(cfg.Stream.CursorFile)
	}
	tracker := newCursorTracker(cfg.Stream.CursorFile, initialCursor)
	forwardClient := &http.Client{Timeout: 10 * time.Second}
	outBuf := bufio.NewWriter(stdout)
	var outMu sync.Mutex
	var wg sync.WaitGroup
	sem := make(chan struct{}, cfg.Concurrency)

	processEvent := func(frame sseFrame) {
		compactJSON, parsed := compactEventJSON(frame)
		ok := true

		if cfg.ExecCmd == "" && cfg.ForwardURL == "" {
			outMu.Lock()
			_, werr := outBuf.Write(compactJSON)
			if werr == nil {
				werr = outBuf.WriteByte('\n')
			}
			if werr == nil {
				werr = outBuf.Flush()
			}
			outMu.Unlock()
			if werr != nil {
				ok = false
				fmt.Fprintf(stderr, "# 写入标准输出失败：%v\n", werr)
			}
		} else {
			if cfg.ForwardURL != "" {
				if err := forwardEventHTTP(ctx, forwardClient, cfg.ForwardURL, frame, compactJSON, parsed); err != nil {
					ok = false
					fmt.Fprintf(stderr, "# 转发事件 %s 到 %s 失败：%v\n", frame.ID, cfg.ForwardURL, err)
				}
			}
			if cfg.ExecCmd != "" {
				if err := runExecCommand(ctx, cfg.ExecCmd, cfg.ExecTimeout, frame, compactJSON, parsed, stdout, stderr); err != nil {
					ok = false
					fmt.Fprintf(stderr, "# 执行 --exec 处理事件 %s 失败：%v\n", frame.ID, err)
				}
			}
		}

		if ok {
			tracker.Advance(frame.ID)
		}
	}

	err := subscribeEventsLoop(
		ctx,
		c.URL,
		c.Token,
		cfg.Stream,
		func(_ string) {
			logStatus("# 已连接小黑实时事件流（%s/api/v1/events）", c.URL)
		},
		func(frame sseFrame) bool {
			if cfg.Concurrency <= 1 {
				processEvent(frame)
			} else {
				sem <- struct{}{}
				wg.Add(1)
				go func(f sseFrame) {
					defer wg.Done()
					defer func() { <-sem }()
					processEvent(f)
				}(frame)
			}
			return !cfg.Stream.Once
		},
	)
	wg.Wait()
	return err
}

func commonEventFlagSpecs() []flagSpec {
	return []flagSpec{
		{name: "events"},
		{name: "no-shared-trigger", isBool: true},
		{name: "after"},
		{name: "space"},
		{name: "database"},
		{name: "property"},
		{name: "value"},
		{name: "tag"},
		{name: "cursor-file"},
	}
}

func parseStreamOptions(c *Client, a *parsedArgs, once bool) eventStreamOptions {
	cursorFile := strings.TrimSpace(a.str("cursor-file"))
	if a.has("cursor-file") {
		if strings.EqualFold(cursorFile, "none") {
			cursorFile = ""
		} else if strings.EqualFold(cursorFile, "auto") {
			cursorFile = defaultCursorFilePath(c)
		} else if cursorFile != "" {
			cursorFile = expandHome(cursorFile)
		}
	} else if !once && (c.InstanceName != "" || (c.AgentName != "" && c.AgentName != "default")) {
		cursorFile = defaultCursorFilePath(c)
	}
	opts := eventStreamOptions{
		Events:        a.str("events"),
		SharedTrigger: !a.flag("no-shared-trigger"),
		Once:          once,
		After:         a.str("after"),
		Space:         a.str("space"),
		Database:      a.str("database"),
		Property:      a.str("property"),
		Value:         a.str("value"),
		HasValue:      a.has("value"),
		Tag:           a.str("tag"),
		CursorFile:    cursorFile,
	}
	if opts.HasValue && strings.TrimSpace(opts.Property) == "" {
		die("参数 --value 必须与 --property 一起使用", 2)
	}
	return opts
}

func cmdListen(c *Client, rawArgs []string) {
	specs := append(commonEventFlagSpecs(),
		flagSpec{name: "once", isBool: true},
		flagSpec{name: "exec"},
		flagSpec{name: "forward"},
		flagSpec{name: "concurrency"},
		flagSpec{name: "exec-timeout"},
	)
	a, err := parseFlags(rawArgs, specs)
	if err != nil {
		die(err.Error(), 2)
	}

	streamOpts := parseStreamOptions(c, a, a.flag("once"))
	execCmd := strings.TrimSpace(a.str("exec"))
	forwardURL := strings.TrimSpace(a.str("forward"))
	if forwardURL != "" {
		u, parseErr := url.Parse(forwardURL)
		if parseErr != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
			die("--forward 必须是完整的 http:// 或 https:// 地址", 2)
		}
	}

	concurrency := 1
	if raw := strings.TrimSpace(a.str("concurrency")); raw != "" {
		n, convErr := strconv.Atoi(raw)
		if convErr != nil || n < 1 || n > 64 {
			die("--concurrency 必须是 1 到 64 之间的整数", 2)
		}
		concurrency = n
	}

	execTimeout := defaultExecTimeoutSec * time.Second
	if raw := strings.TrimSpace(a.str("exec-timeout")); raw != "" {
		n, convErr := strconv.Atoi(raw)
		if convErr != nil || n < 1 || n > 3600 {
			die("--exec-timeout 必须是 1 到 3600 之间的整数（秒）", 2)
		}
		execTimeout = time.Duration(n) * time.Second
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	err = runListenLoop(ctx, c, listenConfig{
		Stream:      streamOpts,
		ExecCmd:     execCmd,
		ForwardURL:  forwardURL,
		Concurrency: concurrency,
		ExecTimeout: execTimeout,
	}, os.Stdout, os.Stderr)
	if err != nil {
		die(err.Error(), 1)
	}
}

// ── Standard MCP + Claude Code stdio Channel (`heinote channel`) ───────────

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

func formatChannelNotificationWithSummary(frame sseFrame) (map[string]any, string) {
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
		action := "新增了记录"
		if eventType == "database.row.updated" {
			action = "更新了记录"
		}
		actorName := payload.Data.Actor.Name
		if actorName == "" {
			actorName = "成员"
		}
		summary = fmt.Sprintf("[%s / %s] %s%s「%s」", payload.Data.SpaceName, payload.Data.Database.Title, actorName, action, payload.Data.Row.Title)
		fmt.Fprintf(&b, "[小黑笔记 · %s / 数据库「%s」] %s%s「%s」",
			payload.Data.SpaceName, payload.Data.Database.Title, actorName, action, payload.Data.Row.Title)
		if len(payload.Data.ChangedProperties) > 0 {
			b.WriteString("\n属性变更：")
			for _, p := range payload.Data.ChangedProperties {
				before := p.BeforeLabel
				if before == "" {
					before = p.Before
				}
				after := p.AfterLabel
				if after == "" {
					after = p.After
				}
				if eventType == "database.row.created" {
					fmt.Fprintf(&b, "\n- %s: %s", p.Name, after)
				} else {
					fmt.Fprintf(&b, "\n- %s: %s → %s", p.Name, before, after)
				}
			}
		}
		fmt.Fprintf(&b, "\n\n(database_id=%s, row_id=%s", payload.Data.Database.ID, payload.Data.Row.ID)
		if payload.Data.Row.URL != "" {
			fmt.Fprintf(&b, ", url=%s", payload.Data.Row.URL)
		}
		b.WriteString(")")
		meta["database_id"] = payload.Data.Database.ID
		meta["database_title"] = payload.Data.Database.Title
		meta["row_id"] = payload.Data.Row.ID
		meta["page_id"] = payload.Data.Row.ID
		meta["page_title"] = payload.Data.Row.Title
		meta["author"] = actorName
		meta["url"] = payload.Data.Row.URL

	case "memo.created":
		actorName := payload.Data.Actor.Name
		if actorName == "" {
			actorName = "成员"
		}
		summary = fmt.Sprintf("[闪念] %s 记录了新闪念", actorName)
		fmt.Fprintf(&b, "[小黑笔记 · 闪念] %s 记录了新闪念：\n%s", actorName, payload.Data.Memo.Text)
		if len(payload.Data.Memo.Tags) > 0 {
			fmt.Fprintf(&b, "\n标签：#%s", strings.Join(payload.Data.Memo.Tags, " #"))
			meta["tags"] = strings.Join(payload.Data.Memo.Tags, ",")
		}
		fmt.Fprintf(&b, "\n\n(memo_id=%s", payload.Data.Memo.ID)
		if payload.Data.Memo.URL != "" {
			fmt.Fprintf(&b, ", url=%s", payload.Data.Memo.URL)
		}
		b.WriteString(")")
		meta["memo_id"] = payload.Data.Memo.ID
		meta["page_id"] = payload.Data.Memo.ID
		meta["author"] = actorName
		meta["url"] = payload.Data.Memo.URL

	case "todo.created", "todo.completed":
		actorName := payload.Data.Actor.Name
		if actorName == "" {
			actorName = "成员"
		}
		verb := "新建了待办"
		if eventType == "todo.completed" {
			verb = "完成了待办"
		}
		summary = fmt.Sprintf("[待办] %s%s「%s」", actorName, verb, payload.Data.Todo.Title)
		fmt.Fprintf(&b, "[小黑笔记 · 待办] %s%s：%s\n\n(todo_id=%s", actorName, verb, payload.Data.Todo.Title, payload.Data.Todo.ID)
		if payload.Data.Todo.URL != "" {
			fmt.Fprintf(&b, ", url=%s", payload.Data.Todo.URL)
		}
		b.WriteString(")")
		meta["todo_id"] = payload.Data.Todo.ID
		meta["page_id"] = payload.Data.Todo.ID
		meta["author"] = actorName
		meta["url"] = payload.Data.Todo.URL

	default:
		verb := "发送了新消息"
		switch payload.Data.Trigger {
		case "mention":
			verb = "@了你"
		case "reply":
			verb = "回复了你"
		}
		summary = fmt.Sprintf("[%s / %s] %s %s", payload.Data.SpaceName, payload.Data.Page.Title, payload.Data.Message.Author.Name, verb)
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

		meta["trigger"] = payload.Data.Trigger
		meta["page_id"] = payload.Data.Page.ID
		meta["page_title"] = payload.Data.Page.Title
		meta["message_id"] = payload.Data.Message.ID
		meta["author"] = payload.Data.Message.Author.Name
		meta["url"] = payload.Data.Page.URL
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
		if !hasID {
			return
		}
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
