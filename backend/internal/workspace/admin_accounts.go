package workspace

import (
	"crypto/rand"
	"database/sql"
	"fmt"
	"math/big"
	"net/http"
	"regexp"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/collab"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/ot"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

var adminHandlePattern = regexp.MustCompile(`^[a-z0-9][a-z0-9_.-]{1,39}$`)

func adminPassword(in row, response row) (string, error) {
	value, ok := in["password"]
	if !ok {
		const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789"
		bound := big.NewInt(int64(len(alphabet)))
		buf := make([]byte, 16)
		for i := range buf {
			n, err := rand.Int(rand.Reader, bound)
			if err != nil {
				return "", err
			}
			buf[i] = alphabet[n.Int64()]
		}
		value = string(buf)
		response["tempPassword"] = value
	}
	password, _ := value.(string)
	if n := ot.UTF16Len(password); n < 10 || n > 256 {
		return "", adminBad("密码长度需为 10–256 位。")
	}
	return httpx.PasswordHash(password)
}

func (s *Service) adminCreateUser(w http.ResponseWriter, r *http.Request, who store.Actor) error {
	in, err := adminInput(r)
	if err != nil {
		return err
	}
	name, _ := in["displayName"].(string)
	name = strings.TrimSpace(name)
	handle, _ := in["handle"].(string)
	handle = strings.ToLower(strings.TrimSpace(handle))
	role, present := in["siteRole"]
	if !present {
		role = "user"
	}
	if !adminHandlePattern.MatchString(handle) {
		return adminBad("用户名需为 2–40 位小写字母、数字或 ._-，且以字母或数字开头。")
	}
	if name == "" || ot.UTF16Len(name) > 100 {
		return adminBad("显示名称长度需为 1–100 字。")
	}
	if role != "user" && role != "admin" {
		return adminBad("角色无效。")
	}
	response := row{}
	hash, err := adminPassword(in, response)
	if err != nil {
		return err
	}
	id := httpx.NewUUID()
	err = s.adminWrite(who, func(b *collab.Batch) error {
		result, e := b.Tx.Exec(`INSERT INTO users(id,handle,display_name,password,site_role,created_at)
   VALUES(?,?,?,?,?,?) ON CONFLICT(handle) DO NOTHING`, id, handle, name, hash, role, httpx.NowISO())
		if e != nil {
			return e
		}
		n, e := result.RowsAffected()
		if e != nil {
			return e
		}
		if n == 0 {
			return httpx.Fail(409, "此用户名已注册。", "conflict")
		}
		return s.auditAdmin(b.Tx, who, "user.create", "user", id, "@"+handle, "角色="+role.(string))
	})
	if err != nil {
		return err
	}
	response["user"], err = s.adminItem(s.Store.DB, false, id)
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, 201, response)
	return nil
}

func adminAccount(q store.Querier, id string) (row, error) {
	item, err := adminOne(q, `SELECT handle,site_role siteRole,disabled,storage_limit storageLimit,team_creation_limit teamCreationLimit FROM users WHERE id=?`, id)
	if err == sql.ErrNoRows {
		return nil, httpx.Fail(404, "用户不存在。", "not_found")
	}
	return item, err
}

func adminDropSessions(b *collab.Batch, id string) (int64, error) {
	result, err := b.Tx.Exec("DELETE FROM sessions WHERE user_id=?", id)
	if err != nil {
		return 0, err
	}
	b.NotifyPermissionChange(collab.PermissionChangeFilter{UserID: id})
	return result.RowsAffected()
}

func (s *Service) adminPatchUser(w http.ResponseWriter, r *http.Request, who store.Actor) error {
	id := r.PathValue("id")
	in, err := adminInput(r)
	if err != nil {
		return err
	}
	role, hasRole := in["siteRole"]
	state, hasState := in["disabled"]
	disabled, valid := state.(bool)
	if !hasRole && !hasState || hasRole && role != "admin" && role != "user" || hasState && !valid {
		return adminBad("请提供有效的角色或停用状态。")
	}
	err = s.adminWrite(who, func(b *collab.Batch) error {
		old, e := adminAccount(b.Tx, id)
		if e != nil {
			return e
		}
		if !hasRole {
			role = old["siteRole"]
		}
		if !hasState {
			disabled = old["disabled"].(bool)
		}
		if disabled && id == who.User.ID {
			return httpx.Fail(409, "不能停用当前正在操作的管理员账号。", "conflict")
		}
		if old["siteRole"] == "admin" && old["disabled"] == false && (role != "admin" || disabled) {
			var active int
			if e = b.Tx.QueryRow("SELECT count(*) FROM users WHERE site_role='admin' AND disabled=0").Scan(&active); e != nil {
				return e
			}
			if active <= 1 {
				return httpx.Fail(409, "至少保留一位活跃站点管理员。", "conflict")
			}
		}
		var details []string
		action := "user.role"
		if role != old["siteRole"] {
			if _, e = b.Tx.Exec("UPDATE users SET site_role=? WHERE id=?", role, id); e != nil {
				return e
			}
			details = append(details, fmt.Sprintf("角色 %s → %s", old["siteRole"], role))
		}
		if disabled != old["disabled"] {
			var at any
			if disabled {
				at = httpx.NowISO()
				action = "user.disable"
				if _, e = adminDropSessions(b, id); e != nil {
					return e
				}
				details = append(details, "账号已停用并清除会话")
			} else {
				action = "user.enable"
				details = append(details, "账号已恢复")
			}
			if _, e = b.Tx.Exec("UPDATE users SET disabled=?,disabled_at=? WHERE id=?", disabled, at, id); e != nil {
				return e
			}
		}
		if len(details) == 0 {
			return nil
		}
		return s.auditAdmin(b.Tx, who, action, "user", id, "@"+old["handle"].(string), strings.Join(details, "；"))
	})
	if err != nil {
		return err
	}
	user, err := s.adminItem(s.Store.DB, false, id)
	return adminRespond(w, user, err)
}

