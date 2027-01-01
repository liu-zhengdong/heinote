package workspace

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"

	"github.com/google/uuid"
	"github.com/liu-zhengdong/heinote/backend/internal/collab"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/ot"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

// Field order is the order of the TS schema. It is part of the persisted
// request digest, including the empty default description on create.
type knowledgeInput struct {
	RequestID   string  `json:"requestId"`
	Revision    int     `json:"revision,omitempty"`
	Name        *string `json:"name,omitempty"`
	Description *string `json:"description,omitempty"`
	Sort        *string `json:"sort,omitempty"`
	Archived    *bool   `json:"archived,omitempty"`
	UserID      string  `json:"userId,omitempty"`
}

func validRequestID(id string) bool {
	v, err := uuid.Parse(id)
	return len(id) == 36 && err == nil && (v == uuid.Nil || v == uuid.Max || v.Variant() == uuid.RFC4122 && v.Version() >= 1 && v.Version() <= 8)
}

func (in *knowledgeInput) parse(r *http.Request, action string) error {
	fields := map[string][]string{
		"create":   {"requestId", "name", "description"},
		"patch":    {"requestId", "revision", "name", "description", "sort"},
		"archive":  {"requestId", "revision", "archived"},
		"transfer": {"requestId", "revision", "userId"},
	}
	if err := strictObject(r, in, false, fields[action]...); err != nil {
		return err
	}
	if !validRequestID(in.RequestID) || (action != "create" && (in.Revision < 1 || ot.UTF16Len(r.PathValue("id")) > 256)) {
		return badInput()
	}
	if in.Name != nil {
		*in.Name = strings.TrimSpace(*in.Name)
		if *in.Name == "" || ot.UTF16Len(*in.Name) > 200 {
			return badInput()
		}
	}
	if in.Description != nil {
		*in.Description = strings.TrimSpace(*in.Description)
		if ot.UTF16Len(*in.Description) > 2000 {
			return badInput()
		}
	}
	switch action {
	case "create":
		if in.Name == nil {
			return badInput()
		}
		if in.Description == nil {
			in.Description = new(string)
		}
	case "patch":
		if in.Name == nil && in.Description == nil && in.Sort == nil {
			return badInput()
		}
		if in.Sort != nil {
			switch *in.Sort {
			case "manual", "name", "name-desc", "modified", "modified-asc", "created", "created-asc":
			default:
				return badInput()
			}
		}
	case "archive":
		if in.Archived == nil {
			return badInput()
		}
	case "transfer":
		if in.UserID == "" || ot.UTF16Len(in.UserID) > 256 {
			return badInput()
		}
	}
	return nil
}

func (s *Service) knowledgeActor(r *http.Request) (store.Actor, error) {
	a, err := s.Actor(r)
	if err == nil && (a.TokenAccess != "" || a.TokenID != "" || a.MountGrantID != "") {
		err = httpx.Fail(403, "知识库管理使用浏览器登录会话。", "forbidden")
	}
	return a, err
}

func (s *Service) registerKnowledge(mux *http.ServeMux) {
	handle(mux, "GET /api/knowledge-bases/operations/{requestId}", func(w http.ResponseWriter, r *http.Request) error {
		a, err := s.knowledgeActor(r)
		if err != nil {
			return err
		}
		id := r.PathValue("requestId")
		if !validRequestID(id) {
			return badInput()
		}
		var data []byte
		err = s.Store.DB.QueryRow("SELECT result FROM requests WHERE user_id=? AND request_id=?", a.User.ID, "knowledge:"+id).Scan(&data)
		if err == sql.ErrNoRows {
			return httpx.Fail(404, "操作结果不存在。", "not_found")
		}
		if err != nil {
			return err
		}
		httpx.WriteJSON(w, 200, row{"status": "committed", "result": json.RawMessage(data)})
		return nil
	})
	for pattern, action := range map[string]string{
		"POST /api/knowledge-bases": "create", "PATCH /api/knowledge-bases/{id}": "patch",
		"POST /api/knowledge-bases/{id}/archive": "archive", "POST /api/knowledge-bases/{id}/transfer": "transfer",
	} {
		handle(mux, pattern, func(w http.ResponseWriter, r *http.Request) error {
			a, err := s.knowledgeActor(r)
			if err != nil {
				return err
			}
			var in knowledgeInput
			if err = in.parse(r, action); err != nil {
				return err
			}
			raw, err := store.MarshalCanonicalJSON(struct {
				Method string         `json:"method"`
				Path   string         `json:"path"`
				Input  knowledgeInput `json:"input"`
			}{r.Method, r.URL.EscapedPath(), in})
			if err != nil {
				return err
			}
			result, err := s.mutateKnowledge(a, r.PathValue("id"), action, in, httpx.SHA256BytesHex(raw))
			if err != nil {
				return err
			}
			status := 200
			if action == "create" {
				status = 201
			}
			httpx.WriteJSON(w, status, result)
			return nil
		})
	}
}

