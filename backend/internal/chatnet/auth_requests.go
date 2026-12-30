package chatnet

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"net/http"
	"strings"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

const (
	defaultAuthRequestTTL = 10 * time.Minute
	authCreateWindow      = 10 * time.Minute
	authCreatePerIP       = 10
	maxPendingAuthReqs    = 50
	maxAuthAvatarBytes    = 64 * 1024
)

type authRequestRow struct {
	id                   string
	name                 string
	displayName          sql.NullString
	avatar               sql.NullString
	avatarData           sql.NullString
	requestedScopes      sql.NullString
	deviceID             sql.NullString
	deviceName           sql.NullString
	access               string
	ip                   string
	status               string
	userID               sql.NullString
	tokenID              sql.NullString
	grantedToken         sql.NullString
	webhookURL           sql.NullString
	webhookEvents        sql.NullString
	grantedWebhookSecret sql.NullString
	createdAt            string
	expires              int64
	resolvedAt           sql.NullString
}

type authRequestHandler struct {
	svc           *Service
	createLimiter *httpx.BoundedRateLimiter
}

func newAuthRequestHandler(svc *Service) *authRequestHandler {
	return &authRequestHandler{
		svc:           svc,
		createLimiter: httpx.NewBoundedRateLimiter(authCreateWindow, authCreatePerIP),
	}
}

func (h *authRequestHandler) statusOf(row *authRequestRow) string {
	if row.status == "pending" && row.expires <= h.svc.deps.Now().UnixMilli() {
		return "expired"
	}
	return row.status
}

func (h *authRequestHandler) agentDTO(row *authRequestRow, includeSecrets bool) map[string]any {
	displayName := nonEmptyOr(row.displayName.String, row.name)
	out := map[string]any{
		"id":          row.id,
		"status":      h.statusOf(row),
		"name":        row.name,
		"displayName": displayName,
		"access":      row.access,
		"createdAt":   row.createdAt,
		"expiresAt":   httpx.FormatMillisISO(row.expires),
	}
	if row.avatar.Valid && row.avatar.String != "" {
		out["avatar"] = row.avatar.String
	}
	if row.deviceID.Valid && row.deviceID.String != "" {
		out["deviceId"] = row.deviceID.String
		out["deviceName"] = nonEmptyOr(row.deviceName.String, displayName)
	}
	if row.webhookURL.Valid && row.webhookURL.String != "" {
		out["webhookUrl"] = row.webhookURL.String
		out["webhookEvents"] = ParseWebhookEvents(row.webhookEvents.String)
	}
	if includeSecrets && row.grantedToken.Valid && row.grantedToken.String != "" {
		out["token"] = row.grantedToken.String
	}
	if includeSecrets && row.grantedWebhookSecret.Valid && row.grantedWebhookSecret.String != "" {
		out["webhookSecret"] = row.grantedWebhookSecret.String
	}
	return out
}

func pendingAuthDTO(row *authRequestRow) map[string]any {
	displayName := nonEmptyOr(row.displayName.String, row.name)
	var av, avData, devID, devName, whURL, scopes any
	if row.avatar.Valid && row.avatar.String != "" {
		av = row.avatar.String
	}
	if row.avatarData.Valid && row.avatarData.String != "" {
		avData = row.avatarData.String
	}
	if row.deviceID.Valid && row.deviceID.String != "" {
		devID = row.deviceID.String
		devName = nonEmptyOr(row.deviceName.String, displayName)
	}
	if s := parseAllowedScopes(row.requestedScopes); s != nil {
		scopes = s
	}
	whEvents := []string{}
	if row.webhookURL.Valid && row.webhookURL.String != "" {
		whURL = row.webhookURL.String
		whEvents = ParseWebhookEvents(row.webhookEvents.String)
	}
	return map[string]any{
		"id": row.id, "name": row.name, "displayName": displayName,
		"avatar": av, "avatarData": avData, "requestedScopes": scopes,
		"deviceId": devID, "deviceName": devName, "access": row.access, "ip": row.ip,
		"webhookUrl": whURL, "webhookEvents": whEvents,
		"createdAt": row.createdAt, "expiresAt": httpx.FormatMillisISO(row.expires),
	}
}

