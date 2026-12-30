package api

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"io"
	"net/http"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/avatar"
	"github.com/liu-zhengdong/heinote/backend/internal/chatnet"
	"github.com/liu-zhengdong/heinote/backend/internal/collab"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/ot"
)

func (rt *Router) registerTokenRoutes() {
	rt.handle("GET /api/tokens/presets", rt.handleTokenPresets)
	rt.handle("GET /api/tokens", rt.handleListTokens)
	rt.handle("POST /api/tokens", rt.handleCreateToken)
	rt.handle("GET /api/tokens/{id}/activity", rt.handleTokenActivity)
	rt.handle("PATCH /api/tokens/{id}", rt.handlePatchToken)
	rt.handle("PUT /api/tokens/{id}/avatar", rt.handlePutTokenAvatar)
	rt.handle("GET /api/tokens/{id}/avatar/{path}", rt.handleGetTokenAvatar)
	rt.handle("DELETE /api/tokens/{id}", rt.handleDeleteToken)
}

func (rt *Router) handleTokenPresets(w http.ResponseWriter, r *http.Request) error {
	if _, err := rt.actor(r); err != nil {
		return err
	}
	httpx.WriteJSON(w, 200, map[string]any{"presets": tokenAvatarPresets})
	return nil
}

func (rt *Router) handleListTokens(w http.ResponseWriter, r *http.Request) error {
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
}

type createTokenSpec struct {
	name            string
	access          string
	avRef           string
	dnVal           any
	devID           any
	devName         any
	embedFlag       int
	adminReadFlag   int
	hasScopes       bool
	allowedScopes   []string
	whURLVal        any
	whSecretVal     any
	createdWhSecret string
	whEventsJSON    string
	whEnabled       int
	whShared        int
}

func (rt *Router) parseCreateTokenSpec(r *http.Request, isAdmin bool) (*createTokenSpec, error) {
	var body struct {
		Name                 string   `json:"name"`
		DisplayName          *string  `json:"displayName"`
		Access               string   `json:"access"`
		Avatar               *string  `json:"avatar"`
		AvatarPreset         *string  `json:"avatarPreset"`
		Embed                bool     `json:"embed"`
		AdminRead            bool     `json:"adminRead"`
		AllowedScopes        []string `json:"allowedScopes"`
		DeviceID             *string  `json:"deviceId"`
		DeviceName           *string  `json:"deviceName"`
		WebhookURL           *string  `json:"webhookUrl"`
		WebhookEvents        []string `json:"webhookEvents"`
		WebhookSharedTrigger *bool    `json:"webhookSharedTrigger"`
	}
	var rawMap map[string]any
	if err := httpx.ReadJSON(r, 1<<20, &rawMap); err != nil {
		return nil, err
	}
	rawBytes, _ := json.Marshal(rawMap)
	if err := json.Unmarshal(rawBytes, &body); err != nil {
		return nil, httpx.Fail(400, "输入格式无效。", "bad_request")
	}

	name := strings.TrimSpace(body.Name)
	if name == "" || ot.UTF16Len(name) > 100 {
		return nil, httpx.Fail(400, "令牌名称无效。", "bad_request")
	}
	if body.Access != "read" && body.Access != "write" {
		return nil, httpx.Fail(400, "权限级别无效。", "bad_request")
	}
	if body.AdminRead && !isAdmin {
		return nil, httpx.Fail(403, "只有站点管理员可为令牌开启只读运维数据权限。", "forbidden")
	}

	spec := &createTokenSpec{
		name:          name,
		access:        body.Access,
		avRef:         "initial",
		hasScopes:     rawMap["allowedScopes"] != nil,
		allowedScopes: body.AllowedScopes,
		whShared:      1,
	}
	if body.Embed {
		spec.embedFlag = 1
	}
	if body.AdminRead {
		spec.adminReadFlag = 1
	}
	if body.DisplayName != nil {
		trimmed := strings.TrimSpace(*body.DisplayName)
		if trimmed == "" || ot.UTF16Len(trimmed) > 100 {
			return nil, httpx.Fail(400, "显示名称无效。", "bad_request")
		}
		spec.dnVal = trimmed
	}
	if body.Avatar != nil {
		if err := validateTokenAvatarRef(*body.Avatar); err != nil {
			return nil, err
		}
		spec.avRef = *body.Avatar
	} else if body.AvatarPreset != nil {
		if !tokenAvatarSet[*body.AvatarPreset] {
			return nil, httpx.Fail(400, "预设头像不存在。", "bad_request")
		}
		spec.avRef = "preset:" + *body.AvatarPreset
	}
	if body.DeviceID != nil {
		d := strings.TrimSpace(*body.DeviceID)
		if d == "" || len(d) > 120 || !tokenDeviceIDRe.MatchString(d) {
			return nil, httpx.Fail(400, "deviceId 仅支持字母、数字、点、下划线和连字符。", "bad_request")
		}
		spec.devID = d
		dn := name
		if body.DeviceName != nil && strings.TrimSpace(*body.DeviceName) != "" {
			dn = strings.TrimSpace(*body.DeviceName)
		} else if body.DisplayName != nil && strings.TrimSpace(*body.DisplayName) != "" {
			dn = strings.TrimSpace(*body.DisplayName)
		}
		spec.devName = dn
	}
	if body.WebhookSharedTrigger != nil && !*body.WebhookSharedTrigger {
		spec.whShared = 0
	}
	whEvents := []string{"chat.mention"}
	if len(body.WebhookEvents) > 0 {
		validated, err := chatnet.ValidateWebhookEvents(body.WebhookEvents)
		if err != nil {
			return nil, err
		}
		whEvents = validated
	}
	whEventsBytes, _ := json.Marshal(whEvents)
	spec.whEventsJSON = string(whEventsBytes)
	if body.WebhookURL != nil && strings.TrimSpace(*body.WebhookURL) != "" {
		if rt.Chatnet == nil || rt.Chatnet.Webhooks == nil {
			return nil, httpx.Fail(400, "Webhook 服务未就绪。", "bad_request")
		}
		normURL, err := rt.Chatnet.Webhooks.ValidateURL(strings.TrimSpace(*body.WebhookURL))
		if err != nil {
			return nil, err
		}
		spec.whURLVal = normURL
		spec.createdWhSecret = chatnet.GenerateWebhookSecret()
		spec.whSecretVal = spec.createdWhSecret
		spec.whEnabled = 1
	}
	return spec, nil
}