func (s *Service) mutateKnowledge(a store.Actor, id, action string, in knowledgeInput, digest string) (result store.SpaceSummary, err error) {
	key := "knowledge:" + in.RequestID
	err = s.Store.Collab.Transaction("", func(b *collab.Batch) error {
		tx := b.Tx
		var cached string
		var data []byte
		err := tx.QueryRow("SELECT digest,result FROM requests WHERE user_id=? AND request_id=?", a.User.ID, key).Scan(&cached, &data)
		if err == nil {
			if digest != cached {
				return httpx.Fail(409, "请求 ID 已用于其他操作。", "conflict")
			}
			if err = json.Unmarshal(data, &result); err != nil {
				return err
			}
			_, err = s.Store.RoleQ(tx, a, result.SpaceID)
			return err
		}
		if err != sql.ErrNoRows {
			return err
		}
		f := collab.PermissionChangeFilter{}
		if action == "create" {
			id = httpx.NewUUID()
			f.UserID = a.User.ID
			if err = s.createKnowledge(b, a, id, in); err != nil {
				return err
			}
		} else {
			if err = s.changeKnowledge(tx, a, id, action, in); err != nil {
				return err
			}
			if action == "transfer" {
				f.UserID = in.UserID
			}
		}
		role, err := s.Store.RoleQ(tx, a, id)
		if err != nil {
			return err
		}
		var name string
		if err = tx.QueryRow("SELECT name FROM spaces WHERE id=?", id).Scan(&name); err != nil {
			return err
		}
		result = s.Store.SpaceSummaryQ(tx, id, name, role, true)
		data, err = json.Marshal(result)
		if err != nil {
			return err
		}
		f.Scope = id
		b.NotifyPermissionChange(f)
		_, err = tx.Exec("INSERT INTO requests(user_id,request_id,digest,result,created_at) VALUES(?,?,?,?,?)", a.User.ID, key, digest, string(data), httpx.NowISO())
		return err
	})
	return
}

// Check the receiver in the same write transaction as the ownership change.
func (s *Service) teamCapacity(tx *sql.Tx, uid, help string) error {
	var count int64
	var limit sql.NullInt64
	if err := tx.QueryRow(`SELECT team_creation_limit,(SELECT COUNT(*) FROM knowledge_bases k JOIN spaces s ON s.id=k.space_id WHERE s.owner_id=u.id) FROM users u WHERE id=?`, uid).Scan(&limit, &count); err != nil {
		return err
	}
	if !limit.Valid || limit.Int64 < 0 {
		_, _, limit.Int64 = s.Store.QuotaDefaultsQ(tx)
	}
	if count >= limit.Int64 {
		return httpx.Fail(403, fmt.Sprintf("已拥有 %d 个团队知识库，达到创建上限 %d。%s", count, limit.Int64, help), "team_limit")
	}
	return nil
}

