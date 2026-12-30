package chatnet

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/core"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

const (
	defaultWebhookTimeout     = 10 * time.Second
	defaultMaxConsecFails     = 10
	defaultWebhookRatePerMin  = 20
	defaultMaxAgentHop        = 4
	defaultSSEHeartbeat       = 25 * time.Second
	maxResponseExcerptBytes   = 2048
	deliveryRetentionWindow   = 7 * 24 * time.Hour
	agentEventRetentionWindow = 24 * time.Hour
	maxDeliveryRowsPerToken   = 200
)

var defaultWebhookRetryDelays = []time.Duration{5 * time.Second, 30 * time.Second, 120 * time.Second}

// WebhookManager owns outbound webhook delivery, retries, SSRF enforcement, and SSE streams.
type WebhookManager struct {
	store          *store.Store
	opts           WebhookOptions
	getAllowPriv   func() bool
	isImportActive func() bool
	streams        *streamHub

	retryDelays    []time.Duration
	timeout        time.Duration
	maxConsecFails int
	rateLimit      int
	maxAgentHop    int
	sseHeartbeat   time.Duration

	mu         sync.Mutex
	started    bool
	stopped    bool
	ctx        context.Context
	cancel     context.CancelFunc
	wakeCh     chan struct{}
	wg         sync.WaitGroup
	inFlight   int
	idleCond   *sync.Cond
	rateWindow map[string][]int64 // tokenID -> epoch ms timestamps

	hopSuppressed int64
}

// NewWebhookManager constructs a WebhookManager (call Start() to spawn background worker).
func NewWebhookManager(st *store.Store, opts WebhookOptions, getAllowPriv, isImportActive func() bool) *WebhookManager {
	retryDelays := opts.RetryDelays
	if len(retryDelays) == 0 {
		retryDelays = append([]time.Duration(nil), defaultWebhookRetryDelays...)
	}
	timeout := opts.Timeout
	if timeout <= 0 {
		timeout = defaultWebhookTimeout
	}
	maxFails := opts.MaxConsecutiveFailures
	if maxFails <= 0 {
		maxFails = defaultMaxConsecFails
	}
	rateLimit := opts.RateLimitPerMinute
	if rateLimit <= 0 {
		rateLimit = defaultWebhookRatePerMin
	}
	maxHop := opts.MaxAgentHop
	if maxHop <= 0 {
		if env := strings.TrimSpace(os.Getenv("WEBHOOK_MAX_AGENT_HOP")); env != "" {
			if n, err := strconv.Atoi(env); err == nil && n > 0 {
				maxHop = n
			}
		}
		if maxHop <= 0 {
			maxHop = defaultMaxAgentHop
		}
	}
	hb := opts.SSEHeartbeat
	if hb <= 0 {
		hb = defaultSSEHeartbeat
	}
	ctx, cancel := context.WithCancel(context.Background())
	m := &WebhookManager{
		store:          st,
		opts:           opts,
		getAllowPriv:   getAllowPriv,
		isImportActive: isImportActive,
		streams:        newStreamHub(st),
		retryDelays:    retryDelays,
		timeout:        timeout,
		maxConsecFails: maxFails,
		rateLimit:      rateLimit,
		maxAgentHop:    maxHop,
		sseHeartbeat:   hb,
		ctx:            ctx,
		cancel:         cancel,
		wakeCh:         make(chan struct{}, 1),
		rateWindow:     make(map[string][]int64),
	}
	m.idleCond = sync.NewCond(&m.mu)
	return m
}

func (m *WebhookManager) policy() SecurityPolicy {
	var allowOverride *bool
	if m.opts.AllowPrivateNet != nil {
		allowOverride = m.opts.AllowPrivateNet
	} else if m.getAllowPriv != nil && m.getAllowPriv() {
		v := true
		allowOverride = &v
	}
	return SecurityPolicyFromEnv(allowOverride, m.opts.AllowedHosts)
}

func (m *WebhookManager) ValidateURL(raw string) (string, error) {
	return ValidateWebhookURL(raw, m.policy())
}

func (m *WebhookManager) AgentHopSuppressed() int64 {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.hopSuppressed
}

func (m *WebhookManager) Start() {
	m.mu.Lock()
	if m.started || m.stopped {
		m.mu.Unlock()
		return
	}
	m.started = true
	m.wg.Add(1)
	m.mu.Unlock()

	go m.workerLoop()
	m.wake()
}

