package mcp

import (
	"database/sql"
	"fmt"
	"net/http"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

func (m *OAuthManager) IsOAuthToken(tokenID string) bool {
	var exists int
	_ = m.svc.deps.Store.WithLock(func() error {
		_ = m.svc.deps.Store.DB.QueryRow("SELECT EXISTS(SELECT 1 FROM oauth_grants WHERE token_id=?)", tokenID).Scan(&exists)
		return nil
	})
	return exists == 1
}

func denyMcpAuth(w http.ResponseWriter, metaURL, errCode, headerDesc, bodyMsg string) *store.Actor {
	parts := []string{fmt.Sprintf(`Bearer resource_metadata="%s"`, metaURL), `scope="mcp:read mcp:write"`}
	if errCode != "" {
		parts = append(parts, fmt.Sprintf(`error="%s"`, errCode))
	}
	if headerDesc != "" {
		parts = append(parts, fmt.Sprintf(`error_description="%s"`, strings.ReplaceAll(headerDesc, `"`, `'`)))
	}
	w.Header().Set("WWW-Authenticate", strings.Join(parts, ", "))
	if bodyMsg == "" {
		bodyMsg = "需要 Bearer 令牌访问 MCP。"
	}
	httpx.WriteJSON(w, http.StatusUnauthorized, map[string]any{"error": bodyMsg, "code": "unauthorized"})
	return nil
}

// AuthenticateMcp validates Bearer tokens for `/mcp` (delegated, API, or OAuth 2.1).
func (m *OAuthManager) AuthenticateMcp(w http.ResponseWriter, r *http.Request) *store.Actor {
	origin := m.svc.publicOrigin(r)
	metaURL := origin + "/.well-known/oauth-protected-resource/mcp"
	authz := r.Header.Get("Authorization")
	if len(authz) < 8 || !strings.EqualFold(authz[:7], "Bearer ") {
		return denyMcpAuth(w, metaURL, "", "", "")
	}
	bearer := strings.TrimSpace(authz[7:])
	if bearer == "" {
		return denyMcpAuth(w, metaURL, "", "", "")
	}
	if delegated := m.svc.ResolveDelegatedToken(bearer); delegated != nil {
		if m.svc.deps.OnAgentActivity != nil {
			m.svc.deps.OnAgentActivity(delegated.User.ID)
		}
		return delegated
	}

	var (
		tokenID, userID, name, access   string
		displayName, avatar, scopesJSON sql.NullString
		grantExp                        sql.NullInt64
		grantRes                        sql.NullString
		uHandle, uDisplay, uRole        string
		uCreated                        sql.NullString
		uDisabled                       int
		found                           bool
	)
	_ = m.svc.deps.Store.WithLock(func() error {
		err := m.svc.deps.Store.DB.QueryRow(`
			SELECT t.id, t.user_id, t.name, t.display_name, t.avatar, t.access, t.allowed_scopes,
			       g.access_expires, g.resource,
			       u.handle, u.display_name, u.site_role, u.created_at, COALESCE(u.disabled,0)
			FROM tokens t
			JOIN users u ON u.id = t.user_id
			LEFT JOIN oauth_grants g ON g.token_id = t.id
			WHERE t.hash=?`, httpx.SHA256Hex(bearer)).Scan(
			&tokenID, &userID, &name, &displayName, &avatar, &access, &scopesJSON,
			&grantExp, &grantRes,
			&uHandle, &uDisplay, &uRole, &uCreated, &uDisabled,
		)
		found = err == nil
		return nil
	})
	if !found {
		return denyMcpAuth(w, metaURL, "invalid_token", "Invalid or revoked token", "令牌无效或已撤销。")
	}
	if grantExp.Valid {
		if grantExp.Int64 <= m.svc.deps.Now().UnixMilli() {
			return denyMcpAuth(w, metaURL, "invalid_token", "Access token expired", "访问令牌已过期。")
		}
		if grantRes.Valid && grantRes.String != "" && !matchesMcpResource(normalizeResource(grantRes.String), origin, "") {
			return denyMcpAuth(w, metaURL, "invalid_token", "Token resource mismatch", "令牌资源范围不匹配。")
		}
	}
	if uDisabled != 0 {
		return denyMcpAuth(w, metaURL, "invalid_token", "Account disabled", "此账号已被管理员停用。")
	}
	_ = m.svc.deps.Store.WithLock(func() error {
		_, _ = m.svc.deps.Store.DB.Exec("UPDATE tokens SET last_used_at=? WHERE id=?", httpx.NowISO(), tokenID)
		return nil
	})
	if m.svc.deps.OnAgentActivity != nil {
		m.svc.deps.OnAgentActivity(userID)
	}
	av := nonEmptyOr(avatar.String, "initial")
	if u := tokenAvatarURL(tokenID, av); u != "" {
		av = u
	}
	var createdPtr *string
	if uCreated.Valid {
		c := uCreated.String
		createdPtr = &c
	}
	return &store.Actor{
		User: store.User{
			ID: userID, Handle: uHandle, DisplayName: uDisplay, SiteRole: uRole, CreatedAt: createdPtr,
		},
		TokenID:            tokenID,
		TokenAccess:        access,
		TokenAllowedScopes: parseAllowedScopes(scopesJSON),
		DisplayName:        nonEmptyOr(displayName.String, name),
		Avatar:             av,
	}
}
