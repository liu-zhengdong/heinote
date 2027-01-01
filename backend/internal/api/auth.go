package api

import (
	"database/sql"
	"fmt"
	"net/http"
	"regexp"
	"strings"
	"unicode/utf8"

	"github.com/liu-zhengdong/heinote/backend/internal/chatnet"
	"github.com/liu-zhengdong/heinote/backend/internal/collab"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/ot"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

var handlePattern = regexp.MustCompile(`^[a-z0-9][a-z0-9_.-]{1,39}$`)

func normalizeHandle(raw string, stripAt bool) string {
	s := strings.TrimSpace(raw)
	if stripAt {
		s = strings.TrimLeft(s, "@")
	}
	return strings.ToLower(s)
}

func (rt *Router) isRegistrationOpen() bool {
	return rt.cfg.Store.GetBoolSetting("registrationOpen", rt.cfg.RegistrationOpen)
}

func (rt *Router) canRegister(r *http.Request) bool {
	if rt.isRegistrationOpen() {
		return true
	}
	if rt.cfg.Store.HasAnyUsers() {
		return false
	}
	if rt.Site != nil && rt.Site.DesktopAuth != nil {
		if r != nil {
			return rt.Site.DesktopAuth.IsFirstUserAllowed(r)
		}
		return !rt.Site.DesktopAuth.Enabled()
	}
	return true
}

func (rt *Router) clearLoginThrottle(handle string) {
	norm := normalizeHandle(handle, true)
	if norm == "" {
		return
	}
	suffix := ":" + norm
	removed := rt.loginHandleLimiter.DeleteWhere(func(k string) bool {
		return strings.HasSuffix(k, suffix)
	})
	for k, count := range removed {
		ip := strings.TrimSuffix(k, suffix)
		if ip != "" && count > 0 {
			rt.loginIPLimiter.Release(ip, count)
		}
	}
}

func (rt *Router) registerAuthRoutes() {
	rt.handle("GET /api/health", rt.handleHealth)
	rt.handle("GET /api/version", rt.handleVersion)
	rt.handle("GET /api/session", rt.handleSession)
	rt.handle("PATCH /api/account/profile", rt.handlePatchProfile)
	rt.handle("PUT /api/account/password", rt.handlePutPassword)
	rt.handle("POST /api/auth/register", rt.handleRegister)
	rt.handle("POST /api/auth/login", rt.handleLogin)
	rt.handle("POST /api/auth/logout", rt.handleLogout)
}

func (rt *Router) handleHealth(w http.ResponseWriter, r *http.Request) error {
	var one int
	err := rt.cfg.Store.WithLock(func() error {
		return rt.cfg.Store.DB.QueryRow("SELECT 1").Scan(&one)
	})
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, 200, map[string]any{"status": "ok"})
	return nil
}

func (rt *Router) handleVersion(w http.ResponseWriter, r *http.Request) error {
	w.Header().Set("Cache-Control", "no-store")
	buildID := rt.resolveBuildID()
	resp := map[string]any{
		"name":      rt.cfg.AppName,
		"version":   rt.cfg.AppVersion,
		"buildId":   buildID,
		"startedAt": rt.cfg.StartedAt.UTC().Format("2006-01-02T15:04:05.000Z"),
	}
	if fp := rt.resolveAndroidShellFingerprint(); fp != "" && rt.Site != nil && rt.Site.AndroidUpdateReady() {
		resp["androidShellFingerprint"] = fp
	}
	if rt.Site != nil && rt.Site.DesktopUpdate != nil && rt.Site.DesktopUpdate.Enabled() && (rt.Chatnet == nil || rt.Chatnet.Resolve(r) == nil) {
		if who := rt.sessionUser(r); who != nil && who.SiteRole == "admin" {
			if st := rt.Site.DesktopUpdate.GetStatus(r.Context()); st != nil {
				resp["desktopUpdate"] = st
			}
		}
	}
	httpx.WriteJSON(w, 200, resp)
	return nil
}