func (m *WebhookManager) Stop() {
	m.mu.Lock()
	if m.stopped {
		m.mu.Unlock()
		return
	}
	m.stopped = true
	cancel := m.cancel
	m.mu.Unlock()

	cancel()
	m.streams.closeAll()
	m.wg.Wait()
}

func (m *WebhookManager) wake() {
	select {
	case m.wakeCh <- struct{}{}:
	default:
	}
}

func (m *WebhookManager) DisconnectTokenStreams(tokenID string) {
	m.streams.disconnectToken(tokenID)
}

func (m *WebhookManager) IsTokenSSEOnline(tokenID string) bool {
	return m.streams.hasToken(tokenID)
}

func (m *WebhookManager) CancelDeliveriesForToken(tokenID string) {
	_ = m.store.WithLock(func() error {
		_, err := m.store.DB.Exec(
			"UPDATE webhook_deliveries SET status='cancelled', error_message='令牌已删除或关闭 Webhook', completed_at=? WHERE token_id=? AND status='pending'",
			httpx.NowISO(), tokenID,
		)
		return err
	})
}

// WaitForIdle blocks until all currently due deliveries finish (useful in tests).
func (m *WebhookManager) WaitForIdle(timeout time.Duration) error {
	deadline := time.Now().Add(timeout)
	for {
		var due int
		_ = m.store.WithLock(func() error {
			return m.store.DB.QueryRow(
				"SELECT COUNT(*) FROM webhook_deliveries WHERE status='pending' AND next_attempt_at<=?",
				time.Now().UnixMilli(),
			).Scan(&due)
		})
		m.mu.Lock()
		busy := m.inFlight > 0 || due > 0
		m.mu.Unlock()
		if !busy {
			return nil
		}
		if time.Now().After(deadline) {
			return errors.New("webhook manager WaitForIdle timed out")
		}
		time.Sleep(15 * time.Millisecond)
	}
}

func (m *WebhookManager) workerLoop() {
	defer m.wg.Done()
	pruneTicker := time.NewTicker(10 * time.Minute)
	defer pruneTicker.Stop()
	timer := time.NewTimer(time.Hour)
	defer timer.Stop()

	for {
		if m.ctx.Err() != nil {
			return
		}
		nextWait := m.drainDue()
		if nextWait <= 0 {
			nextWait = time.Hour
		}
		if !timer.Stop() {
			select {
			case <-timer.C:
			default:
			}
		}
		timer.Reset(nextWait)
		select {
		case <-m.ctx.Done():
			return
		case <-m.wakeCh:
		case <-timer.C:
		case <-pruneTicker.C:
			m.pruneHistory()
		}
	}
}

type claimedDelivery struct {
	id          string
	tokenID     string
	eventType   string
	targetURL   string
	payloadJSON string
	attempts    int
	secret      string
	enabled     bool
	tokenURL    string
}

func (m *WebhookManager) drainDue() time.Duration {
	for {
		if m.ctx.Err() != nil {
			return 0
		}
		nowMs := time.Now().UnixMilli()
		var item *claimedDelivery
		var nextDueMs sql.NullInt64
		_ = m.store.WithLock(func() error {
			var (
				id, tokenID, evType, targetURL, payloadJSON string
				attempts                                    int
				tokSecret, tokURL                           sql.NullString
				tokEnabled                                  int
			)
			err := m.store.DB.QueryRow(`
				SELECT d.id, d.token_id, d.event_type, d.target_url, d.payload_json, d.attempts,
				       t.webhook_secret, t.webhook_enabled, t.webhook_url
				FROM webhook_deliveries d
				LEFT JOIN tokens t ON t.id = d.token_id
				WHERE d.status = 'pending' AND d.next_attempt_at <= ?
				ORDER BY d.next_attempt_at ASC, d.created_at ASC
				LIMIT 1`, nowMs).Scan(&id, &tokenID, &evType, &targetURL, &payloadJSON, &attempts, &tokSecret, &tokEnabled, &tokURL)
			if err == nil {
				item = &claimedDelivery{
					id: id, tokenID: tokenID, eventType: evType, targetURL: targetURL,
					payloadJSON: payloadJSON, attempts: attempts,
					secret: tokSecret.String, enabled: tokEnabled == 1, tokenURL: tokURL.String,
				}
				return nil
			}
			_ = m.store.DB.QueryRow("SELECT MIN(next_attempt_at) FROM webhook_deliveries WHERE status='pending'").Scan(&nextDueMs)
			return nil
		})
		if item == nil {
			if nextDueMs.Valid {
				delta := time.Duration(nextDueMs.Int64-time.Now().UnixMilli()) * time.Millisecond
				if delta < 10*time.Millisecond {
					delta = 10 * time.Millisecond
				}
				return delta
			}
			return time.Hour
		}

		m.mu.Lock()
		m.inFlight++
		m.mu.Unlock()
		m.processDelivery(item)
		m.mu.Lock()
		m.inFlight--
		m.idleCond.Broadcast()
		m.mu.Unlock()
	}
}

