package api

import (
	"database/sql"
	"net/http"
	"strings"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/collab"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/ot"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

func isValidSpaceRole(r string) bool {
	return r == "admin" || r == "editor" || r == "viewer"
}

func (rt *Router) registerSpaceRoutes() {
	rt.handle("GET /api/account/quota", func(w http.ResponseWriter, r *http.Request) error {
		who, err := rt.actor(r)
		if err != nil {
			return err
		}
		storage := rt.cfg.Store.Quota("user:" + who.User.ID)
		tCount, tLimit, tSource := rt.cfg.Store.TeamQuota(who.User.ID)

		managed := make([]map[string]any, 0)
		var managedIDs [][2]string
		_ = rt.cfg.Store.WithLock(func() error {
			rows, err := rt.cfg.Store.DB.Query(`
				SELECT s.id, s.name FROM spaces s
				JOIN knowledge_bases k ON k.space_id=s.id
				JOIN members m ON m.space_id=s.id
				WHERE m.user_id=? AND m.role IN ('owner','admin')
			`, who.User.ID)
			if err != nil {
				return err
			}
			defer rows.Close()
			for rows.Next() {
				var sid, sname string
				if rows.Scan(&sid, &sname) == nil {
					managedIDs = append(managedIDs, [2]string{sid, sname})
				}
			}
			return nil
		})
		for _, pair := range managedIDs {
			q := rt.cfg.Store.Quota("kb:" + pair[0])
			managed = append(managed, map[string]any{
				"spaceId": pair[0],
				"name":    pair[1],
				"used":    q.Used,
				"limit":   q.Limit,
				"over":    q.Over,
			})
		}

		httpx.WriteJSON(w, 200, map[string]any{
			"storage": storage,
			"teams":   map[string]any{"count": tCount, "limit": tLimit, "source": tSource},
			"managed": managed,
		})
		return nil
	})

	rt.handle("GET /api/users", func(w http.ResponseWriter, r *http.Request) error {
		who, err := rt.actor(r)
		if err != nil {
			return err
		}
		if err := rt.userSearchLimiter.Consume(who.User.ID, "搜索用户过于频繁，请稍后再试。"); err != nil {
			return err
		}
		q := strings.ToLower(strings.TrimPrefix(strings.TrimSpace(r.URL.Query().Get("query")), "@"))
		if len([]rune(q)) < 2 {
			httpx.WriteJSON(w, 200, []store.Person{})
			return nil
		}
		var out []store.Person
		err = rt.cfg.Store.WithLock(func() error {
			rows, err := rt.cfg.Store.DB.Query(
				"SELECT id, handle, display_name, site_role, created_at FROM users WHERE instr(handle,?)>0 OR instr(lower(display_name),?)>0 ORDER BY handle LIMIT 20",
				q, q,
			)
			if err != nil {
				return err
			}
			defer rows.Close()
			var ids []string
			for rows.Next() {
				var id, h, dn, sr string
				var ca sql.NullString
				if rows.Scan(&id, &h, &dn, &sr, &ca) == nil {
					ids = append(ids, id)
				}
			}
			rows.Close()
			out = make([]store.Person, 0, len(ids))
			for _, uid := range ids {
				var id, h, dn, sr string
				var ca sql.NullString
				if rt.cfg.Store.DB.QueryRow("SELECT id, handle, display_name, site_role, created_at FROM users WHERE id=?", uid).Scan(&id, &h, &dn, &sr, &ca) == nil {
					out = append(out, store.Person{ID: id, Handle: h, DisplayName: dn})
				}
			}
			return nil
		})
		if err != nil {
			return err
		}
		// Fill avatars cleanly.
		for i := range out {
			if u, _ := rt.cfg.Store.UserByID(out[i].ID); u != nil {
				out[i] = u.AsPerson()
			}
		}
		httpx.WriteJSON(w, 200, out)
		return nil
	})

	rt.handle("GET /api/spaces", func(w http.ResponseWriter, r *http.Request) error {
		who, err := rt.actor(r)
		if err != nil {
			return err
		}
		summaries := make([]store.SpaceSummary, 0)
		err = rt.cfg.Store.WithLock(func() error {
			rows, err := rt.cfg.Store.DB.Query("SELECT s.id, s.name, m.role FROM spaces s JOIN members m ON s.id=m.space_id WHERE m.user_id=? ORDER BY s.id", who.User.ID)
			if err != nil {
				return err
			}
			type row struct{ id, name, role string }
			var list []row
			for rows.Next() {
				var it row
				if rows.Scan(&it.id, &it.name, &it.role) == nil {
					list = append(list, it)
				}
			}
			rows.Close()
			for _, it := range list {
				summaries = append(summaries, rt.cfg.Store.SpaceSummaryQ(rt.cfg.Store.DB, it.id, it.name, it.role, false))
			}
			return nil
		})
		if err != nil {
			return err
		}
		httpx.WriteJSON(w, 200, summaries)
		return nil
	})

	rt.handle("POST /api/spaces", func(w http.ResponseWriter, r *http.Request) error {
		who, err := rt.actor(r)
		if err != nil {
			return err
		}
		var body struct {
			Name string `json:"name"`
		}
		if err := httpx.ReadJSON(r, 1<<20, &body); err != nil {
			return err
		}
		name := strings.TrimSpace(body.Name)
		if n := ot.UTF16Len(name); n < 1 || n > 200 {
			return httpx.Fail(400, "空间名称无效。", "bad_request")
		}
		spaceID := httpx.NewUUID()
		err = rt.cfg.Store.Transaction(func(tx *sql.Tx) error {
			if _, err := tx.Exec("INSERT INTO spaces(id,name,owner_id) VALUES(?,?,?)", spaceID, name, who.User.ID); err != nil {
				return err
			}
			_, err := tx.Exec("INSERT INTO members(space_id,user_id,role) VALUES(?,?,?)", spaceID, who.User.ID, "owner")
			return err
		})
		if err != nil {
			return err
		}
		rt.cfg.Store.Collab.NotifyPermissionChange(collab.PermissionChangeFilter{Scope: spaceID, UserID: who.User.ID})
		httpx.WriteJSON(w, 201, map[string]any{"spaceId": spaceID, "name": name})
		return nil
	})

	rt.handle("GET /api/spaces/{id}/roster", func(w http.ResponseWriter, r *http.Request) error {
		who, err := rt.actor(r)
		if err != nil {
			return err
		}
		spaceID := r.PathValue("id")
		type memberRow struct {
			uid, role string
		}
		type invRow struct {
			id, uid, role, status string
			expires               int64
		}
		var mRows []memberRow
		var iRows []invRow
		err = rt.cfg.Store.WithLock(func() error {
			if _, err := rt.cfg.Store.RoleQ(rt.cfg.Store.DB, who, spaceID); err != nil {
				return err
			}
			rows, err := rt.cfg.Store.DB.Query("SELECT u.id, m.role FROM users u JOIN members m ON u.id=m.user_id WHERE m.space_id=? ORDER BY u.handle", spaceID)
			if err != nil {
				return err
			}
			for rows.Next() {
				var m memberRow
				if rows.Scan(&m.uid, &m.role) == nil {
					mRows = append(mRows, m)
				}
			}
			rows.Close()

			rows2, err := rt.cfg.Store.DB.Query("SELECT i.id, i.user_id, i.role, i.status, i.expires FROM invitations i WHERE i.space_id=? AND i.status='pending' AND i.expires>?", spaceID, time.Now().UnixMilli())
			if err != nil {
				return err
			}
			for rows2.Next() {
				var inv invRow
				if rows2.Scan(&inv.id, &inv.uid, &inv.role, &inv.status, &inv.expires) == nil {
					iRows = append(iRows, inv)
				}
			}
			rows2.Close()
			return nil
		})
		if err != nil {
			return err
		}
		members := make([]map[string]any, 0, len(mRows))
		for _, m := range mRows {
			if u, _ := rt.cfg.Store.UserByID(m.uid); u != nil {
				members = append(members, map[string]any{
					"id":          u.ID,
					"handle":      u.Handle,
					"displayName": u.DisplayName,
					"avatarUrl":   u.AvatarURL,
					"siteRole":    u.SiteRole,
					"role":        m.role,
				})
			}
		}
		invitations := make([]map[string]any, 0, len(iRows))
		for _, inv := range iRows {
			if u, _ := rt.cfg.Store.UserByID(inv.uid); u != nil {
				invitations = append(invitations, map[string]any{
					"id":        inv.id,
					"invitee":   u.AsPerson(),
					"role":      inv.role,
					"status":    inv.status,
					"expiresAt": httpx.FormatMillisISO(inv.expires),
				})
			}
		}
		httpx.WriteJSON(w, 200, map[string]any{"members": members, "invitations": invitations})
		return nil
	})

	rt.handle("POST /api/spaces/{id}/invitations", func(w http.ResponseWriter, r *http.Request) error {
		who, err := rt.actor(r)
		if err != nil {
			return err
		}
		spaceID := r.PathValue("id")
		var body struct {
			Handle string `json:"handle"`
			Role   string `json:"role"`
		}
		if err := httpx.ReadJSON(r, 1<<20, &body); err != nil {
			return err
		}
		handle := normalizeHandle(body.Handle, false)
		if !handlePattern.MatchString(handle) || !isValidSpaceRole(body.Role) {
			return httpx.Fail(400, "输入格式无效。", "bad_request")
		}
		created := false
		err = rt.cfg.Store.Transaction(func(tx *sql.Tx) error {
			myRole, err := rt.cfg.Store.ManageQ(tx, who, spaceID)
			if err != nil {
				return err
			}
			if kb := rt.cfg.Store.KnowledgeBaseQ(tx, spaceID); kb != nil && kb.Archived {
				return httpx.Fail(403, "知识库已归档，不能发出新邀请。", "read_only")
			}
			if body.Role == "admin" && myRole != "owner" {
				return httpx.Fail(403, "只有所有者可以授予管理权限。")
			}
			var targetUID string
			if err := tx.QueryRow("SELECT id FROM users WHERE handle=?", handle).Scan(&targetUID); err == sql.ErrNoRows {
				return httpx.Fail(404, "用户尚未注册。请先让对方注册账号。")
			} else if err != nil {
				return err
			}
			var existing int
			_ = tx.QueryRow("SELECT EXISTS(SELECT 1 FROM members WHERE space_id=? AND user_id=?)", spaceID, targetUID).Scan(&existing)
			if existing == 1 {
				return nil
			}
			_ = tx.QueryRow("SELECT EXISTS(SELECT 1 FROM invitations WHERE space_id=? AND user_id=? AND status='pending' AND expires>?)", spaceID, targetUID, time.Now().UnixMilli()).Scan(&existing)
			if existing == 1 {
				return nil
			}
			_, err = tx.Exec(
				"INSERT INTO invitations(id,space_id,user_id,inviter_id,role,status,expires) VALUES(?,?,?,?,?,?,?)",
				httpx.NewUUID(), spaceID, targetUID, who.User.ID, body.Role, "pending", time.Now().Add(7*24*time.Hour).UnixMilli(),
			)
			if err != nil {
				return err
			}
			created = true
			return nil
		})
		if err != nil {
			return err
		}
		if created {
			rt.cfg.Store.Collab.NotifyPermissionChange(collab.PermissionChangeFilter{Scope: spaceID})
		}
		httpx.WriteJSON(w, 200, map[string]any{"created": created})
		return nil
	})

	rt.handle("DELETE /api/spaces/{id}/invitations/{invitationId}", func(w http.ResponseWriter, r *http.Request) error {
		who, err := rt.actor(r)
		if err != nil {
			return err
		}
		spaceID := r.PathValue("id")
		invID := r.PathValue("invitationId")
		err = rt.cfg.Store.Transaction(func(tx *sql.Tx) error {
			myRole, err := rt.cfg.Store.ManageQ(tx, who, spaceID)
			if err != nil {
				return err
			}
			var role, status string
			err = tx.QueryRow("SELECT role, status FROM invitations WHERE id=? AND space_id=?", invID, spaceID).Scan(&role, &status)
			if err == sql.ErrNoRows {
				return httpx.Fail(404, "邀请不存在。", "not_found")
			}
			if err != nil {
				return err
			}
			if myRole != "owner" && role == "admin" {
				return httpx.Fail(403, "只有所有者可以撤销管理员邀请。", "forbidden")
			}
			if status == "revoked" {
				return nil
			}
			if status != "pending" {
				return httpx.Fail(409, "邀请已处理，不能撤销。", "conflict")
			}
			_, err = tx.Exec("UPDATE invitations SET status='revoked' WHERE id=?", invID)
			return err
		})
		if err != nil {
			return err
		}
		rt.cfg.Store.Collab.NotifyPermissionChange(collab.PermissionChangeFilter{Scope: spaceID})
		httpx.WriteJSON(w, 200, map[string]any{"ok": true})
		return nil
	})

	rt.handle("GET /api/invitations", func(w http.ResponseWriter, r *http.Request) error {
		who, err := rt.actor(r)
		if err != nil {
			return err
		}
		out := make([]map[string]any, 0)
		err = rt.cfg.Store.WithLock(func() error {
			rows, err := rt.cfg.Store.DB.Query(`
				SELECT i.id, i.space_id, s.name, i.role, u.display_name, i.expires
				FROM invitations i
				JOIN spaces s ON i.space_id=s.id
				JOIN users u ON u.id=i.inviter_id
				WHERE i.user_id=? AND i.status='pending' AND i.expires>?
			`, who.User.ID, time.Now().UnixMilli())
			if err != nil {
				return err
			}
			defer rows.Close()
			for rows.Next() {
				var id, sid, sname, role, inviter string
				var expires int64
				if rows.Scan(&id, &sid, &sname, &role, &inviter, &expires) == nil {
					out = append(out, map[string]any{
						"id":        id,
						"spaceId":   sid,
						"spaceName": sname,
						"role":      role,
						"inviter":   inviter,
						"expiresAt": httpx.FormatMillisISO(expires),
					})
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

	rt.handle("POST /api/invitations/{id}", func(w http.ResponseWriter, r *http.Request) error {
		who, err := rt.actor(r)
		if err != nil {
			return err
		}
		invID := r.PathValue("id")
		var body struct {
			Accept *bool `json:"accept"`
		}
		if err := httpx.ReadJSON(r, 1<<20, &body); err != nil || body.Accept == nil {
			return httpx.Fail(400, "输入格式无效。", "bad_request")
		}
		var acceptedSpaceID string
		err = rt.cfg.Store.Transaction(func(tx *sql.Tx) error {
			var spaceID, role, status string
			var expires int64
			err := tx.QueryRow("SELECT space_id, role, status, expires FROM invitations WHERE id=? AND user_id=?", invID, who.User.ID).
				Scan(&spaceID, &role, &status, &expires)
			if err == sql.ErrNoRows {
				return httpx.Fail(404, "邀请不存在。")
			}
			if err != nil {
				return err
			}
			if status != "pending" || expires < time.Now().UnixMilli() {
				return httpx.Fail(409, "邀请已处理或过期。")
			}
			acceptedSpaceID = spaceID
			if *body.Accept {
				if kb := rt.cfg.Store.KnowledgeBaseQ(tx, spaceID); kb != nil && kb.Archived {
					return httpx.Fail(409, "知识库已归档，此邀请不能接受。", "conflict")
				}
				if _, err := tx.Exec("INSERT INTO members(space_id,user_id,role) VALUES(?,?,?) ON CONFLICT DO NOTHING", spaceID, who.User.ID, role); err != nil {
					return err
				}
				_, err = tx.Exec("UPDATE invitations SET status='accepted' WHERE id=?", invID)
				return err
			}
			_, err = tx.Exec("UPDATE invitations SET status='declined' WHERE id=?", invID)
			return err
		})
		if err != nil {
			return err
		}
		rt.cfg.Store.Collab.NotifyPermissionChange(collab.PermissionChangeFilter{Scope: acceptedSpaceID, UserID: who.User.ID})
		httpx.WriteJSON(w, 200, map[string]any{"ok": true})
		return nil
	})

	rt.handle("PATCH /api/spaces/{id}/members/{userId}", func(w http.ResponseWriter, r *http.Request) error {
		who, err := rt.actor(r)
		if err != nil {
			return err
		}
		spaceID := r.PathValue("id")
		targetUID := r.PathValue("userId")
		var body struct {
			Role string `json:"role"`
		}
		if err := httpx.ReadJSON(r, 1<<20, &body); err != nil || !isValidSpaceRole(body.Role) {
			return httpx.Fail(400, "输入格式无效。", "bad_request")
		}
		err = rt.cfg.Store.Transaction(func(tx *sql.Tx) error {
			myRole, err := rt.cfg.Store.ManageQ(tx, who, spaceID)
			if err != nil {
				return err
			}
			var targetRole string
			if err := tx.QueryRow("SELECT role FROM members WHERE space_id=? AND user_id=?", spaceID, targetUID).Scan(&targetRole); err == sql.ErrNoRows {
				return httpx.Fail(404, "成员不存在。")
			} else if err != nil {
				return err
			}
			if targetRole == "owner" || (myRole != "owner" && targetRole == "admin") {
				return httpx.Fail(403, "不能修改此成员。")
			}
			if body.Role == "admin" && myRole != "owner" {
				return httpx.Fail(403, "只有所有者可授予管理权限。")
			}
			_, err = tx.Exec("UPDATE members SET role=? WHERE space_id=? AND user_id=?", body.Role, spaceID, targetUID)
			return err
		})
		if err != nil {
			return err
		}
		rt.cfg.Store.Collab.NotifyPermissionChange(collab.PermissionChangeFilter{Scope: spaceID, UserID: targetUID})
		httpx.WriteJSON(w, 200, map[string]any{"ok": true})
		return nil
	})

	rt.handle("DELETE /api/spaces/{id}/members/{userId}", func(w http.ResponseWriter, r *http.Request) error {
		who, err := rt.actor(r)
		if err != nil {
			return err
		}
		spaceID := r.PathValue("id")
		targetUID := r.PathValue("userId")
		err = rt.cfg.Store.Transaction(func(tx *sql.Tx) error {
			myRole, err := rt.cfg.Store.ManageQ(tx, who, spaceID)
			if err != nil {
				return err
			}
			var targetRole string
			if err := tx.QueryRow("SELECT role FROM members WHERE space_id=? AND user_id=?", spaceID, targetUID).Scan(&targetRole); err == sql.ErrNoRows {
				return httpx.Fail(404, "成员不存在。")
			} else if err != nil {
				return err
			}
			if targetRole == "owner" || (myRole != "owner" && targetRole == "admin") {
				return httpx.Fail(403, "不能修改此成员。")
			}
			_, err = tx.Exec("DELETE FROM members WHERE space_id=? AND user_id=?", spaceID, targetUID)
			return err
		})
		if err != nil {
			return err
		}
		if rt.Federation != nil {
			_ = rt.Federation.RevokeGrantsForMember(spaceID, targetUID)
		}
		rt.cfg.Store.Collab.NotifyPermissionChange(collab.PermissionChangeFilter{Scope: spaceID, UserID: targetUID})
		httpx.WriteJSON(w, 200, map[string]any{"ok": true})
		return nil
	})

	rt.handle("POST /api/spaces/{id}/leave", func(w http.ResponseWriter, r *http.Request) error {
		who, err := rt.actor(r)
		if err != nil {
			return err
		}
		spaceID := r.PathValue("id")
		err = rt.cfg.Store.Transaction(func(tx *sql.Tx) error {
			role, err := rt.cfg.Store.RoleQ(tx, who, spaceID)
			if err != nil {
				return err
			}
			if role == "owner" {
				return httpx.Fail(403, "所有者不能退出自己的空间。")
			}
			_, err = tx.Exec("DELETE FROM members WHERE space_id=? AND user_id=?", spaceID, who.User.ID)
			return err
		})
		if err != nil {
			return err
		}
		if rt.Federation != nil {
			_ = rt.Federation.RevokeGrantsForMember(spaceID, who.User.ID)
		}
		rt.cfg.Store.Collab.NotifyPermissionChange(collab.PermissionChangeFilter{Scope: spaceID, UserID: who.User.ID})
		httpx.WriteJSON(w, 200, map[string]any{"ok": true})
		return nil
	})

	rt.handle("POST /api/spaces/{id}/presence", func(w http.ResponseWriter, r *http.Request) error {
		who, err := rt.actor(r)
		if err != nil {
			return err
		}
		spaceID := r.PathValue("id")
		err = rt.cfg.Store.WithLock(func() error {
			_, err := rt.cfg.Store.RoleQ(rt.cfg.Store.DB, who, spaceID)
			return err
		})
		if err != nil {
			return err
		}
		var body struct {
			ClientID string    `json:"clientId"`
			State    store.Row `json:"state"`
		}
		if err := httpx.ReadJSON(r, 1<<20, &body); err != nil || len(body.ClientID) > 100 {
			return httpx.Fail(400, "输入格式无效。", "bad_request")
		}
		rt.cfg.Store.SetPresence(spaceID, who.User.ID, body.ClientID, body.State)
		httpx.WriteJSON(w, 200, map[string]any{"ok": true})
		return nil
	})

	rt.handle("GET /api/spaces/{id}/presence", func(w http.ResponseWriter, r *http.Request) error {
		who, err := rt.actor(r)
		if err != nil {
			return err
		}
		spaceID := r.PathValue("id")
		err = rt.cfg.Store.WithLock(func() error {
			_, err := rt.cfg.Store.RoleQ(rt.cfg.Store.DB, who, spaceID)
			return err
		})
		if err != nil {
			return err
		}
		httpx.WriteJSON(w, 200, rt.cfg.Store.ListPresence(spaceID))
		return nil
	})
}
