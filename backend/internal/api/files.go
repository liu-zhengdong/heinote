package api

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"io"
	"net/http"
	"regexp"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/avatar"
	"github.com/liu-zhengdong/heinote/backend/internal/chatnet"
	"github.com/liu-zhengdong/heinote/backend/internal/collab"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/ot"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

const maxTokensPerUser = 50

var (
	tokenAvatarPresets = []string{"claude", "codex", "gpt", "gemini", "cursor", "deepseek"}
	tokenAvatarSet     = map[string]bool{"claude": true, "codex": true, "gpt": true, "gemini": true, "cursor": true, "deepseek": true}
	tokenUploadRe      = regexp.MustCompile(`^upload:[0-9a-f]{64}\.(?:webp|png|jpg)$`)
	tokenDeviceIDRe    = regexp.MustCompile(`^[A-Za-z0-9._-]+$`)
)

func validateTokenAvatarRef(raw string) error {
	if raw == "" || raw == "initial" {
		return nil
	}
	if strings.HasPrefix(raw, "preset:") && tokenAvatarSet[strings.TrimPrefix(raw, "preset:")] {
		return nil
	}
	if tokenUploadRe.MatchString(raw) {
		return nil
	}
	return httpx.Fail(400, "头像引用无效。", "bad_request")
}

func normalizeAllowedScopes(tx store.Querier, userID string, raw []string) ([]string, error) {
	seen := make(map[string]bool, len(raw))
	out := make([]string, 0, len(raw))
	for _, s := range raw {
		v := strings.TrimSpace(s)
		if v == "" || len(v) > 128 {
			return nil, httpx.Fail(400, "空间白名单包含无效空间 ID。", "bad_request")
		}
		if seen[v] {
			continue
		}
		seen[v] = true
		if v != "personal" {
			var ok int
			_ = tx.QueryRow("SELECT EXISTS(SELECT 1 FROM members WHERE space_id=? AND user_id=?)", v, userID).Scan(&ok)
			if ok == 0 {
				return nil, httpx.Fail(400, "空间白名单包含当前账号无权访问的空间："+v, "invalid_scope")
			}
		}
		out = append(out, v)
	}
	if len(out) > 100 {
		return nil, httpx.Fail(400, "空间白名单条目过多。", "bad_request")
	}
	return out, nil
}

func scanTokenDTO(q store.Querier, tokenID string) (map[string]any, error) {
	var (
		id, name, access, createdAt string
		displayName, av, lastUsed   sql.NullString
		allowedScopes, devID, devNm sql.NullString
		embed, adminRead            int
		whURL, whEvents, whPaused   sql.NullString
		whLastAt                    sql.NullString
		whEnabled, whShared, whFail int
		whLastStatus                sql.NullInt64
	)
	err := q.QueryRow(`
		SELECT id, name, display_name, avatar, access, created_at, last_used_at, embed, admin_read,
		       allowed_scopes, device_id, device_name,
		       webhook_url, webhook_events, webhook_enabled, webhook_shared_trigger,
		       webhook_fail_count, webhook_paused_reason, webhook_last_status, webhook_last_at
		FROM tokens WHERE id=?
	`, tokenID).Scan(
		&id, &name, &displayName, &av, &access, &createdAt, &lastUsed, &embed, &adminRead,
		&allowedScopes, &devID, &devNm,
		&whURL, &whEvents, &whEnabled, &whShared, &whFail, &whPaused, &whLastStatus, &whLastAt,
	)
	if err != nil {
		return nil, err
	}
	dn := name
	if displayName.Valid {
		dn = displayName.String
	}
	avStr := "initial"
	if av.Valid && av.String != "" {
		avStr = av.String
	}
	var lu any
	if lastUsed.Valid {
		lu = lastUsed.String
	}
	var scopes any
	if allowedScopes.Valid && strings.TrimSpace(allowedScopes.String) != "" {
		var parsed []string
		if json.Unmarshal([]byte(allowedScopes.String), &parsed) == nil {
			scopes = parsed
		}
	}
	var did, dnm any
	if devID.Valid {
		did = devID.String
	}
	if devNm.Valid {
		dnm = devNm.String
	}
	var webhookVal any
	if whURL.Valid && strings.TrimSpace(whURL.String) != "" {
		events := []string{"chat.mention"}
		if whEvents.Valid && whEvents.String != "" {
			_ = json.Unmarshal([]byte(whEvents.String), &events)
		}
		var whPausedVal, whLastStatusVal, whLastAtVal any
		if whPaused.Valid {
			whPausedVal = whPaused.String
		}
		if whLastStatus.Valid {
			whLastStatusVal = whLastStatus.Int64
		}
		if whLastAt.Valid {
			whLastAtVal = whLastAt.String
		}
		webhookVal = map[string]any{
			"url":           whURL.String,
			"events":        events,
			"enabled":       whEnabled == 1,
			"sharedTrigger": whShared == 1,
			"failCount":     whFail,
			"pausedReason":  whPausedVal,
			"lastStatus":    whLastStatusVal,
			"lastAt":        whLastAtVal,
		}
	}
	return map[string]any{
		"id":            id,
		"name":          name,
		"displayName":   dn,
		"avatar":        avStr,
		"access":        access,
		"createdAt":     createdAt,
		"lastUsedAt":    lu,
		"embed":         embed == 1,
		"adminRead":     adminRead == 1,
		"allowedScopes": scopes,
		"deviceId":      did,
		"deviceName":    dnm,
		"webhook":       webhookVal,
	}, nil
}

