package federation

import (
	"database/sql"
	"net/http"
	"regexp"
	"strconv"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

func (s *Service) githubAccountStatus(q store.Querier, id string) (row, error) {
	var password bool
	var key, login sql.NullString
	err := q.QueryRow(`SELECT u.password<>'',o.provider_user_id,o.login
		FROM users u LEFT JOIN oauth_identities o ON o.provider='github' AND o.user_id=u.id WHERE u.id=?`, id).Scan(&password, &key, &login)
	if err != nil {
		return nil, err
	}
	var identity any
	if key.Valid {
		identity = row{"id": key.String, "login": login.String}
	}
	return row{"enabled": s.GitHubEnabled(), "hasPassword": password, "identity": identity, "canUnlink": password && key.Valid}, nil
}

func (s *Service) githubManage(w http.ResponseWriter, r *http.Request) error {
	if r.Header.Get("Authorization") != "" {
		return httpx.Fail(403, "登录方式使用浏览器会话。")
	}
	u := s.SessionUser(r)
	if u == nil {
		return httpx.Fail(401, "请先登录。", "unauthorized")
	}
	var result row
	var err error
	if r.Method == http.MethodDelete {
		if _, err = s.githubCheckOrigin(r); err != nil {
			return err
		}
		err = s.Store.Transaction(func(tx *sql.Tx) error {
			before, err := s.githubAccountStatus(tx, u.ID)
			if err != nil {
				return err
			}
			if before["identity"] != nil && before["hasPassword"] == false {
				return httpx.Fail(409, "GitHub 是唯一登录方式，当前无法解除绑定。")
			}
			if _, err = tx.Exec("DELETE FROM oauth_identities WHERE provider='github' AND user_id=?", u.ID); err != nil {
				return err
			}
			result, err = s.githubAccountStatus(tx, u.ID)
			return err
		})
	} else {
		result, err = s.githubAccountStatus(s.Store.DB, u.ID)
	}
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, 200, result)
	return nil
}

var githubBadHandle = regexp.MustCompile(`[^a-z0-9_.-]`)

func githubNewHandle(tx *sql.Tx, p githubProfile, confirmed bool) (string, error) {
	base := strings.TrimLeft(githubBadHandle.ReplaceAllString(strings.ToLower(p.login), "-"), "_.-")
	if len(base) < 2 {
		if base == "" {
			base = p.id
		}
		base = "gh-" + base
	}
	base = base[:min(40, len(base))]
	if !confirmed {
		var taken bool
		if err := tx.QueryRow("SELECT EXISTS(SELECT 1 FROM users WHERE handle=?)", base).Scan(&taken); err != nil {
			return "", err
		}
		if taken {
			return "", nil
		}
		return base, nil
	}
	prefix := base[:min(len(base), 30)]
	upper := prefix[:len(prefix)-1] + string(prefix[len(prefix)-1]+1)
	rows, err := tx.Query("SELECT handle FROM users WHERE handle >= ? AND handle < ?", prefix, upper)
	if err != nil {
		return "", err
	}
	taken := make(map[string]bool)
	for rows.Next() {
		var h string
		if err := rows.Scan(&h); err != nil {
			rows.Close()
			return "", err
		}
		taken[h] = true
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return "", err
	}
	name := base
	for suffix := 2; ; suffix++ {
		if !taken[name] {
			return name, nil
		}
		ending := "-" + strconv.Itoa(suffix)
		name = base[:min(len(base), 40-len(ending))] + ending
	}
}

// The provider's numeric ID is the identity. A local handle collision requires
// confirmation for a separate account, never permission to link the two.
func (s *Service) githubAccount(session githubSession, p githubProfile, confirmed bool) (user *store.User, created bool, err error) {
	open := s.IsRegistrationOpen() // the callback may itself take the store lock
	err = s.Store.Transaction(func(tx *sql.Tx) error {
		var id string
		var disabled bool
		err := tx.QueryRow(`SELECT u.id,u.disabled FROM oauth_identities o JOIN users u ON u.id=o.user_id
			WHERE o.provider='github' AND o.provider_user_id=?`, p.id).Scan(&id, &disabled)
		linked := err == nil
		if err != nil && err != sql.ErrNoRows {
			return err
		}
		switch {
		case session.id != "":
			// Logout may have committed after the network exchange finished.
			if session.key != "" {
				var valid bool
				if err = tx.QueryRow("SELECT EXISTS(SELECT 1 FROM sessions WHERE hash=? AND user_id=? AND expires>?)", session.key, session.id, s.Now().UnixMilli()).Scan(&valid); err != nil {
					return err
				}
				if !valid {
					return githubFailure("session_changed", 409)
				}
			}
			if linked && id != session.id {
				return githubFailure("identity_in_use", 409)
			}
			id = session.id
			if !linked {
				var conflict bool
				if err = tx.QueryRow("SELECT EXISTS(SELECT 1 FROM oauth_identities WHERE user_id=? AND provider='github')", id).Scan(&conflict); err != nil {
					return err
				}
				if conflict {
					return githubFailure("already_linked", 409)
				}
			}
		case linked:
			if disabled {
				return githubFailure("account_disabled", 403)
			}
		default:
			var first, allowed bool
			if err = tx.QueryRow(`SELECT NOT EXISTS(SELECT 1 FROM users),
				coalesce((SELECT value='true' FROM site_settings WHERE key='registrationOpen'),?)`, open).Scan(&first, &allowed); err != nil {
				return err
			}
			if !allowed && !first {
				return githubFailure("registration_closed", 403)
			}
			handle, err := githubNewHandle(tx, p, confirmed)
			if err != nil || handle == "" {
				return err
			}
			role := "user"
			if first {
				role = "admin"
			}
			id = httpx.NewUUID()
			if _, err = tx.Exec("INSERT INTO users(id,handle,display_name,password,site_role,created_at) VALUES(?,?,?,'',?,?)", id, handle, p.name, role, httpx.NowISO()); err != nil {
				return err
			}
			created = true
		}
		if linked {
			_, err = tx.Exec("UPDATE oauth_identities SET login=? WHERE provider='github' AND provider_user_id=?", p.login, p.id)
		} else {
			_, err = tx.Exec("INSERT INTO oauth_identities(provider,provider_user_id,user_id,login) VALUES('github',?,?,?)", p.id, id, p.login)
		}
		if err != nil {
			return err
		}
		user, err = s.Store.UserByIDQ(tx, id)
		return err
	})
	return
}
