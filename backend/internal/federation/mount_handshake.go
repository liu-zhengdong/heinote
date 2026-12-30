package federation

import (
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/url"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/collab"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
)

const mountCookie = "notes_mount_browser"

func (s *Service) mountCookie(w http.ResponseWriter, value string, age int) {
	http.SetCookie(w, &http.Cookie{Name: mountCookie, Value: value, Path: "/api/mount", MaxAge: age, HttpOnly: true, Secure: s.Secure, SameSite: http.SameSiteLaxMode})
}

func (s *Service) startMount(w http.ResponseWriter, r *http.Request) error {
	if err := s.mountStartLimit.Consume(httpx.ClientIPFromRequest(r, s.TrustProxy), "跨实例挂载请求过于频繁，请稍后重试。"); err != nil {
		return err
	}
	in, err := mountBody(r, "linkToken", "peerUrl", "note")
	if err != nil {
		return err
	}
	token := mountString(in, "linkToken")
	if token == "" {
		return badInput()
	}
	if _, _, err = activeLink(s.Store.DB, token); err != nil {
		return err
	}
	origin, err := ParseHTTPOrigin(mountString(in, "peerUrl"), "小黑笔记实例地址")
	if err != nil {
		return err
	}
	aud := s.origin(r)
	if aud == "" {
		return badInput()
	}
	if origin == aud {
		return httpx.Fail(400, "不能挂载当前站点自身，请填写你的另一个小黑笔记实例地址。", "same_origin")
	}
	browser := browserCookieValue(r, mountCookie)
	if browser == "" {
		browser = httpx.RandomSecret()
	}
	now := s.Now().UnixMilli()
	nonce := httpx.RandomSecret()
	flow := browserFlow{BrowserHash: httpx.SHA256Hex(browser), Aud: aud, PeerOrigin: origin, LinkToken: token, Note: mountString(in, "note"), Expires: now + peerFlowTTL.Milliseconds()}
	if err = s.mountFlows.put(nonce, flow, now); err != nil {
		return err
	}
	s.mountCookie(w, browser, int(peerFlowTTL.Seconds()))
	params := url.Values{"peer_handoff": {"1"}, "mode": {"mount"}, "aud": {aud}, "nonce": {nonce}, "return_to": {aud + "/?mount_callback=1"}}
	httpx.WriteJSON(w, 200, row{"redirectUrl": origin + "/?" + params.Encode(), "peerOrigin": origin, "aud": aud})
	return nil
}

func (s *Service) completeMount(w http.ResponseWriter, r *http.Request) error {
	if err := s.mountCompleteLimit.Consume(httpx.ClientIPFromRequest(r, s.TrustProxy), "跨实例挂载验证过于频繁，请稍后重试。"); err != nil {
		return err
	}
	in, err := mountBody(r, "assertion")
	if err != nil {
		return err
	}
	if in["assertion"] == nil {
		return badInput()
	}
	now := s.Now().UnixMilli()
	aud := s.origin(r)
	payload, pubHash, err := VerifyPeerAssertion(mountString(in, "assertion"), aud, now)
	if err != nil {
		return err
	}
	flow, ok := s.mountFlows.take(payload.Nonce, browserCookieValue(r, mountCookie))
	if !ok {
		return httpx.Fail(403, "挂载会话已失效或浏览器不匹配，请重新发起挂载。", "invalid_request")
	}
	if flow.Expires <= now || flow.Aud != aud {
		return httpx.Fail(400, "挂载请求已过期，请重新发起。", "expired")
	}
	if payload.Iss != flow.PeerOrigin {
		return httpx.Fail(403, "身份签发站点与发起挂载的实例地址不一致。", "origin_mismatch")
	}
	// Check before provisioning, then again under the write lock because the
	// owner can disable or rotate the link while the avatar is being decoded.
	if _, _, err = activeLink(s.Store.DB, flow.LinkToken); err != nil {
		return err
	}
	user, _, err := s.UpsertPeerUser(payload, pubHash, now, true, "")
	if err != nil {
		return err
	}
	s.mountCookie(w, "", -1)
	result, err := s.finishMount(flow, user.ID, pubHash)
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, 200, result)
	return nil
}