func (s *Service) adminRevokeSessions(w http.ResponseWriter, r *http.Request, who store.Actor) error {
	id := r.PathValue("id")
	var count int64
	err := s.adminWrite(who, func(b *collab.Batch) error {
		user, e := adminAccount(b.Tx, id)
		if e != nil {
			return e
		}
		count, e = adminDropSessions(b, id)
		if e != nil {
			return e
		}
		return s.auditAdmin(b.Tx, who, "user.revoke_sessions", "user", id, "@"+user["handle"].(string), fmt.Sprintf("吊销 %d 个会话", count))
	})
	return adminRespond(w, row{"ok": true, "revokedCount": count}, err)
}

func (s *Service) adminResetPassword(w http.ResponseWriter, r *http.Request, who store.Actor) error {
	id := r.PathValue("id")
	var in row
	if err := httpx.ReadJSONOptional(r, 1<<20, &in); err != nil {
		return err
	}
	response := row{"ok": true}
	hash, err := adminPassword(in, response)
	if err != nil {
		return err
	}
	var handle string
	err = s.adminWrite(who, func(b *collab.Batch) error {
		target, e := adminAccount(b.Tx, id)
		if e != nil {
			return e
		}
		handle = target["handle"].(string)
		if _, e = b.Tx.Exec("UPDATE users SET password=? WHERE id=?", hash, id); e != nil {
			return e
		}
		var n int64
		if id != who.User.ID {
			n, e = adminDropSessions(b, id)
			if e != nil {
				return e
			}
		}
		response["revokedSessions"] = n
		detail := "已重置密码"
		if n > 0 {
			detail += fmt.Sprintf("并吊销 %d 个旧会话", n)
		}
		return s.auditAdmin(b.Tx, who, "user.reset_password", "user", id, "@"+handle, detail)
	})
	if err != nil {
		return err
	}
	if s.OnPasswordReset != nil {
		s.OnPasswordReset(handle)
	}
	return adminRespond(w, response, nil)
}

func adminKnowledgeBase(q store.Querier, id string) (row, error) {
	item, err := adminOne(q, `SELECT s.name,s.owner_id ownerId,k.archived,k.storage_limit storageLimit
 FROM spaces s JOIN knowledge_bases k ON k.space_id=s.id WHERE s.id=?`, id)
	if err == sql.ErrNoRows {
		return nil, httpx.Fail(404, "知识库不存在。", "not_found")
	}
	return item, err
}

func (s *Service) adminPatchTeam(w http.ResponseWriter, r *http.Request, who store.Actor) error {
	id := r.PathValue("id")
	in, err := adminInput(r)
	if err != nil {
		return err
	}
	raw, hasArchive := in["archived"]
	archived, valid := raw.(bool)
	raw, hasOwner := in["ownerId"]
	owner, _ := raw.(string)
	if !hasArchive && !hasOwner || hasArchive && !valid || hasOwner && (owner == "" || ot.UTF16Len(owner) > 256) {
		return adminBad("请提供有效的知识库修改。")
	}
	err = s.adminWrite(who, func(b *collab.Batch) error {
		team, e := adminKnowledgeBase(b.Tx, id)
		if e != nil {
			return e
		}
		var details []string
		action := "team.archive"
		if hasArchive && archived != team["archived"] {
			if _, e = b.Tx.Exec("UPDATE knowledge_bases SET archived=?, revision=revision+1 WHERE space_id=?", archived, id); e != nil {
				return e
			}
			if archived {
				details = append(details, "已归档")
			} else {
				action = "team.unarchive"
				details = append(details, "已恢复活跃")
			}
		}
		oldOwner := team["ownerId"].(string)
		if hasOwner && owner != oldOwner {
			user, e := adminAccount(b.Tx, owner)
			if e != nil {
				return e
			}
			if user["disabled"] == true {
				return httpx.Fail(409, "不能将知识库转让给已停用账号。", "conflict")
			}
			if _, e = b.Tx.Exec(`INSERT INTO members(space_id,user_id,role) VALUES(?,?,'owner')
    ON CONFLICT(space_id,user_id) DO UPDATE SET role='owner'`, id, owner); e != nil {
				return e
			}
			if _, e = b.Tx.Exec("UPDATE members SET role='admin' WHERE space_id=? AND user_id=?", id, oldOwner); e != nil {
				return e
			}
			if _, e = b.Tx.Exec("UPDATE spaces SET owner_id=? WHERE id=?", owner, id); e != nil {
				return e
			}
			if _, e = b.Tx.Exec("UPDATE knowledge_bases SET revision=revision+1 WHERE space_id=?", id); e != nil {
				return e
			}
			action = "team.transfer_owner"
			details = append(details, "所有者变更为 @"+user["handle"].(string))
			for _, uid := range []string{oldOwner, owner} {
				b.NotifyPermissionChange(collab.PermissionChangeFilter{Scope: id, UserID: uid})
			}
		}
		if len(details) == 0 {
			return nil
		}
		b.NotifyPermissionChange(collab.PermissionChangeFilter{Scope: id})
		return s.auditAdmin(b.Tx, who, action, "team", id, team["name"].(string), strings.Join(details, "；"))
	})
	if err != nil {
		return err
	}
	team, err := s.adminItem(s.Store.DB, true, id)
	return adminRespond(w, team, err)
}