func (s *Service) createKnowledge(b *collab.Batch, a store.Actor, id string, in knowledgeInput) error {
	uid := a.User.ID
	if err := s.teamCapacity(b.Tx, uid, "请联系站点管理员调整创建上限。"); err != nil {
		return err
	}
	home, block, now := s.Store.NewUniquePageIDQ(b.Tx, id), httpx.NewUUID(), httpx.NowISO()
	if _, err := b.Tx.Exec("INSERT INTO spaces(id,name,owner_id) VALUES(?,?,?)", id, *in.Name, uid); err != nil {
		return err
	}
	if _, err := b.Tx.Exec("INSERT INTO members(space_id,user_id,role) VALUES(?,?,'owner')", id, uid); err != nil {
		return err
	}
	if _, err := b.Tx.Exec("INSERT INTO knowledge_bases(space_id,home_page_id,description,archived,sort,revision,created_at) VALUES(?,?,?,0,'manual',1,?)", id, home, *in.Description, now); err != nil {
		return err
	}
	page := row{"id": home, "kind": "document", "icon": "", "share_space_id": id, "title_content": ot.RichText{{"text": *in.Name}}, "created_at": now, "updated_at": now, "created_by": uid, "updated_by": uid}
	if err := s.Store.PutQ(b.Tx, id, "pages", home, page); err != nil {
		return err
	}
	if err := s.Store.PutQ(b.Tx, id, "blocks", ot.BlockRecordID(home, block), row{"page": home, "id": block, "kind": "text", "order": ot.OrderStep, "content": ot.RichText{}}); err != nil {
		return err
	}
	s.Store.RecordPageEventQ(b.Tx, a, id, home, []string{"创建了知识库首页"}, []string{home})
	b.NoteScope(id)
	return nil
}

func (s *Service) changeKnowledge(tx *sql.Tx, a store.Actor, id, action string, in knowledgeInput) error {
	role, err := s.Store.RoleQ(tx, a, id)
	if err != nil {
		return err
	}
	k := s.Store.KnowledgeBaseQ(tx, id)
	if k == nil {
		return httpx.Fail(404, "知识库不存在。", "not_found")
	}
	if k.Revision != in.Revision {
		return httpx.Fail(409, "知识库已被修改。请重新读取。", "conflict")
	}
	if action == "patch" {
		if role == "viewer" || ((in.Name != nil || in.Description != nil) && role != "owner" && role != "admin") {
			return httpx.Fail(403, "没有修改此知识库设置的权限。", "forbidden")
		}
		if k.Archived {
			return httpx.Fail(403, "知识库已归档，仅可读取。", "read_only")
		}
		if in.Name != nil {
			if _, err = tx.Exec("UPDATE spaces SET name=? WHERE id=?", *in.Name, id); err != nil {
				return err
			}
		}
		_, err = tx.Exec("UPDATE knowledge_bases SET description=COALESCE(?,description),sort=COALESCE(?,sort),revision=revision+1 WHERE space_id=?", in.Description, in.Sort, id)
		return err
	}
	if role != "owner" {
		return httpx.Fail(403, "只有所有者可以执行此操作。", "forbidden")
	}
	if action == "archive" {
		if *in.Archived {
			if _, err = tx.Exec("UPDATE invitations SET status='revoked' WHERE space_id=? AND status='pending'", id); err != nil {
				return err
			}
		}
		_, err = tx.Exec("UPDATE knowledge_bases SET archived=?,revision=revision+1 WHERE space_id=?", *in.Archived, id)
		return err
	}
	if in.UserID == a.User.ID {
		return httpx.Fail(400, "请选择其他已加入的成员。", "bad_request")
	}
	var member string
	err = tx.QueryRow("SELECT role FROM members WHERE space_id=? AND user_id=?", id, in.UserID).Scan(&member)
	if err == sql.ErrNoRows || member == "owner" {
		return httpx.Fail(409, "接收者必须是当前知识库的其他成员。", "conflict")
	}
	if err != nil {
		return err
	}
	if err = s.teamCapacity(tx, in.UserID, "对方无法接收此团队。"); err != nil {
		return err
	}
	if _, err = tx.Exec("UPDATE members SET role='admin' WHERE space_id=? AND user_id=?", id, a.User.ID); err != nil {
		return err
	}
	if _, err = tx.Exec("UPDATE members SET role='owner' WHERE space_id=? AND user_id=?", id, in.UserID); err != nil {
		return err
	}
	if _, err = tx.Exec("UPDATE spaces SET owner_id=? WHERE id=?", in.UserID, id); err != nil {
		return err
	}
	_, err = tx.Exec("UPDATE knowledge_bases SET revision=revision+1 WHERE space_id=?", id)
	return err
}