// Commit the member, replacement grant and approval as a unit. A rollback
// must leave the prior grant, its tickets and existing subscriptions intact.
func (s *Service) finishMount(flow browserFlow, user, pubHash string) (row, error) {
	var result row
	var previous []string
	var scope string
	err := s.Store.Collab.Transaction("", func(b *collab.Batch) error {
		tx := b.Tx
		l, space, err := activeLink(tx, flow.LinkToken)
		if err != nil {
			return err
		}
		scope = l.scope
		var role string
		err = tx.QueryRow("SELECT role FROM members WHERE space_id=? AND user_id=?", scope, user).Scan(&role)
		if err == sql.ErrNoRows {
			if l.approval {
				id, err := s.pendingRequest(tx, l, space.owner, user, pubHash, flow)
				if err != nil {
					return err
				}
				result = row{"status": "pending", "requestId": id, "spaceName": space.displayName, "linkToken": l.token, "peerOrigin": flow.PeerOrigin}
				b.NotifyPermissionChange(collab.PermissionChangeFilter{Scope: scope})
				return nil
			}
			role = l.role
			_, err = tx.Exec("INSERT INTO members(space_id,user_id,role) VALUES(?,?,?)", scope, user, role)
		}
		if err != nil {
			return err
		}
		now := s.nowISO()
		rows, err := tx.Query(`UPDATE mount_grants SET revoked_at=? WHERE space_id=? AND user_id=? AND peer_origin=? AND revoked_at IS NULL RETURNING id`, now, scope, user, flow.PeerOrigin)
		if err != nil {
			return err
		}
		for rows.Next() {
			var id string
			if err = rows.Scan(&id); err != nil {
				rows.Close()
				return err
			}
			previous = append(previous, id)
		}
		rows.Close()
		if err = rows.Err(); err != nil {
			return err
		}
		token := MountTokenPrefix + httpx.RandomSecret()
		_, err = tx.Exec(`INSERT INTO mount_grants(id,token_hash,link_id,space_id,user_id,peer_origin,peer_public_key_hash,allow_agent,created_at)
   VALUES(?,?,?,?,?,?,?,?,?)`, httpx.NewUUID(), httpx.SHA256Hex(token), l.id, scope, user, flow.PeerOrigin, pubHash, l.agent, now)
		if err != nil {
			return err
		}
		_, err = tx.Exec(`UPDATE mount_join_requests SET status='approved',granted_role=CASE WHEN ?='viewer' THEN 'viewer' ELSE 'editor' END,resolved_at=?
    WHERE space_id=? AND requester_id=? AND status='pending'`, role, now, scope, user)
		if err != nil {
			return err
		}
		data := row{"v": 1, "remoteOrigin": flow.Aud, "remoteSpaceId": scope, "remoteRootPageId": l.rootID(space), "spaceName": space.displayName,
			"spaceKind": l.kind, "remoteRole": role, "remoteUserId": user, "allowAgent": l.agent, "mountToken": token}
		raw, err := json.Marshal(data)
		if err != nil {
			return err
		}
		result = row{"status": "granted", "redirectUrl": flow.PeerOrigin + "/?mount_complete=1#grant=" + base64.RawURLEncoding.EncodeToString(raw), "mount": data}
		b.NotifyPermissionChange(collab.PermissionChangeFilter{Scope: scope, UserID: user})
		return nil
	})
	if err != nil {
		return nil, err
	}
	for _, id := range previous {
		s.forgetTickets(scope, user, id)
	}
	return result, nil
}

