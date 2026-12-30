package federation

import (
	"database/sql"
	"net/http"
	"slices"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/collab"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/ot"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

// All mount inputs are flat objects. Keep presence distinct from false and
// null, especially for PATCH, where only remoteRootPageId can be cleared.
func mountBody(r *http.Request, keys ...string) (row, error) {
	m := row{}
	if err := httpx.ReadJSONOptional(r, 1<<20, &m); err != nil {
		return nil, err
	}
	if m == nil {
		return nil, badInput()
	}
	for k, v := range m {
		if !slices.Contains(keys, k) {
			return nil, badInput()
		}
		switch k {
		case "allowAgent", "requireApproval", "rotateToken", "enabled", "leave":
			if _, ok := v.(bool); !ok {
				return nil, badInput()
			}
		case "spaceKind", "remoteRole", "defaultRole", "decision", "role":
			allowed := []string{"viewer", "editor"}
			switch k {
			case "spaceKind":
				allowed = []string{"knowledge_base", "database", "space"}
			case "decision":
				allowed = []string{"approve", "reject"}
			case "remoteRole":
				allowed = append(allowed, "owner", "admin")
			}
			if str, ok := v.(string); !ok || !slices.Contains(allowed, str) {
				return nil, badInput()
			}
		default:
			if k == "remoteRootPageId" && v == nil {
				continue
			}
			lo, hi := 1, 256
			switch k {
			case "spaceName":
				hi = 200
			case "note":
				lo, hi = 0, 200
			case "peerUrl", "remoteOrigin":
				hi = 512
			case "mountToken":
				lo = 16
			case "linkToken":
				lo, hi = 8, 128
			case "assertion":
				lo, hi = 32, 120000
			}
			str, ok := v.(string)
			str = strings.TrimSpace(str)
			if n := ot.UTF16Len(str); !ok || n < lo || n > hi {
				return nil, badInput()
			}
			m[k] = str
		}
	}
	return m, nil
}

func mountString(m row, key string) string { v, _ := m[key].(string); return v }

// Reject bearer and embedded sessions before consulting a browser cookie.
func (s *Service) mountBrowser(r *http.Request) (*store.User, error) {
	if r.Header.Get("Authorization") != "" || s.IsEmbed(r) {
		return nil, httpx.Fail(403, "此操作仅支持浏览器登录会话。", "forbidden")
	}
	user := s.SessionUser(r)
	if user == nil {
		return nil, httpx.Fail(401, "请先登录。", "unauthorized")
	}
	return user, nil
}

func (s *Service) mountManager(r *http.Request) (store.Actor, error) {
	a, err := s.Actor(r)
	if err != nil {
		return a, err
	}
	if a.MountGrantID != "" {
		return a, httpx.Fail(403, "远程挂载凭证不可管理挂载。", "forbidden")
	}
	if r.Method != "GET" && a.TokenAccess == "read" {
		return a, httpx.Fail(403, "只读令牌不能修改挂载。", "read_only")
	}
	return a, nil
}

func (s *Service) pointerUser(r *http.Request) (*store.User, error) {
	if strings.HasPrefix(r.URL.Path, "/api/v1/") {
		a, err := s.mountManager(r)
		return &a.User, err
	}
	return s.mountBrowser(r)
}

type mountScanner interface{ Scan(...any) error }

const pointerFields = "id,remote_origin,remote_space_id,remote_root_page_id,space_name,space_kind,remote_role,remote_user_id,allow_agent,created_at,updated_at"

func readPointer(sc mountScanner, includeToken bool) (row, error) {
	var id, origin, scope, name, kind, role, user, created, updated, token string
	var root *string
	var allow bool
	fields := []any{&id, &origin, &scope, &root, &name, &kind, &role, &user, &allow, &created, &updated}
	if includeToken {
		fields = append(fields, &token)
	}
	if err := sc.Scan(fields...); err != nil {
		if err == sql.ErrNoRows {
			return nil, pointerMissing()
		}
		return nil, err
	}
	out := row{"id": id, "remoteOrigin": origin, "remoteSpaceId": scope, "remoteRootPageId": root, "spaceName": name, "spaceKind": kind, "remoteRole": role, "remoteUserId": user, "allowAgent": allow, "createdAt": created, "updatedAt": updated}
	if includeToken {
		out["mountToken"] = token
	}
	return out, nil
}

func pointerMissing() error { return httpx.Fail(404, "远程挂载不存在。", "not_found") }

func (s *Service) listPointers(w http.ResponseWriter, r *http.Request) error {
	u, err := s.pointerUser(r)
	if err != nil {
		return err
	}
	browser := !strings.HasPrefix(r.URL.Path, "/api/v1/")
	fields := pointerFields
	if browser {
		fields += ",mount_token"
	}
	rows, err := s.Store.DB.Query("SELECT "+fields+" FROM remote_mounts WHERE user_id=? ORDER BY created_at,rowid", u.ID)
	if err != nil {
		return err
	}
	defer rows.Close()
	items := []row{}
	for rows.Next() {
		item, err := readPointer(rows, browser)
		if err != nil {
			return err
		}
		items = append(items, item)
	}
	if err = rows.Err(); err != nil {
		return err
	}
	httpx.WriteJSON(w, 200, row{"mounts": items})
	return nil
}

func (s *Service) savePointer(w http.ResponseWriter, r *http.Request) error {
	u, err := s.mountBrowser(r)
	if err != nil {
		return err
	}
	input, err := mountBody(r, "remoteOrigin", "remoteSpaceId", "remoteRootPageId", "spaceName", "spaceKind", "remoteRole", "remoteUserId", "mountToken", "allowAgent")
	if err != nil {
		return err
	}
	if input["remoteSpaceId"] == nil || input["spaceName"] == nil || input["remoteUserId"] == nil || !strings.HasPrefix(mountString(input, "mountToken"), MountTokenPrefix) {
		return badInput()
	}
	origin, err := ParseHTTPOrigin(mountString(input, "remoteOrigin"), "远程实例地址")
	if err != nil {
		return err
	}
	if origin == s.origin(r) {
		return httpx.Fail(400, "不能挂载当前实例自身。", "same_origin")
	}
	now := s.nowISO()
	item, err := readPointer(s.Store.DB.QueryRow(`INSERT INTO remote_mounts
 (id,user_id,remote_origin,remote_space_id,remote_root_page_id,space_name,space_kind,remote_role,remote_user_id,mount_token,allow_agent,created_at,updated_at)
 VALUES(?,?,?,?,?,?,COALESCE(?,'space'),COALESCE(?,'editor'),?,?,?,?,?)
 ON CONFLICT(user_id,remote_origin,remote_space_id) DO UPDATE SET remote_root_page_id=excluded.remote_root_page_id,
 space_name=excluded.space_name,space_kind=excluded.space_kind,remote_role=excluded.remote_role,remote_user_id=excluded.remote_user_id,
 mount_token=excluded.mount_token,allow_agent=excluded.allow_agent,updated_at=excluded.updated_at RETURNING `+pointerFields+",mount_token",
		httpx.NewUUID(), u.ID, origin, input["remoteSpaceId"], input["remoteRootPageId"], input["spaceName"], input["spaceKind"], input["remoteRole"], input["remoteUserId"], input["mountToken"], input["allowAgent"] == true, now, now), true)
	if err != nil {
		return err
	}
	s.Store.Collab.NotifyPermissionChange(collab.PermissionChangeFilter{UserID: u.ID})
	httpx.WriteJSON(w, 201, row{"mount": item})
	return nil
}

func (s *Service) patchPointer(w http.ResponseWriter, r *http.Request) error {
	u, err := s.mountBrowser(r)
	if err != nil {
		return err
	}
	in, err := mountBody(r, "spaceName", "remoteRole", "remoteRootPageId", "spaceKind", "allowAgent")
	if err != nil {
		return err
	}
	root, set := in["remoteRootPageId"]
	item, err := readPointer(s.Store.DB.QueryRow(`UPDATE remote_mounts SET space_name=COALESCE(?,space_name),remote_role=COALESCE(?,remote_role),
 remote_root_page_id=CASE WHEN ? THEN ? ELSE remote_root_page_id END,space_kind=COALESCE(?,space_kind),allow_agent=COALESCE(?,allow_agent),
 updated_at=? WHERE id=? AND user_id=? RETURNING `+pointerFields+",mount_token", in["spaceName"], in["remoteRole"], set, root, in["spaceKind"], in["allowAgent"], s.nowISO(), r.PathValue("id"), u.ID), true)
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, 200, row{"mount": item})
	return nil
}

func (s *Service) deletePointer(w http.ResponseWriter, r *http.Request) error {
	u, err := s.pointerUser(r)
	if err != nil {
		return err
	}
	res, err := s.Store.DB.Exec("DELETE FROM remote_mounts WHERE id=? AND user_id=?", r.PathValue("id"), u.ID)
	if err != nil {
		return err
	}
	if n, err := res.RowsAffected(); err != nil {
		return err
	} else if n == 0 {
		return pointerMissing()
	}
	s.Store.Collab.NotifyPermissionChange(collab.PermissionChangeFilter{UserID: u.ID})
	httpx.WriteJSON(w, 200, row{"ok": true})
	return nil
}