func (rt *Router) handleSession(w http.ResponseWriter, r *http.Request) error {
	limits := store.CurrentFileUploadLimits()
	netInfo := rt.shareOriginForRequest(r)
	if rt.Chatnet != nil {
		if embedded := rt.Chatnet.Resolve(r); embedded != nil {
			httpx.WriteJSON(w, 200, map[string]any{
				"user":              embedded.User,
				"embed":             true,
				"registrationOpen":  rt.canRegister(r),
				"githubEnabled":     false,
				"limits":            limits,
				"shareOrigin":       netInfo.ShareOrigin,
				"shareOriginSource": netInfo.ShareOriginSource,
				"lanOrigins":        netInfo.LanOrigins,
			})
			return nil
		}
	}
	user := rt.sessionUser(r)
	ghEnabled := rt.Federation != nil && rt.Federation.GitHubEnabled()
	resp := map[string]any{
		"user":              user,
		"registrationOpen":  rt.canRegister(r),
		"githubEnabled":     ghEnabled,
		"limits":            limits,
		"shareOrigin":       netInfo.ShareOrigin,
		"shareOriginSource": netInfo.ShareOriginSource,
		"lanOrigins":        netInfo.LanOrigins,
	}
	if user == nil && rt.cfg.PublicURL != "" {
		resp["lanOrigins"] = []string{}
	}
	if user != nil {
		var pwd string
		_ = rt.cfg.Store.WithLock(func() error {
			return rt.cfg.Store.DB.QueryRow("SELECT password FROM users WHERE id=?", user.ID).Scan(&pwd)
		})
		resp["hasPassword"] = pwd != ""
	}
	desktopEnabled := rt.cfg.DesktopMode || (rt.Site != nil && rt.Site.DesktopAuth != nil && rt.Site.DesktopAuth.Enabled())
	if user == nil && rt.Site != nil && rt.Site.DesktopAuth != nil && rt.Site.DesktopAuth.HasSetupGrant(r) {
		resp["desktopSetup"] = true
	}
	if desktopEnabled {
		port := 0
		if rt.cfg.ListenPort != nil {
			port = rt.cfg.ListenPort()
		}
		resp["desktopMode"] = true
		resp["localOrigin"] = fmt.Sprintf("http://127.0.0.1:%d", port)
	}
	httpx.WriteJSON(w, 200, resp)
	return nil
}

func (rt *Router) handlePatchProfile(w http.ResponseWriter, r *http.Request) error {
	who, err := rt.actor(r)
	if err != nil {
		return err
	}
	var raw map[string]any
	if err := httpx.ReadJSON(r, 1<<20, &raw); err != nil {
		return err
	}
	for k := range raw {
		if k != "displayName" {
			return httpx.Fail(400, "输入格式无效。", "bad_request")
		}
	}
	dn, ok := raw["displayName"].(string)
	if !ok {
		return httpx.Fail(400, "输入格式无效。", "bad_request")
	}
	dn = strings.TrimSpace(dn)
	if n := utf8.RuneCountInString(dn); n < 1 || n > 100 {
		return httpx.Fail(400, "昵称长度无效。", "bad_request")
	}
	if err := rt.cfg.Store.WithLock(func() error {
		_, err := rt.cfg.Store.DB.Exec("UPDATE users SET display_name=? WHERE id=?", dn, who.User.ID)
		return err
	}); err != nil {
		return err
	}
	updated, err := rt.cfg.Store.UserByID(who.User.ID)
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, 200, map[string]any{"user": updated})
	return nil
}