const authReqSelectCols = `id, name, display_name, avatar, avatar_data, requested_scopes, device_id, device_name,
	access, ip, status, user_id, token_id, granted_token, webhook_url, webhook_events, granted_webhook_secret,
	created_at, expires, resolved_at`

func scanAuthRequestRow(sc interface{ Scan(...any) error }) (*authRequestRow, error) {
	var r authRequestRow
	err := sc.Scan(
		&r.id, &r.name, &r.displayName, &r.avatar, &r.avatarData, &r.requestedScopes, &r.deviceID, &r.deviceName,
		&r.access, &r.ip, &r.status, &r.userID, &r.tokenID, &r.grantedToken, &r.webhookURL, &r.webhookEvents, &r.grantedWebhookSecret,
		&r.createdAt, &r.expires, &r.resolvedAt,
	)
	if err == sql.ErrNoRows {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &r, nil
}

func (h *authRequestHandler) loadByIDQ(q store.Querier, reqID string) (*authRequestRow, error) {
	return scanAuthRequestRow(q.QueryRow("SELECT "+authReqSelectCols+" FROM agent_auth_requests WHERE id=?", reqID))
}

func (h *authRequestHandler) pendingRequests(userID string, includeUnclaimed bool) []map[string]any {
	out := make([]map[string]any, 0)
	_ = h.svc.deps.Store.WithLock(func() error {
		q := "SELECT " + authReqSelectCols + " FROM agent_auth_requests WHERE status='pending' AND user_id=? AND expires>? ORDER BY created_at"
		if includeUnclaimed {
			q = "SELECT " + authReqSelectCols + " FROM agent_auth_requests WHERE status='pending' AND (user_id=? OR user_id IS NULL) AND expires>? ORDER BY created_at"
		}
		rows, err := h.svc.deps.Store.DB.Query(q, userID, h.svc.deps.Now().UnixMilli())
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			if r, err := scanAuthRequestRow(rows); err == nil && r != nil {
				out = append(out, pendingAuthDTO(r))
			}
		}
		return nil
	})
	return out
}

func (h *authRequestHandler) broadcastPending(userID string) {
	if h.svc.deps.Hub == nil || userID == "" {
		return
	}
	includeUnclaimed := h.svc.deps.GetDesktopOwnerID != nil && h.svc.deps.GetDesktopOwnerID() == userID
	h.svc.deps.Hub.NotifyAuthRequests(userID, h.pendingRequests(userID, includeUnclaimed))
}

type parsedCreateAuthInput struct {
	name, access, displayStr, avatarRefStr, devIDStr, devNameStr, whURLStr string
	whEvents                                                               []string
	displayName, avRefArg, avatarData, scopesJSON, devID, devName          any
	whURLArg, whEventsJSON                                                 any
}

