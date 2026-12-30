package federation

import (
	"database/sql"
	"net/http"
	"net/url"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/collab"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

// Resolve local and provider avatars in the list query so we don't need a
// second database connection (or a per-user query) while iterating rows.
const mountPersonJoin = `
    LEFT JOIN avatars a ON a.user_id=u.id
    LEFT JOIN oauth_identities gh ON gh.user_id=u.id AND gh.provider='github' `

func mountAvatarURL(id string, path, github *string) any {
	if path != nil && *path != "" {
		return "/api/account/avatars/" + url.PathEscape(id) + "/" + url.PathEscape(*path)
	}
	if github != nil && *github != "" {
		return "https://avatars.githubusercontent.com/u/" + url.QueryEscape(*github) + "?s=96"
	}
	return nil
}

func grantsForSpace(q store.Querier, scope string) ([]row, error) {
	rows, err := q.Query(`SELECT g.id,g.peer_origin,g.allow_agent,g.created_at,g.last_used_at,m.role,
       u.id,u.handle,u.display_name,a.path,gh.provider_user_id
       FROM mount_grants g
       JOIN members m ON m.space_id=g.space_id AND m.user_id=g.user_id
       JOIN users u ON u.id=g.user_id `+mountPersonJoin+`
       WHERE g.space_id=? AND g.revoked_at IS NULL ORDER BY g.created_at DESC`, scope)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []row{}
	for rows.Next() {
		var id, origin, created, role, uid, handle, name string
		var used, path, github *string
		var agent bool
		if err = rows.Scan(&id, &origin, &agent, &created, &used, &role, &uid, &handle, &name, &path, &github); err != nil {
			return nil, err
		}
		out = append(out, row{"id": id, "spaceId": scope, "userId": uid, "handle": handle, "displayName": name,
			"avatarUrl": mountAvatarURL(uid, path, github), "peerOrigin": origin, "role": role, "allowAgent": agent, "createdAt": created, "lastUsedAt": used})
	}
	return out, rows.Err()
}

func (s *Service) pendingMounts(q store.Querier, ownerID, scope string) ([]row, error) {
	rows, err := q.Query(`SELECT r.id,r.link_id,r.space_id,r.peer_origin,r.note,r.created_at,r.expires,
       u.id,u.handle,u.display_name,a.path,gh.provider_user_id
       FROM mount_join_requests r
       JOIN space_mount_links l ON l.id=r.link_id AND l.enabled=1
       JOIN members m ON m.space_id=r.space_id AND m.user_id=?1 AND m.role IN ('owner','admin')
       JOIN users u ON u.id=r.requester_id `+mountPersonJoin+`
       WHERE (?2='' OR r.space_id=?2) AND r.status='pending' AND r.expires>?3
       ORDER BY r.created_at DESC`, ownerID, scope, s.Now().UnixMilli())
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []row{}
	for rows.Next() {
		var id, link, space, origin, note, created, uid, handle, name string
		var path, github *string
		var expiry int64
		if err = rows.Scan(&id, &link, &space, &origin, &note, &created, &expiry, &uid, &handle, &name, &path, &github); err != nil {
			return nil, err
		}
		out = append(out, row{"id": id, "linkId": link, "spaceId": space, "peerOrigin": origin,
			"requester": row{"id": uid, "handle": handle, "displayName": name, "avatarUrl": mountAvatarURL(uid, path, github)},
			"note":      note, "createdAt": created, "expiresAt": httpx.FormatMillisISO(expiry)})
	}
	if err = rows.Err(); err != nil {
		return nil, err
	}
	// All rows have been drained. Resolve each live root once even when
	// many requests target the same page.
	spaces := make(map[string]mountSpace)
	for _, request := range out {
		id := request["spaceId"].(string)
		space, ok := spaces[id]
		if !ok {
			space, err = detectSpace(q, id)
			if err != nil {
				return nil, err
			}
			spaces[id] = space
		}
		request["spaceName"], request["spaceKind"] = space.displayName, space.kind
	}
	return out, nil
}

func (s *Service) deleteGrant(w http.ResponseWriter, r *http.Request) error {
	user, err := s.mountBrowser(r)
	if err != nil {
		return err
	}
	id := r.PathValue("grantId")
	var scope, target string
	err = s.Store.Transaction(func(tx *sql.Tx) error {
		err := tx.QueryRow("SELECT space_id,user_id FROM mount_grants WHERE id=?", id).Scan(&scope, &target)
		if err == sql.ErrNoRows {
			return httpx.Fail(404, "挂载授权不存在。", "not_found")
		}
		if err != nil {
			return err
		}
		if _, err = s.Store.ManageQ(tx, store.Actor{User: *user}, scope); err != nil {
			return err
		}
		_, err = tx.Exec("UPDATE mount_grants SET revoked_at=? WHERE id=?", s.nowISO(), id)
		return err
	})
	if err != nil {
		return err
	}
	s.invalidateMount(scope, target, id)
	httpx.WriteJSON(w, 200, row{"ok": true})
	return nil
}

func (s *Service) listMountRequests(w http.ResponseWriter, r *http.Request) error {
	user, err := s.mountBrowser(r)
	if err != nil {
		return err
	}
	scope := strings.TrimSpace(r.URL.Query().Get("space"))
	if scope != "" {
		if _, err = s.Store.ManageQ(s.Store.DB, store.Actor{User: *user}, scope); err != nil {
			return err
		}
	}
	items, err := s.pendingMounts(s.Store.DB, user.ID, scope)
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, 200, row{"requests": items})
	return nil
}