func (m *WebhookManager) processDelivery(item *claimedDelivery) {
	if !item.enabled || strings.TrimSpace(item.tokenURL) == "" {
		_ = m.store.WithLock(func() error {
			_, err := m.store.DB.Exec(
				"UPDATE webhook_deliveries SET status='cancelled', error_message='Webhook 已停用或删除', completed_at=? WHERE id=?",
				httpx.NowISO(), item.id,
			)
			return err
		})
		return
	}
	res := m.sendSignedHTTP(m.ctx, item.targetURL, item.secret, item.eventType, item.id, item.tokenID, item.payloadJSON)
	nowISO := httpx.NowISO()
	attempts := item.attempts + 1

	_ = m.store.Transaction(func(tx *sql.Tx) error {
		var statusArg any
		if res.httpStatus != nil {
			statusArg = *res.httpStatus
		}
		var errArg, excerptArg any
		if res.errMsg != "" {
			errArg = res.errMsg
		}
		if res.excerpt != "" {
			excerptArg = res.excerpt
		}
		if res.ok {
			if _, err := tx.Exec(`
				UPDATE webhook_deliveries
				SET status='success', attempts=?, http_status=?, duration_ms=?, error_message=NULL, response_excerpt=?, completed_at=?
				WHERE id=?`, attempts, statusArg, res.durationMs, excerptArg, nowISO, item.id); err != nil {
				return err
			}
			_, err := tx.Exec(`
				UPDATE tokens
				SET webhook_fail_count=0, webhook_paused_reason=NULL, webhook_last_status=?, webhook_last_at=?
				WHERE id=?`, statusArg, nowISO, item.tokenID)
			return err
		}

		// Retryable error & retries remaining
		retryIndex := attempts - 1
		if res.retryable && retryIndex < len(m.retryDelays) {
			nextAttempt := time.Now().Add(m.retryDelays[retryIndex]).UnixMilli()
			_, err := tx.Exec(`
				UPDATE webhook_deliveries
				SET status='pending', attempts=?, next_attempt_at=?, http_status=?, duration_ms=?, error_message=?, response_excerpt=?
				WHERE id=?`, attempts, nextAttempt, statusArg, res.durationMs, errArg, excerptArg, item.id)
			return err
		}

		// Terminal failure
		if _, err := tx.Exec(`
			UPDATE webhook_deliveries
			SET status='failed', attempts=?, http_status=?, duration_ms=?, error_message=?, response_excerpt=?, completed_at=?
			WHERE id=?`, attempts, statusArg, res.durationMs, errArg, excerptArg, nowISO, item.id); err != nil {
			return err
		}
		var failCount int
		if tx.QueryRow("SELECT webhook_fail_count FROM tokens WHERE id=?", item.tokenID).Scan(&failCount) == nil {
			failCount++
			if failCount >= m.maxConsecFails {
				reason := fmt.Sprintf("连续失败 %d 次已自动暂停（最后错误：%s）", failCount, nonEmptyOr(res.errMsg, "投递失败"))
				_, err := tx.Exec(`
					UPDATE tokens
					SET webhook_fail_count=?, webhook_enabled=0, webhook_paused_reason=?, webhook_last_status=?, webhook_last_at=?
					WHERE id=?`, failCount, reason, statusArg, nowISO, item.tokenID)
				return err
			}
			_, err := tx.Exec(`
				UPDATE tokens
				SET webhook_fail_count=?, webhook_last_status=?, webhook_last_at=?
				WHERE id=?`, failCount, statusArg, nowISO, item.tokenID)
			return err
		}
		return nil
	})
}

