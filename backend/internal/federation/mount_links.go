package federation

import (
	"database/sql"
	"net/http"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/collab"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

type mountLink struct {
	id, token, scope, kind, role, created, updated string
	root                                           *string
	approval, agent, enabled                       bool
}

const mountLinkSQL = `SELECT l.id,l.token,l.space_id,l.root_page_id,l.space_kind,l.default_role,l.require_approval,l.allow_agent,l.enabled,l.created_at,l.updated_at FROM space_mount_links l `

func scanLink(sc mountScanner) (mountLink, error) {
	var l mountLink
	err := sc.Scan(&l.id, &l.token, &l.scope, &l.root, &l.kind, &l.role, &l.approval, &l.agent, &l.enabled, &l.created, &l.updated)
	return l, err
}

type mountSpace struct {
	name, displayName, owner, kind string
	root                           *string
	archived                       bool
}

func detectSpace(q store.Querier, id string) (mountSpace, error) {
	var space mountSpace
	err := q.QueryRow(`SELECT s.name,s.owner_id,k.home_page_id,coalesce(k.archived,0)
 FROM spaces s LEFT JOIN knowledge_bases k ON k.space_id=s.id WHERE s.id=?`, id).Scan(&space.name, &space.owner, &space.root, &space.archived)
	if err == sql.ErrNoRows {
		return space, httpx.Fail(404, "空间不存在。", "not_found")
	}
	if err != nil {
		return space, err
	}
	space.displayName = space.name
	if space.root != nil {
		space.kind = "knowledge_base"
		return space, nil
	}
	space.kind = "space"
	var title, kind, root string
	err = q.QueryRow(`SELECT id,COALESCE(json_extract(value,'$.kind'),''),COALESCE(json_extract(value,'$.title'),'')
 FROM records WHERE scope=?1 AND collection='pages' AND json_valid(value) AND json_extract(value,'$.share_space_id')=?1
 ORDER BY coalesce(json_extract(value,'$.archived_at'),'')!='',id LIMIT 1`, id).Scan(&root, &kind, &title)
	if err == sql.ErrNoRows {
		return space, nil
	}
	if err != nil {
		return space, err
	}
	space.root = &root
	if kind == "database" {
		space.kind = kind
	}
	if title = strings.TrimSpace(title); title != "" {
		space.displayName = title
	}
	return space, nil
}

func (l mountLink) rootID(space mountSpace) *string {
	if l.root != nil {
		return l.root
	}
	return space.root
}

func (l mountLink) dto(q store.Querier, origin string) (row, error) {
	space, err := detectSpace(q, l.scope)
	if err != nil {
		return nil, err
	}
	path := "/m/" + l.token
	return row{"id": l.id, "token": l.token, "spaceId": l.scope, "rootPageId": l.rootID(space), "spaceName": space.displayName, "spaceKind": l.kind,
		"defaultRole": l.role, "requireApproval": l.approval, "allowAgent": l.agent, "enabled": l.enabled, "mountPath": path, "mountUrl": origin + path, "createdAt": l.created, "updatedAt": l.updated}, nil
}

func activeLink(q store.Querier, token string) (mountLink, mountSpace, error) {
	l, err := scanLink(q.QueryRow(mountLinkSQL+"WHERE l.token=?", token))
	if err == sql.ErrNoRows || err == nil && !l.enabled {
		return l, mountSpace{}, httpx.Fail(404, "挂载链接不存在或已关闭。", "not_found")
	}
	if err != nil {
		return l, mountSpace{}, err
	}
	space, err := detectSpace(q, l.scope)
	if space.archived {
		return l, space, httpx.Fail(409, "该知识库已归档，暂不支持挂载。", "conflict")
	}
	return l, space, err
}

func (s *Service) previewMount(w http.ResponseWriter, r *http.Request) error {
	if r.PathValue("kind") != "mount" {
		return httpx.Fail(404, "接口不存在。", "not_found")
	}
	l, err := scanLink(s.Store.DB.QueryRow(mountLinkSQL+"WHERE l.token=?", strings.TrimSpace(r.PathValue("token"))))
	if err == sql.ErrNoRows {
		return httpx.Fail(404, "挂载链接不存在或已失效。", "not_found")
	}
	if err != nil {
		return err
	}
	info, err := detectSpace(s.Store.DB, l.scope)
	if err != nil {
		return err
	}
	user, err := s.Store.UserByID(info.owner)
	if err != nil {
		return err
	}
	var owner row
	if user != nil {
		owner = row{"displayName": user.DisplayName, "handle": user.Handle, "avatarUrl": user.AvatarURL}
	}
	httpx.WriteJSON(w, 200, row{"token": l.token, "spaceId": l.scope, "spaceName": info.displayName, "spaceKind": l.kind, "defaultRole": l.role,
		"requireApproval": l.approval, "allowAgent": l.agent, "enabled": l.enabled && !info.archived, "archived": info.archived, "origin": s.origin(r), "owner": owner})
	return nil
}

func (s *Service) listLinks(w http.ResponseWriter, r *http.Request) error {
	who, err := s.mountManager(r)
	if err != nil {
		return err
	}
	tx, err := s.Store.DB.BeginTx(r.Context(), nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	scope, page := strings.TrimSpace(r.URL.Query().Get("space")), strings.TrimSpace(r.URL.Query().Get("page"))
	if scope == "" && page != "" {
		found, err := s.V1.LoadPageQ(tx, who, page, false)
		if err != nil {
			return err
		}
		scope = found.Scope
		if strings.HasPrefix(scope, "user:") {
			httpx.WriteJSON(w, 200, row{"spaceId": nil, "link": nil, "grants": []row{}, "pendingRequests": []row{}})
			return nil
		}
	}
	var out row
	if scope != "" {
		if _, err = s.Store.ManageQ(tx, who, scope); err != nil {
			return err
		}
		out, err = s.linkDetails(tx, scope, who.User.ID, s.shareableOrigin(r))
	} else {
		out, err = s.managedLinks(tx, who, s.shareableOrigin(r))
	}
	if err != nil {
		return err
	}
	if err = tx.Commit(); err != nil {
		return err
	}
	httpx.WriteJSON(w, 200, out)
	return nil
}

func (s *Service) managedLinks(q store.Querier, who store.Actor, origin string) (row, error) {
	rows, err := q.Query(mountLinkSQL+`JOIN members m ON m.space_id=l.space_id WHERE m.user_id=? AND m.role IN ('owner','admin') ORDER BY l.updated_at DESC`, who.User.ID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var links []mountLink
	for rows.Next() {
		l, err := scanLink(rows)
		if err != nil {
			return nil, err
		}
		if s.Store.ScopeAllowed(who, l.scope) {
			links = append(links, l)
		}
	}
	if err = rows.Err(); err != nil {
		return nil, err
	}
	out := make([]row, 0, len(links))
	for _, l := range links {
		item, err := l.dto(q, origin)
		if err != nil {
			return nil, err
		}
		out = append(out, item)
	}
	return row{"links": out}, nil
}

func (s *Service) linkDetails(q store.Querier, scope, user, origin string) (row, error) {
	var link row
	l, err := scanLink(q.QueryRow(mountLinkSQL+"WHERE l.space_id=?", scope))
	if err == nil {
		link, err = l.dto(q, origin)
	}
	if err != nil && err != sql.ErrNoRows {
		return nil, err
	}
	grants, err := grantsForSpace(q, scope)
	if err != nil {
		return nil, err
	}
	pending, err := s.pendingMounts(q, user, scope)
	if err != nil {
		return nil, err
	}
	return row{"link": link, "spaceId": scope, "grants": grants, "pendingRequests": pending}, nil
}

func (s *Service) mountTarget(b *collab.Batch, who store.Actor, in row) (string, mountSpace, bool, error) {
	scope, pageID := mountString(in, "spaceId"), mountString(in, "pageId")
	tx := b.Tx
	var info mountSpace
	if scope == "" {
		found, err := s.V1.LoadPageQ(tx, who, pageID, false)
		if err != nil {
			return "", info, false, err
		}
		page := found.Page
		if page.Kind == "memo" || page.Kind == "todo" {
			return "", info, false, httpx.Fail(403, "闪念与待办不支持跨实例挂载协作。", "forbidden")
		}
		scope = found.Scope
		if archived, purging := s.Store.PageTrashStateQ(tx, scope, pageID); archived || purging {
			return "", info, false, httpx.Fail(409, "回收站中的页面无法开启跨实例挂载。", "conflict")
		}
		info.kind = "space"
		if page.Kind == "database" {
			info.kind = "database"
		}
		info.root = &pageID
		if scope == "user:"+who.User.ID {
			scope = httpx.NewUUID()
			name := strings.TrimSpace(page.Title)
			if name == "" {
				name = "Untitled"
			}
			if _, err = tx.Exec("INSERT INTO spaces(id,name,owner_id) VALUES(?,?,?)", scope, name, who.User.ID); err != nil {
				return "", info, false, err
			}
			if _, err = tx.Exec("INSERT INTO members(space_id,user_id,role) VALUES(?,?,'owner')", scope, who.User.ID); err != nil {
				return "", info, false, err
			}
			if err = s.Workspace.SharePageTx(b, who, pageID, scope); err != nil {
				return "", info, false, err
			}
			b.NotifyPermissionChange(collab.PermissionChangeFilter{Scope: scope, UserID: who.User.ID})
			return scope, info, true, nil
		}
	}
	if _, err := s.Store.ManageQ(tx, who, scope); err != nil {
		return "", info, false, err
	}
	detected, err := detectSpace(tx, scope)
	if err != nil {
		return "", info, false, err
	}
	if detected.archived {
		return "", info, false, httpx.Fail(409, "已归档的知识库无法开启跨实例挂载。", "conflict")
	}
	if info.root != nil && detected.kind != "knowledge_base" {
		return scope, info, false, nil
	}
	return scope, detected, false, nil
}

func (s *Service) saveLink(w http.ResponseWriter, r *http.Request) error {
	who, err := s.mountManager(r)
	if err != nil {
		return err
	}
	in, err := mountBody(r, "spaceId", "pageId", "defaultRole", "requireApproval", "allowAgent", "enabled", "rotateToken")
	if err != nil {
		return err
	}
	if in["spaceId"] == nil && in["pageId"] == nil {
		return badInput()
	}
	var out row
	err = s.Store.Collab.Transaction("", func(b *collab.Batch) error {
		scope, info, promoted, err := s.mountTarget(b, who, in)
		if err != nil {
			return err
		}
		now := s.nowISO()
		_, err = b.Tx.Exec(`INSERT INTO space_mount_links(id,token,space_id,root_page_id,space_kind,created_by,default_role,require_approval,allow_agent,enabled,created_at,updated_at)
 VALUES(?1,?2,?3,?4,?5,?6,COALESCE(?7,'editor'),COALESCE(?8,1),COALESCE(?9,0),COALESCE(?10,1),?11,?11)
 ON CONFLICT(space_id) DO UPDATE SET token=CASE WHEN ?12 THEN excluded.token ELSE token END,
 root_page_id=COALESCE(excluded.root_page_id,root_page_id),space_kind=excluded.space_kind,default_role=COALESCE(?7,default_role),
 require_approval=COALESCE(?8,require_approval),allow_agent=COALESCE(?9,allow_agent),enabled=COALESCE(?10,enabled),updated_at=excluded.updated_at`,
			httpx.NewUUID(), httpx.RandomSecret(), scope, info.root, info.kind, who.User.ID, in["defaultRole"], in["requireApproval"], in["allowAgent"], in["enabled"], now, in["rotateToken"] == true)
		if err != nil {
			return err
		}
		out, err = s.linkDetails(b.Tx, scope, who.User.ID, s.shareableOrigin(r))
		if err == nil {
			out["promoted"] = promoted
		}
		return err
	})
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, 201, out)
	return nil
}

func (s *Service) deleteLink(w http.ResponseWriter, r *http.Request) error {
	who, err := s.mountManager(r)
	if err != nil {
		return err
	}
	flag := r.URL.Query().Get("revokeGrants")
	revoke := flag == "1" || flag == "true"
	var scope string
	err = s.Store.Transaction(func(tx *sql.Tx) error {
		id := r.PathValue("id")
		err := tx.QueryRow("SELECT space_id FROM space_mount_links WHERE id=?", id).Scan(&scope)
		if err == sql.ErrNoRows {
			return httpx.Fail(404, "挂载链接不存在。", "not_found")
		}
		if err != nil {
			return err
		}
		if _, err = s.Store.ManageQ(tx, who, scope); err != nil {
			return err
		}
		if _, err = tx.Exec("DELETE FROM space_mount_links WHERE id=?", id); err != nil {
			return err
		}
		if revoke {
			_, err = tx.Exec("UPDATE mount_grants SET revoked_at=? WHERE space_id=? AND revoked_at IS NULL", s.nowISO(), scope)
		}
		return err
	})
	if err != nil {
		return err
	}
	if revoke {
		s.invalidateMount(scope, "", "")
	}
	httpx.WriteJSON(w, 200, row{"ok": true})
	return nil
}