func (h *authRequestHandler) parseCreateAuthInput(r *http.Request) (*parsedCreateAuthInput, error) {
	var in struct {
		Name            string   `json:"name"`
		DisplayName     *string  `json:"displayName"`
		Avatar          *string  `json:"avatar"`
		AvatarData      *string  `json:"avatarData"`
		RequestedScopes []string `json:"requestedScopes"`
		DeviceID        *string  `json:"deviceId"`
		DeviceName      *string  `json:"deviceName"`
		Access          string   `json:"access"`
		WebhookURL      *string  `json:"webhookUrl"`
		WebhookEvents   []string `json:"webhookEvents"`
	}
	if err := decodeStrictJSON(r, 256<<10, &in); err != nil {
		return nil, err
	}
	p := &parsedCreateAuthInput{name: strings.TrimSpace(in.Name), access: nonEmptyOr(in.Access, "write")}
	if p.name == "" || len([]rune(p.name)) > 100 {
		return nil, badReq("name 必须为 1-100 个字符。")
	}
	if p.access != "read" && p.access != "write" {
		return nil, badReq("access 必须为 read 或 write。")
	}
	if in.DisplayName != nil {
		p.displayStr = strings.TrimSpace(*in.DisplayName)
		if p.displayStr == "" || len([]rune(p.displayStr)) > 100 {
			return nil, badReq("displayName 无效。")
		}
		p.displayName = p.displayStr
	}
	if in.Avatar != nil {
		ref, err := validateRequestAvatarRef(strings.TrimSpace(*in.Avatar))
		if err != nil {
			return nil, err
		}
		p.avatarRefStr = ref
		if ref != "" {
			p.avRefArg = ref
		}
	}
	if in.AvatarData != nil {
		if len(*in.AvatarData) > 140_000 {
			return nil, badReq("头像数据过大。")
		}
		norm, err := normalizeAuthAvatarData(*in.AvatarData)
		if err != nil {
			return nil, err
		}
		p.avatarData = norm
	}
	if in.RequestedScopes != nil {
		normScopes, err := normalizeAllowedScopesInput(in.RequestedScopes)
		if err != nil {
			return nil, err
		}
		b, _ := json.Marshal(normScopes)
		p.scopesJSON = string(b)
	}
	if in.DeviceID != nil {
		p.devIDStr = strings.TrimSpace(*in.DeviceID)
		if p.devIDStr == "" || len(p.devIDStr) > 120 || !reDeviceID.MatchString(p.devIDStr) {
			return nil, badReq("deviceId 仅支持字母、数字、点、下划线和连字符。")
		}
		p.devID = p.devIDStr
		if in.DeviceName != nil && strings.TrimSpace(*in.DeviceName) != "" {
			p.devNameStr = strings.TrimSpace(*in.DeviceName)
			if len([]rune(p.devNameStr)) > 100 {
				return nil, badReq("deviceName 过长。")
			}
		} else {
			p.devNameStr = nonEmptyOr(p.displayStr, p.name)
		}
		p.devName = p.devNameStr
	}
	if in.WebhookURL != nil {
		u, err := h.svc.Webhooks.ValidateURL(*in.WebhookURL)
		if err != nil {
			return nil, err
		}
		p.whURLStr, p.whURLArg = u, u
		if len(in.WebhookEvents) > 0 {
			p.whEvents, err = validateWebhookEventsInput(in.WebhookEvents)
			if err != nil {
				return nil, err
			}
		} else {
			p.whEvents = append([]string(nil), DefaultWebhookEvents...)
		}
		b, _ := json.Marshal(p.whEvents)
		p.whEventsJSON = string(b)
	}
	return p, nil
}

func (h *authRequestHandler) handleCreate(w http.ResponseWriter, r *http.Request) error {
	ip := httpx.ClientIPFromRequest(r, h.svc.deps.TrustProxy)
	if !h.createLimiter.Allowed(ip) {
		return httpx.Fail(429, "请求过于频繁，请稍后再试。", "rate_limited")
	}
	p, err := h.parseCreateAuthInput(r)
	if err != nil {
		return err
	}
	reqID := httpx.NewUUID()
	nowMs := h.svc.deps.Now().UnixMilli()
	expires := nowMs + h.svc.deps.AuthRequestTTL.Milliseconds()
	err = h.svc.deps.Store.Transaction(func(tx *sql.Tx) error {
		var pending int
		if err := tx.QueryRow("SELECT COUNT(*) FROM agent_auth_requests WHERE status='pending' AND expires>?", nowMs).Scan(&pending); err != nil {
			return err
		}
		if pending >= maxPendingAuthReqs {
			return httpx.Fail(429, "待处理的请求过多，请稍后再试。", "rate_limited")
		}
		_, err := tx.Exec(`
			INSERT INTO agent_auth_requests(
				id, name, display_name, avatar, avatar_data, requested_scopes, device_id, device_name,
				access, ip, status, webhook_url, webhook_events, created_at, expires
			) VALUES(?,?,?,?,?,?,?,?,?,?,'pending',?,?,?,?)`,
			reqID, p.name, p.displayName, p.avRefArg, p.avatarData, p.scopesJSON, p.devID, p.devName,
			p.access, ip, p.whURLArg, p.whEventsJSON, httpx.FormatMillisISO(nowMs), expires,
		)
		return err
	})
	if err != nil {
		return err
	}
	h.createLimiter.Record(ip)
	if h.svc.deps.GetDesktopOwnerID != nil {
		if owner := h.svc.deps.GetDesktopOwnerID(); owner != "" {
			h.broadcastPending(owner)
		}
	}
	resp := map[string]any{
		"id": reqID, "status": "pending",
		"verificationUrl": h.svc.requestSiteURL(r) + "/?auth_request=" + reqID,
		"expiresAt":       httpx.FormatMillisISO(expires),
	}
	if p.displayStr != "" {
		resp["displayName"] = p.displayStr
	}
	if p.avatarRefStr != "" {
		resp["avatar"] = p.avatarRefStr
	}
	if p.devIDStr != "" {
		resp["deviceId"], resp["deviceName"] = p.devIDStr, p.devNameStr
	}
	if p.whURLStr != "" {
		resp["webhookUrl"], resp["webhookEvents"] = p.whURLStr, p.whEvents
	}
	httpx.WriteJSON(w, http.StatusCreated, resp)
	return nil
}

