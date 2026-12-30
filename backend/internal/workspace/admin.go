package workspace

import (
	"database/sql"
	"net/http"
	"os"
	"runtime"
	"strconv"
	"strings"
	"time"
	_ "time/tzdata"

	"github.com/liu-zhengdong/heinote/backend/internal/collab"
	"github.com/liu-zhengdong/heinote/backend/internal/db"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

// AdminDeps complements the ordinary Actor resolver. Audit overrides the
// default INSERT and must use the supplied transaction, never a new DB handle.
type AdminDeps struct {
	Admin, AdminRead                                                func(*http.Request) (store.Actor, error)
	IsRegistrationOpen, IsGitHubEnabled, IsWebhookPrivateNetAllowed func() bool
	OnPasswordReset                                                 func(handle string)
	OnSettingChanged                                                func(key string, value bool)
	Audit                                                           func(tx *sql.Tx, who store.Actor, action, kind, id, label, detail string) error
	AppName, AppVersion, Repository, Contact                        string
	StartedAt                                                       time.Time
}

type adminHandler func(http.ResponseWriter, *http.Request, store.Actor) error

func (s *Service) registerAdmin(mux *http.ServeMux) {
	if s.AdminDeps.StartedAt.IsZero() {
		s.AdminDeps.StartedAt = time.Now()
	}
	if s.AdminDeps.AppName == "" {
		s.AdminDeps.AppName = "heinote"
	}
	if s.AdminDeps.Repository == "" {
		s.AdminDeps.Repository = "https://github.com/liu-zhengdong/heinote"
	}
	route := func(method, path string, agent bool, fn adminHandler) {
		prefix := "/api/admin/"
		if agent {
			prefix = "/api/v1/admin/"
		}
		handle(mux, method+" "+prefix+path, func(w http.ResponseWriter, r *http.Request) error {
			who, err := s.adminActor(r, agent)
			if err != nil {
				return err
			}
			return fn(w, r, who)
		})
	}
	for path, fn := range map[string]adminHandler{
		"overview": s.adminOverview, "analytics": s.adminAnalytics,
		"users": s.adminUsers, "users/{id}": s.adminUserDetail,
		"teams": s.adminTeams, "teams/{id}": s.adminTeamDetail,
		"settings": s.adminSettings, "audit-logs": s.adminLogs,
	} {
		route("GET", path, false, fn)
		route("GET", path, true, fn)
	}
	route("GET", "about", false, s.adminAbout)
	route("GET", "quota-settings", false, s.adminQuotaDefaults)
	route("POST", "quota-settings/preview", false, s.adminQuotaPreview)
	route("PUT", "quota-settings", false, s.adminSetQuota)
	route("POST", "users", false, s.adminCreateUser)
	route("PATCH", "users/{id}", false, s.adminPatchUser)
	route("POST", "users/{id}/revoke-sessions", false, s.adminRevokeSessions)
	route("POST", "users/{id}/reset-password", false, s.adminResetPassword)
	route("PATCH", "users/{id}/limits", false, s.adminUserLimits)
	route("PATCH", "teams/{id}/limits", false, s.adminTeamLimits)
	route("PATCH", "teams/{id}", false, s.adminPatchTeam)
	route("PATCH", "settings", false, s.adminPatchSettings)
}

func (s *Service) adminActor(r *http.Request, agent bool) (store.Actor, error) {
	resolve := s.Admin
	if agent {
		resolve = s.AdminRead
	}
	if resolve == nil {
		resolve = s.Actor
	}
	if resolve == nil {
		return store.Actor{}, httpx.Fail(401, "请先登录。", "unauthorized")
	}
	who, err := resolve(r)
	if err != nil {
		return who, err
	}
	if who.User.SiteRole != "admin" || who.MountGrantID != "" || (!agent && (who.TokenID != "" || r.Header.Get("Authorization") != "")) {
		return who, httpx.Fail(403, "需要站点管理员权限。", "forbidden")
	}
	if who.TokenID != "" && !who.TokenAdminRead {
		return who, httpx.Fail(403, "此令牌未开启只读运维数据权限。请在账号设置中为该令牌勾选「允许只读访问站点运维数据」。", "admin_read_required")
	}
	return who, nil
}

// Recheck site role inside the write transaction, including after hashing a password.
func (s *Service) adminWrite(who store.Actor, fn func(*collab.Batch) error) error {
	return s.Store.Collab.Transaction("", func(b *collab.Batch) error {
		var role string
		err := b.Tx.QueryRow("SELECT site_role FROM users WHERE id=? AND disabled=0", who.User.ID).Scan(&role)
		if err == sql.ErrNoRows || err == nil && role != "admin" {
			return httpx.Fail(403, "需要站点管理员权限。", "forbidden")
		}
		if err != nil {
			return err
		}
		return fn(b)
	})
}

func (s *Service) auditAdmin(tx *sql.Tx, who store.Actor, action, kind, id, label, detail string) error {
	if s.AdminDeps.Audit != nil {
		return s.AdminDeps.Audit(tx, who, action, kind, id, label, detail)
	}
	_, err := tx.Exec(`INSERT INTO admin_audit_logs(id,actor_id,actor_handle,action,target_type,target_id,target_label,detail,created_at)
 VALUES(?,?,?,?,?,?,?,?,?)`, httpx.NewUUID(), who.User.ID, who.User.Handle, action, kind, id, label, detail, httpx.NowISO())
	return err
}

// Only use explicit projections here. Sensitive columns (token hash, cookie,
// password, Webhook URL and secret) must never be part of a response.
func adminRows(q store.Querier, query string, args ...any) ([]row, error) {
	rs, err := q.Query(query, args...)
	if err != nil {
		return nil, err
	}
	defer rs.Close()
	cols, err := rs.Columns()
	if err != nil {
		return nil, err
	}
	vals := make([]any, len(cols))
	ptrs := make([]any, len(cols))
	for i := range vals {
		ptrs[i] = &vals[i]
	}
	out := []row{}
	for rs.Next() {
		if err := rs.Scan(ptrs...); err != nil {
			return nil, err
		}
		item := make(row, len(cols))
		for i, k := range cols {
			v := vals[i]
			switch k {
			case "disabled", "archived", "hasGithub", "hasPassword", "isMcp", "webhookEnabled":
				v = v == int64(1)
			}
			item[k] = v
		}
		out = append(out, item)
	}
	return out, rs.Err()
}

func adminOne(q store.Querier, query string, args ...any) (row, error) {
	rows, err := adminRows(q, query, args...)
	if err != nil {
		return nil, err
	}
	if len(rows) == 0 {
		return nil, sql.ErrNoRows
	}
	return rows[0], nil
}

func adminInput(r *http.Request) (row, error) {
	var in row
	if err := httpx.ReadJSON(r, 1<<20, &in); err != nil {
		return nil, err
	}
	if in == nil {
		return nil, adminBad("输入格式无效。")
	}
	return in, nil
}

func adminBad(message string) error { return httpx.Fail(400, message, "bad_request") }

func adminRespond(w http.ResponseWriter, v any, err error) error {
	if err == nil {
		httpx.WriteJSON(w, 200, v)
	}
	return err
}

func (s *Service) adminLogs(w http.ResponseWriter, r *http.Request, _ store.Actor) error {
	limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
	if limit == 0 {
		limit = 50
	}
	query := `SELECT id,actor_id actorId,actor_handle actorHandle,action,target_type targetType,
 target_id targetId,target_label targetLabel,detail,created_at createdAt FROM admin_audit_logs`
	var args []any
	if prefix := strings.TrimSpace(r.URL.Query().Get("action")); prefix != "" {
		query += " WHERE action LIKE ?"
		args = append(args, prefix+"%")
	}
	rows, err := adminRows(s.Store.DB, query+" ORDER BY created_at DESC,rowid DESC LIMIT ?", append(args, min(200, max(1, limit)))...)
	return adminRespond(w, rows, err)
}

func (s *Service) adminOnline() collab.Stats {
	if s.Hub != nil {
		return s.Hub.Stats()
	}
	return collab.Stats{}
}

func adminTimezone() (*time.Location, error) {
	name := strings.TrimSpace(os.Getenv("SITE_TIMEZONE"))
	if name == "" {
		return time.UTC, nil
	}
	return time.LoadLocation(name)
}

func (s *Service) registrationOpen() bool {
	if s.IsRegistrationOpen != nil {
		return s.IsRegistrationOpen()
	}
	return s.Store.GetBoolSetting("registrationOpen", os.Getenv("REGISTRATION_OPEN") != "false")
}

func (s *Service) githubEnabled() bool {
	if s.IsGitHubEnabled != nil {
		return s.IsGitHubEnabled()
	}
	return strings.TrimSpace(os.Getenv("GITHUB_CLIENT_ID")) != "" && strings.TrimSpace(os.Getenv("GITHUB_CLIENT_SECRET")) != "" && strings.TrimSpace(os.Getenv("PUBLIC_URL")) != ""
}

func (s *Service) adminSettingsMap() map[string]bool {
	var private bool
	if s.IsWebhookPrivateNetAllowed != nil {
		private = s.IsWebhookPrivateNetAllowed()
	} else {
		switch strings.ToLower(strings.TrimSpace(os.Getenv("WEBHOOK_ALLOW_PRIVATE_NET"))) {
		case "true", "yes", "1":
			private = true
		}
		private = s.Store.GetBoolSetting("webhookAllowPrivateNet", private)
	}
	return map[string]bool{"registrationOpen": s.registrationOpen(), "webhookAllowPrivateNet": private}
}

func (s *Service) adminSettings(w http.ResponseWriter, r *http.Request, _ store.Actor) error {
	loc, err := adminTimezone()
	if err != nil {
		return err
	}
	cfg := s.adminSettingsMap()
	online := s.adminOnline()
	var pending int
	if err := s.Store.DB.QueryRow("SELECT count(*) FROM purge_queue").Scan(&pending); err != nil {
		return err
	}
	httpx.WriteJSON(w, 200, row{"registrationOpen": cfg["registrationOpen"], "webhookAllowPrivateNet": cfg["webhookAllowPrivateNet"],
		"runtime": row{"onlineUsers": online.OnlineUsers, "wsConnections": online.Connections, "purgeQueueCount": pending,
			"schemaVersion": db.LatestVersion, "maxAttachmentBytes": store.CurrentFileUploadLimits().MaxFileBytes,
			"timezone": loc.String(), "startedAt": httpx.FormatMillisISO(s.AdminDeps.StartedAt.UnixMilli()), "version": s.AdminDeps.AppVersion}})
	return nil
}

func (s *Service) adminAbout(w http.ResponseWriter, r *http.Request, _ store.Actor) error {
	loc, err := adminTimezone()
	if err != nil {
		return err
	}
	meta := s.AdminDeps
	// Preserve the legacy runtime field for existing clients.
	httpx.WriteJSON(w, 200, row{"name": meta.AppName, "version": meta.AppVersion, "repository": meta.Repository, "contact": meta.Contact,
		"node": runtime.Version(), "timezone": loc.String(), "startedAt": httpx.FormatMillisISO(meta.StartedAt.UnixMilli())})
	return nil
}

func (s *Service) adminPatchSettings(w http.ResponseWriter, r *http.Request, who store.Actor) error {
	in, err := adminInput(r)
	if err != nil {
		return err
	}
	settings := []struct{ key, action, label, on, off string }{
		{"registrationOpen", "site.registration", "公开注册", "已开启公开注册", "已关闭公开注册"},
		{"webhookAllowPrivateNet", "site.webhook_policy", "本机与内网 Webhook", "已允许本机与内网 Webhook", "已恢复禁止本机与内网 Webhook"},
	}
	fallback := s.adminSettingsMap()
	err = s.adminWrite(who, func(b *collab.Batch) error {
		type pendingSetting struct {
			key, action, label, on, off string
			value                       bool
		}
		pending := make([]pendingSetting, 0, len(settings))
		keys := make([]string, 0, len(settings))
		for _, item := range settings {
			raw, has := in[item.key]
			if !has {
				continue
			}
			v, ok := raw.(bool)
			if !ok {
				return adminBad("站点设置格式错误。")
			}
			pending = append(pending, pendingSetting{
				key: item.key, action: item.action, label: item.label, on: item.on, off: item.off, value: v,
			})
			keys = append(keys, item.key)
		}
		if len(pending) == 0 {
			return adminBad("至少需要提供一个站点设置项。")
		}
		savedVals := make(map[string]bool, len(keys))
		if e := db.QueryInChunks(
			b.Tx,
			"SELECT key, value FROM site_settings WHERE key IN (",
			")",
			nil,
			keys,
			nil,
			func(rows *sql.Rows) error {
				var k, v string
				if err := rows.Scan(&k, &v); err != nil {
					return err
				}
				savedVals[k] = v == "true"
				return nil
			},
		); e != nil {
			return e
		}
		for _, item := range pending {
			previous, hasSaved := savedVals[item.key]
			if !hasSaved {
				previous = fallback[item.key]
			}
			if _, e := b.Tx.Exec("INSERT OR REPLACE INTO site_settings(key,value) VALUES(?,?)", item.key, strconv.FormatBool(item.value)); e != nil {
				return e
			}
			if previous == item.value {
				continue
			}
			detail := item.off
			if item.value {
				detail = item.on
			}
			if e := s.auditAdmin(b.Tx, who, item.action, "site", item.key, item.label, detail); e != nil {
				return e
			}
		}
		return nil
	})
	if err != nil {
		return err
	}
	if s.OnSettingChanged != nil {
		for _, item := range settings {
			if value, ok := in[item.key].(bool); ok {
				s.OnSettingChanged(item.key, value)
			}
		}
	}
	return s.adminSettings(w, r, who)
}