func (rt *Router) handlePutPassword(w http.ResponseWriter, r *http.Request) error {
	who, err := rt.actor(r)
	if err != nil {
		return err
	}
	if err := rt.passwordChangeLimiter.Consume(who.User.ID, "修改密码尝试过于频繁，请稍后再试。"); err != nil {
		return err
	}
	var raw map[string]any
	if err := httpx.ReadJSON(r, 1<<20, &raw); err != nil {
		return err
	}
	for k := range raw {
		if k != "currentPassword" && k != "newPassword" {
			return httpx.Fail(400, "输入格式无效。", "bad_request")
		}
	}
	curPwd, _ := raw["currentPassword"].(string)
	newPwd, _ := raw["newPassword"].(string)
	if n := ot.UTF16Len(newPwd); n < 10 || n > 256 {
		return httpx.Fail(400, "新密码至少需要 10 位。", "bad_request")
	}
	var existing string
	err = rt.cfg.Store.WithLock(func() error {
		return rt.cfg.Store.DB.QueryRow("SELECT password FROM users WHERE id=?", who.User.ID).Scan(&existing)
	})
	if err == sql.ErrNoRows {
		return httpx.Fail(404, "账号不存在。")
	}
	if err != nil {
		return err
	}
	if existing != "" && (curPwd == "" || !httpx.PasswordMatches(curPwd, existing)) {
		return httpx.Fail(401, "当前密码不正确。")
	}
	encoded, err := httpx.PasswordHash(newPwd)
	if err != nil {
		return err
	}
	curHash := ""
	if c := sessionCookieValue(r); c != "" {
		curHash = httpx.SHA256Hex(c)
	}
	var revokedHashes []string
	err = rt.cfg.Store.Transaction(func(tx *sql.Tx) error {
		if _, err := tx.Exec("UPDATE users SET password=? WHERE id=?", encoded, who.User.ID); err != nil {
			return err
		}
		if existing != "" {
			rows, qErr := tx.Query("SELECT hash FROM sessions WHERE user_id=? AND hash<>? AND token_id IS NULL", who.User.ID, curHash)
			if qErr == nil {
				for rows.Next() {
					var rh string
					if rows.Scan(&rh) == nil {
						revokedHashes = append(revokedHashes, rh)
					}
				}
				rows.Close()
			}
			_, err := tx.Exec("DELETE FROM sessions WHERE user_id=? AND hash<>? AND token_id IS NULL", who.User.ID, curHash)
			return err
		}
		return nil
	})
	if err != nil {
		return err
	}
	for _, rh := range revokedHashes {
		rt.cfg.Store.Collab.NotifyPermissionChange(collab.PermissionChangeFilter{SessionHash: rh})
	}
	rt.clearLoginThrottle(who.User.Handle)
	if rt.Federation != nil {
		rt.Federation.RevokeUserTickets(who.User.ID)
	}
	httpx.WriteJSON(w, 200, map[string]any{"ok": true, "hasPassword": true})
	return nil
}

func (rt *Router) handleRegister(w http.ResponseWriter, r *http.Request) error {
	ip := httpx.ClientIPFromRequest(r, rt.cfg.TrustProxy)
	if err := rt.registerIPLimiter.Consume(ip, "注册过于频繁，请稍后重试。"); err != nil {
		return err
	}
	if err := rt.registerHourlyLimiter.Consume(ip, "注册过于频繁，请稍后重试。"); err != nil {
		return err
	}
	var body struct {
		Handle      string `json:"handle"`
		DisplayName string `json:"displayName"`
		Password    string `json:"password"`
	}
	if err := httpx.ReadJSON(r, 1<<20, &body); err != nil {
		return err
	}
	handle := normalizeHandle(body.Handle, false)
	displayName := strings.TrimSpace(body.DisplayName)
	if !handlePattern.MatchString(handle) || ot.UTF16Len(displayName) < 1 || ot.UTF16Len(displayName) > 100 || ot.UTF16Len(body.Password) < 10 || ot.UTF16Len(body.Password) > 256 {
		return httpx.Fail(400, "输入格式无效。", "bad_request")
	}
	if !rt.canRegister(r) {
		return httpx.Fail(403, "注册已关闭。")
	}
	encoded, err := httpx.PasswordHash(body.Password)
	if err != nil {
		return err
	}
	userID := httpx.NewUUID()
	becameFirstAdmin := false
	desktopEnabled := rt.cfg.DesktopMode || (rt.Site != nil && rt.Site.DesktopAuth != nil && rt.Site.DesktopAuth.Enabled())
	err = rt.cfg.Store.Transaction(func(tx *sql.Tx) error {
		var exists int
		_ = tx.QueryRow("SELECT EXISTS(SELECT 1 FROM users WHERE handle=?)", handle).Scan(&exists)
		if exists == 1 {
			return httpx.Fail(409, "此用户名已注册。")
		}
		var anyUser int
		_ = tx.QueryRow("SELECT EXISTS(SELECT 1 FROM users LIMIT 1)").Scan(&anyUser)
		siteRole := "user"
		if anyUser == 0 {
			siteRole = "admin"
			becameFirstAdmin = true
		}
		_, err := tx.Exec(
			"INSERT INTO users(id,handle,display_name,password,site_role,created_at) VALUES(?,?,?,?,?,?)",
			userID, handle, displayName, encoded, siteRole, httpx.NowISO(),
		)
		if err != nil {
			return err
		}
		if becameFirstAdmin && desktopEnabled {
			_, _ = tx.Exec("INSERT OR REPLACE INTO site_settings(key,value) VALUES('desktopOwnerUserId',?)", userID)
		}
		return nil
	})
	if err != nil {
		return err
	}
	if becameFirstAdmin && desktopEnabled && rt.Site != nil && rt.Site.DesktopAuth != nil {
		rt.Site.DesktopAuth.ClearSetupCookie(w, r)
	}
	if err := rt.establishSession(w, r, userID, "register"); err != nil {
		return err
	}
	u, err := rt.cfg.Store.UserByID(userID)
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, 201, map[string]any{"user": u})
	return nil
}