func (h *authRequestHandler) handlePoll(w http.ResponseWriter, r *http.Request) error {
	reqID := r.PathValue("id")
	var dto map[string]any
	err := h.svc.deps.Store.Transaction(func(tx *sql.Tx) error {
		row, err := h.loadByIDQ(tx, reqID)
		if err != nil {
			return err
		}
		if row == nil {
			return httpx.Fail(404, "请求不存在。", "not_found")
		}
		fresh := row.status == "approved" && row.grantedToken.Valid && row.grantedToken.String != ""
		if fresh {
			if _, err := tx.Exec("UPDATE agent_auth_requests SET granted_token=NULL, granted_webhook_secret=NULL WHERE id=?", row.id); err != nil {
				return err
			}
		}
		dto = h.agentDTO(row, fresh)
		return nil
	})
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusOK, dto)
	return nil
}

func (h *authRequestHandler) handleListPending(w http.ResponseWriter, r *http.Request) error {
	who, err := h.svc.actor(r)
	if err != nil {
		return err
	}
	includeUnclaimed := h.svc.deps.GetDesktopOwnerID != nil && h.svc.deps.GetDesktopOwnerID() == who.User.ID
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"requests": h.pendingRequests(who.User.ID, includeUnclaimed),
	})
	return nil
}

func (h *authRequestHandler) claimTx(tx *sql.Tx, who store.Actor, row *authRequestRow) error {
	if row.userID.Valid && row.userID.String == who.User.ID {
		return nil
	}
	if row.userID.Valid && row.userID.String != "" {
		return httpx.Fail(404, "请求不存在。", "not_found")
	}
	if _, err := tx.Exec("UPDATE agent_auth_requests SET user_id=? WHERE id=?", who.User.ID, row.id); err != nil {
		return err
	}
	row.userID = sql.NullString{String: who.User.ID, Valid: true}
	return nil
}

func (h *authRequestHandler) handleClaim(w http.ResponseWriter, r *http.Request) error {
	who, err := h.svc.actor(r)
	if err != nil {
		return err
	}
	var out map[string]any
	err = h.svc.deps.Store.Transaction(func(tx *sql.Tx) error {
		row, err := h.loadByIDQ(tx, r.PathValue("id"))
		if err != nil {
			return err
		}
		if row == nil {
			return httpx.Fail(404, "请求不存在。", "not_found")
		}
		if err := h.claimTx(tx, who, row); err != nil {
			return err
		}
		out = map[string]any{"request": pendingAuthDTO(row), "status": h.statusOf(row)}
		return nil
	})
	if err != nil {
		return err
	}
	h.broadcastPending(who.User.ID)
	httpx.WriteJSON(w, http.StatusOK, out)
	return nil
}

func (h *authRequestHandler) handleDeny(w http.ResponseWriter, r *http.Request) error {
	who, err := h.svc.actor(r)
	if err != nil {
		return err
	}
	err = h.svc.deps.Store.Transaction(func(tx *sql.Tx) error {
		row, err := h.loadByIDQ(tx, r.PathValue("id"))
		if err != nil {
			return err
		}
		if row == nil {
			return httpx.Fail(404, "请求不存在。", "not_found")
		}
		if err := h.claimTx(tx, who, row); err != nil {
			return err
		}
		if h.statusOf(row) == "expired" {
			return httpx.Fail(410, "请求已过期。", "gone")
		}
		if row.status != "pending" {
			return httpx.Fail(409, "请求已被处理。", "conflict")
		}
		_, err = tx.Exec("UPDATE agent_auth_requests SET status='denied', resolved_at=? WHERE id=?", httpx.NowISO(), row.id)
		return err
	})
	if err != nil {
		return err
	}
	h.broadcastPending(who.User.ID)
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"status": "denied"})
	return nil
}