func (rt *Router) registerTokenRoutes() {
	rt.handle("GET /api/tokens/presets", func(w http.ResponseWriter, r *http.Request) error {
		if _, err := rt.actor(r); err != nil {
			return err
		}
		httpx.WriteJSON(w, 200, map[string]any{"presets": tokenAvatarPresets})
		return nil
	})

	rt.handle("GET /api/tokens", func(w http.ResponseWriter, r *http.Request) error {
		who, err := rt.actor(r)
		if err != nil {
			return err
		}
		if who.TokenID != "" {
			return httpx.Fail(403, "令牌管理使用浏览器会话。", "forbidden")
		}
		out := make([]map[string]any, 0)
		err = rt.cfg.Store.WithLock(func() error {
			rows, err := rt.cfg.Store.DB.Query("SELECT id FROM tokens WHERE user_id=? ORDER BY created_at DESC", who.User.ID)
			if err != nil {
				return err
			}
			var ids []string
			for rows.Next() {
				var tid string
				if rows.Scan(&tid) == nil {
					ids = append(ids, tid)
				}
			}
			rows.Close()
			for _, tid := range ids {
				if dto, err := scanTokenDTO(rt.cfg.Store.DB, tid); err == nil {
					sseOnline := rt.Chatnet != nil && rt.Chatnet.Webhooks != nil && rt.Chatnet.Webhooks.IsTokenSSEOnline(tid)
					dto["sseOnline"] = sseOnline
					out = append(out, dto)
				}
			}
			return nil
		})
		if err != nil {
			return err
		}
		httpx.WriteJSON(w, 200, out)
		return nil
	})

	rt.handle("POST /api/tokens", func(w http.ResponseWriter, r *http.Request) error {
		who, err := rt.actor(r)
		if err != nil {
			return err
		}
		if who.TokenID != "" {
			return httpx.Fail(403, "令牌管理使用浏览器会话。", "forbidden")
		}
		var body struct {
			Name                 string   `json:"name"`
			DisplayName          *string  `json:"displayName"`
			Access               string   `json:"access"`
			Avatar               *string  `json:"avatar"`
			AvatarPreset         *string  `json:"avatarPreset"`
			Embed                bool     `json:"embed"`
			AdminRead            bool     `json:"adminRead"`
			AllowedScopes        []string `json:"allowedScopes"`
			HasScopes            bool     `json:"-"`
			DeviceID             *string  `json:"deviceId"`
			DeviceName           *string  `json:"deviceName"`
			WebhookURL           *string  `json:"webhookUrl"`
			WebhookEvents        []string `json:"webhookEvents"`
			WebhookSharedTrigger *bool    `json:"webhookSharedTrigger"`
		}
		var rawMap map[string]any
		if err := httpx.ReadJSON(r, 1<<20, &rawMap); err != nil {
			return err
		}
		rawBytes, _ := json.Marshal(rawMap)
		if err := json.Unmarshal(rawBytes, &body); err != nil {
			return httpx.Fail(400, "输入格式无效。", "bad_request")
		}
		if v, ok := rawMap["allowedScopes"]; ok && v != nil {
			body.HasScopes = true
		}

		name := strings.TrimSpace(body.Name)
		if name == "" || ot.UTF16Len(name) > 100 {
			return httpx.Fail(400, "令牌名称无效。", "bad_request")
		}
		if body.Access != "read" && body.Access != "write" {
			return httpx.Fail(400, "权限级别无效。", "bad_request")
		}
		if body.AdminRead && who.User.SiteRole != "admin" {
			return httpx.Fail(403, "只有站点管理员可为令牌开启只读运维数据权限。", "forbidden")
		}
		avRef := "initial"
		if body.Avatar != nil {
			if err := validateTokenAvatarRef(*body.Avatar); err != nil {
				return err
			}
			avRef = *body.Avatar
		} else if body.AvatarPreset != nil {
			if !tokenAvatarSet[*body.AvatarPreset] {
				return httpx.Fail(400, "预设头像不存在。", "bad_request")
			}
			avRef = "preset:" + *body.AvatarPreset
		}
		var devID, devName any
		if body.DeviceID != nil {
			d := strings.TrimSpace(*body.DeviceID)
			if d == "" || len(d) > 120 || !tokenDeviceIDRe.MatchString(d) {
				return httpx.Fail(400, "deviceId 仅支持字母、数字、点、下划线和连字符。", "bad_request")
			}
			devID = d
			dn := name
			if body.DeviceName != nil && strings.TrimSpace(*body.DeviceName) != "" {
				dn = strings.TrimSpace(*body.DeviceName)
			} else if body.DisplayName != nil && strings.TrimSpace(*body.DisplayName) != "" {
				dn = strings.TrimSpace(*body.DisplayName)
			}
			devName = dn
		}

		var whURLVal, whSecretVal any
		var createdWhSecret string
		whEnabled := 0
		whShared := 1
		if body.WebhookSharedTrigger != nil && !*body.WebhookSharedTrigger {
			whShared = 0
		}
		whEvents := []string{"chat.mention"}
		if len(body.WebhookEvents) > 0 {
			validated, err := chatnet.ValidateWebhookEvents(body.WebhookEvents)
			if err != nil {
				return err
			}
			whEvents = validated
		}
		whEventsBytes, _ := json.Marshal(whEvents)
		if body.WebhookURL != nil && strings.TrimSpace(*body.WebhookURL) != "" {
			if rt.Chatnet == nil || rt.Chatnet.Webhooks == nil {
				return httpx.Fail(400, "Webhook 服务未就绪。", "bad_request")
			}
			normURL, err := rt.Chatnet.Webhooks.ValidateURL(strings.TrimSpace(*body.WebhookURL))
			if err != nil {
				return err
			}
			whURLVal = normURL
			createdWhSecret = chatnet.GenerateWebhookSecret()
			whSecretVal = createdWhSecret
			whEnabled = 1
		}

		rawToken := "notes_" + httpx.RandomSecret()
		tokenID := httpx.NewUUID()
		var dnVal any
		if body.DisplayName != nil {
			trimmed := strings.TrimSpace(*body.DisplayName)
			if trimmed == "" || ot.UTF16Len(trimmed) > 100 {
				return httpx.Fail(400, "显示名称无效。", "bad_request")
			}
			dnVal = trimmed
		}
		embedFlag := 0
		if body.Embed {
			embedFlag = 1
		}
		adminReadFlag := 0
		if body.AdminRead {
			adminReadFlag = 1
		}

		var dto map[string]any
		err = rt.cfg.Store.Transaction(func(tx *sql.Tx) error {
			var count int
			_ = tx.QueryRow("SELECT COUNT(*) FROM tokens WHERE user_id=?", who.User.ID).Scan(&count)
			if count >= maxTokensPerUser {
				return httpx.Fail(429, "单个账号最多创建 50 个 Agent 令牌，请先撤销不再使用的令牌。", "token_limit")
			}
			var scopesJSON any
			if body.HasScopes {
				norm, err := normalizeAllowedScopes(tx, who.User.ID, body.AllowedScopes)
				if err != nil {
					return err
				}
				b, _ := json.Marshal(norm)
				scopesJSON = string(b)
			}
			_, err := tx.Exec(`
				INSERT INTO tokens(id,hash,user_id,name,display_name,avatar,access,created_at,last_used_at,embed,admin_read,allowed_scopes,device_id,device_name,webhook_url,webhook_secret,webhook_events,webhook_enabled,webhook_shared_trigger)
				VALUES(?,?,?,?,?,?,?,?,NULL,?,?,?,?,?,?,?,?,?,?)
			`, tokenID, httpx.SHA256Hex(rawToken), who.User.ID, name, dnVal, avRef, body.Access, httpx.NowISO(), embedFlag, adminReadFlag, scopesJSON, devID, devName, whURLVal, whSecretVal, string(whEventsBytes), whEnabled, whShared)
			if err != nil {
				return err
			}
			dto, err = scanTokenDTO(tx, tokenID)
			return err
		})
		if err != nil {
			return err
		}
		dto["token"] = rawToken
		if createdWhSecret != "" {
			dto["webhookSecret"] = createdWhSecret
		}
		httpx.WriteJSON(w, 201, dto)
		return nil
	})

	rt.handle("GET /api/tokens/{id}/activity", func(w http.ResponseWriter, r *http.Request) error {
		who, err := rt.actor(r)
		if err != nil {
			return err
		}
		tid := r.PathValue("id")
		events := make([]map[string]any, 0)
		err = rt.cfg.Store.WithLock(func() error {
			var exists int
			_ = rt.cfg.Store.DB.QueryRow("SELECT EXISTS(SELECT 1 FROM tokens WHERE id=? AND user_id=?)", tid, who.User.ID).Scan(&exists)
			if exists == 0 {
				return httpx.Fail(404, "令牌不存在。", "not_found")
			}
			rows, err := rt.cfg.Store.DB.Query(`
				SELECT id, action, page_id, page_title, version_id, created_at
				FROM token_events WHERE token_id=? ORDER BY created_at DESC LIMIT 100
			`, tid)
			if err != nil {
				return err
			}
			defer rows.Close()
			for rows.Next() {
				var id, action, pid, ptitle, created string
				var vid sql.NullString
				if rows.Scan(&id, &action, &pid, &ptitle, &vid, &created) == nil {
					var v any
					if vid.Valid {
						v = vid.String
					}
					events = append(events, map[string]any{
						"id":        id,
						"action":    action,
						"pageId":    pid,
						"pageTitle": ptitle,
						"versionId": v,
						"createdAt": created,
					})
				}
			}
			return nil
		})
		if err != nil {
			return err
		}
		httpx.WriteJSON(w, 200, events)
		return nil
	})

	rt.handle("PATCH /api/tokens/{id}", func(w http.ResponseWriter, r *http.Request) error {
		who, err := rt.actor(r)
		if err != nil {
			return err
		}
		if who.TokenID != "" {
			return httpx.Fail(403, "令牌管理使用浏览器会话。", "forbidden")
		}
		tid := r.PathValue("id")
		var rawMap map[string]any
		if err := httpx.ReadJSON(r, 1<<20, &rawMap); err != nil {
			return err
		}
		var dto map[string]any
		var generatedWhSecret string
		var clearingWebhook bool
		err = rt.cfg.Store.Transaction(func(tx *sql.Tx) error {
			var curWhURL, curWhSecret sql.NullString
			if err := tx.QueryRow("SELECT webhook_url, webhook_secret FROM tokens WHERE id=? AND user_id=?", tid, who.User.ID).Scan(&curWhURL, &curWhSecret); err != nil {
				return httpx.Fail(404, "令牌不存在。", "not_found")
			}
			if v, ok := rawMap["displayName"]; ok {
				s, ok := v.(string)
				s = strings.TrimSpace(s)
				if !ok || s == "" || ot.UTF16Len(s) > 100 {
					return httpx.Fail(400, "显示名称无效。", "bad_request")
				}
				if _, err := tx.Exec("UPDATE tokens SET display_name=? WHERE id=?", s, tid); err != nil {
					return err
				}
			}
			if v, ok := rawMap["avatar"]; ok {
				s, ok := v.(string)
				if !ok {
					return httpx.Fail(400, "头像引用无效。", "bad_request")
				}
				if err := validateTokenAvatarRef(s); err != nil {
					return err
				}
				if _, err := tx.Exec("UPDATE tokens SET avatar=? WHERE id=?", s, tid); err != nil {
					return err
				}
			}
			if v, ok := rawMap["embed"]; ok {
				b, ok := v.(bool)
				if !ok {
					return httpx.Fail(400, "输入格式无效。", "bad_request")
				}
				flag := 0
				if b {
					flag = 1
				}
				if _, err := tx.Exec("UPDATE tokens SET embed=? WHERE id=?", flag, tid); err != nil {
					return err
				}
				if !b {
					_, _ = tx.Exec("DELETE FROM sessions WHERE token_id=?", tid)
				}
			}
			if v, ok := rawMap["adminRead"]; ok {
				b, ok := v.(bool)
				if !ok {
					return httpx.Fail(400, "输入格式无效。", "bad_request")
				}
				if b && who.User.SiteRole != "admin" {
					return httpx.Fail(403, "只有站点管理员可为令牌开启只读运维数据权限。", "forbidden")
				}
				flag := 0
				if b {
					flag = 1
				}
				if _, err := tx.Exec("UPDATE tokens SET admin_read=? WHERE id=?", flag, tid); err != nil {
					return err
				}
			}
			if v, ok := rawMap["allowedScopes"]; ok {
				if v == nil {
					if _, err := tx.Exec("UPDATE tokens SET allowed_scopes=NULL WHERE id=?", tid); err != nil {
						return err
					}
				} else {
					arr, ok := v.([]any)
					if !ok {
						return httpx.Fail(400, "空间白名单格式无效。", "bad_request")
					}
					strs := make([]string, 0, len(arr))
					for _, item := range arr {
						s, ok := item.(string)
						if !ok {
							return httpx.Fail(400, "空间白名单包含无效条目。", "bad_request")
						}
						strs = append(strs, s)
					}
					norm, err := normalizeAllowedScopes(tx, who.User.ID, strs)
					if err != nil {
						return err
					}
					b, _ := json.Marshal(norm)
					if _, err := tx.Exec("UPDATE tokens SET allowed_scopes=? WHERE id=?", string(b), tid); err != nil {
						return err
					}
				}
			}
			if err := rt.patchTokenWebhookTx(tx, tid, rawMap, curWhURL, curWhSecret, &generatedWhSecret, &clearingWebhook); err != nil {
				return err
			}
			var scanErr error
			dto, scanErr = scanTokenDTO(tx, tid)
			return scanErr
		})
		if err != nil {
			return err
		}
		if clearingWebhook && rt.Chatnet != nil && rt.Chatnet.Webhooks != nil {
			rt.Chatnet.Webhooks.CancelDeliveriesForToken(tid)
		}
		rt.cfg.Store.Collab.NotifyPermissionChange(collab.PermissionChangeFilter{TokenID: tid})
		if generatedWhSecret != "" {
			dto["webhookSecret"] = generatedWhSecret
		}
		httpx.WriteJSON(w, 200, dto)
		return nil
	})

	rt.handle("PUT /api/tokens/{id}/avatar", func(w http.ResponseWriter, r *http.Request) error {
		who, err := rt.actor(r)
		if err != nil {
			return err
		}
		if who.TokenID != "" {
			return httpx.Fail(403, "令牌管理使用浏览器会话。", "forbidden")
		}
		tid := r.PathValue("id")
		raw, err := io.ReadAll(io.LimitReader(r.Body, avatar.MaxAvatarBytes+1))
		if err != nil {
			return httpx.Fail(400, "读取照片失败。", "bad_request")
		}
		if len(raw) > avatar.MaxAvatarBytes {
			return httpx.Fail(413, "照片不能超过 5 MiB。", "too_large")
		}
		prepared, err := avatar.PrepareAsset(raw, r.Header.Get("Content-Type"))
		if err != nil {
			return err
		}
		var dto map[string]any
		err = rt.cfg.Store.Transaction(func(tx *sql.Tx) error {
			var exists int
			_ = tx.QueryRow("SELECT EXISTS(SELECT 1 FROM tokens WHERE id=? AND user_id=?)", tid, who.User.ID).Scan(&exists)
			if exists == 0 {
				return httpx.Fail(404, "令牌不存在。", "not_found")
			}
			hash, size, err := rt.cfg.Store.Files.WriteBlob(bytes.NewReader(prepared.Bytes), int64(len(prepared.Bytes))+1024)
			if err != nil {
				return err
			}
			relPath := hash + "." + prepared.Ext
			if err := rt.cfg.Store.Files.IndexFile(tx, "avatar-token:"+tid, relPath, prepared.ContentType, size, hash); err != nil {
				return err
			}
			if _, err := tx.Exec("UPDATE tokens SET avatar=? WHERE id=?", "upload:"+relPath, tid); err != nil {
				return err
			}
			dto, err = scanTokenDTO(tx, tid)
			return err
		})
		if err != nil {
			return err
		}
		httpx.WriteJSON(w, 200, dto)
		return nil
	})

	rt.handle("GET /api/tokens/{id}/avatar/{path}", func(w http.ResponseWriter, r *http.Request) error {
		if _, err := rt.actor(r); err != nil {
			return err
		}
		tid := r.PathValue("id")
		p := r.PathValue("path")
		var currentAvatar string
		err := rt.cfg.Store.WithLock(func() error {
			return rt.cfg.Store.DB.QueryRow("SELECT COALESCE(avatar,'') FROM tokens WHERE id=?", tid).Scan(&currentAvatar)
		})
		if err != nil || currentAvatar != "upload:"+p {
			return httpx.Fail(404, "头像不存在。", "not_found")
		}
		return rt.serveStoredFile(w, r, "avatar-token:"+tid, p, serveFileOptions{Immutable: false})
	})

	rt.handle("DELETE /api/tokens/{id}", func(w http.ResponseWriter, r *http.Request) error {
		who, err := rt.actor(r)
		if err != nil {
			return err
		}
		if who.TokenID != "" {
			return httpx.Fail(403, "令牌管理使用浏览器会话。", "forbidden")
		}
		tid := r.PathValue("id")
		err = rt.cfg.Store.Transaction(func(tx *sql.Tx) error {
			_, _ = tx.Exec("DELETE FROM sessions WHERE token_id=?", tid)
			_, _ = tx.Exec("UPDATE oauth_codes SET token_id=NULL WHERE token_id=?", tid)
			_, _ = tx.Exec("DELETE FROM oauth_grants WHERE token_id=?", tid)
			_, _ = tx.Exec("UPDATE agent_auth_requests SET token_id=NULL, granted_token=NULL, granted_webhook_secret=NULL WHERE token_id=?", tid)
			_, _ = tx.Exec("DELETE FROM token_events WHERE token_id=?", tid)
			res, err := tx.Exec("DELETE FROM tokens WHERE id=? AND user_id=?", tid, who.User.ID)
			if err != nil {
				return err
			}
			if n, _ := res.RowsAffected(); n == 0 {
				return httpx.Fail(404, "令牌不存在。", "not_found")
			}
			return nil
		})
		if err != nil {
			return err
		}
		if rt.Chatnet != nil {
			rt.Chatnet.DisconnectTokenStreams(tid)
		}
		if rt.MCP != nil {
			rt.MCP.DisconnectRunnerByToken(tid)
		}
		rt.cfg.Store.Collab.NotifyPermissionChange(collab.PermissionChangeFilter{TokenID: tid})
		httpx.WriteJSON(w, 200, map[string]any{"ok": true})
		return nil
	})
}

