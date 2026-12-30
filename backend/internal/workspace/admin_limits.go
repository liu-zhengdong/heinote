package workspace

import (
	"net/http"
	"strconv"

	"github.com/liu-zhengdong/heinote/backend/internal/collab"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

const adminBytesMax = 1_000_000_000_000_000

func adminInteger(value any, lo, hi int64) (int64, bool) {
	n, ok := value.(float64)
	return int64(n), ok && n >= float64(lo) && n <= float64(hi) && n == float64(int64(n))
}

func adminLimit(key string, value any) (any, error) {
	if value == nil {
		return nil, nil
	}
	lo, hi := int64(1), int64(adminBytesMax)
	if key == "teamCreationLimit" {
		lo, hi = 0, 1_000_000
	}
	n, ok := adminInteger(value, lo, hi)
	if !ok {
		return nil, adminBad("限额格式不正确。")
	}
	return n, nil
}

func adminLimitLabel(value any, unit string) string {
	if value == nil {
		return "默认"
	}
	return strconv.FormatInt(value.(int64), 10) + unit
}

func (s *Service) adminUserLimits(w http.ResponseWriter, r *http.Request, who store.Actor) error {
	return s.adminLimits(w, r, who, false)
}
func (s *Service) adminTeamLimits(w http.ResponseWriter, r *http.Request, who store.Actor) error {
	return s.adminLimits(w, r, who, true)
}

// Missing leaves a limit alone, null removes its override. Compare and write
// within one transaction so two administrators can't both win the same base.
func (s *Service) adminLimits(w http.ResponseWriter, r *http.Request, who store.Actor, team bool) error {
	id := r.PathValue("id")
	in, err := adminInput(r)
	if err != nil {
		return err
	}
	_, hasStorage := in["storageLimit"]
	_, hasCreation := in["teamCreationLimit"]
	if !hasStorage && (team || !hasCreation) {
		return adminBad("请提供限额修改。")
	}
	raw, hasBase := in["base"]
	base, valid := raw.(row)
	if (!team || hasBase) && !valid {
		return adminBad("缺少限额基准。")
	}
	get := adminAccount
	keys := []string{"storageLimit", "teamCreationLimit"}
	if team {
		get = adminKnowledgeBase
		keys = keys[:1]
	}
	var stale bool
	err = s.adminWrite(who, func(b *collab.Batch) error {
		target, e := get(b.Tx, id)
		if e != nil {
			return e
		}
		for _, key := range keys {
			if hasBase {
				value, ok := base[key]
				if !ok {
					return adminBad("缺少限额基准。")
				}
				expected, e := adminLimit(key, value)
				if e != nil {
					return e
				}
				if expected != target[key] {
					stale = true
				}
			}
			if value, ok := in[key]; ok {
				target[key], e = adminLimit(key, value)
				if e != nil {
					return e
				}
			}
		}
		if stale {
			return nil
		}
		detail := "存储=" + adminLimitLabel(target["storageLimit"], "B")
		if team {
			if _, e = b.Tx.Exec("UPDATE knowledge_bases SET storage_limit=?,revision=revision+1 WHERE space_id=?", target["storageLimit"], id); e != nil {
				return e
			}
			return s.auditAdmin(b.Tx, who, "team.limits", "team", id, target["name"].(string), detail)
		}
		if _, e = b.Tx.Exec("UPDATE users SET storage_limit=?,team_creation_limit=? WHERE id=?", target["storageLimit"], target["teamCreationLimit"], id); e != nil {
			return e
		}
		return s.auditAdmin(b.Tx, who, "user.limits", "user", id, "@"+target["handle"].(string), detail+"，建库="+adminLimitLabel(target["teamCreationLimit"], ""))
	})
	if err != nil {
		return err
	}
	current, err := s.adminItem(s.Store.DB, team, id)
	if err != nil {
		return err
	}
	if stale {
		httpx.WriteJSON(w, 409, row{"error": "限额已被其他管理员修改。", "code": "conflict", "current": current})
	} else {
		httpx.WriteJSON(w, 200, current)
	}
	return nil
}

func (s *Service) adminDefaults(q store.Querier) row {
	p, t, c := s.Store.QuotaDefaultsQ(q)
	return row{"personalStorageBytes": p, "teamStorageBytes": t, "teamCreation": c}
}

func (s *Service) adminQuotaDefaults(w http.ResponseWriter, r *http.Request, _ store.Actor) error {
	return adminRespond(w, s.adminDefaults(s.Store.DB), nil)
}

func adminDefaultInput(r *http.Request) (string, int64, row, error) {
	in, err := adminInput(r)
	if err != nil {
		return "", 0, nil, err
	}
	key, _ := in["key"].(string)
	n, ok := adminInteger(in["value"], 0, adminBytesMax)
	if !ok || key != "personal" && key != "team" && key != "creation" {
		return "", 0, nil, adminBad("默认限额无效。")
	}
	if key != "creation" && n == 0 {
		return "", 0, nil, adminBad("存储限额必须为正值。")
	}
	return key, n, in, nil
}

func (s *Service) adminSetQuota(w http.ResponseWriter, r *http.Request, who store.Actor) error {
	key, n, in, err := adminDefaultInput(r)
	if err != nil {
		return err
	}
	setting, value := "teamCreation", strconv.FormatInt(n, 10)
	if key != "creation" {
		setting = key + "StorageGB"
		value = strconv.FormatFloat(float64(n)/float64(store.GB), 'f', -1, 64)
	}
	var conflict row
	err = s.adminWrite(who, func(b *collab.Batch) error {
		if raw, has := in["base"]; has {
			base, _ := raw.(row)
			current := s.adminDefaults(b.Tx)
			for field, v := range current {
				expected, ok := adminInteger(base[field], 0, adminBytesMax)
				if !ok {
					return adminBad("无效的默认限额基准。")
				}
				if expected != v {
					conflict = current
				}
			}
			if conflict != nil {
				return nil
			}
		}
		if _, e := b.Tx.Exec("INSERT OR REPLACE INTO site_settings(key,value) VALUES(?,?)", setting, value); e != nil {
			return e
		}
		return s.auditAdmin(b.Tx, who, "quota.default", "quota", key, key, "新默认值="+strconv.FormatInt(n, 10))
	})
	if err != nil {
		return err
	}
	if conflict != nil {
		httpx.WriteJSON(w, 409, row{"code": "conflict", "error": "默认限额已被其他管理员修改。", "current": conflict})
		return nil
	}
	return s.adminQuotaDefaults(w, r, who)
}

func (s *Service) adminQuotaPreview(w http.ResponseWriter, r *http.Request, _ store.Actor) error {
	key, n, _, err := adminDefaultInput(r)
	if err != nil {
		return err
	}
	var items []row
	if key == "creation" {
		items, err = adminRows(s.Store.DB, `SELECT 'user:'||u.id subject,count(k.space_id) used
   FROM users u LEFT JOIN spaces s ON s.owner_id=u.id LEFT JOIN knowledge_bases k ON k.space_id=s.id
   WHERE u.team_creation_limit IS NULL GROUP BY u.id`)
	} else {
		kind := "user"
		if key == "team" {
			kind = "kb"
		}
		items, err = adminRows(s.Store.DB, adminUsage+` SELECT kind||':'||id subject,used FROM usage WHERE kind=?3 AND source='default'`, 0, 0, kind)
	}
	if err != nil {
		return err
	}
	ids := []string{}
	for _, item := range items {
		if item["used"].(int64) > n {
			ids = append(ids, item["subject"].(string))
		}
	}
	return adminRespond(w, row{"affected": len(items), "newlyOver": len(ids), "overIds": ids}, nil)
}
