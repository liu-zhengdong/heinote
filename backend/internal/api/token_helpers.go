package api

import (
	"database/sql"
	"encoding/json"
	"regexp"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/chatnet"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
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
	spaceIDs := make([]string, 0, len(raw))
	for _, s := range raw {
		v := strings.TrimSpace(s)
		if v == "" || len(v) > 128 {
			return nil, httpx.Fail(400, "空间白名单包含无效空间 ID。", "bad_request")
		}
		if seen[v] {
			continue
		}
		seen[v] = true
		out = append(out, v)
		if v != "personal" {
			spaceIDs = append(spaceIDs, v)
		}
	}
	if len(out) > 100 {
		return nil, httpx.Fail(400, "空间白名单条目过多。", "bad_request")
	}
	if len(spaceIDs) > 0 {
		allowed, err := store.MemberSpacesQ(tx, userID, spaceIDs)
		if err != nil {
			return nil, err
		}
		for _, v := range spaceIDs {
			if !allowed[v] {
				return nil, httpx.Fail(400, "空间白名单包含当前账号无权访问的空间："+v, "invalid_scope")
			}
		}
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
		if b {
			if _, err := tx.Exec("UPDATE tokens SET webhook_enabled=1, webhook_fail_count=0, webhook_paused_reason=NULL WHERE id=?", tid); err != nil {
				return err
			}
		} else {
			if _, err := tx.Exec("UPDATE tokens SET webhook_enabled=0 WHERE id=?", tid); err != nil {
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