func (rt *Router) patchTokenWebhookTx(
	tx *sql.Tx,
	tid string,
	rawMap map[string]any,
	curWhURL, curWhSecret sql.NullString,
	generatedOut *string,
	clearingOut *bool,
) error {
	if rawURL, hasURL := rawMap["webhookUrl"]; hasURL {
		if rawURL == nil || (func() bool { s, ok := rawURL.(string); return ok && strings.TrimSpace(s) == "" }()) {
			*clearingOut = true
			_, err := tx.Exec(
				"UPDATE tokens SET webhook_url=NULL, webhook_secret=NULL, webhook_enabled=0, webhook_fail_count=0, webhook_paused_reason=NULL, webhook_events=? WHERE id=?",
				`["chat.mention"]`, tid,
			)
			return err
		}
		urlStr, ok := rawURL.(string)
		if !ok {
			return httpx.Fail(400, "Webhook 地址格式无效。", "bad_request")
		}
		if rt.Chatnet == nil || rt.Chatnet.Webhooks == nil {
			return httpx.Fail(400, "Webhook 服务未就绪。", "bad_request")
		}
		normURL, err := rt.Chatnet.Webhooks.ValidateURL(strings.TrimSpace(urlStr))
		if err != nil {
			return err
		}
		if _, err := tx.Exec("UPDATE tokens SET webhook_url=?, webhook_fail_count=0, webhook_paused_reason=NULL WHERE id=?", normURL, tid); err != nil {
			return err
		}
		hadURL := curWhURL.Valid && strings.TrimSpace(curWhURL.String) != ""
		curWhURL = sql.NullString{String: normURL, Valid: true}
		if !curWhSecret.Valid || curWhSecret.String == "" {
			sec := chatnet.GenerateWebhookSecret()
			if _, err := tx.Exec("UPDATE tokens SET webhook_secret=? WHERE id=?", sec, tid); err != nil {
				return err
			}
			*generatedOut = sec
		}
		if _, hasEnabled := rawMap["webhookEnabled"]; !hasEnabled && !hadURL {
			if _, err := tx.Exec("UPDATE tokens SET webhook_enabled=1 WHERE id=?", tid); err != nil {
				return err
			}
		}
	}
	hasURLAfter := curWhURL.Valid && strings.TrimSpace(curWhURL.String) != ""
	if v, ok := rawMap["rotateWebhookSecret"]; ok {
		if b, isBool := v.(bool); isBool && b {
			if !hasURLAfter {
				return httpx.Fail(400, "请先配置 Webhook 地址再轮换密钥。", "webhook_not_configured")
			}
			if *generatedOut == "" {
				sec := chatnet.GenerateWebhookSecret()
				if _, err := tx.Exec("UPDATE tokens SET webhook_secret=? WHERE id=?", sec, tid); err != nil {
					return err
				}
				*generatedOut = sec
			}
		}
	}
	if v, ok := rawMap["webhookEvents"]; ok {
		arr, ok := v.([]any)
		if !ok {
			return httpx.Fail(400, "Webhook 事件列表无效。", "bad_request")
		}
		strs := make([]string, 0, len(arr))
		for _, item := range arr {
			s, ok := item.(string)
			if !ok {
				return httpx.Fail(400, "Webhook 事件列表包含无效项。", "bad_request")
			}
			strs = append(strs, s)
		}
		validated, err := chatnet.ValidateWebhookEvents(strs)
		if err != nil {
			return err
		}
		b, _ := json.Marshal(validated)
		if _, err := tx.Exec("UPDATE tokens SET webhook_events=? WHERE id=?", string(b), tid); err != nil {
			return err
		}
	}
	if v, ok := rawMap["webhookEnabled"]; ok {
		b, ok := v.(bool)
		if !ok {
			return httpx.Fail(400, "webhookEnabled 参数无效。", "bad_request")
		}
		if b && !hasURLAfter {
			return httpx.Fail(400, "请先配置 Webhook 地址再启用。", "webhook_not_configured")
		}
		flag := 0
		if b {
			flag = 1
		}
		if b {
			if _, err := tx.Exec("UPDATE tokens SET webhook_enabled=1, webhook_fail_count=0, webhook_paused_reason=NULL WHERE id=?", tid); err != nil {
				return err
			}
		} else {
			if _, err := tx.Exec("UPDATE tokens SET webhook_enabled=? WHERE id=?", flag, tid); err != nil {
				return err
			}
		}
	}
	if v, ok := rawMap["webhookSharedTrigger"]; ok {
		b, ok := v.(bool)
		if !ok {
			return httpx.Fail(400, "webhookSharedTrigger 参数无效。", "bad_request")
		}
		flag := 0
		if b {
			flag = 1
		}
		if _, err := tx.Exec("UPDATE tokens SET webhook_shared_trigger=? WHERE id=?", flag, tid); err != nil {
			return err
		}
	}
	return nil
}