func (rt *Router) handleCreateToken(w http.ResponseWriter, r *http.Request) error {
	who, err := rt.actor(r)
	if err != nil {
		return err
	}
	if who.TokenID != "" {
		return httpx.Fail(403, "令牌管理使用浏览器会话。", "forbidden")
	}
	spec, err := rt.parseCreateTokenSpec(r, who.User.SiteRole == "admin")
	if err != nil {
		return err
	}

	rawToken := "notes_" + httpx.RandomSecret()
	tokenID := httpx.NewUUID()
	var dto map[string]any
	err = rt.cfg.Store.Transaction(func(tx *sql.Tx) error {
		var count int
		_ = tx.QueryRow("SELECT COUNT(*) FROM tokens WHERE user_id=?", who.User.ID).Scan(&count)
		if count >= maxTokensPerUser {
			return httpx.Fail(429, "单个账号最多创建 50 个 Agent 令牌，请先撤销不再使用的令牌。", "token_limit")
		}
		var scopesJSON any
		if spec.hasScopes {
			norm, err := normalizeAllowedScopes(tx, who.User.ID, spec.allowedScopes)
			if err != nil {
				return err
			}
			b, _ := json.Marshal(norm)
			scopesJSON = string(b)
		}
		_, err := tx.Exec(`
			INSERT INTO tokens(id,hash,user_id,name,display_name,avatar,access,created_at,last_used_at,embed,admin_read,allowed_scopes,device_id,device_name,webhook_url,webhook_secret,webhook_events,webhook_enabled,webhook_shared_trigger)
			VALUES(?,?,?,?,?,?,?,?,NULL,?,?,?,?,?,?,?,?,?,?)
		`, tokenID, httpx.SHA256Hex(rawToken), who.User.ID, spec.name, spec.dnVal, spec.avRef, spec.access, httpx.NowISO(), spec.embedFlag, spec.adminReadFlag, scopesJSON, spec.devID, spec.devName, spec.whURLVal, spec.whSecretVal, spec.whEventsJSON, spec.whEnabled, spec.whShared)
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
	if spec.createdWhSecret != "" {
		dto["webhookSecret"] = spec.createdWhSecret
	}
	httpx.WriteJSON(w, 201, dto)
	return nil
}

func (rt *Router) handleTokenActivity(w http.ResponseWriter, r *http.Request) error {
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
}

func (rt *Router) handlePatchToken(w http.ResponseWriter, r *http.Request) error {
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
}

func (rt *Router) handlePutTokenAvatar(w http.ResponseWriter, r *http.Request) error {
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
}

func (rt *Router) handleGetTokenAvatar(w http.ResponseWriter, r *http.Request) error {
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
}

func (rt *Router) handleDeleteToken(w http.ResponseWriter, r *http.Request) error {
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
}
