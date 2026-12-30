package workspace

import (
	"database/sql"
	"net/http"
	"strings"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

type shareState struct {
	publicReads, joinCreates *httpx.BoundedRateLimiter
	publishedCache           shareCache
}

func (s *Service) registerShares(mux *http.ServeMux) {
	s.publicReads = httpx.NewBoundedRateLimiter(time.Minute, 240)
	s.joinCreates = httpx.NewBoundedRateLimiter(10*time.Minute, 20)
	handle(mux, "GET /api/shares", s.listShares)
	handle(mux, "POST /api/shares", s.saveShare)
	handle(mux, "PATCH /api/shares/{id}", s.saveShare)
	handle(mux, "DELETE /api/shares/{id}", s.deleteShare)
	handle(mux, "GET /api/public/{token}", s.publicDocument)
	handle(mux, "GET /api/public/{token}/files", s.publicFile)
	handle(mux, "POST /api/public/{token}/join-requests", s.createJoin)
	handle(mux, "DELETE /api/public/{token}/join-requests/mine", s.cancelJoin)
	handle(mux, "GET /api/shares/join-requests", s.listJoinRequests)
	handle(mux, "POST /api/shares/join-requests/{id}/resolve", s.resolveJoin)
}

// Public URLs accept either a case-sensitive random token or a normalized slug.
type shareRecord struct {
	ID, Token, OwnerID, Scope, PageID, CreatedAt, ChatMode, Presentation string
	Slug                                                                 *string
	AllowJoin, Home                                                      bool
}

const shareSelect = `SELECT s.id,s.token,s.slug,s.user_id,s.scope,s.page_id,s.created_at,
    s.allow_join,s.chat_mode,s.presentation,EXISTS(SELECT 1 FROM site_settings
    WHERE key='publicHomeShareId' AND value=s.id) FROM shares s `

func readShare(sc interface{ Scan(...any) error }) (shareRecord, error) {
	var a shareRecord
	err := sc.Scan(&a.ID, &a.Token, &a.Slug, &a.OwnerID, &a.Scope, &a.PageID, &a.CreatedAt,
		&a.AllowJoin, &a.ChatMode, &a.Presentation, &a.Home)
	if a.ChatMode != "readonly" && a.ChatMode != "hidden" {
		a.ChatMode = "open"
	}
	if a.Presentation != "site" {
		a.Presentation = "share"
	}
	return a, err
}

func expiredShare() error { return httpx.Fail(404, "分享链接已失效。", "not_found") }

func shareByKey(q store.Querier, key string) (shareRecord, error) {
	key = strings.TrimSpace(key)
	if key == "" {
		return shareRecord{}, expiredShare()
	}
	a, err := readShare(q.QueryRow(shareSelect+"WHERE s.token=? OR s.slug=? LIMIT 1", key, strings.ToLower(key)))
	if err == sql.ErrNoRows {
		return a, expiredShare()
	}
	return a, err
}

func (a shareRecord) dto() row {
	key := a.Token
	if a.Slug != nil {
		key = *a.Slug
	}
	return row{"id": a.ID, "token": a.Token, "slug": a.Slug, "url": "/s/" + key, "pageId": a.PageID,
		"createdAt": a.CreatedAt, "allowJoin": a.AllowJoin, "chatMode": a.ChatMode, "presentation": a.Presentation, "isSiteHome": a.Home}
}

func (s *Service) shareActor(r *http.Request) (store.Actor, error) {
	a, err := s.Actor(r)
	if err == nil && (a.TokenID != "" || a.TokenAccess != "" || a.MountGrantID != "") {
		return a, httpx.Fail(403, "公开分享设置使用浏览器登录会话。", "forbidden")
	}
	return a, err
}

func (s *Service) listShares(w http.ResponseWriter, r *http.Request) error {
	a, err := s.shareActor(r)
	if err != nil {
		return err
	}
	query, args := shareSelect+"WHERE s.user_id=?", []any{a.User.ID}
	if page := r.URL.Query().Get("pageId"); page != "" {
		query += " AND s.page_id=?"
		args = append(args, page)
	}
	rows, err := s.Store.DB.QueryContext(r.Context(), query, args...)
	if err != nil {
		return err
	}
	defer rows.Close()
	out := []row{}
	for rows.Next() {
		share, err := readShare(rows)
		if err != nil {
			return err
		}
		out = append(out, share.dto())
	}
	if err := rows.Err(); err != nil {
		return err
	}
	httpx.WriteJSON(w, 200, out)
	return nil
}

func shareSlug(raw any) (*string, error) {
	if raw == nil {
		return nil, nil
	}
	input, ok := raw.(string)
	if !ok {
		return nil, httpx.Fail(400, "短链必须是字符串。", "bad_request")
	}
	slug := strings.ToLower(strings.TrimSpace(input))
	if slug == "" {
		return nil, nil
	}
	invalid := len(slug) < 2 || len(slug) > 48 || strings.HasPrefix(slug, "-") || strings.HasSuffix(slug, "-") || strings.Contains(slug, "--")
	for _, c := range slug {
		if !(c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '-') {
			invalid = true
			break
		}
	}
	if invalid {
		return nil, httpx.Fail(400, "短链需为 2–48 位小写字母、数字或单个连字符，且不能以连字符开头或结尾。", "bad_request")
	}
	switch slug {
	case "api", "assets", "brand", "login", "logout", "register", "admin", "oauth", "mcp", "s", "sw", "manifest", "health", "files", "public", "share-target", "llms":
		return nil, httpx.Fail(400, "短链 \""+slug+"\" 为系统保留名称，请换一个。", "bad_request")
	}
	return &slug, nil
}

func (a *shareRecord) patch(q store.Querier, fields row, user store.User) error {
	bad := httpx.Fail(400, "分享设置无效。", "bad_request")
	if len(fields) == 0 {
		return bad
	}
	var hasSlug bool
	var pendingSlug *string
	for k, v := range fields {
		switch k {
		case "allowJoin", "isSiteHome":
			flag, ok := v.(bool)
			if !ok {
				return bad
			}
			if k == "allowJoin" {
				a.AllowJoin = flag
				continue
			}
			if user.SiteRole != "admin" {
				return httpx.Fail(403, "只有站点管理员可以设置站点公开首页。", "forbidden")
			}
			a.Home = flag
		case "chatMode":
			if v != "open" && v != "readonly" && v != "hidden" {
				return bad
			}
			a.ChatMode = v.(string)
		case "presentation":
			if v != "share" && v != "site" {
				return bad
			}
			a.Presentation = v.(string)
		case "slug":
			slug, err := shareSlug(v)
			if err != nil {
				return err
			}
			hasSlug = true
			pendingSlug = slug
		default:
			if a.ID != "" {
				return bad
			}
		}
	}
	if hasSlug {
		if pendingSlug != nil {
			var taken bool
			if err := q.QueryRow("SELECT EXISTS(SELECT 1 FROM shares WHERE (slug=? OR token=?) AND id<>?)", *pendingSlug, *pendingSlug, a.ID).Scan(&taken); err != nil {
				return err
			}
			if taken {
				return httpx.Fail(409, "该短链已被占用，请换一个名称。", "conflict")
			}
		}
		a.Slug = pendingSlug
	}
	return nil
}

func (s *Service) saveShare(w http.ResponseWriter, r *http.Request) error {
	who, err := s.shareActor(r)
	if err != nil {
		return err
	}
	var fields row
	if err := httpx.ReadJSON(r, 1<<20, &fields); err != nil {
		return err
	}
	status := 200
	var share shareRecord
	err = s.Store.Transaction(func(tx *sql.Tx) error {
		if r.Method == http.MethodPost {
			status = 201
			pageID, ok := fields["pageId"].(string)
			if !ok {
				return httpx.Fail(400, "缺少页面 ID。", "bad_request")
			}
			scope, page, err := s.locate(tx, who, pageID)
			if err != nil {
				return err
			}
			switch page["kind"] {
			case "memo":
				return httpx.Fail(400, "闪念需先转为正式页面后再公开分享。", "bad_request")
			case "todo":
				return httpx.Fail(400, "待办不支持公开分享。", "bad_request")
			}
			if s.Store.KnowledgeBaseQ(tx, scope) != nil {
				return httpx.Fail(403, "团队知识库页面不能公开分享。", "forbidden")
			}
			if !s.Store.OwnsScopeQ(tx, who, scope) {
				return httpx.Fail(403, "只有所有者可以公开分享。")
			}
			share = shareRecord{Token: httpx.RandomSecret(), OwnerID: who.User.ID, Scope: scope, PageID: pageID,
				CreatedAt: httpx.NowISO(), AllowJoin: true, ChatMode: "open", Presentation: "share"}
		} else {
			current, err := readShare(tx.QueryRow(shareSelect+"WHERE s.id=? AND s.user_id=?", r.PathValue("id"), who.User.ID))
			if err == sql.ErrNoRows {
				return httpx.Fail(404, "公开链接不存在。", "not_found")
			}
			if err != nil {
				return err
			}
			share = current
		}
		if err := share.patch(tx, fields, who.User); err != nil {
			return err
		}
		var err error
		if share.ID == "" {
			share.ID = httpx.NewUUID()
			_, err = tx.Exec(`INSERT INTO shares(id,token,slug,user_id,scope,page_id,created_at,allow_join,chat_mode,presentation) VALUES(?,?,?,?,?,?,?,?,?,?)`,
				share.ID, share.Token, share.Slug, share.OwnerID, share.Scope, share.PageID, share.CreatedAt, share.AllowJoin, share.ChatMode, share.Presentation)
		} else {
			_, err = tx.Exec("UPDATE shares SET allow_join=?,chat_mode=?,slug=?,presentation=? WHERE id=? AND user_id=?",
				share.AllowJoin, share.ChatMode, share.Slug, share.Presentation, share.ID, share.OwnerID)
		}
		if err != nil {
			return err
		}
		if _, set := fields["isSiteHome"]; set {
			if share.Home {
				_, err = tx.Exec("INSERT OR REPLACE INTO site_settings(key,value) VALUES('publicHomeShareId',?)", share.ID)
			} else {
				_, err = tx.Exec(clearShareHome, share.ID)
			}
		}
		return err
	})
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, status, share.dto())
	return nil
}

const clearShareHome = "DELETE FROM site_settings WHERE key='publicHomeShareId' AND value=?"

func (s *Service) deleteShare(w http.ResponseWriter, r *http.Request) error {
	a, err := s.shareActor(r)
	if err != nil {
		return err
	}
	id := r.PathValue("id")
	var revoked int64
	err = s.Store.Transaction(func(tx *sql.Tx) error {
		res, err := tx.Exec("UPDATE share_join_requests SET status='revoked',resolved_at=? WHERE share_id=? AND owner_id=? AND status='pending'", httpx.NowISO(), id, a.User.ID)
		if err != nil {
			return err
		}
		revoked, err = res.RowsAffected()
		if err != nil {
			return err
		}
		res, err = tx.Exec("DELETE FROM shares WHERE id=? AND user_id=?", id, a.User.ID)
		if err != nil {
			return err
		}
		changed, err := res.RowsAffected()
		if err != nil || changed == 0 {
			return err
		}
		_, err = tx.Exec(clearShareHome, id)
		return err
	})
	if err != nil {
		return err
	}
	if revoked > 0 {
		s.notifyJoinRequestsUpdated(a.User.ID)
	}
	httpx.WriteJSON(w, 200, row{"ok": true})
	return nil
}