type httpSendResult struct {
	ok         bool
	retryable  bool
	httpStatus *int
	durationMs int64
	errMsg     string
	excerpt    string
}

func (m *WebhookManager) sendSignedHTTP(parentCtx context.Context, targetURL, secret, eventType, deliveryID, tokenID, rawBody string) httpSendResult {
	start := time.Now()
	addrs, err := VerifyTargetHostBeforeSend(targetURL, m.policy(), m.opts.LookupIP)
	if err != nil {
		return httpSendResult{ok: false, retryable: false, durationMs: time.Since(start).Milliseconds(), errMsg: err.Error()}
	}

	reqCtx, cancel := context.WithTimeout(parentCtx, m.timeout)
	defer cancel()

	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, targetURL, strings.NewReader(rawBody))
	if err != nil {
		return httpSendResult{ok: false, retryable: false, durationMs: time.Since(start).Milliseconds(), errMsg: err.Error()}
	}
	ts := time.Now().Unix()
	req.Header.Set("Content-Type", "application/json; charset=utf-8")
	req.Header.Set("User-Agent", "HeiNote-Webhook/1.0")
	req.Header.Set("X-HeiNote-Event", eventType)
	req.Header.Set("X-HeiNote-Delivery", deliveryID)
	req.Header.Set("X-HeiNote-Timestamp", strconv.FormatInt(ts, 10))
	req.Header.Set("X-HeiNote-Token-Id", tokenID)
	if secret != "" {
		req.Header.Set("X-HeiNote-Signature", SignWebhookPayload(secret, ts, rawBody))
	}

	client := m.buildHTTPClient(addrs)
	resp, err := client.Do(req)
	dur := time.Since(start).Milliseconds()
	if err != nil {
		if errors.Is(err, errRedirectBlocked) {
			return httpSendResult{ok: false, retryable: false, durationMs: dur, errMsg: "安全限制：Webhook 不允许 HTTP 重定向。"}
		}
		return httpSendResult{ok: false, retryable: true, durationMs: dur, errMsg: err.Error()}
	}
	defer resp.Body.Close()
	bodyBytes, _ := io.ReadAll(io.LimitReader(resp.Body, maxResponseExcerptBytes))
	excerpt := strings.TrimSpace(string(bodyBytes))
	code := resp.StatusCode

	if code >= 200 && code < 300 {
		return httpSendResult{ok: true, httpStatus: &code, durationMs: dur, excerpt: excerpt}
	}
	if code >= 300 && code < 400 {
		return httpSendResult{ok: false, retryable: false, httpStatus: &code, durationMs: dur, errMsg: fmt.Sprintf("HTTP %d 重定向被安全策略拒绝", code), excerpt: excerpt}
	}
	retryable := code == 408 || code == 429 || code >= 500
	return httpSendResult{
		ok: false, retryable: retryable, httpStatus: &code, durationMs: dur,
		errMsg: fmt.Sprintf("HTTP %d", code), excerpt: excerpt,
	}
}

var errRedirectBlocked = errors.New("webhook redirects blocked")

func (m *WebhookManager) buildHTTPClient(pinnedAddrs []string) *http.Client {
	if m.opts.HTTPClient != nil {
		c := *m.opts.HTTPClient
		c.CheckRedirect = func(*http.Request, []*http.Request) error { return errRedirectBlocked }
		return &c
	}
	dialer := &net.Dialer{Timeout: m.timeout, KeepAlive: 15 * time.Second}
	tr := &http.Transport{
		DisableKeepAlives: true,
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			_, port, err := net.SplitHostPort(addr)
			if err != nil {
				return nil, err
			}
			// Pin to the SSRF-verified IP(s) from VerifyTargetHostBeforeSend to defeat DNS rebinding.
			var lastErr error
			for _, ip := range pinnedAddrs {
				conn, err := dialer.DialContext(ctx, network, net.JoinHostPort(ip, port))
				if err == nil {
					return conn, nil
				}
				lastErr = err
			}
			if lastErr != nil {
				return nil, lastErr
			}
			return dialer.DialContext(ctx, network, addr)
		},
	}
	return &http.Client{
		Transport:     tr,
		Timeout:       m.timeout,
		CheckRedirect: func(*http.Request, []*http.Request) error { return errRedirectBlocked },
	}
}