func (s *Service) resolveMountRequest(w http.ResponseWriter, r *http.Request) error {
	user, err := s.mountBrowser(r)
	if err != nil {
		return err
	}
	in, err := mountBody(r, "decision", "role")
	if err != nil {
		return err
	}
	if in["decision"] == nil {
		return badInput()
	}
	role := mountString(in, "role")
	if role == "" {
		role = "editor"
	}
	id := r.PathValue("id")
	var scope, target string
	var result row
	err = s.Store.Transaction(func(tx *sql.Tx) error {
		var status string
		var expires int64
		err := tx.QueryRow("SELECT space_id,requester_id,status,expires FROM mount_join_requests WHERE id=?", id).Scan(&scope, &target, &status, &expires)
		if err == sql.ErrNoRows {
			return httpx.Fail(404, "挂载申请不存在。", "not_found")
		}
		if err != nil {
			return err
		}
		if _, err = s.Store.ManageQ(tx, store.Actor{User: *user}, scope); err != nil {
			return err
		}
		if status != "pending" {
			return httpx.Fail(409, "该挂载申请已被处理。", "conflict")
		}
		now := s.Now().UnixMilli()
		if expires <= now {
			return httpx.Fail(410, "该挂载申请已过期。", "gone")
		}
		stamp := httpx.FormatMillisISO(now)
		result = row{"spaceId": scope, "requesterId": target}
		if in["decision"] == "reject" {
			result["status"] = "rejected"
			_, err = tx.Exec("UPDATE mount_join_requests SET status='rejected',resolved_by=?,resolved_at=? WHERE id=?", user.ID, stamp, id)
			return err
		}
		if kb := s.Store.KnowledgeBaseQ(tx, scope); kb != nil && kb.Archived {
			return httpx.Fail(409, "知识库已归档，无法批准加入。", "conflict")
		}
		if _, err = tx.Exec("INSERT INTO members(space_id,user_id,role) VALUES(?,?,?) ON CONFLICT(space_id,user_id) DO NOTHING", scope, target, role); err != nil {
			return err
		}
		result["status"], result["role"] = "approved", role
		_, err = tx.Exec(`UPDATE mount_join_requests SET status='approved',granted_role=?,resolved_by=?,resolved_at=?
           WHERE space_id=? AND requester_id=? AND status='pending'`, role, user.ID, stamp, scope, target)
		return err
	})
	if err != nil {
		return err
	}
	if result["status"] == "approved" {
		s.Store.Collab.NotifyPermissionChange(collab.PermissionChangeFilter{Scope: scope, UserID: target})
	}
	httpx.WriteJSON(w, 200, result)
	return nil
}