func (rt *Router) handleLogin(w http.ResponseWriter, r *http.Request) error {
	var body struct {
		Handle   string `json:"handle"`
		Password string `json:"password"`
	}
	if err := httpx.ReadJSON(r, 1<<20, &body); err != nil {
		return err
	}
	ip := httpx.ClientIPFromRequest(r, rt.cfg.TrustProxy)
	normHandle := normalizeHandle(body.Handle, true)
	handleKey := ip + ":" + normHandle
	if !rt.loginIPLimiter.Allowed(ip) || !rt.loginHandleLimiter.Allowed(handleKey) {
		return httpx.Fail(429, "尝试次数过多，请稍后重试。", "rate_limited")
	}
	rt.loginIPLimiter.Record(ip)
	rt.loginHandleLimiter.Record(handleKey)

	if !handlePattern.MatchString(normHandle) || ot.UTF16Len(body.Password) < 1 || ot.UTF16Len(body.Password) > 256 {
		return httpx.Fail(400, "输入格式无效。", "bad_request")
	}

	var (
		userID, storedPwd string
		disabled          int
	)
	err := rt.cfg.Store.WithLock(func() error {
		return rt.cfg.Store.DB.QueryRow("SELECT id, password, COALESCE(disabled,0) FROM users WHERE handle=?", normHandle).
			Scan(&userID, &storedPwd, &disabled)
	})
	if err == sql.ErrNoRows || !httpx.PasswordMatches(body.Password, storedPwd) {
		return httpx.Fail(401, "用户名或密码错误。")
	}
	if err != nil {
		return err
	}
	if disabled != 0 {
		return httpx.Fail(403, "此账号已被管理员停用，请联系站点管理员。", "account_disabled")
	}
	rt.loginHandleLimiter.Delete(handleKey)
	rt.loginIPLimiter.Release(ip, 1)

	if err := rt.establishSession(w, r, userID, "password"); err != nil {
		return err
	}
	u, err := rt.cfg.Store.UserByID(userID)
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, 200, map[string]any{"user": u})
	return nil
}

func (rt *Router) handleLogout(w http.ResponseWriter, r *http.Request) error {
	var embedded *chatnet.EmbedSession
	if rt.Chatnet != nil {
		embedded = rt.Chatnet.Resolve(r)
	}
	if embedded != nil {
		_ = rt.cfg.Store.WithLock(func() error {
			_, err := rt.cfg.Store.DB.Exec("DELETE FROM sessions WHERE hash=?", embedded.Key)
			return err
		})
		rt.cfg.Store.Collab.NotifyPermissionChange(collab.PermissionChangeFilter{SessionHash: embedded.Key})
	}
	if raw := sessionCookieValue(r); raw != "" {
		h := httpx.SHA256Hex(raw)
		_ = rt.cfg.Store.WithLock(func() error {
			_, err := rt.cfg.Store.DB.Exec("DELETE FROM sessions WHERE hash=?", h)
			return err
		})
		rt.cfg.Store.Collab.NotifyPermissionChange(collab.PermissionChangeFilter{SessionHash: h})
	}
	http.SetCookie(w, &http.Cookie{
		Name:     "notes_session",
		Value:    "",
		Path:     "/",
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
		Secure: httpx.IsSecureRequest(r, httpx.RequestSecurityPolicy{
			Secure:      rt.cfg.Secure,
			TrustProxy:  rt.cfg.TrustProxy,
			DesktopMode: rt.cfg.DesktopMode,
		}),
		MaxAge:   -1,
	})
	if embedded != nil {
		chatnet.ClearEmbedCookie(w)
	}
	httpx.WriteJSON(w, 200, map[string]any{"ok": true})
	return nil
}
