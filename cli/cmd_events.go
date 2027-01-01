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

const defaultExecTimeoutSec = 120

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