type approveAuthOptions struct {
	DisplayName          *string   `json:"displayName"`
	Avatar               *string   `json:"avatar"`
	AllowedScopes        *[]string `json:"allowedScopes"`
	WebhookEnabled       *bool     `json:"webhookEnabled"`
	WebhookEvents        []string  `json:"webhookEvents"`
	WebhookSharedTrigger *bool     `json:"webhookSharedTrigger"`
}

func (h *authRequestHandler) handleApprove(w http.ResponseWriter, r *http.Request) error {
	who, err := h.svc.actor(r)
	if err != nil {
		return err
	}
	rawBytes, err := readBodyBytes(r, 64<<10)
	if err != nil {
		return err
	}
	var opts approveAuthOptions
	hasAllowedScopesField := false
	if len(rawBytes) > 0 && string(rawBytes) != "{}" {
		var rawMap map[string]any
		if json.Unmarshal(rawBytes, &rawMap) == nil {
			_, hasAllowedScopesField = rawMap["allowedScopes"]
		}
		dec := json.NewDecoder(bytes.NewReader(rawBytes))
		dec.DisallowUnknownFields()
		if err := dec.Decode(&opts); err != nil {
			return badReq("请求参数无效：" + err.Error())
		}
	}
	if opts.Avatar != nil {
		if _, err := validateRequestAvatarRef(strings.TrimSpace(*opts.Avatar)); err != nil {
			return err
		}
	}
	if len(opts.WebhookEvents) > 0 {
		if _, err := validateWebhookEventsInput(opts.WebhookEvents); err != nil {
			return err
		}
	}
	var out map[string]any
	err = h.svc.deps.Store.Transaction(func(tx *sql.Tx) error {
		row, err := h.loadByIDQ(tx, r.PathValue("id"))
		if err != nil {
			return err
		}
		if row == nil {
			return httpx.Fail(404, "请求不存在。", "not_found")
		}
		if err := h.claimTx(tx, who, row); err != nil {
			return err
		}
		if h.statusOf(row) == "expired" {
			return httpx.Fail(410, "请求已过期。", "gone")
		}
		if row.status != "pending" {
			return httpx.Fail(409, "请求已被处理。", "conflict")
		}
		out, err = h.createApprovedTokenTx(tx, who, row, opts, hasAllowedScopesField)
		return err
	})
	if err != nil {
		return err
	}
	h.broadcastPending(who.User.ID)
	httpx.WriteJSON(w, http.StatusOK, out)
	return nil
}