func (m *WebhookManager) SendTestPing(tokenID, siteURLOverride string) (*WebhookPingResult, error) {
	var tok *tokenWebhookRow
	err := m.store.WithLock(func() error {
		var r tokenWebhookRow
		err := m.store.DB.QueryRow(`
			SELECT id, user_id, name, display_name, allowed_scopes,
			       webhook_url, webhook_secret, webhook_events, webhook_enabled, webhook_shared_trigger,
			       webhook_fail_count, webhook_paused_reason, webhook_last_status, webhook_last_at
			FROM tokens WHERE id=?`, tokenID).Scan(
			&r.id, &r.userID, &r.name, &r.displayName, &r.allowedScopes,
			&r.url, &r.secret, &r.events, &r.enabled, &r.sharedTrigger,
			&r.failCount, &r.pausedReason, &r.lastStatus, &r.lastAt,
		)
		if err == sql.ErrNoRows {
			return httpx.Fail(404, "令牌不存在。", "not_found")
		}
		if err != nil {
			return err
		}
		tok = &r
		return nil
	})
	if err != nil {
		return nil, err
	}
	if !tok.url.Valid || strings.TrimSpace(tok.url.String) == "" {
		return nil, httpx.Fail(400, "该令牌尚未配置 Webhook 地址。", "webhook_not_configured")
	}

	deliveryID := "dlv_" + httpx.NewUUID()
	nowISO := httpx.NowISO()
	siteURL := strings.TrimRight(nonEmptyOr(siteURLOverride, m.opts.SiteURL), "/")
	agentName := nonEmptyOr(tok.displayName.String, tok.name)
	bodyBytes, _ := core.MarshalJSONNoEscape(map[string]any{
		"event": "webhook.ping", "deliveryId": deliveryID, "occurredAt": nowISO, "siteUrl": siteURL,
		"agent": map[string]any{"tokenId": tok.id, "name": agentName, "ownerUserId": tok.userID},
		"data":  map[string]any{"message": "HeiNote webhook ping"},
	})
	targetURL := strings.TrimSpace(tok.url.String)
	res := m.sendSignedHTTP(m.ctx, targetURL, tok.secret.String, "webhook.ping", deliveryID, tok.id, string(bodyBytes))

	status := "failed"
	if res.ok {
		status = "success"
	}
	var statusArg, errArg, excerptArg any
	if res.httpStatus != nil {
		statusArg = *res.httpStatus
	}
	if res.errMsg != "" {
		errArg = res.errMsg
	}
	if res.excerpt != "" {
		excerptArg = res.excerpt
	}
	_ = m.store.WithLock(func() error {
		_, _ = m.store.DB.Exec(`
			INSERT INTO webhook_deliveries(id, token_id, event_type, scope, page_id, message_id, target_url, payload_json, status, attempts, next_attempt_at, http_status, duration_ms, error_message, response_excerpt, created_at, completed_at)
			VALUES(?, ?, 'webhook.ping', '', '', NULL, ?, ?, ?, 1, 0, ?, ?, ?, ?, ?, ?)`,
			deliveryID, tok.id, targetURL, string(bodyBytes), status, statusArg, res.durationMs, errArg, excerptArg, nowISO, nowISO)
		if res.ok {
			_, _ = m.store.DB.Exec("UPDATE tokens SET webhook_last_status=?, webhook_last_at=? WHERE id=?", statusArg, nowISO, tok.id)
		}
		return nil
	})

	out := &WebhookPingResult{
		OK: res.ok, DeliveryID: deliveryID, HTTPStatus: res.httpStatus, DurationMs: res.durationMs,
	}
	if res.errMsg != "" {
		e := res.errMsg
		out.Error = &e
	}
	if res.excerpt != "" {
		ex := res.excerpt
		out.ResponseExcerpt = &ex
	}
	return out, nil
}