func (s *Service) pendingRequest(tx *sql.Tx, l mountLink, owner, user, pubHash string, flow browserFlow) (string, error) {
	var id string
	now := s.Now().UnixMilli()
	err := tx.QueryRow(`SELECT id FROM mount_join_requests WHERE space_id=? AND requester_id=? AND status='pending' AND expires>? ORDER BY created_at DESC LIMIT 1`, l.scope, user, now).Scan(&id)
	if err == nil {
		if flow.Note != "" {
			_, err = tx.Exec("UPDATE mount_join_requests SET note=?,peer_origin=? WHERE id=?", flow.Note, flow.PeerOrigin, id)
		}
		return id, err
	}
	if err != sql.ErrNoRows {
		return "", err
	}
	id = httpx.NewUUID()
	_, err = tx.Exec(`INSERT INTO mount_join_requests(id,link_id,space_id,owner_id,requester_id,peer_origin,peer_public_key_hash,note,status,created_at,expires)
 VALUES(?,?,?,?,?,?,?,?,'pending',?,?)`, id, l.id, l.scope, owner, user, flow.PeerOrigin, pubHash, flow.Note, httpx.FormatMillisISO(now), now+(14*24*time.Hour).Milliseconds())
	return id, err
}

func (s *Service) requireGrant(r *http.Request) (mountGrant, error) {
	who, err := s.Actor(r)
	if err != nil {
		return mountGrant{}, err
	}
	if who.MountGrantID == "" || who.MountSpaceID == "" || who.MountPeerOrigin == "" {
		return mountGrant{}, httpx.Fail(403, "需要有效的跨实例挂载凭证。", "forbidden")
	}
	return loadGrant(s.Store.DB, who.MountGrantID, false)
}

func (s *Service) bootstrapMount(w http.ResponseWriter, r *http.Request) error {
	g, err := s.requireGrant(r)
	if err != nil {
		return err
	}
	info, err := detectSpace(s.Store.DB, g.scope)
	if err != nil {
		return err
	}
	l, err := scanLink(s.Store.DB.QueryRow(mountLinkSQL+"WHERE l.space_id=?", g.scope))
	if err != nil && err != sql.ErrNoRows {
		return err
	}
	if l.kind != "" {
		info.kind = l.kind
	}
	summary := s.Store.SpaceSummaryQ(s.Store.DB, g.scope, info.name, g.role, true)
	bundle := s.mintMountTickets(g)
	httpx.WriteJSON(w, 200, row{"space": summary, "remoteUserId": g.user, "rootPageId": l.rootID(info), "spaceName": info.displayName,
		"spaceKind": info.kind, "allowAgent": g.allowAgent, "wsTicket": bundle["wsTicket"], "mediaTicket": bundle["mediaTicket"], "ticketExpiresAt": bundle["expiresAt"]})
	return nil
}

func (s *Service) renewMount(w http.ResponseWriter, r *http.Request) error {
	g, err := s.requireGrant(r)
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, 200, s.mintMountTickets(g))
	return nil
}

func (s *Service) leaveMount(w http.ResponseWriter, r *http.Request) error {
	g, err := s.requireGrant(r)
	if err != nil {
		return err
	}
	in, err := mountBody(r, "leave")
	if err != nil {
		return err
	}
	grant := g.id
	err = s.Store.Transaction(func(tx *sql.Tx) error {
		if _, err := loadGrant(tx, g.id, false); err != nil {
			return err
		}
		if in["leave"] != false && g.role != "owner" {
			// If membership ends, none of its old grants should reappear on rejoin.
			if _, err := tx.Exec("DELETE FROM members WHERE space_id=? AND user_id=? AND role!='owner'", g.scope, g.user); err != nil {
				return err
			}
			grant = ""
		}
		_, err := tx.Exec(`UPDATE mount_grants SET revoked_at=? WHERE space_id=? AND user_id=? AND (?='' OR id=?) AND revoked_at IS NULL`, s.nowISO(), g.scope, g.user, grant, grant)
		return err
	})
	if err != nil {
		return err
	}
	s.invalidateMount(g.scope, g.user, grant)
	httpx.WriteJSON(w, 200, row{"ok": true})
	return nil
}
