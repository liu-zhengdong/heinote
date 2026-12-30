package workspace

import (
	"database/sql"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/collab"
	"github.com/liu-zhengdong/heinote/backend/internal/core"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/ot"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

type joinRequest struct {
	id, shareID, ownerID, pageID, requesterID, note, status, createdAt string
	expires                                                            int64
	resolvedAt                                                         *string
}

const joinCols = `r.id,r.share_id,r.owner_id,r.page_id,r.requester_id,r.note,r.status,r.created_at,r.expires,r.resolved_at`
const joinSelect = "SELECT " + joinCols + " FROM share_join_requests r "

func (j *joinRequest) fields() []any {
	return []any{&j.id, &j.shareID, &j.ownerID, &j.pageID, &j.requesterID, &j.note, &j.status, &j.createdAt, &j.expires, &j.resolvedAt}
}

func (j joinRequest) view() row {
	return row{"id": j.id, "status": j.status, "note": j.note, "createdAt": j.createdAt,
		"expiresAt": httpx.FormatMillisISO(j.expires), "resolvedAt": j.resolvedAt}
}

func joinTitle(page row) string {
	title := strings.TrimSpace(core.InlinePlainText(core.TitleRuns(core.ContentOfRuns(page["title_content"]))))
	if title == "" {
		return "Untitled"
	}
	return title
}

func (j joinRequest) forOwner(page row, requester store.User) row {
	icon, _ := page["icon"].(string)
	return row{"id": j.id, "shareId": j.shareID, "pageId": j.pageID, "pageTitle": joinTitle(page), "pageIcon": icon,
		"requester": requester.AsPerson(), "note": j.note, "createdAt": j.createdAt, "expiresAt": httpx.FormatMillisISO(j.expires)}
}

func viewerRole(q store.Querier, share shareRecord, userID string) (string, error) {
	if share.OwnerID == userID {
		return "owner", nil
	}
	if strings.HasPrefix(share.Scope, "user:") {
		return "none", nil
	}
	var role string
	err := q.QueryRow("SELECT role FROM members WHERE space_id=? AND user_id=?", share.Scope, userID).Scan(&role)
	if err == sql.ErrNoRows {
		return "none", nil
	}
	return role, err
}

func viewerState(q store.Querier, link shareRecord, viewer *store.User) (row, error) {
	data := row{"user": nil, "membership": "none", "joinRequest": nil}
	if viewer == nil {
		return data, nil
	}
	role, err := viewerRole(q, link, viewer.ID)
	if err != nil {
		return nil, err
	}
	data["user"], data["membership"] = viewer.AsPerson(), role
	if role != "none" {
		return data, nil
	}
	var j joinRequest
	err = q.QueryRow(joinSelect+`WHERE requester_id=? AND owner_id=? AND page_id=?
        ORDER BY created_at DESC,rowid DESC LIMIT 1`, viewer.ID, link.OwnerID, link.PageID).Scan(j.fields()...)
	if err == sql.ErrNoRows {
		return data, nil
	}
	if err != nil {
		return nil, err
	}
	now := time.Now()
	if j.status == "pending" && j.expires > now.UnixMilli() {
		data["joinRequest"] = j.view()
	} else if j.status == "rejected" && j.resolvedAt != nil {
		at, err := time.Parse(time.RFC3339Nano, *j.resolvedAt)
		if err == nil && at.After(now.Add(-30*24*time.Hour)) {
			data["joinRequest"] = j.view()
		}
	}
	return data, nil
}

func (s *Service) joinUser(r *http.Request) (*store.User, error) {
	if r.Header.Get("Authorization") != "" {
		return nil, httpx.Fail(403, "加入申请使用浏览器登录会话。", "forbidden")
	}
	if s.SessionUser != nil {
		if u := s.SessionUser(r); u != nil {
			return u, nil
		}
	}
	return nil, httpx.Fail(401, "请先登录。", "unauthorized")
}

func (s *Service) createJoin(w http.ResponseWriter, r *http.Request) error {
	requester, err := s.joinUser(r)
	if err != nil {
		return err
	}
	var in struct {
		Note string `json:"note"`
	}
	if err := strictObject(r, &in, true, "note"); err != nil {
		return err
	}
	in.Note = strings.TrimSpace(in.Note)
	if ot.UTF16Len(in.Note) > 200 {
		return badInput()
	}

	var result, event row
	var ownerID string
	status := 200
	err = s.Store.Transaction(func(tx *sql.Tx) error {
		link, owner, page, err := s.publicRoot(tx, r.PathValue("token"))
		if err != nil {
			return err
		}
		if link.Presentation == "site" || !link.AllowJoin {
			return httpx.Fail(403, "该公开链接未开放加入共建。", "join_disabled")
		}
		role, err := viewerRole(tx, link, requester.ID)
		if err != nil {
			return err
		}
		if role != "none" {
			result = row{"status": "already_member", "role": role, "pageId": link.PageID}
			return nil
		}
		ownerID = owner.ID
		now := time.Now()
		var j joinRequest
		// One pending request per (requester, owner, page), even across links.
		err = tx.QueryRow(joinSelect+`WHERE requester_id=? AND owner_id=? AND page_id=? AND status='pending'
            AND expires>? ORDER BY created_at DESC,rowid DESC LIMIT 1`, requester.ID, ownerID, link.PageID, now.UnixMilli()).Scan(j.fields()...)
		switch err {
		case nil:
			if in.Note != "" && in.Note != j.note {
				if _, err := tx.Exec("UPDATE share_join_requests SET note=? WHERE id=?", in.Note, j.id); err != nil {
					return err
				}
				j.note = in.Note
				event = row{"kind": "updated"}
			}
		case sql.ErrNoRows:
			var pending int
			if err := tx.QueryRow("SELECT count(*) FROM share_join_requests WHERE owner_id=? AND status='pending' AND expires>?", ownerID, now.UnixMilli()).Scan(&pending); err != nil {
				return err
			}
			if pending >= 200 {
				return httpx.Fail(429, "页面拥有者待处理申请过多，请稍后再试。", "rate_limited")
			}
			if err := s.joinCreates.Consume(requester.ID, "申请过于频繁，请稍后再试。"); err != nil {
				return err
			}
			j = joinRequest{id: httpx.NewUUID(), shareID: link.ID, ownerID: ownerID, pageID: link.PageID, requesterID: requester.ID,
				note: in.Note, status: "pending", createdAt: httpx.FormatMillisISO(now.UnixMilli()), expires: now.Add(14 * 24 * time.Hour).UnixMilli()}
			status = 201
			_, err = tx.Exec(`INSERT INTO share_join_requests(id,share_id,owner_id,page_id,requester_id,note,status,created_at,expires)
                VALUES(?,?,?,?,?,?,'pending',?,?)`, j.id, j.shareID, j.ownerID, j.pageID, j.requesterID, j.note, j.createdAt, j.expires)
			if err != nil {
				return err
			}
			event = row{"kind": "created", "request": j.forOwner(page, *requester)}
		default:
			return err
		}
		result = row{"status": "pending", "created": status == 201, "request": j.view()}
		return nil
	})
	if err != nil {
		if status == 201 {
			s.joinCreates.Release(requester.ID, 1)
		}
		return err
	}
	if event != nil {
		s.notifyJoin(ownerID, event)
	}
	httpx.WriteJSON(w, status, result)
	return nil
}

func (s *Service) cancelJoin(w http.ResponseWriter, r *http.Request) error {
	user, err := s.joinUser(r)
	if err != nil {
		return err
	}
	var owner string
	err = s.Store.Transaction(func(tx *sql.Tx) error {
		link, err := shareByKey(tx, r.PathValue("token"))
		if err != nil {
			return err
		}
		result, err := tx.Exec(`UPDATE share_join_requests SET status='cancelled',resolved_at=?
            WHERE requester_id=? AND owner_id=? AND page_id=? AND status='pending'`, httpx.NowISO(), user.ID, link.OwnerID, link.PageID)
		if err != nil {
			return err
		}
		n, err := result.RowsAffected()
		if n > 0 {
			owner = link.OwnerID
		}
		return err
	})
	if err != nil {
		return err
	}
	if owner != "" {
		s.notifyJoinRequestsUpdated(owner)
	}
	httpx.WriteJSON(w, 200, row{"ok": true})
	return nil
}

func (s *Service) pendingJoins(ownerID, pageID string) ([]row, error) {
	tx, err := s.Store.DB.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	out := []row{}
	owner, err := s.Store.UserByIDQ(tx, ownerID)
	if err != nil || owner == nil {
		return out, err
	}
	rows, err := tx.Query(`SELECT `+joinCols+`,s.scope FROM share_join_requests r JOIN shares s
        ON s.id=r.share_id AND s.user_id=r.owner_id AND s.page_id=r.page_id
        WHERE r.owner_id=? AND r.status='pending' AND r.expires>? AND (?='' OR r.page_id=?)
        ORDER BY r.created_at DESC,r.rowid DESC`, ownerID, time.Now().UnixMilli(), pageID, pageID)
	if err != nil {
		return nil, err
	}
	type pending struct {
		joinRequest
		scope string
	}
	var requests []pending
	for rows.Next() {
		var j pending
		if err := rows.Scan(append(j.fields(), &j.scope)...); err != nil {
			rows.Close()
			return nil, err
		}
		requests = append(requests, j)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	pages := map[string]row{}
	for _, j := range requests {
		page, known := pages[j.pageID]
		if !known {
			page, err = s.shareTarget(tx, shareRecord{Scope: j.scope, PageID: j.pageID}, *owner)
			if err != nil {
				var api *httpx.APIError
				if !errors.As(err, &api) {
					return nil, err
				}
			}
			pages[j.pageID] = page
		}
		if page == nil {
			continue
		}
		who, err := s.Store.UserByIDQ(tx, j.requesterID)
		if err != nil {
			return nil, err
		}
		if who != nil {
			out = append(out, j.forOwner(page, *who))
		}
	}
	return out, nil
}

func (s *Service) listJoinRequests(w http.ResponseWriter, r *http.Request) error {
	who, err := s.shareActor(r)
	if err != nil {
		return err
	}
	pending, err := s.pendingJoins(who.User.ID, r.URL.Query().Get("pageId"))
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, 200, pending)
	return nil
}

func (s *Service) notifyJoinRequestsUpdated(owner string) {
	s.notifyJoin(owner, row{"kind": "updated"})
}

func (s *Service) notifyJoin(owner string, event row) {
	if s.Hub == nil {
		return
	}
	pending, err := s.pendingJoins(owner, "")
	if err == nil {
		s.Hub.NotifyJoinRequests(owner, pending, event)
	}
}

func (s *Service) resolveJoin(w http.ResponseWriter, r *http.Request) error {
	who, err := s.shareActor(r)
	if err != nil {
		return err
	}
	var in struct{ Decision, Role string }
	in.Role = "editor"
	if err := strictObject(r, &in, false, "decision", "role"); err != nil {
		return err
	}
	if (in.Decision != "approve" && in.Decision != "reject") || (in.Role != "editor" && in.Role != "viewer") {
		return badInput()
	}

	var j joinRequest
	var response, detail row
	var revoked bool
	err = s.Store.Collab.Transaction("", func(batch *collab.Batch) error {
		tx := batch.Tx
		err := tx.QueryRow(joinSelect+"WHERE id=? AND owner_id=?", r.PathValue("id"), who.User.ID).Scan(j.fields()...)
		if err == sql.ErrNoRows {
			return httpx.Fail(404, "加入申请不存在。", "not_found")
		}
		if err != nil {
			return err
		}
		if j.status != "pending" {
			return httpx.Fail(409, "该申请已被处理。", "conflict")
		}
		if j.expires <= time.Now().UnixMilli() {
			return httpx.Fail(410, "该申请已过期。", "gone")
		}
		requester, err := s.Store.UserByIDQ(tx, j.requesterID)
		if err != nil {
			return err
		}
		if requester == nil {
			return httpx.Fail(404, "申请人账号不存在。", "not_found")
		}
		link, err := readShare(tx.QueryRow(shareSelect+"WHERE s.id=? AND s.user_id=? AND s.page_id=?", j.shareID, j.ownerID, j.pageID))
		if err != nil && err != sql.ErrNoRows {
			return err
		}
		var page row
		if err == nil {
			page, err = s.shareTarget(tx, link, who.User)
			if err != nil {
				var api *httpx.APIError
				if !errors.As(err, &api) {
					return err
				}
			}
		}
		response = row{"id": j.id, "pageId": j.pageID}
		detail = row{"requestId": j.id, "decision": in.Decision, "pageId": j.pageID, "pageTitle": joinTitle(page)}
		now := httpx.NowISO()
		if in.Decision == "reject" || page == nil {
			// If the target disappeared, commit just the revocation before
			// returning 409. Never create a space or member on this branch.
			status := "rejected"
			if in.Decision == "approve" {
				status = "revoked"
				revoked = true
			}
			response["status"] = status
			_, err = tx.Exec("UPDATE share_join_requests SET status=?,resolved_by=?,resolved_at=? WHERE id=?", status, who.User.ID, now, j.id)
			return err
		}
		scope := link.Scope
		promote := scope == "user:"+who.User.ID
		if promote {
			scope = httpx.NewUUID()
			if _, err = tx.Exec("INSERT INTO spaces(id,name,owner_id) VALUES(?,?,?)", scope, "小黑笔记 · "+joinTitle(page), who.User.ID); err != nil {
				return err
			}
			if _, err = tx.Exec("INSERT INTO members(space_id,user_id,role) VALUES(?,?,'owner')", scope, who.User.ID); err != nil {
				return err
			}
			if _, err = s.transfer(batch, who, j.pageID, transferInput{Action: "share", SpaceID: scope}); err != nil {
				return err
			}
		}
		if _, err = tx.Exec("INSERT INTO members(space_id,user_id,role) VALUES(?,?,?) ON CONFLICT(space_id,user_id) DO NOTHING", scope, j.requesterID, in.Role); err != nil {
			return err
		}
		if _, err = tx.Exec("UPDATE invitations SET status='accepted' WHERE space_id=? AND user_id=? AND status='pending'", scope, j.requesterID); err != nil {
			return err
		}
		_, err = tx.Exec(`UPDATE share_join_requests SET status='approved',granted_role=?,resolved_by=?,resolved_at=?
            WHERE owner_id=? AND requester_id=? AND page_id=? AND status='pending'`, in.Role, who.User.ID, now, j.ownerID, j.requesterID, j.pageID)
		if err != nil {
			return err
		}
		response["status"], response["spaceId"], response["role"], response["promoted"] = "approved", scope, in.Role, promote
		detail["spaceId"], detail["role"] = scope, in.Role
		batch.NotifyPermissionChange(collab.PermissionChangeFilter{Scope: scope, UserID: j.requesterID})
		return nil
	})
	if err != nil {
		return err
	}
	s.notifyJoinRequestsUpdated(who.User.ID)
	if revoked {
		return httpx.Fail(409, "页面在回收站中或不可共享，无法批准。", "conflict")
	}
	if s.Hub != nil {
		s.Hub.NotifyJoinResolved(j.requesterID, detail)
	}
	httpx.WriteJSON(w, 200, response)
	return nil
}