func (m *WebhookManager) ListDeliveries(tokenID string, limit int) ([]WebhookDeliveryDTO, error) {
	if limit <= 0 {
		limit = 20
	}
	if limit > 100 {
		limit = 100
	}
	out := make([]WebhookDeliveryDTO, 0)
	err := m.store.WithLock(func() error {
		rows, err := m.store.DB.Query(`
			SELECT id, token_id, event_type, scope, page_id, message_id, target_url, status, attempts,
			       http_status, duration_ms, error_message, response_excerpt, created_at, completed_at
			FROM webhook_deliveries
			WHERE token_id=?
			ORDER BY created_at DESC, id DESC
			LIMIT ?`, tokenID, limit)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var d WebhookDeliveryDTO
			var msgID, errMsg, excerpt, completedAt sql.NullString
			var httpStatus, durationMs sql.NullInt64
			if err := rows.Scan(
				&d.ID, &d.TokenID, &d.Event, &d.Scope, &d.PageID, &msgID, &d.TargetURL, &d.Status, &d.Attempts,
				&httpStatus, &durationMs, &errMsg, &excerpt, &d.CreatedAt, &completedAt,
			); err != nil {
				return err
			}
			d.Scope = externalScope(d.Scope)
			if msgID.Valid {
				s := msgID.String
				d.MessageID = &s
			}
			if httpStatus.Valid {
				n := int(httpStatus.Int64)
				d.HTTPStatus = &n
			}
			if durationMs.Valid {
				n := durationMs.Int64
				d.DurationMs = &n
			}
			if errMsg.Valid {
				s := errMsg.String
				d.ErrorMessage = &s
			}
			if excerpt.Valid {
				s := excerpt.String
				d.ResponseExcerpt = &s
			}
			if completedAt.Valid {
				s := completedAt.String
				d.CompletedAt = &s
			}
			out = append(out, d)
		}
		return rows.Err()
	})
	return out, err
}

func (m *WebhookManager) RetryDelivery(tokenID, deliveryID string) error {
	err := m.store.Transaction(func(tx *sql.Tx) error {
		var status string
		err := tx.QueryRow("SELECT status FROM webhook_deliveries WHERE id=? AND token_id=?", deliveryID, tokenID).Scan(&status)
		if err == sql.ErrNoRows {
			return httpx.Fail(404, "投递记录不存在。", "not_found")
		}
		if err != nil {
			return err
		}
		if status == "pending" {
			return httpx.Fail(409, "该投递仍在队列中，无需重试。", "conflict")
		}
		var urlStr sql.NullString
		if tx.QueryRow("SELECT webhook_url FROM tokens WHERE id=?", tokenID).Scan(&urlStr) != nil || !urlStr.Valid || strings.TrimSpace(urlStr.String) == "" {
			return httpx.Fail(400, "该令牌尚未配置 Webhook 地址。", "webhook_not_configured")
		}
		if _, err := tx.Exec(`
			UPDATE tokens
			SET webhook_enabled=1, webhook_fail_count=0, webhook_paused_reason=NULL
			WHERE id=?`, tokenID); err != nil {
			return err
		}
		_, err = tx.Exec(`
			UPDATE webhook_deliveries
			SET status='pending', attempts=0, next_attempt_at=?, target_url=?, error_message=NULL, completed_at=NULL
			WHERE id=? AND token_id=?`, time.Now().UnixMilli(), strings.TrimSpace(urlStr.String), deliveryID, tokenID)
		return err
	})
	if err == nil {
		m.wake()
	}
	return err
}

func (m *WebhookManager) pruneHistory() {
	delCutoff := time.Now().Add(-deliveryRetentionWindow).UTC().Format("2006-01-02T15:04:05.000Z")
	evCutoff := time.Now().Add(-agentEventRetentionWindow).UTC().Format("2006-01-02T15:04:05.000Z")
	_ = m.store.WithLock(func() error {
		_, _ = m.store.DB.Exec("DELETE FROM webhook_deliveries WHERE status != 'pending' AND created_at < ?", delCutoff)
		_, _ = m.store.DB.Exec("DELETE FROM agent_events WHERE created_at < ?", evCutoff)
		return nil
	})
}

func (m *WebhookManager) loadTokenRowQ(q store.Querier, tokenID string) (*tokenWebhookRow, error) {
	var r tokenWebhookRow
	err := q.QueryRow(`
		SELECT id, user_id, name, display_name, allowed_scopes,
		       webhook_url, webhook_secret, webhook_events, webhook_enabled, webhook_shared_trigger,
		       webhook_fail_count, webhook_paused_reason, webhook_last_status, webhook_last_at
		FROM tokens WHERE id=?`, tokenID).Scan(
		&r.id, &r.userID, &r.name, &r.displayName, &r.allowedScopes,
		&r.url, &r.secret, &r.events, &r.enabled, &r.sharedTrigger,
		&r.failCount, &r.pausedReason, &r.lastStatus, &r.lastAt,
	)
	if err == sql.ErrNoRows {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &r, nil
}