func (h *authRequestHandler) createApprovedTokenTx(tx *sql.Tx, who store.Actor, row *authRequestRow, opts approveAuthOptions, hasAllowedScopes bool) (map[string]any, error) {
	allowedScopes := parseAllowedScopes(row.requestedScopes)
	if hasAllowedScopes {
		if opts.AllowedScopes == nil {
			allowedScopes = nil
		} else {
			var err error
			if allowedScopes, err = normalizeAllowedScopesInput(*opts.AllowedScopes); err != nil {
				return nil, err
			}
		}
	}
	spaceIDs := make([]string, 0, len(allowedScopes))
	for _, sc := range allowedScopes {
		if sc != "personal" {
			spaceIDs = append(spaceIDs, sc)
		}
	}
	if len(spaceIDs) > 0 {
		allowed, err := store.MemberSpacesQ(tx, who.User.ID, spaceIDs)
		if err != nil {
			return nil, err
		}
		for _, sc := range spaceIDs {
			if !allowed[sc] {
				return nil, httpx.Fail(400, "空间白名单包含当前账号无权访问的空间："+sc, "invalid_scope")
			}
		}
	}

	tokenID := httpx.NewUUID()
	rawToken := "notes_" + httpx.RandomSecret()
	displayName := nonEmptyOr(row.displayName.String, row.name)
	if opts.DisplayName != nil && strings.TrimSpace(*opts.DisplayName) != "" {
		displayName = strings.TrimSpace(*opts.DisplayName)
	}
	avatarRef := h.resolveApprovedAvatarTx(tx, tokenID, row, opts.Avatar, displayName)

	hasWebhook := row.webhookURL.Valid && row.webhookURL.String != "" && (opts.WebhookEnabled == nil || *opts.WebhookEnabled)
	var whURL, whSecret any
	whEnabled, whEvents := 0, DefaultWebhookEvents
	if hasWebhook {
		whURL, whSecret, whEnabled = row.webhookURL.String, GenerateWebhookSecret(), 1
		if len(opts.WebhookEvents) > 0 {
			whEvents = opts.WebhookEvents
		} else {
			whEvents = ParseWebhookEvents(row.webhookEvents.String)
		}
	}
	whEventsBytes, _ := json.Marshal(whEvents)
	whShared := 1
	if opts.WebhookSharedTrigger != nil && !*opts.WebhookSharedTrigger {
		whShared = 0
	}
	var scopesArg, devID, devName any
	if allowedScopes != nil {
		b, _ := json.Marshal(allowedScopes)
		scopesArg = string(b)
	}
	if row.deviceID.Valid && row.deviceID.String != "" {
		devID = row.deviceID.String
		devName = nonEmptyOr(row.deviceName.String, displayName)
	}
	nowISO := httpx.NowISO()
	if _, err := tx.Exec(`
		INSERT INTO tokens(
			id, hash, user_id, name, display_name, avatar, access, created_at, allowed_scopes,
			device_id, device_name,
			webhook_url, webhook_secret, webhook_events, webhook_enabled, webhook_shared_trigger
		) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		tokenID, httpx.SHA256Hex(rawToken), who.User.ID, row.name, displayName, avatarRef, row.access, nowISO, scopesArg,
		devID, devName, whURL, whSecret, string(whEventsBytes), whEnabled, whShared,
	); err != nil {
		return nil, err
	}
	if _, err := tx.Exec(`
		UPDATE agent_auth_requests
		SET status='approved', user_id=?, token_id=?, granted_token=?, granted_webhook_secret=?, resolved_at=?
		WHERE id=?`,
		who.User.ID, tokenID, rawToken, whSecret, nowISO, row.id,
	); err != nil {
		return nil, err
	}
	var scopesOut any
	if allowedScopes != nil {
		scopesOut = allowedScopes
	}
	return map[string]any{
		"status": "approved", "tokenId": tokenID, "displayName": displayName,
		"avatar": avatarRef, "allowedScopes": scopesOut, "deviceId": devID, "deviceName": devName,
	}, nil
}

func (h *authRequestHandler) resolveApprovedAvatarTx(tx *sql.Tx, tokenID string, row *authRequestRow, optAvatar *string, displayName string) string {
	avatarRef := "initial"
	switch {
	case optAvatar != nil && strings.TrimSpace(*optAvatar) != "":
		avatarRef = strings.TrimSpace(*optAvatar)
	case row.avatar.Valid && row.avatar.String != "":
		avatarRef = row.avatar.String
	case presetForName(displayName) != "":
		avatarRef = "preset:" + presetForName(displayName)
	case presetForName(row.name) != "":
		avatarRef = "preset:" + presetForName(row.name)
	}
	if optAvatar == nil && row.avatarData.Valid && row.avatarData.String != "" {
		if decoded, ct, ext, ok := decodeStoredAuthAvatarData(row.avatarData.String); ok {
			if hashHex, size, err := h.svc.deps.Store.Files.WriteBlob(bytes.NewReader(decoded), maxAuthAvatarBytes); err == nil {
				filename := hashHex + "." + ext
				if _, err := tx.Exec(
					"INSERT OR IGNORE INTO files(scope, path, type, size, hash, created_at) VALUES(?,?,?,?,?,?)",
					"avatar-token:"+tokenID, filename, ct, size, hashHex, httpx.NowISO(),
				); err == nil {
					avatarRef = "upload:" + filename
				}
			}
		}
	}
	return avatarRef
}
